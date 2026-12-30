import { calcFertilityFactor } from '@src/features/XIT/PLAN/plan-production';
import { wfTiers } from '@src/features/XIT/PLAN/plan-housing';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import { INDUSTRY_EXPERT_LIMIT } from '@src/features/XIT/IND/industry-efficiency';
import { calcPaybackDays } from '../domain/economics';
import {
  collectBuildingWorkforceCogcs,
  resolvePlanetBaseCogc,
  resolveSiteCorporateHq,
} from '../domain/efficiency';
import { getConfigTargetTickers, isFarmBuilding } from '../domain/evaluator';
import { createEmptyWorkforce, type HousingSolution } from '../domain/housing';
import {
  BUILDING_TO_EXT_TYPE,
  buildProductionRecipeOptions,
  createExtractionRecipeOption,
  parseRecipeRef,
  withExtractionFactor,
} from '../domain/recipes';
import {
  MAX_BASE_AREA,
  type ChainBaseManualEdit,
  type ChainBaseProductionGroup,
  type ChainBaseSiteSpec,
  type ChainExistingSite,
  type ChainManualProductionGroup,
  type ChainPlannedBase,
  type ChainRecipeOption,
  type ExtractableResourceType,
} from '../domain/types';
import {
  buildHousingSol,
  buildPlannedBase,
  calcStorage,
  getBuildingEfficiency,
  resolvePackingMaxArea,
  solveMinAreaHousing,
  type BuiltGroupInput,
  type PackerContext,
} from './base-packer';
import { computeGroupRecipeRatios } from './queue-quantizer';

const DAY_MS = 86_400_000;
const EPS = 1e-8;

const safeInt = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
const hasPos = (v: number | undefined): v is number =>
  v !== undefined && Number.isFinite(v) && v > 0;
const addMap = (m: Map<string, number>, k: string, v: number) => {
  if (k && Math.abs(v) >= EPS) {
    m.set(k, (m.get(k) ?? 0) + v);
  }
};
const getOr = <T>(m: Map<string, T>, k: string, make: () => T): T => {
  let v = m.get(k);
  if (v === undefined) {
    v = make();
    m.set(k, v);
  }
  return v;
};

export const hasManualBaseEdit = (e: ChainBaseManualEdit | undefined): boolean =>
  e !== undefined &&
  (e.productionGroups !== undefined ||
    (e.buildingCounts !== undefined && Object.keys(e.buildingCounts).length > 0) ||
    (e.recipeRatios !== undefined && Object.keys(e.recipeRatios).length > 0) ||
    e.housingCounts !== undefined ||
    e.stoCount !== undefined ||
    e.cogcIndustry !== undefined ||
    e.experts !== undefined);

export function resolveManualOption(
  ctx: PackerContext,
  bTicker: string,
  optionId: string,
  base: ChainPlannedBase,
  factors: Readonly<Record<string, number>>,
): ChainRecipeOption | undefined {
  for (const g of base.production) {
    const hit =
      g.building.Ticker === bTicker
        ? g.lines.find(l => l.option.id === optionId)?.option
        : undefined;
    if (hit) {
      return hit.isExtraction && hasPos(factors[hit.outputTicker])
        ? withExtractionFactor(hit, factors[hit.outputTicker])
        : hit;
    }
  }
  const b = ctx.buildingByTicker.get(bTicker);
  if (!b) {
    return undefined;
  }
  const ref = parseRecipeRef(optionId);
  if (!ref || ref.buildingTicker !== bTicker) {
    return undefined;
  }
  if (ref.kind === 'extraction') {
    const res = ref.resourceTicker;
    const rt = BUILDING_TO_EXT_TYPE[bTicker];
    return res && rt
      ? createExtractionRecipeOption(
          b,
          res,
          rt,
          factors[res] ?? base.plannedResourceFactors[res] ?? ctx.config.extractionFactor,
          optionId,
        )
      : undefined;
  }
  if (!Number.isInteger(ref.recipeIdx) || ref.recipeIdx < 0 || ref.recipeIdx >= b.Recipes.length) {
    return undefined;
  }
  const opts = buildProductionRecipeOptions(
    b,
    b.Recipes[ref.recipeIdx],
    ref.recipeIdx,
    ctx.economics,
  );
  return opts.find(x => x.outputTicker === ref.outputTicker) ?? opts[0];
}

