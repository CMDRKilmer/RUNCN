// 维修计划 sweep 算法:扫描每 D ∈ [0, 180] 天的维修间隔,
// 找到日均净利润最大的 D 作为最优维修间隔 (optimalDay)。
// 严格照搬 PRUNplanner PlanRepairAnalysis.vue::calculateRep 的 sigmoid 效率模型与
// 维修成本公式,见 REPP 历史实现 ebc8d5f3。
//
// 本模块仅保留 sweep 计算,不再导出 REPP UI 相关的 RepairPrediction / 触发时间戳。
// 调用方(如 PlanetRow)用 sweep 出的 optimalDay 与基地最大 age 比较即可。

import { cxStore } from '@src/infrastructure/fio/cx';
import { userData } from '@src/store/user-data';
import { workforcesStore } from '@src/infrastructure/prun-api/data/workforces';
import { timestampEachMinute } from '@src/utils/dayjs';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';

const MS_PER_DAY = 86400000;

// 修复间隔扫描范围,与 PRUNplanner 一致:从修满后的第 0 天到第 180 天。
const DAY_MIN = 0;
const DAY_MAX = 180;

// 非盈利类型（全部建筑净收益 ≤ 0）没有经济最优，按这个保守天数计。
// 不取 DAY_MAX：满折旧 180 天离玩家直觉太远，看起来像算错；90 天是维修设置里的
// 默认口径，作为「没收益就按常规周期修」的人工兜底更好理解。
const NON_PROFIT_DAY = 90;

// 维修间隔的硬上限：任何计算方式算出的最优日都不得超过 90 天。
// 效率在 90 天附近已经降到很平缓，再往后拖的边际收益远小于风险（一次忘修就从
// 90% 掉到 33%），所以 90 天之后的日子一律不参与最优评选。
// sweep 仍扫到 DAY_MAX，是为了让次优日能落在 90 天之后（玩家错过后还有更晚的
// 补救时点），但最优本身被这道闸卡住。
const OPTIMAL_DAY_CAP = 90;

// Sigmoid 效率公式来自 MoonSugarTravels 退化研究,被 PRUNplanner 采用。
// η(D) = 0.33 + 0.67 / (1 + e^((1789/25000) × (D − 100.87)))
// D = 距上次维修的天数,η ∈ [0.33, 1]。
function efficiencyAtDay(days: number): number {
  return 0.33 + 0.67 / (1 + Math.exp((1789 / 25000) * (days - 100.87)));
}

// 获取材料的 BUY(Ask) 价格,强制对齐 PRUNplanner 的 BUY-only 策略。
function getBuyPrice(material: PrunApi.Material): number | undefined {
  if (!cxStore.fetched) {
    return undefined;
  }
  const exchange = cxStore.prices.get(userData.settings.pricing.exchange);
  const ask = exchange?.get(material.ticker)?.Ask;
  return ask == null ? undefined : ask;
}

// 维修成本公式来自 PRUNplanner:
// RepairAmount(material, age) = input − floor((input × (180 − min(180, age))) / 180)
function calcRepairCost(
  ageDays: number,
  fullMaterials: PrunApi.MaterialAmount[],
): { material: PrunApi.Material; amount: number; price: number | undefined }[] {
  const clamped = Math.max(0, Math.min(DAY_MAX, ageDays));
  const recoverable = DAY_MAX - clamped;
  return fullMaterials.map(({ material, amount }) => {
    const repairAmount = amount - Math.floor((amount * recoverable) / DAY_MAX);
    const price = getBuyPrice(material);
    return { material, amount: repairAmount, price };
  });
}

export function calcRepairCostTotal(
  ageDays: number,
  fullMaterials: PrunApi.MaterialAmount[],
): number | undefined {
  const entries = calcRepairCost(ageDays, fullMaterials);
  let total = 0;
  for (const { amount, price } of entries) {
    if (price === undefined) {
      return undefined;
    }
    total += amount * price;
  }
  return total;
}

