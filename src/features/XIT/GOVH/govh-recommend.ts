// XIT GOVH 建造页的「推荐配置」：按人口与当前满足度，反推每类基建建筑要建到几级。
//
// 机制（与 govh-model 一致，已固化）：每座基建每 1 级提供 `needs[need]` 点需求，
// 实际效果再乘以「这一周收到的 upkeep / 需要的 upkeep」；满足度 = 供给 / 需求，
// 需求量 = Σ 人口 × 各人口权重。基地本身固定提供安全 / 健康各 50 点。
//
// 这里做的是**贪心近似**（不是全局最优）：每轮给「性价比最高的一级」加一，
// 直到五类基建需求都达到目标或全部建筑顶到 10 级。成本由调用方传入（带本地行情），
// 缺报价时按材料量计，保证仍能给出一个可执行的配置。

import {
  INFRA_NEEDS,
  NEEDS,
  applyCapping,
  computeNeeded,
  type InfraNeed,
  type Need,
  type WorkforceLevel,
  UPKEEP_BUILDINGS,
} from './govh-model';
import { BUILDING_MAX_LEVEL, SCALABLE_BUILDINGS } from './govh-buildings';

export interface RecommendInput {
  population: Record<WorkforceLevel, number>;
  /** 建造起点：界面上的「当前等级起」或「0 级起」，推荐结果以它为下限、只升不降 */
  origin: Readonly<Record<string, number>>;
  /**
   * 真实现有等级，仅用于反推「基地 / 住房」这类非建筑供给。
   * 选「0 级起」时 origin 全为 0，但星球上的基建其实还在，不能把它们的产出
   * 当成基地基线供给（否则推荐会认为需求已满足、给出空清单）。
   * 省略时退回 origin。
   */
  existing?: Readonly<Record<string, number>>;
  /**
   * 已知的非建筑供给（目前只有基地 50/座，安全与健康各一份）。
   *
   * 为什么需要显式传入：下面用「当前满足度 × 需求量 − 现有基建额定产出」反推基线，
   * 但这个差额在**送料不足**时会严重偏小——60 座基地（3000 点安全）+ 一座没喂料的
   * 1 级 SST（额定 2500、实际 0）只有 3000 点实际供给，反推出来是 500 而不是 3000，
   * 于是推荐会凭空多加 2000 点的安全建筑，而正确做法是「把那座 SST 喂饱」。
   * 基地数是确定值（整星基地数 × 50），有了它就优先采用，反推值只作兜底。
   */
  baseSupply?: Partial<Record<InfraNeed, number>>;
  /** 当前满足度（0~1，含封顶），用来反推基地 / 住房等非基建供给 */
  fulfillment: Record<Need, number>;
  /** 从 from 级升到 to 级这一段的材料成本 */
  cost: (code: string, from: number, to: number) => number;
}

export interface RecommendResult {
  /** 建筑代码 → 建议目标等级 */
  levels: Record<string, number>;
  /** 每类需求的需求量 / 已确认供给 / 建议新增供给 */
  needs: Record<InfraNeed, { needed: number; provided: number; added: number }>;
  /** 顶到 10 级仍补不满的需求 */
  unmet: InfraNeed[];
}

const BUILDING_NEEDS = new Map(
  UPKEEP_BUILDINGS.map(building => [building.ticker, building.needs] as const),
);

const usableBuildings = SCALABLE_BUILDINGS.map(building => building.code);