export function isBaseVerticalLineProduction(
  production: readonly ChainBaseProductionGroup[],
): boolean {
  const produced = new Set<string>();
  const lines: { out: string; inputs: readonly { CommodityTicker: string; Amount: number }[] }[] =
    [];
  for (const g of production) {
    if (g.count > 0) {
      for (const l of g.lines) {
        if (l.dailyBatches > EPS) {
          lines.push({ out: l.option.outputTicker, inputs: l.option.recipe.Inputs });
          for (const o of l.option.recipe.Outputs) {
            if (o.CommodityTicker && o.Amount > 0) {
              produced.add(o.CommodityTicker);
            }
          }
        }
      }
    }
  }
  return (
    lines.length >= 2 &&
    lines.some(l =>
      l.inputs.some(
        i =>
          i.CommodityTicker &&
          i.Amount > 0 &&
          i.CommodityTicker !== l.out &&
          produced.has(i.CommodityTicker),
      ),
    )
  );
}

function sameHousingLayout(
  a: readonly { ticker: string; count: number }[],
  b: readonly { ticker: string; count: number }[],
): boolean {
  const mapA = new Map<string, number>();
  for (const h of a) {
    mapA.set(h.ticker, (mapA.get(h.ticker) ?? 0) + h.count);
  }
  const mapB = new Map<string, number>();
  for (const h of b) {
    mapB.set(h.ticker, (mapB.get(h.ticker) ?? 0) + h.count);
  }
  if (mapA.size !== mapB.size) {
    return false;
  }
  for (const [ticker, count] of mapA) {
    if (mapB.get(ticker) !== count) {
      return false;
    }
  }
  return true;
}

/**
 * 改造模式下，优先保留现有基地已建好的住房与 STO：
 * - 若现有住房已能满足目标人口需求且不超当前基地面积，则直接保留现有住房（零拆建）；
 * - 若现有住房略有缺口，但可在不拆现有住房的前提下增量补建且不超面积，则保留现有住房并仅补建缺口；
 * - 若现有 STO 数量高于最低库存周期需求且面积放得下，保留现有 STO 不做无谓拆除。
 */