// 计算建筑的总建设成本(全建材料 × BUY 价)。
function calcConstructionCost(fullMaterials: PrunApi.MaterialAmount[]): number | undefined {
  let total = 0;
  for (const { material, amount } of fullMaterials) {
    const price = getBuyPrice(material);
    if (price === undefined) {
      return undefined;
    }
    total += amount * price;
  }
  return total;
}

// 计算站点级日均劳动力货币成本(所有 workforce needs × BUY 价,按 day 摊销)。
// REPP 原版有 per-building 精细路径(BuildOption.workforceCapacities);
// 这里用整站总量按可维修建筑数均摊,精度足够用于三色判定。
function calcSiteWorkforceCost(site: PrunApi.Site): number | undefined {
  const workforce = workforcesStore.getById(site.siteId);
  if (!workforce) {
    return undefined;
  }
  let total = 0;
  for (const wf of workforce.workforces) {
    for (const need of wf.needs) {
      const price = getBuyPrice(need.material);
      if (price === undefined) {
        return undefined;
      }
      total += need.unitsPerInterval * price;
    }
  }
  return total;
}

// 计算单条 ProductionLine 的 per-day 净产值(委托给 core/production-revenue)。
import { calculateProductionRevenue } from '@src/core/production-revenue';
import { productionStore } from '@src/infrastructure/prun-api/data/production';
import { isRepairableBuilding, getBuildingBuildMaterials } from '@src/core/buildings';
import { getBuildingLastRepair } from '@src/infrastructure/prun-api/data/sites';

export interface OptimalRepair {
  optimalDay: number;
  /**
   * 次优日：最优日之后**第一个**局部峰（错过最优后最近的可修时机），
   * 同样不超过 OPTIMAL_DAY_CAP。不是「利润第二高」——那样会跳到很晚的大峰，
   * 对玩家没有指导意义。
   */
  altDay?: number;
}

export interface RepairUnit {
  dailyRevenue: number;
  fullMaterials: PrunApi.MaterialAmount[];
  ageDays: number;
}

// 整站(或多建筑)统一 sweep:把多个建筑看作一个整体,
// 按"所有建筑同时维修一次"的视角跑一次 sweep。
// 与 PRUNplanner PlanRepairAnalysis 的语义一致。
export function calculateOptimalRepair(units: RepairUnit[]): OptimalRepair | undefined {
  const positive = units.filter(u => u.dailyRevenue > 0);
  if (positive.length === 0) {
    return undefined;
  }
  const totalDailyRevenue = positive.reduce((s, u) => s + u.dailyRevenue, 0);
  const profitCurve: { day: number; profit: number }[] = [];
  let cumulativeRevenue = 0;
  for (let day = DAY_MIN; day <= DAY_MAX; day++) {
    const efficiency = efficiencyAtDay(day);
    cumulativeRevenue += efficiency * totalDailyRevenue;
    const avgRevenue = cumulativeRevenue / (day + 1);
    let totalRepair = 0;
    let hasAllPrices = true;
    for (const u of positive) {
      const c = calcRepairCostTotal(day, u.fullMaterials);
      if (c === undefined) {
        hasAllPrices = false;
        break;
      }
      totalRepair += c;
    }
    if (!hasAllPrices) {
      profitCurve.push({ day, profit: NaN });
      continue;
    }
    const amortizedRepair = totalRepair / (day + 1);
    const profit = day === 0 ? 0 : avgRevenue - amortizedRepair;
    profitCurve.push({ day, profit });
  }
  if (profitCurve.length < 2) {
    return undefined;
  }
  // 修正第 0 天的 profit,用第 1 天的值代替(与 PRUNplanner 一致)。
  profitCurve[0].profit = profitCurve[1].profit;
  let bestDay = 0;
  let bestProfit = -Infinity;
  for (const { day, profit } of profitCurve) {
    // 硬上限：超过 OPTIMAL_DAY_CAP 的日子不参与最优评选。
    if (day > OPTIMAL_DAY_CAP) {
      break;
    }
    if (Number.isFinite(profit) && profit > bestProfit) {
      bestProfit = profit;
      bestDay = day;
    }
  }
  if (!isFinite(bestProfit)) {
    return undefined;
  }
  // 次优：最优之后**第一个**局部峰。
  //
  // 「第一个」而不是「利润最高的」：玩家错过最优后，关心的是「最近一次还划算的
  // 机会」，不是历史上利润第二高的那天。取利润最高会跳到很晚的大峰（实测 APF 在
  // IA-158b：72 天处 73066.86，90 天处 73277.85，取最高会显示 90，而玩家早就该在
  // 72 修了）。
  //
  // 局部峰 = 比左右邻居都不低的点（含平台顶端）。曲线是台阶状，逐点取最大只会
  // 落在下降段的锯齿上，必须按峰判定；但不能取「最高的峰」，按天序取第一个即可。
  //
  // 次优同样受 OPTIMAL_DAY_CAP 约束：超过 90 天效率已跌破 79%，把更晚的峰当成
  // 「还能等」的时机没有意义，玩家早该在那个窗口之前动手了。
  let altDay: number | undefined;
  for (let i = bestDay + 1; i < profitCurve.length - 1; i++) {
    const { day, profit } = profitCurve[i];
    if (!Number.isFinite(profit)) {
      continue;
    }
    if (day > OPTIMAL_DAY_CAP) {
      break;
    }
    const prev = profitCurve[i - 1].profit;
    const next = profitCurve[i + 1].profit;
    if (!Number.isFinite(prev) || !Number.isFinite(next)) {
      continue;
    }
    if (profit < prev || profit < next) {
      continue;
    }
    altDay = day;
    break;
  }
  return { optimalDay: bestDay, altDay };
}