/** 建议配置：只保证五类基建需求达标，不追求材料种类最少。 */
export function recommendLevels(input: RecommendInput): RecommendResult {
  const needed = computeNeeded(input.population);
  // existing 只用来反推基线供给：真实存在的基建（哪怕这次按「0 级起」规划）已经
  // 在贡献满足度，不能被当成基地 / 住房给的免费供给。
  const existingLevels = input.existing ?? input.origin;
  const levels: Record<string, number> = {};
  for (const code of usableBuildings) {
    levels[code] = Math.min(input.origin[code] ?? 0, BUILDING_MAX_LEVEL);
  }

  const supply: Record<InfraNeed, number> = {} as Record<InfraNeed, number>;
  const target: Record<InfraNeed, number> = {} as Record<InfraNeed, number>;
  for (const need of INFRA_NEEDS) {
    target[need] = needed[need];
    // 已有供给 = 当前满足度 × 需求量；其中**真实现有等级**带来的部分先扣掉，剩下的
    // （基地 +50/座、住房等）视为「不是本次要建的东西」。
    //
    // 反推值只在送料充足时准确（实际产出 ≈ 额定产出），送料不足时会偏小，所以与已知的
    // 基地供给取较大者：基地数是确定值，不该被一次没喂料的统计压小。
    const now = Math.max(0, (input.fulfillment[need] ?? 0) * needed[need]);
    let existingSupply = 0;
    for (const code of usableBuildings) {
      const per = BUILDING_NEEDS.get(code)?.[need] ?? 0;
      existingSupply += per * Math.min(existingLevels[code] ?? 0, BUILDING_MAX_LEVEL);
    }
    const inferred = Math.max(0, now - existingSupply);
    const known = Math.max(0, input.baseSupply?.[need] ?? 0);
    const baseline = Math.max(inferred, known);
    // 起点为 0 时，本次要新建的供给从零算起；基线里只剩基地 / 住房那部分。
    let fromOrigin = 0;
    for (const code of usableBuildings) {
      const per = BUILDING_NEEDS.get(code)?.[need] ?? 0;
      fromOrigin += per * levels[code];
    }
    supply[need] = fromOrigin + baseline;
  }

  const added: Record<InfraNeed, number> = { ...(supply as Record<InfraNeed, number>) };
  const initial = { ...added };

  // 贪心：每次给「每点成本最低、且能补到缺口」的一级加一。
  //
  // 约束只有一条：**不拆已建成的建筑**。levels 以现状为起点、只加不减，所以推荐
  // 不会出现「把 SST 清零、改建 SDP」这种方案——现有建筑的等级只会被保留或提高。
  // 反过来，如果另一类建筑从 0 建到 1 级更划算（需求增长、现有等级已很高时常见），
  // 允许直接新建，不受「必须沿用现有类型」的限制。
  // 目标不是无条件 100%：维生现值（POPR）是硬上限，五类需求再按层级互相封顶
  // （上一层不超过下面各层的最低值）。维生只有 60% 时，安全 / 健康 / 舒适…
  // 建到 100% 也换不来任何幸福度，先把料全加上再在预览里压回去等于多算账单。
  //
  // 上限必须由「想要 100% + 实际维生现值」推出来，不能用当前 added 的比例推：
  // applyCapping 只会降低比例，用当前值反推得到的上限永远不高于已有供给，
  // 空星球会因此一步都加不上去。
  const lifeCap = Math.max(0, Math.min(1, input.fulfillment.LIFE_SUPPORT ?? 1));
  const desired = Object.fromEntries(
    NEEDS.map(need => [need, need === 'LIFE_SUPPORT' ? lifeCap : 1]),
  ) as Record<Need, number>;
  const cappedRatio = applyCapping(desired).fulfillment;
  const ceiling = Object.fromEntries(
    INFRA_NEEDS.map(need => [need, target[need] * cappedRatio[need]]),
  ) as Record<InfraNeed, number>;

  for (let guard = 0; guard < usableBuildings.length * BUILDING_MAX_LEVEL + 1; guard++) {
    const ceil = ceiling;
    const deficits = INFRA_NEEDS.filter(need => added[need] + 1e-9 < ceil[need]);
    if (deficits.length === 0) {
      break;
    }
    let best: { code: string; score: number } | undefined;
    for (const code of usableBuildings) {
      if (levels[code] >= BUILDING_MAX_LEVEL) {
        continue;
      }
      const needs = BUILDING_NEEDS.get(code);
      if (!needs) {
        continue;
      }
      let gain = 0;
      // 遍历全部需求而不是 deficits：只遍历 deficits 会漏掉「这类建筑顺带供给的
      // 第二需求」——它可能已经满足，也可能还差一点，漏算就会低估这栋楼的收益。
      for (const need of INFRA_NEEDS) {
        const per = needs[need] ?? 0;
        if (per <= 0) {
          continue;
        }
        // 只算「还缺的」那部分，且不超过可达上限，避免为已经满足或被封顶的需求多花钱。
        gain += Math.min(per, Math.max(0, ceil[need] - added[need]));
      }
      if (gain <= 0) {
        continue;
      }
      // 边际成本按「这一级」算：新建（0→1）只要 1 级的材料，已有建筑升一级更贵，
      // 所以贪心会优先考虑性价比高的新建，但仍不会动已建成的等级。
      const cost = Math.max(input.cost(code, levels[code], levels[code] + 1), 1);
      const score = gain / cost;
      if (!best || score > best.score) {
        best = { code, score };
      }
    }
    if (!best) {
      break;
    }
    levels[best.code] += 1;
    const needs = BUILDING_NEEDS.get(best.code) ?? {};
    // 评分只计缺口，但加 1 级后建筑的全部需求供给都会生效，需一并记入 added，
    // 否则双需求建筑（EMC / WCE / ACA / PBH）的副需求新增供给会在结果里漏记。
    for (const need of INFRA_NEEDS) {
      const per = needs[need] ?? 0;
      if (per > 0) {
        added[need] += per;
      }
    }
  }

  // 「顶到 10 级仍不足」按可达上限判断：维生 60% 时停在 60% 是预期结果，不该报不足。
  const unmet = INFRA_NEEDS.filter(need => added[need] + 1e-9 < ceiling[need]);
  return {
    levels,
    needs: Object.fromEntries(
      INFRA_NEEDS.map(need => [
        need,
        {
          needed: target[need],
          provided: initial[need] ?? 0,
          added: (added[need] ?? 0) - (initial[need] ?? 0),
        },
      ]),
    ) as RecommendResult['needs'],
    unmet: [...unmet],
  };
}