export function adaptBaseToExistingRetrofitSite(
  ctx: PackerContext,
  base: ChainPlannedBase,
  existing: ChainExistingSite,
): ChainPlannedBase {
  const manualEdit = ctx.config.baseEdits?.[base.key];
  const hasManualHousing = manualEdit?.housingCounts !== undefined;
  const hasManualSto =
    ctx.config.stoOverrides[base.key] !== undefined || manualEdit?.stoCount !== undefined;
  if (hasManualHousing && hasManualSto) {
    return base;
  }

  const oldHabArea = base.housing.reduce((sum, h) => sum + h.area, 0);
  const prodArea = base.production.reduce(
    (sum, g) => sum + Math.max(0, g.building.AreaCost * g.count),
    0,
  );
  const fixedArea = ctx.coreArea + prodArea;
  const siteArea = existing.area > 0 ? existing.area : MAX_BASE_AREA;
  const areaLimit = ctx.config.allowExpandExisting ? Math.max(MAX_BASE_AREA, siteArea) : siteArea;

  let chosenHab: HousingSolution | undefined;
  if (!hasManualHousing) {
    const existingHabEntries = existing.buildings
      .filter(b => b.count > 0 && ctx.housingOptionByTicker.has(b.ticker))
      .map(b => [b.ticker, b.count] as const);
    if (existingHabEntries.length > 0) {
      const existingHab = buildHousingSol(ctx, existingHabEntries);
      const deficit = createEmptyWorkforce();
      let hasDeficit = false;
      for (const tier of wfTiers) {
        const miss = Math.max(
          0,
          Math.ceil(base.requiredWorkforce[tier] - existingHab.providedWorkforce[tier]),
        );
        deficit[tier] = miss;
        if (miss > 0) {
          hasDeficit = true;
        }
      }
      if (!hasDeficit) {
        if (fixedArea + existingHab.totalArea + base.stoArea <= areaLimit + 1e-6) {
          chosenHab = existingHab;
        }
      } else {
        const extra = solveMinAreaHousing(ctx, deficit, areaLimit);
        if (
          extra !== null &&
          fixedArea + existingHab.totalArea + extra.totalArea + base.stoArea <= areaLimit + 1e-6
        ) {
          const mergedCounts = new Map<string, number>();
          for (const h of existingHab.housing) {
            mergedCounts.set(h.ticker, (mergedCounts.get(h.ticker) ?? 0) + h.count);
          }
          for (const h of extra.housing) {
            mergedCounts.set(h.ticker, (mergedCounts.get(h.ticker) ?? 0) + h.count);
          }
          chosenHab = buildHousingSol(ctx, mergedCounts.entries());
        }
      }
    }
  }

  const finalHabArea = chosenHab ? chosenHab.totalArea : oldHabArea;
  let finalStoCount = base.stoCount;
  if (!hasManualSto && ctx.stoArea > 0) {
    const existingSto = existing.buildings.find(b => b.ticker === 'STO')?.count ?? 0;
    if (existingSto > base.stoCount) {
      const freeArea = Math.max(0, areaLimit - (fixedArea + finalHabArea));
      const maxKeepSto = Math.floor((freeArea + 1e-6) / ctx.stoArea);
      finalStoCount = Math.max(base.stoCount, Math.min(existingSto, maxKeepSto));
    }
  }

  const habChanged = chosenHab !== undefined && !sameHousingLayout(chosenHab.housing, base.housing);
  const stoChanged = finalStoCount !== base.stoCount;
  if (!habChanged && !stoChanged) {
    return base;
  }

  const oldHabBuildCost = buildHousingSol(
    ctx,
    base.housing.map(h => [h.ticker, h.count] as const),
  ).buildCost;
  const newHabBuildCost = chosenHab ? chosenHab.buildCost : oldHabBuildCost;
  const newStoArea = finalStoCount * ctx.stoArea;
  const newArea = fixedArea + finalHabArea + newStoArea;
  const newBuildCost = Math.max(
    0,
    base.buildCost -
      oldHabBuildCost -
      base.stoCount * ctx.stoBuildCost +
      newHabBuildCost +
      finalStoCount * ctx.stoBuildCost,
  );
  const newStorage = stoChanged ? calcStorage(ctx, base.netFlows, finalStoCount) : base.storage;

  return {
    ...base,
    housing: chosenHab ? chosenHab.housing : base.housing,
    providedWorkforce: chosenHab ? chosenHab.providedWorkforce : base.providedWorkforce,
    stoCount: finalStoCount,
    stoArea: newStoArea,
    area: newArea,
    maxArea: areaLimit,
    buildCost: newBuildCost,
    paybackDays: calcPaybackDays(newBuildCost, base.dailyProfit),
    storage: newStorage,
  };
}

interface RebuildBaseGroupsParams {
  normGroups: readonly ChainManualProductionGroup[];
  integerRatios: boolean;
  experts: Record<string, number>;
  explicitCogc: string | undefined;
  habOverride?: HousingSolution;
  stoOverride?: number;
  manual: boolean;
}

/**
 * 纯函数重构：按指定产线组、专家、CoGC 重算整座基地。
 * 手动编辑 (`applyManualBaseEdit`) 与产线去重剥离 (`pruneCoveredProductionLines`)
 * 共用该核心，但后者绝不伪造 `isManuallyEdited` 或 `editWarnings`。
 */