export interface OptimalDayInfo {
  day: number;
  /** 次优日（见 OptimalRepair.altDay），没有可用的次高点时省略。 */
  altDay?: number;
  /**
   * true = 该值来自「全部建筑净收益 ≤ 0」的满折旧兜底（180 天），不是 sweep 出的
   * 经济最优。调用方应据此说明来源，避免玩家把它当成算错。
   */
  nonProfit: boolean;
}

// 维修间隔 sweep 的公共实现。ticker 省略 = 整站统一最优；传入建筑代号 =
// 只把该类型的建筑纳入 sweep，得到该类型自有的最优维修间隔。
// 严格沿用 REPP 算法的口径:per-building dailyRevenue − workforce share − constructionCost/180。
// 拿不到收益/价格数据时返回 undefined，由调用方决定是显示「—」还是回退固定天数。
function calculateOptimalDayFor(site: PrunApi.Site, ticker?: string): OptimalDayInfo | undefined {
  const repairable = site.platforms.filter(isRepairableBuilding);
  if (repairable.length === 0) {
    return undefined;
  }
  const target =
    ticker === undefined ? repairable : repairable.filter(b => b.module.reactorTicker === ticker);
  if (target.length === 0) {
    return undefined;
  }
  // 劳动力成本按「整站可维修建筑数」均摊：按类型算时与整站算保持同一口径，
  // 差异只来自该类型自身的产能收益与建设成本，不因分组大小而漂移。
  const siteWorkforceCost = calcSiteWorkforceCost(site);
  const workforceShare =
    siteWorkforceCost !== undefined ? siteWorkforceCost / repairable.length : 0;

  const now = timestampEachMinute.value;
  interface BuildingData {
    dailyRevenue: number | undefined;
    fullMaterials: PrunApi.MaterialAmount[];
    ageDays: number;
  }
  const buildingDataList: BuildingData[] = [];
  // 是否有建筑没拿到可用数据（价格缺失 / 产量与订单都没加载）。这类建筑会被下面的
  // filter 排除，因此不能拿剩余的 units 当作「整类」的样子下结论。
  let dataIncomplete = false;
  for (const building of target) {
    const fullMaterials = getBuildingBuildMaterials(building, site);
    const lines = productionStore.getBySiteId(site.siteId);
    const line = lines?.find(l => l.type === building.module.reactorName);
    let rawDailyRevenue: number | undefined;
    if (line && line.capacity > 0) {
      const perLine = calculateProductionRevenue(line);
      if (perLine !== undefined) {
        rawDailyRevenue = perLine / line.capacity;
      }
    }
    const constructionCost = calcConstructionCost(fullMaterials);
    let adjustedDailyRevenue: number | undefined;
    if (rawDailyRevenue !== undefined && constructionCost !== undefined) {
      adjustedDailyRevenue = rawDailyRevenue - workforceShare - constructionCost / 180;
    }
    if (adjustedDailyRevenue === undefined || fullMaterials.length === 0) {
      dataIncomplete = true;
    }
    const lastRepair = getBuildingLastRepair(building);
    const ageDays = Math.max(0, (now - lastRepair) / MS_PER_DAY);
    buildingDataList.push({ dailyRevenue: adjustedDailyRevenue, fullMaterials, ageDays });
  }
  const units: RepairUnit[] = buildingDataList
    .filter(b => b.dailyRevenue !== undefined && b.fullMaterials.length > 0)
    .map(b => ({
      dailyRevenue: b.dailyRevenue!,
      fullMaterials: b.fullMaterials,
      ageDays: b.ageDays,
    }));
  // 全部建筑净收益 ≤ 0（闲置或亏损的类型）：不存在经济最优，因为不产出的建筑越晚修
  // 每摊到每天的维修成本越低。calculateOptimalRepair 只统计 dailyRevenue > 0 的单元，
  // 这类会被整个丢掉并返回 undefined，调用方就会退回「固定天数」；而最优模式下那个
  // 输入框是禁用/不可见的，回退过去等于让界面上的数字凭空出现（实测 VH-874b 的 ECA
  // 每栋 -2344/天，最优列直接跟着固定天数变）。
  // 只在「该类型全部建筑都拿到了可用数据」时才下这个结论：直接对 units 判 every，
  // 会漏掉那些因价格/产量未就绪而被 filter 掉的建筑——只要还在加载的恰好是盈利类，
  // 剩下的亏损类就会被误判成整类非盈利，返回值还会被调用方缓存 10 分钟（而不是按
  // undefined 走 15 秒重试），盈利数据到位后长期显示错误值。
  if (!dataIncomplete && units.length > 0 && units.every(u => u.dailyRevenue <= 0)) {
    return { day: NON_PROFIT_DAY, nonProfit: true };
  }
  const optimal = calculateOptimalRepair(units);
  return optimal === undefined
    ? undefined
    : { day: optimal.optimalDay, altDay: optimal.altDay, nonProfit: false };
}

// 整站统一最优间隔（FLEET 维修列沿用，只要天数）。
export function calculateSiteOptimalDay(siteId: string): number | undefined {
  return calculateSiteOptimalDayInfo(siteId)?.day;
}

// 同上的完整信息（区分「算不出」与「非盈利兜底」）。
export function calculateSiteOptimalDayInfo(siteId: string): OptimalDayInfo | undefined {
  const site = sitesStore.getById(siteId);
  return site ? calculateOptimalDayFor(site) : undefined;
}

// 单一建筑类型自有的最优间隔（XIT REPD 右侧明细每行一个值）。
export function calculateTypeOptimalDay(siteId: string, ticker: string): number | undefined {
  return calculateTypeOptimalDayInfo(siteId, ticker)?.day;
}

// 同上的完整信息（区分「算不出」与「非盈利兜底」）。
export function calculateTypeOptimalDayInfo(
  siteId: string,
  ticker: string,
): OptimalDayInfo | undefined {
  const site = sitesStore.getById(siteId);
  return site ? calculateOptimalDayFor(site, ticker) : undefined;
}