function rebuildBaseFromProductionGroups(
  ctx: PackerContext,
  base: ChainPlannedBase,
  params: RebuildBaseGroupsParams,
): ChainPlannedBase {
  const { normGroups, integerRatios, experts, explicitCogc, habOverride, stoOverride, manual } =
    params;

  const reqExts: string[] = [];
  const reqTypes: Record<string, ExtractableResourceType> = {};
  const editedInds = new Set<string>();
  const editedBlds: FioBuilding[] = [];
  let reqFarm = false;
  for (const mg of normGroups) {
    if (safeInt(mg.count) <= 0) {
      continue;
    }
    const b = ctx.buildingByTicker.get(mg.buildingTicker);
    if (b) {
      editedBlds.push(b);
    }
    if (b?.Expertise && b.Expertise !== 'GENERAL') {
      editedInds.add(b.Expertise);
    }
    reqFarm = reqFarm || isFarmBuilding(mg.buildingTicker);
    for (const ml of mg.lines) {
      if (ml.ratio > 0) {
        const ref = parseRecipeRef(ml.optionId);
        if (ref?.kind === 'extraction' && ref.buildingTicker === mg.buildingTicker) {
          const res = ref.resourceTicker;
          if (res && !reqExts.includes(res)) {
            reqExts.push(res);
          }
          if (res && BUILDING_TO_EXT_TYPE[mg.buildingTicker]) {
            reqTypes[res] = BUILDING_TO_EXT_TYPE[mg.buildingTicker];
          }
        }
      }
    }
  }

  let cogcIndustry =
    explicitCogc !== undefined
      ? explicitCogc
      : base.cogcIndustry === 'GENERAL'
        ? ''
        : base.cogcIndustry;
  const factors: Record<string, number> = { ...base.plannedResourceFactors };
  let fert = base.plannedFertility ?? ctx.config.agricultureFertility;
  const isDual = editedInds.size > 1;
  const retrofitMode = ctx.config.planMode === 'retrofit';
  let resolvedSite: ChainBaseSiteSpec | undefined;
  if (
    ctx.planetConstraints &&
    (reqExts.length > 0 ||
      reqFarm ||
      isDual ||
      retrofitMode ||
      Boolean(ctx.config.corporateHqPlanetId))
  ) {
    const resS = (
      exts: string[],
      types: Record<string, ExtractableResourceType> | undefined,
      farm: boolean,
      cogc: string,
    ) =>
      ctx.planetConstraints!.resolveSite({
        extractsResources: exts,
        resourceTypes: types && Object.keys(types).length > 0 ? types : undefined,
        hasFarming: farm,
        cogcIndustry: cogc,
        baseKey: base.key,
      });
    const site = resS(reqExts, reqTypes, reqFarm, cogcIndustry);
    resolvedSite = site;
    if (site) {
      if (explicitCogc !== '') {
        cogcIndustry = resolvePlanetBaseCogc(
          cogcIndustry,
          site,
          editedInds,
          collectBuildingWorkforceCogcs(editedBlds),
          isDual,
          retrofitMode,
        );
      }
      for (const [r, f] of Object.entries(site.resourceFactors)) {
        if (f > 0) {
          factors[r] = f;
        }
      }
      if (reqFarm && site.fertility !== undefined) {
        fert = site.fertility;
      }
    } else {
      for (const r of reqExts) {
        const f =
          factors[r] === undefined
            ? resS([r], reqTypes[r] ? { [r]: reqTypes[r] } : undefined, false, cogcIndustry)
                ?.resourceFactors[r]
            : undefined;
        if (hasPos(f)) {
          factors[r] = f;
        }
      }
      if (reqFarm && fert === undefined) {
        fert = resS([], undefined, true, 'AGRICULTURE')?.fertility;
      }
    }
  }

  const origIntraIn = new Map<string, number>();
  for (const g of base.production) {
    for (const l of g.lines) {
      if (l.dailyBatches > EPS) {
        for (const inp of l.option.recipe.Inputs) {
          if (inp.CommodityTicker && inp.Amount > 0) {
            addMap(origIntraIn, inp.CommodityTicker, inp.Amount * l.dailyBatches);
          }
        }
      }
    }
  }
  const origIntraRem = new Map(origIntraIn);
  const origReq = new Map<string, number>();
  for (const g of base.production) {
    for (const l of g.lines) {
      const remIntra = origIntraRem.get(l.option.outputTicker) ?? 0;
      const usedIntra = Math.min(remIntra, Math.max(0, l.requiredDailyOutput));
      if (usedIntra > 0) {
        origIntraRem.set(l.option.outputTicker, remIntra - usedIntra);
      }
      addMap(origReq, l.option.id, Math.max(0, l.requiredDailyOutput - usedIntra));
    }
  }

  const byT = new Map<
    string,
    {
      building: FioBuilding;
      count: number;
      entries: { option: ChainRecipeOption; weight: number; req: number }[];
    }
  >();
  for (const mg of normGroups) {
    const building = ctx.buildingByTicker.get(mg.buildingTicker);
    if (!building) {
      continue;
    }
    const gs = getOr(byT, mg.buildingTicker, () => ({ building, count: 0, entries: [] }));
    gs.count += safeInt(mg.count);
    for (const ml of mg.lines) {
      const option = resolveManualOption(ctx, mg.buildingTicker, ml.optionId, base, factors);
      if (!option) {
        continue;
      }
      const w = integerRatios ? safeInt(ml.ratio) : Math.max(0, ml.ratio);
      const ex = gs.entries.find(e => e.option.id === option.id);
      if (ex) {
        ex.weight += w;
      } else {
        gs.entries.push({ option, weight: w, req: origReq.get(option.id) ?? 0 });
      }
    }
  }

  const hasCorpHq = resolvedSite
    ? resolveSiteCorporateHq(ctx.config, resolvedSite)
    : (base.hasCorporateHq ?? resolveSiteCorporateHq(ctx.config));
  const built: BuiltGroupInput[] = [...byT.values()].map(({ building, count, entries }) => {
    const eff = getBuildingEfficiency(
      ctx,
      building,
      cogcIndustry,
      experts,
      fert,
      undefined,
      hasCorpHq,
    );
    const totalTime =
      eff > EPS
        ? entries.reduce(
            (s, e) => s + (e.weight > 0 ? (e.option.recipe.DurationMs * e.weight) / eff : 0),
            0,
          )
        : 0;
    const runs = count > 0 && totalTime > EPS ? (DAY_MS * count) / totalTime : 0;
    return {
      building,
      count,
      efficiency: eff,
      fertilityFactor: calcFertilityFactor(building.Ticker, fert),
      lines: entries.map(e => {
        const batches = e.weight * runs;
        return {
          option: e.option,
          batches,
          req: e.req,
          share:
            count > 0 && eff > EPS
              ? (batches * e.option.recipe.DurationMs) / (DAY_MS * eff) / count
              : 0,
        };
      }),
    };
  });

  const maxArea = resolvePackingMaxArea(base.maxArea, resolvedSite);
  const rebuilt = buildPlannedBase(ctx, { ...base, cogcIndustry }, built, {
    experts,
    isHybridMining: false,
    targets: getConfigTargetTickers(ctx.config),
    habOverride,
    stoOverride,
    autoSto: true,
    factors,
    fert,
    hasCorporateHq: hasCorpHq,
    maxArea,
    manual,
    rebuiltFromGroups: true,
  });
  return {
    ...rebuilt,
    isVerticalLine: isBaseVerticalLineProduction(rebuilt.production),
  };
}

export function applyManualBaseEdit(
  ctx: PackerContext,
  base: ChainPlannedBase,
  edit: ChainBaseManualEdit,
): ChainPlannedBase {
  const experts = Object.fromEntries(
    Object.entries(edit.experts ?? base.experts)
      .map(([k, v]) => [k, Math.min(INDUSTRY_EXPERT_LIMIT, safeInt(v))] as const)
      .filter(([, s]) => s > 0),
  );
  const normGroups =
    edit.productionGroups ??
    base.production.map(g => {
      const hasOv =
        edit.recipeRatios !== undefined &&
        g.lines.some(l => edit.recipeRatios![l.option.id] !== undefined);
      const defR =
        g.lines.length <= 1 ? [1] : computeGroupRecipeRatios(g.lines, ctx.config.queueSlots);
      const anyAct = g.lines.some(l => l.dailyBatches > EPS);
      return {
        buildingTicker: g.building.Ticker,
        count:
          edit.buildingCounts?.[g.building.Ticker] !== undefined
            ? safeInt(edit.buildingCounts[g.building.Ticker])
            : g.count,
        lines: g.lines.map((l, i) => ({
          optionId: l.option.id,
          ratio: hasOv
            ? safeInt(edit.recipeRatios![l.option.id] ?? defR[i] ?? 1)
            : g.lines.length <= 1
              ? 1
              : anyAct
                ? l.dailyBatches > EPS
                  ? (defR[i] ?? 1)
                  : 0
                : (defR[i] ?? 1),
        })),
      };
    });
  const explicitCogc =
    edit.cogcIndustry !== undefined
      ? edit.cogcIndustry === 'GENERAL'
        ? ''
        : edit.cogcIndustry
      : undefined;

  return rebuildBaseFromProductionGroups(ctx, base, {
    normGroups,
    integerRatios: edit.productionGroups !== undefined,
    experts,
    explicitCogc,
    habOverride:
      edit.housingCounts !== undefined
        ? buildHousingSol(ctx, Object.entries(edit.housingCounts))
        : undefined,
    stoOverride: edit.stoCount ?? ctx.config.stoOverrides[base.key],
    manual: true,
  });
}

/**
 * 从非手动编辑的基地中剥离已被独立终端基地覆盖的产线，重建剩余上游产线，
 * 绝不伪造 `isManuallyEdited` 或 `editWarnings`。若所有产线均被剥离则返回 `undefined`。
 */
export function pruneCoveredProductionLines(
  ctx: PackerContext,
  base: ChainPlannedBase,
  coveredTickers: ReadonlySet<string>,
): ChainPlannedBase | undefined {
  if (
    coveredTickers.size === 0 ||
    base.isManuallyEdited ||
    !base.producedTickers.some(t => coveredTickers.has(t))
  ) {
    return base;
  }
  const groups: ChainManualProductionGroup[] = [];
  for (const g of base.production) {
    if (g.count <= 0) {
      continue;
    }
    const ratios = computeGroupRecipeRatios(g.lines, ctx.config.queueSlots);
    const kept = g.lines
      .map((l, i) => ({ l, r: Math.max(1, ratios[i] ?? 1) }))
      .filter(
        ({ l }) =>
          !(
            coveredTickers.has(l.option.outputTicker) &&
            l.option.recipe.Outputs.every(
              o => !o.CommodityTicker || coveredTickers.has(o.CommodityTicker),
            )
          ),
      );
    if (kept.length === 0) {
      continue;
    }
    groups.push({
      buildingTicker: g.building.Ticker,
      count: g.count,
      lines: kept.map(({ l, r }) => ({ optionId: l.option.id, ratio: r })),
    });
  }
  if (groups.length === 0) {
    return undefined;
  }
  const keptBlds = groups
    .map(g => ctx.buildingByTicker.get(g.buildingTicker))
    .filter((x): x is FioBuilding => x !== undefined);
  const keptInds = new Set(
    keptBlds.map(x => x.Expertise).filter((x): x is string => Boolean(x) && x !== 'GENERAL'),
  );
  const keptWfCogcs = new Set(collectBuildingWorkforceCogcs(keptBlds));
  const experts = Object.fromEntries(
    Object.entries(base.experts)
      .filter(([ind]) => keptInds.has(ind))
      .map(([k, v]) => [k, Math.min(INDUSTRY_EXPERT_LIMIT, safeInt(v))] as const)
      .filter(([, s]) => s > 0),
  );
  const keptCogc =
    base.cogcIndustry && !keptInds.has(base.cogcIndustry) && !keptWfCogcs.has(base.cogcIndustry)
      ? ([...keptInds][0] ?? '')
      : base.cogcIndustry;
  const upstream = rebuildBaseFromProductionGroups(ctx, base, {
    normGroups: groups,
    integerRatios: true,
    experts,
    explicitCogc: keptCogc === 'GENERAL' ? '' : keptCogc,
    stoOverride: ctx.config.stoOverrides[base.key],
    manual: false,
  });
  return upstream.producedTickers.length > 0 ? upstream : undefined;
}

export function stripCoveredTerminalTargets(
  ctx: PackerContext,
  bases: readonly ChainPlannedBase[],
  coveredTickers: ReadonlySet<string>,
): ChainPlannedBase[] {
  if (coveredTickers.size === 0) {
    return [...bases];
  }
  const out: ChainPlannedBase[] = [];
  for (const base of bases) {
    const pruned = pruneCoveredProductionLines(ctx, base, coveredTickers);
    if (pruned) {
      out.push(pruned);
    }
  }
  return out;
}
