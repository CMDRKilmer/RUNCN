import {
  BUILDING_DEGRADATION_DAYS,
  calcFertilityFactor,
  getPlanWorkforceCounts,
  planEfficiencyBreakdown,
  planWorkforceConsumption,
  type PlanCompanyHq,
} from '@src/features/XIT/PLAN/plan-production';
import { envMaterials, type PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import { HABITATION_FALLBACK, wfTiers, type WfTier } from '@src/features/XIT/PLAN/plan-housing';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import {
  BASE_EXPERT_LIMIT,
  INDUSTRY_EXPERT_LIMIT,
} from '@src/features/XIT/IND/industry-efficiency';
import { computeBaseStorage, getStoArea } from './chain-storage';
import {
  CORE_MODULE_AREA_FALLBACK,
  MAX_BASE_AREA,
  MAX_FREE_STO_CYCLE_DAYS,
  STO_STORAGE_CAPACITY,
  type ChainBaseProductionGroup,
  type ChainBaseRecipeLine,
  type ChainConfig,
  type ChainEconomics,
  type ChainPlannedBase,
  type ChainRecipeBenchmark,
  type ChainRecipeOption,
} from './chain-types';

const DAY_MS = 86_400_000;
const EPS = 1e-8;
const MAX_AUTO_STO = 8;

export interface HousingOption {
  ticker: string;
  area: number;
  caps: Record<WfTier, number>;
}

export interface PackingTask {
  option: ChainRecipeOption;
  minDailyOutput: number;
  isTarget: boolean;
}

interface CachedHousingSolution {
  housing: { ticker: string; count: number; area: number }[];
  totalArea: number;
  providedWorkforce: Record<WfTier, number>;
  buildCost: number;
}

interface CachedBuildCost {
  cost: number;
  unpriced: string[];
}

interface CachedBatchMargin {
  revenue: number;
  materialCost: number;
  margin: number;
  unpriced: string[];
}

interface CachedWorkforceCost {
  cost: number;
  consumption: Record<string, number>;
}

export interface PackerContext {
  catalog: readonly FioBuilding[];
  buildingByTicker: ReadonlyMap<string, FioBuilding>;
  housingOptions: readonly HousingOption[];
  coreArea: number;
  coreBuildCost: number;
  stoArea: number;
  stoBuildCost: number;
  workforceNeeds: readonly WorkforceNeed[];
  economics: ChainEconomics;
  config: ChainConfig;
  buildCostCache: Map<string, CachedBuildCost>;
  recipeMarginCache: Map<string, CachedBatchMargin>;
  housingCache: Map<string, CachedHousingSolution | null>;
  workforceCostCache: Map<string, CachedWorkforceCost>;
  singleProbeCache: Map<string, ChainPlannedBase | null>;
}

const SINGLE_HAB_BY_TIER: readonly string[] = ['HB1', 'HB2', 'HB3', 'HB4', 'HB5'];
const DUAL_HAB_BY_PAIR: readonly string[] = ['HBB', 'HBC', 'HBM', 'HBL'];

export const STANDARD_ROCKY_ENV: PlanetEnv = {
  surface: true,
  gravity: 1.0,
  pressure: 1.0,
  temperature: 20,
};

export function calcBuildingBuildCost(
  building: FioBuilding,
  economics: ChainEconomics,
  env: PlanetEnv = STANDARD_ROCKY_ENV,
): CachedBuildCost {
  let cost = 0;
  const unpriced: string[] = [];
  for (const item of building.BuildingCosts) {
    if (!item.CommodityTicker || item.Amount <= 0) {
      continue;
    }
    const price = economics.getBuyPrice(item.CommodityTicker);
    if (price === undefined) {
      unpriced.push(item.CommodityTicker);
    } else {
      cost += price * item.Amount;
    }
  }
  // 计入标准岩质星地表基础建材（MCG = 4 × AreaCost），与 XIT BPLAN 口径对齐
  const envMats = envMaterials(building.AreaCost, env);
  for (const [ticker, amount] of Object.entries(envMats)) {
    const price = economics.getBuyPrice(ticker);
    if (price !== undefined) {
      cost += price * amount;
    }
  }
  return { cost, unpriced };
}

export function calcRecipeBatchMargin(
  option: ChainRecipeOption,
  economics: ChainEconomics,
): CachedBatchMargin {
  let revenue = 0;
  let materialCost = 0;
  const unpriced: string[] = [];

  for (const out of option.recipe.Outputs) {
    if (!out.CommodityTicker || out.Amount <= 0) {
      continue;
    }
    const price = economics.getSellPrice(out.CommodityTicker);
    if (price === undefined) {
      unpriced.push(out.CommodityTicker);
    } else {
      revenue += price * out.Amount;
    }
  }
  for (const inp of option.recipe.Inputs) {
    if (!inp.CommodityTicker || inp.Amount <= 0) {
      continue;
    }
    const price = economics.getBuyPrice(inp.CommodityTicker);
    if (price === undefined) {
      unpriced.push(inp.CommodityTicker);
    } else {
      materialCost += price * inp.Amount;
    }
  }
  return { revenue, materialCost, margin: revenue - materialCost, unpriced };
}

function getCachedBuildCost(ctx: PackerContext, building: FioBuilding): CachedBuildCost {
  let cached = ctx.buildCostCache.get(building.Ticker);
  if (cached === undefined) {
    cached = calcBuildingBuildCost(building, ctx.economics);
    ctx.buildCostCache.set(building.Ticker, cached);
  }
  return cached;
}

function getCachedRecipeMargin(ctx: PackerContext, option: ChainRecipeOption): CachedBatchMargin {
  let cached = ctx.recipeMarginCache.get(option.id);
  if (cached === undefined) {
    cached = calcRecipeBatchMargin(option, ctx.economics);
    ctx.recipeMarginCache.set(option.id, cached);
  }
  return cached;
}

function getCachedWorkforceCost(
  ctx: PackerContext,
  billedWorkforce: Record<string, number>,
): CachedWorkforceCost {
  const key = `${billedWorkforce.PIONEER ?? 0},${billedWorkforce.SETTLER ?? 0},${billedWorkforce.TECHNICIAN ?? 0},${billedWorkforce.ENGINEER ?? 0},${billedWorkforce.SCIENTIST ?? 0}`;
  let cached = ctx.workforceCostCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const consumption = planWorkforceConsumption([...ctx.workforceNeeds], billedWorkforce);
  let cost = 0;
  for (const [ticker, amount] of Object.entries(consumption)) {
    if (amount > 0) {
      cost += (ctx.economics.getBuyPrice(ticker) ?? 0) * amount;
    }
  }
  cached = { cost, consumption };
  ctx.workforceCostCache.set(key, cached);
  return cached;
}

/**
 * 极速精确最小面积住房求解（链式 DP + 缓存）：
 * 5 阶人口中，双阶住房（HBB/HBC/HBM/HBL）仅连接相邻两阶，沿 0..4 阶做精确 DP，
 * 单次仅需 ~30 次整数运算（相比通用 DFS 快数千倍），杜绝 5 阶人口组合导致的页面卡死。
 */
function solveMinAreaHousing(
  ctx: PackerContext,
  req: Record<WfTier, number>,
): CachedHousingSolution | null {
  const d0 = Math.max(0, Math.ceil(req.Pioneers));
  const d1 = Math.max(0, Math.ceil(req.Settlers));
  const d2 = Math.max(0, Math.ceil(req.Technicians));
  const d3 = Math.max(0, Math.ceil(req.Engineers));
  const d4 = Math.max(0, Math.ceil(req.Scientists));
  if (d0 === 0 && d1 === 0 && d2 === 0 && d3 === 0 && d4 === 0) {
    return {
      housing: [],
      totalArea: 0,
      providedWorkforce: { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
      buildCost: 0,
    };
  }

  const cacheKey = `${d0},${d1},${d2},${d3},${d4}`;
  const cached = ctx.housingCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const optByTicker = new Map<string, HousingOption>();
  for (const opt of ctx.housingOptions) {
    optByTicker.set(opt.ticker, opt);
  }

  const deficits = [d0, d1, d2, d3, d4];
  const singles = SINGLE_HAB_BY_TIER.map((ticker, i) => {
    const opt = optByTicker.get(ticker);
    return opt !== undefined ? { ticker, area: opt.area, cap: opt.caps[wfTiers[i]] } : undefined;
  });
  const duals = DUAL_HAB_BY_PAIR.map((ticker, i) => {
    const opt = optByTicker.get(ticker);
    return opt !== undefined
      ? {
          ticker,
          area: opt.area,
          capA: opt.caps[wfTiers[i]],
          capB: opt.caps[wfTiers[i + 1]],
        }
      : undefined;
  });

  // 链式 DP：dp[t] 为 Map<上一级双阶住房覆盖后的本阶剩余人数, { area, pop, singles[], duals[] }>
  interface DpState {
    area: number;
    pop: number;
    singleCounts: number[];
    dualCounts: number[];
  }

  let states = new Map<number, DpState>([
    [d0, { area: 0, pop: 0, singleCounts: [], dualCounts: [] }],
  ]);

  for (let t = 0; t < 5; t++) {
    const single = singles[t];
    const dual = t < 4 ? duals[t] : undefined;
    const nextDeficitBase = t < 4 ? deficits[t + 1] : 0;
    const nextStates = new Map<number, DpState>();

    for (const [remT, state] of states) {
      if (state.area > MAX_BASE_AREA) {
        continue;
      }
      const maxDual =
        dual !== undefined && dual.area > 0 && (remT > 0 || nextDeficitBase > 0)
          ? Math.min(
              Math.floor((MAX_BASE_AREA - state.area) / dual.area),
              Math.max(
                dual.capA > 0 ? Math.ceil(remT / dual.capA) : 0,
                dual.capB > 0 ? Math.ceil(nextDeficitBase / dual.capB) : 0,
              ),
            )
          : 0;

      for (let dc = 0; dc <= maxDual; dc++) {
        const afterDual = Math.max(0, remT - (dual !== undefined ? dc * dual.capA : 0));
        let sc = 0;
        let singleArea = 0;
        let singlePop = 0;
        if (afterDual > 0) {
          if (single === undefined || single.cap <= 0) {
            continue;
          }
          sc = Math.ceil(afterDual / single.cap);
          singleArea = sc * single.area;
          singlePop = sc * single.cap;
        }

        const dualArea = dual !== undefined ? dc * dual.area : 0;
        const dualPop = dual !== undefined ? dc * (dual.capA + dual.capB) : 0;
        const nextArea = state.area + dualArea + singleArea;
        if (nextArea > MAX_BASE_AREA) {
          continue;
        }
        const nextPop = state.pop + dualPop + singlePop;
        const nextRem =
          t < 4 ? Math.max(0, nextDeficitBase - (dual !== undefined ? dc * dual.capB : 0)) : 0;

        const prev = nextStates.get(nextRem);
        if (
          prev === undefined ||
          nextArea < prev.area ||
          (nextArea === prev.area && nextPop < prev.pop)
        ) {
          nextStates.set(nextRem, {
            area: nextArea,
            pop: nextPop,
            singleCounts: [...state.singleCounts, sc],
            dualCounts: t < 4 ? [...state.dualCounts, dc] : state.dualCounts,
          });
        }
      }
    }

    states = nextStates;
    if (states.size === 0) {
      ctx.housingCache.set(cacheKey, null);
      return null;
    }
  }

  const best = states.get(0);
  if (best === undefined) {
    ctx.housingCache.set(cacheKey, null);
    return null;
  }

  const housing: { ticker: string; count: number; area: number }[] = [];
  const providedWorkforce: Record<WfTier, number> = {
    Pioneers: 0,
    Settlers: 0,
    Technicians: 0,
    Engineers: 0,
    Scientists: 0,
  };
  let buildCost = 0;

  const pushHab = (ticker: string, count: number) => {
    if (count <= 0) {
      return;
    }
    const opt = optByTicker.get(ticker);
    if (opt === undefined) {
      return;
    }
    housing.push({ ticker, count, area: opt.area * count });
    for (const tier of wfTiers) {
      providedWorkforce[tier] += (opt.caps[tier] ?? 0) * count;
    }
    const fb = ctx.buildingByTicker.get(ticker);
    if (fb !== undefined) {
      buildCost += getCachedBuildCost(ctx, fb).cost * count;
    }
  };

  for (let t = 0; t < 5; t++) {
    pushHab(SINGLE_HAB_BY_TIER[t], best.singleCounts[t] ?? 0);
  }
  for (let t = 0; t < 4; t++) {
    pushHab(DUAL_HAB_BY_PAIR[t], best.dualCounts[t] ?? 0);
  }

  const solution: CachedHousingSolution = {
    housing,
    totalArea: best.area,
    providedWorkforce,
    buildCost,
  };
  ctx.housingCache.set(cacheKey, solution);
  return solution;
}

export function createPackerContext(
  catalog: readonly FioBuilding[],
  workforceNeeds: readonly WorkforceNeed[],
  economics: ChainEconomics,
  config: ChainConfig,
): PackerContext {
  const buildingByTicker = new Map<string, FioBuilding>();
  for (const b of catalog) {
    buildingByTicker.set(b.Ticker, b);
  }
  const housingOptions: HousingOption[] = [];
  for (const b of catalog) {
    const fallback = HABITATION_FALLBACK[b.Ticker];
    if (fallback === undefined) {
      continue;
    }
    const caps = Object.fromEntries(wfTiers.map(t => [t, fallback[t] ?? 0])) as Record<
      WfTier,
      number
    >;
    housingOptions.push({
      ticker: b.Ticker,
      area: b.AreaCost,
      caps,
    });
  }
  const coreBuilding = buildingByTicker.get('CM');
  const stoBuilding = buildingByTicker.get('STO');
  const coreArea = coreBuilding?.AreaCost ?? CORE_MODULE_AREA_FALLBACK;
  const stoArea = getStoArea(catalog);
  const coreBuildCost =
    coreBuilding !== undefined ? calcBuildingBuildCost(coreBuilding, economics).cost : 0;
  const stoBuildCost =
    stoBuilding !== undefined ? calcBuildingBuildCost(stoBuilding, economics).cost : 0;

  return {
    catalog,
    buildingByTicker,
    housingOptions,
    coreArea,
    coreBuildCost,
    stoArea,
    stoBuildCost,
    workforceNeeds,
    economics,
    config,
    buildCostCache: new Map(),
    recipeMarginCache: new Map(),
    housingCache: new Map(),
    workforceCostCache: new Map(),
    singleProbeCache: new Map(),
  };
}

/**
 * 计算单建筑综合效率：直接复用 XIT BPLAN 的 planEfficiencyBreakdown，
 * 完整对齐 CoGC、专家、农业肥力、公司总部阵营加成与集团总部加成。
 */
export function calcChainEfficiency(
  expertise: string,
  cogcIndustry: string,
  experts: Readonly<Record<string, number>>,
  buildingTicker?: string,
  agricultureFertility?: number,
  companyHq?: PlanCompanyHq,
  corporateHq?: boolean,
): number {
  return planEfficiencyBreakdown(
    expertise === 'GENERAL' ? null : expertise,
    experts as Record<string, number>,
    cogcIndustry,
    {
      buildingTicker,
      fertility: agricultureFertility,
      companyHq,
      addedPermits: 1,
      corporateHq,
    },
  ).total;
}

interface BuildingSpec {
  building: FioBuilding;
  count: number;
  tasks: PackingTask[];
}

/**
 * 给定整数建筑数量、CoGC、专家与 STO 数量，精确求解一座 1 许可基地的住房、产量、利润与仓储周期。
 * 若超出 500 面积返回 undefined。
 */
export function evaluateBaseLayout(
  ctx: PackerContext,
  specs: readonly BuildingSpec[],
  meta: {
    key: string;
    index: number;
    label: string;
    industry: string;
    isHybridMining: boolean;
    cogcIndustry: string;
    experts: Record<string, number>;
  },
  stoCount: number,
  expandMode: 'profit' | 'output',
): ChainPlannedBase | undefined {
  const activeSpecs = specs.filter(x => x.count > 0);
  if (activeSpecs.length === 0) {
    return undefined;
  }

  let productionArea = 0;
  const requiredWorkforce: Record<WfTier, number> = {
    Pioneers: 0,
    Settlers: 0,
    Technicians: 0,
    Engineers: 0,
    Scientists: 0,
  };
  for (const spec of activeSpecs) {
    productionArea += spec.building.AreaCost * spec.count;
    for (const tier of wfTiers) {
      requiredWorkforce[tier] += spec.building[tier] * spec.count;
    }
  }

  const safeSto = Math.max(0, Math.floor(stoCount));
  const stoArea = safeSto * ctx.stoArea;
  const remainingForHousing = MAX_BASE_AREA - ctx.coreArea - productionArea - stoArea;
  if (remainingForHousing < 0) {
    return undefined;
  }

  const housingSol = solveMinAreaHousing(ctx, requiredWorkforce);
  if (housingSol === null || housingSol.totalArea > remainingForHousing) {
    return undefined;
  }

  const totalArea = ctx.coreArea + productionArea + stoArea + housingSol.totalArea;
  if (totalArea > MAX_BASE_AREA) {
    return undefined;
  }

  const production: ChainBaseProductionGroup[] = [];
  const netFlows = new Map<string, number>();
  const addFlow = (ticker: string, amount: number) => {
    if (!ticker || Math.abs(amount) < EPS) {
      return;
    }
    netFlows.set(ticker, (netFlows.get(ticker) ?? 0) + amount);
  };

  let revenue = 0;
  let materialCost = 0;
  let dailyRepairs = 0;
  let buildCost = ctx.coreBuildCost + ctx.stoBuildCost * safeSto + housingSol.buildCost;
  const extractsSet = new Set<string>();
  const producedSet = new Set<string>();
  const industriesSet = new Set<string>();
  let hasFarming = false;

  for (const spec of activeSpecs) {
    const expertise = spec.building.Expertise ?? 'GENERAL';
    industriesSet.add(expertise);
    if (spec.building.Ticker === 'FRM' || spec.building.Ticker === 'ORC') {
      hasFarming = true;
    }
    const fertilityFactor = calcFertilityFactor(
      spec.building.Ticker,
      ctx.config.agricultureFertility,
    );
    const efficiency = calcChainEfficiency(
      expertise,
      meta.cogcIndustry,
      meta.experts,
      spec.building.Ticker,
      ctx.config.agricultureFertility,
      ctx.config.companyHq,
      ctx.config.corporateHq,
    );
    const unitBuildCost = getCachedBuildCost(ctx, spec.building).cost;
    buildCost += unitBuildCost * spec.count;
    dailyRepairs += (unitBuildCost * spec.count) / BUILDING_DEGRADATION_DAYS;

    const taskMetrics = spec.tasks.map(task => {
      const batchesPerBuilding = (DAY_MS * efficiency) / task.option.recipe.DurationMs;
      const minBatches = task.minDailyOutput > 0 ? task.minDailyOutput / task.option.netOutput : 0;
      const minBuildings = batchesPerBuilding > 0 ? minBatches / batchesPerBuilding : Infinity;
      const batchEcon = getCachedRecipeMargin(ctx, task.option);
      const dailyMarginPerBuilding = batchEcon.margin * batchesPerBuilding;
      return {
        task,
        batchesPerBuilding,
        minBatches,
        minBuildings,
        batchEcon,
        dailyMarginPerBuilding,
      };
    });

    const totalMinBuildings = taskMetrics.reduce((s, x) => s + x.minBuildings, 0);
    if (totalMinBuildings > spec.count + 1e-6) {
      return undefined;
    }

    const spareBuildings = Math.max(0, spec.count - totalMinBuildings);
    let spareWinnerIdx = -1;
    if (spareBuildings > EPS) {
      if (expandMode === 'output') {
        const targetIdx = taskMetrics.findIndex(x => x.task.isTarget);
        if (targetIdx >= 0) {
          spareWinnerIdx = targetIdx;
        }
      }
      if (spareWinnerIdx < 0) {
        let bestMargin = 0;
        for (let i = 0; i < taskMetrics.length; i++) {
          if (taskMetrics[i].dailyMarginPerBuilding > bestMargin) {
            bestMargin = taskMetrics[i].dailyMarginPerBuilding;
            spareWinnerIdx = i;
          }
        }
      }
    }

    const lines: ChainBaseRecipeLine[] = [];
    for (let i = 0; i < taskMetrics.length; i++) {
      const m = taskMetrics[i];
      const extraBatches = i === spareWinnerIdx ? spareBuildings * m.batchesPerBuilding : 0;
      const dailyBatches = m.minBatches + extraBatches;
      if (dailyBatches <= EPS) {
        continue;
      }
      const dailyNetOutput = dailyBatches * m.task.option.netOutput;
      const buildingUsed = dailyBatches / m.batchesPerBuilding;

      if (m.task.option.isExtraction) {
        extractsSet.add(m.task.option.outputTicker);
      }
      producedSet.add(m.task.option.outputTicker);

      revenue += m.batchEcon.revenue * dailyBatches;
      materialCost += m.batchEcon.materialCost * dailyBatches;
      for (const out of m.task.option.recipe.Outputs) {
        if (out.CommodityTicker && out.Amount > 0) {
          addFlow(out.CommodityTicker, out.Amount * dailyBatches);
        }
      }
      for (const inp of m.task.option.recipe.Inputs) {
        if (inp.CommodityTicker && inp.Amount > 0) {
          addFlow(inp.CommodityTicker, -inp.Amount * dailyBatches);
        }
      }

      lines.push({
        option: m.task.option,
        dailyBatches,
        dailyNetOutput,
        requiredDailyOutput: m.task.minDailyOutput,
        orderShare: spec.count > 0 ? buildingUsed / spec.count : 0,
      });
    }

    production.push({
      building: spec.building,
      count: spec.count,
      efficiency,
      fertilityFactor,
      lines,
    });
  }

  const billedWorkforce = getPlanWorkforceCounts(requiredWorkforce, housingSol.providedWorkforce);
  const wf = getCachedWorkforceCost(ctx, billedWorkforce);
  for (const [ticker, amount] of Object.entries(wf.consumption)) {
    if (amount > 0) {
      addFlow(ticker, -amount);
    }
  }

  const dailyProfit = revenue - materialCost - wf.cost - dailyRepairs;
  const storage = computeBaseStorage(
    netFlows,
    safeSto,
    { weight: ctx.config.baseStorageWeight, volume: ctx.config.baseStorageVolume },
    ctx.economics.getMaterialMass,
    ctx.config.minStorageDays,
  );

  return {
    key: meta.key,
    index: meta.index,
    label: meta.label,
    industry: meta.industry,
    industries: [...industriesSet],
    isHybridMining: meta.isHybridMining,
    cogcIndustry: meta.cogcIndustry,
    experts: { ...meta.experts },
    area: totalArea,
    maxArea: MAX_BASE_AREA,
    production,
    housing: housingSol.housing,
    stoCount: safeSto,
    stoArea,
    requiredWorkforce,
    providedWorkforce: housingSol.providedWorkforce,
    billedWorkforce,
    revenue,
    materialCost,
    workforceCost: wf.cost,
    dailyRepairs,
    dailyProfit,
    buildCost,
    paybackDays: dailyProfit > 0 && buildCost > 0 ? buildCost / dailyProfit : undefined,
    netFlows,
    storage,
    extractsResources: [...extractsSet],
    hasFarming,
    producedTickers: [...producedSet],
  };
}

function computeMinBuildingCounts(
  tasks: readonly PackingTask[],
  cogcIndustry: string,
  experts: Readonly<Record<string, number>>,
  agricultureFertility?: number,
  companyHq?: PlanCompanyHq,
  corporateHq?: boolean,
): BuildingSpec[] {
  const byBuilding = new Map<
    string,
    { building: FioBuilding; tasks: PackingTask[]; load: number }
  >();
  for (const task of tasks) {
    const ticker = task.option.building.Ticker;
    const eff = calcChainEfficiency(
      task.option.expertise,
      cogcIndustry,
      experts,
      ticker,
      agricultureFertility,
      companyHq,
      corporateHq,
    );
    const batchesPerBuilding = (DAY_MS * eff) / task.option.recipe.DurationMs;
    const minBatches = task.minDailyOutput > 0 ? task.minDailyOutput / task.option.netOutput : 0;
    const load = batchesPerBuilding > 0 ? minBatches / batchesPerBuilding : 1;
    const group = byBuilding.get(ticker) ?? {
      building: task.option.building,
      tasks: [],
      load: 0,
    };
    group.tasks.push(task);
    group.load += load;
    byBuilding.set(ticker, group);
  }
  const specs: BuildingSpec[] = [];
  for (const group of byBuilding.values()) {
    specs.push({
      building: group.building,
      count: Math.max(1, Math.ceil(group.load - EPS)),
      tasks: group.tasks,
    });
  }
  return specs;
}

/**
 * 在固定 STO 数量下，先满足刚性需求，再尽可能填满 500 面积（追求最大利润或目标最大产量）。
 * 对单建筑基地采用二分直达满编，多建筑基地仅在触发住房跳变时才探测大步长，速度极快。
 */
function fillBaseWithFixedSto(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  meta: {
    key: string;
    index: number;
    label: string;
    industry: string;
    isHybridMining: boolean;
    cogcIndustry: string;
    experts: Record<string, number>;
  },
  stoCount: number,
  expandMode: 'profit' | 'output',
): ChainPlannedBase | undefined {
  const specs = computeMinBuildingCounts(
    tasks,
    meta.cogcIndustry,
    meta.experts,
    ctx.config.agricultureFertility,
    ctx.config.companyHq,
    ctx.config.corporateHq,
  );
  let current = evaluateBaseLayout(ctx, specs, meta, stoCount, expandMode);
  if (current === undefined) {
    return undefined;
  }

  // 快速路径：单类生产建筑基地直接二分求最大可容纳数量（4~5 次求值代替数十次迭代）
  if (specs.length === 1) {
    const spec = specs[0];
    const minC = spec.count;
    const maxPossible = Math.max(
      minC,
      Math.floor(
        (MAX_BASE_AREA - ctx.coreArea - stoCount * ctx.stoArea) /
          Math.max(1, spec.building.AreaCost),
      ),
    );
    let lo = minC;
    let hi = maxPossible;
    let maxFit = minC;
    let maxFitBase = current;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const probe = evaluateBaseLayout(ctx, [{ ...spec, count: mid }], meta, stoCount, expandMode);
      if (probe !== undefined) {
        maxFit = mid;
        maxFitBase = probe;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (expandMode === 'output') {
      return maxFitBase;
    }
    // 利润模式：在满编与向下 1~2 格间检查是否因最后一栋触发新住房而掉利润
    let best = current;
    if (maxFitBase.dailyProfit > best.dailyProfit + 1e-4) {
      best = maxFitBase;
    }
    for (let c = maxFit - 1; c >= Math.max(minC, maxFit - 2); c--) {
      const probe = evaluateBaseLayout(ctx, [{ ...spec, count: c }], meta, stoCount, expandMode);
      if (probe !== undefined && probe.dailyProfit > best.dailyProfit + 1e-4) {
        best = probe;
      }
    }
    return best;
  }

  // 多类建筑基地：贪心扩张 + 仅在触发住房台阶时跨步探测
  const counts = specs.map(s => s.count);
  const hasTarget = specs.some(s => s.tasks.some(t => t.isTarget));
  const targetSpecIdx = specs.findIndex(s => s.tasks.some(t => t.isTarget));

  const outputToSpecIdx = new Map<string, number>();
  for (let i = 0; i < specs.length; i++) {
    for (const t of specs[i].tasks) {
      outputToSpecIdx.set(t.option.outputTicker, i);
    }
  }

  for (let iter = 0; iter < 40; iter++) {
    let bestNext: ChainPlannedBase | undefined;
    let bestCounts: number[] | undefined;
    let bestScore = -Infinity;
    const remaining = MAX_BASE_AREA - current.area;

    const tryCandidate = (nextCounts: number[]): ChainPlannedBase | undefined => {
      const nextSpecs = specs.map((s, i) => ({ ...s, count: nextCounts[i] }));
      const next = evaluateBaseLayout(ctx, nextSpecs, meta, stoCount, expandMode);
      if (next === undefined) {
        return undefined;
      }

      const dProfit = next.dailyProfit - current!.dailyProfit;
      const dArea = Math.max(1, next.area - current!.area);

      if (expandMode === 'output' && hasTarget && targetSpecIdx >= 0) {
        const curTargetOut =
          current!.production
            .flatMap(p => p.lines)
            .find(l => l.option.outputTicker === ctx.config.targetTicker)?.dailyNetOutput ?? 0;
        const nextTargetOut =
          next.production
            .flatMap(p => p.lines)
            .find(l => l.option.outputTicker === ctx.config.targetTicker)?.dailyNetOutput ?? 0;
        const dOut = nextTargetOut - curTargetOut;
        if (dOut > EPS) {
          const score = 1e12 + (dOut / dArea) * 1e6 + dProfit;
          if (score > bestScore) {
            bestScore = score;
            bestNext = next;
            bestCounts = nextCounts;
          }
          return next;
        }
      }

      if (dProfit <= 1e-4) {
        return next;
      }
      const score = dProfit / dArea;
      if (score > bestScore) {
        bestScore = score;
        bestNext = next;
        bestCounts = nextCounts;
      }
      return next;
    };

    for (let i = 0; i < specs.length; i++) {
      const unitArea = specs[i].building.AreaCost;
      if (unitArea > remaining) {
        continue;
      }
      const step1 = [...counts];
      step1[i] += 1;
      const eval1 = tryCandidate(step1);

      // 若 +1 触发了新住房导致边际转负，探测 +2 跨过住房台阶
      if (
        eval1 !== undefined &&
        eval1.dailyProfit <= current.dailyProfit + 1e-4 &&
        unitArea * 2 <= remaining
      ) {
        const step2 = [...counts];
        step2[i] += 2;
        tryCandidate(step2);
      }

      // 混合基地上下游配对扩张
      const supplierIndices = new Set<number>();
      for (const t of specs[i].tasks) {
        for (const inp of t.option.recipe.Inputs) {
          const sIdx = outputToSpecIdx.get(inp.CommodityTicker);
          if (sIdx !== undefined && sIdx !== i) {
            supplierIndices.add(sIdx);
          }
        }
      }
      for (const sIdx of supplierIndices) {
        if (unitArea + specs[sIdx].building.AreaCost <= remaining) {
          const pair = [...counts];
          pair[i] += 1;
          pair[sIdx] += 1;
          tryCandidate(pair);
        }
      }
    }

    if (bestNext === undefined || bestCounts === undefined) {
      break;
    }
    current = bestNext;
    for (let i = 0; i < counts.length; i++) {
      counts[i] = bestCounts[i];
    }
  }

  return current;
}

/**
 * 打包并填满单座 1 许可基地，自动配置满足目标库存周期的最少 STO 仓库（并可选利用边角空地零成本补 STO）。
 */
export function packAndFillSingleBase(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  meta: {
    key: string;
    index: number;
    label: string;
    industry: string;
    isHybridMining: boolean;
    cogcIndustry: string;
    experts: Record<string, number>;
  },
  expandMode: 'profit' | 'output',
): ChainPlannedBase | undefined {
  const manualSto = ctx.config.stoOverrides[meta.key];
  if (manualSto !== undefined && Number.isFinite(manualSto) && manualSto >= 0) {
    return fillBaseWithFixedSto(ctx, tasks, meta, Math.floor(manualSto), expandMode);
  }

  // 先跑 sto = 0；绝大多数基地自带 2500 t/m³ 即可达标，直接省掉后续试算
  const base0 = fillBaseWithFixedSto(ctx, tasks, meta, 0, expandMode);
  if (base0 === undefined) {
    return undefined;
  }

  let chosen: ChainPlannedBase | undefined = base0.storage.meetsTargetCycle ? base0 : undefined;
  const evaluated: ChainPlannedBase[] = [base0];

  if (chosen === undefined) {
    // 直接估算所需最少 STO 数以加速收敛，同时兼容加仓缩产后的联动变化
    const peakW = Math.max(base0.storage.importWeight, base0.storage.exportWeight);
    const peakV = Math.max(base0.storage.importVolume, base0.storage.exportVolume);
    const needW = Math.max(0, peakW * ctx.config.minStorageDays - ctx.config.baseStorageWeight);
    const needV = Math.max(0, peakV * ctx.config.minStorageDays - ctx.config.baseStorageVolume);
    const estSto = Math.max(
      1,
      Math.min(
        MAX_AUTO_STO,
        Math.ceil(
          Math.max(needW / STO_STORAGE_CAPACITY.weight, needV / STO_STORAGE_CAPACITY.volume),
        ),
      ),
    );

    // 因为加 STO 会略微减少生产建筑、降低日流量，实际需要值通常 <= estSto，从 max(1, estSto - 1) 起探测
    const probeStart = Math.max(1, estSto - 1);
    let stoFound = false;
    for (let sto = 1; sto <= MAX_AUTO_STO; sto++) {
      if (sto < probeStart && estSto >= 3) {
        continue;
      }
      const candidate = fillBaseWithFixedSto(ctx, tasks, meta, sto, expandMode);
      if (candidate === undefined) {
        break;
      }
      evaluated.push(candidate);
      if (candidate.storage.meetsTargetCycle) {
        // 如果直接跳过了更小的 sto，回看一格确认是否更少 STO 就能达标
        if (sto === probeStart && sto > 1) {
          const prev = fillBaseWithFixedSto(ctx, tasks, meta, sto - 1, expandMode);
          if (prev !== undefined && prev.storage.meetsTargetCycle) {
            chosen = prev;
            stoFound = true;
            break;
          }
        }
        chosen = candidate;
        stoFound = true;
        break;
      }
    }
    if (!stoFound && chosen === undefined) {
      chosen = evaluated.reduce((best, item) => {
        if (item.storage.cycleDays > best.storage.cycleDays + 0.1) {
          return item;
        }
        if (
          Math.abs(item.storage.cycleDays - best.storage.cycleDays) <= 0.1 &&
          item.dailyProfit > best.dailyProfit
        ) {
          return item;
        }
        return best;
      });
    }
  }

  // 边角空地零成本补 STO（不减少任何生产建筑与利润）
  if (
    chosen !== undefined &&
    ctx.config.fillLeftoverWithSto &&
    chosen.storage.cycleDays < MAX_FREE_STO_CYCLE_DAYS &&
    MAX_BASE_AREA - chosen.area >= ctx.stoArea
  ) {
    const prodSpecs: BuildingSpec[] = chosen.production.map(p => ({
      building: p.building,
      count: p.count,
      tasks: tasks.filter(t => t.option.building.Ticker === p.building.Ticker),
    }));
    let extraSto = chosen.stoCount;
    while (
      MAX_BASE_AREA - chosen.area >= ctx.stoArea &&
      chosen.storage.cycleDays < MAX_FREE_STO_CYCLE_DAYS &&
      extraSto < MAX_AUTO_STO + 4
    ) {
      const next = evaluateBaseLayout(ctx, prodSpecs, meta, extraSto + 1, expandMode);
      if (next === undefined || next.dailyProfit < chosen.dailyProfit - 1e-4) {
        break;
      }
      chosen = next;
      extraSto += 1;
    }
  }

  return chosen;
}

/**
 * 单基地满编基准评估：用于配方遍历与候选排序。
 */
export function benchmarkSingleRecipe(
  ctx: PackerContext,
  option: ChainRecipeOption,
): ChainRecipeBenchmark {
  const experts: Record<string, number> = {};
  if (option.expertise && ctx.config.defaultExperts > 0) {
    experts[option.expertise] = Math.min(INDUSTRY_EXPERT_LIMIT, ctx.config.defaultExperts);
  }
  const eff = calcChainEfficiency(
    option.expertise,
    option.expertise,
    experts,
    option.building.Ticker,
    ctx.config.agricultureFertility,
    ctx.config.companyHq,
    ctx.config.corporateHq,
  );
  const dailyOutputPerBuilding = ((DAY_MS * eff) / option.recipe.DurationMs) * option.netOutput;
  const batchEcon = getCachedRecipeMargin(ctx, option);
  const buildEcon = getCachedBuildCost(ctx, option.building);
  const unpriced = [...new Set([...batchEcon.unpriced, ...buildEcon.unpriced])];

  // 若配方的原料或产出缺价，禁止按 0 元原料白嫖出虚高利润
  if (batchEcon.unpriced.length > 0) {
    return {
      option,
      dailyOutputPerBuilding,
      fullBaseBuildings: 0,
      fullBaseDailyOutput: 0,
      fullBaseDailyProfit: -Infinity,
      fullBaseArea: 0,
      fullBaseStoCount: 0,
      profitPerArea: -Infinity,
      outputPerArea: 0,
      unpricedTickers: unpriced,
    };
  }

  const base = packAndFillSingleBase(
    ctx,
    [{ option, minDailyOutput: 0, isTarget: true }],
    {
      key: `bench:${option.id}`,
      index: 0,
      label: option.outputTicker,
      industry: option.expertise,
      isHybridMining: false,
      cogcIndustry: option.expertise,
      experts,
    },
    'output',
  );

  if (base === undefined) {
    return {
      option,
      dailyOutputPerBuilding,
      fullBaseBuildings: 0,
      fullBaseDailyOutput: 0,
      fullBaseDailyProfit: -Infinity,
      fullBaseArea: 0,
      fullBaseStoCount: 0,
      profitPerArea: -Infinity,
      outputPerArea: 0,
      unpricedTickers: unpriced,
    };
  }

  const line = base.production.flatMap(p => p.lines).find(l => l.option.id === option.id);
  const fullBaseBuildings = base.production[0]?.count ?? 0;
  const fullBaseDailyOutput = line?.dailyNetOutput ?? 0;
  const fullBaseDailyProfit = base.dailyProfit;
  return {
    option,
    dailyOutputPerBuilding,
    fullBaseBuildings,
    fullBaseDailyOutput,
    fullBaseDailyProfit,
    fullBaseArea: base.area,
    fullBaseStoCount: base.stoCount,
    profitPerArea: base.area > 0 ? fullBaseDailyProfit / base.area : 0,
    outputPerArea: base.area > 0 ? fullBaseDailyOutput / base.area : 0,
    unpricedTickers: unpriced,
  };
}

/**
 * 枚举混合基地（2 个行业）的关键代表专家配比（避免全枚举带来多余计算）。
 */
export function enumerateExpertSplits(
  primaryIndustry: string,
  secondaryIndustry: string,
  defaultExperts: number,
): Record<string, number>[] {
  const safeDefault = Math.min(INDUSTRY_EXPERT_LIMIT, Math.max(0, Math.floor(defaultExperts)));
  if (safeDefault === 0) {
    return [{}];
  }
  if (primaryIndustry === secondaryIndustry) {
    return [{ [primaryIndustry]: safeDefault }];
  }
  const totalBudget =
    safeDefault >= INDUSTRY_EXPERT_LIMIT
      ? BASE_EXPERT_LIMIT
      : Math.min(BASE_EXPERT_LIMIT, safeDefault);

  // 取 3 个最具代表性的极值/均衡配比（全给主业、均衡、全给副业）
  const rawPairs: [number, number][] = [
    [
      Math.min(INDUSTRY_EXPERT_LIMIT, totalBudget),
      Math.max(0, totalBudget - INDUSTRY_EXPERT_LIMIT),
    ],
    [Math.ceil(totalBudget / 2), Math.floor(totalBudget / 2)],
    [
      Math.max(0, totalBudget - INDUSTRY_EXPERT_LIMIT),
      Math.min(INDUSTRY_EXPERT_LIMIT, totalBudget),
    ],
  ];
  const seen = new Set<string>();
  const splits: Record<string, number>[] = [];
  for (const [e1, e2] of rawPairs) {
    const key = `${e1},${e2}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const map: Record<string, number> = {};
    if (e1 > 0) {
      map[primaryIndustry] = e1;
    }
    if (e2 > 0) {
      map[secondaryIndustry] = e2;
    }
    splits.push(map);
  }
  return splits;
}

/**
 * 将同商会（或开采+原矿处理混合）任务组打包拆分成若干座 ≤ 500 面积的 1 许可基地，并把每座基地尽可能填满。
 */
export function packGroupIntoBases(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  options: {
    groupKey: string;
    labelPrefix: string;
    industry: string;
    isHybridMining: boolean;
    cogcIndustry: string;
    experts: Record<string, number>;
    expandMode: 'profit' | 'output';
    startIndex: number;
  },
): ChainPlannedBase[] {
  if (tasks.length === 0) {
    return [];
  }

  const recipesPerBuilding = new Map<string, number>();
  for (const t of tasks) {
    const b = t.option.building.Ticker;
    recipesPerBuilding.set(b, (recipesPerBuilding.get(b) ?? 0) + 1);
  }
  const fitsQueue = [...recipesPerBuilding.values()].every(c => c <= ctx.config.queueSlots);

  if (fitsQueue) {
    const single = packAndFillSingleBase(
      ctx,
      tasks,
      {
        key: `${options.groupKey}#1`,
        index: options.startIndex,
        label: `${options.labelPrefix} #1`,
        industry: options.industry,
        isHybridMining: options.isHybridMining,
        cogcIndustry: options.cogcIndustry,
        experts: options.experts,
      },
      options.expandMode,
    );
    if (single !== undefined) {
      return [single];
    }
  }

  // 超出单许可：先按整座满编大块拆出，再对其余任务做 First-Fit-Decreasing 装箱
  const fullBaseTemplate: { task: PackingTask; count: number; base: ChainPlannedBase }[] = [];
  const residuals: PackingTask[] = [];

  const expertsKey = Object.entries(options.experts)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join(',');

  for (const task of tasks) {
    const eff = calcChainEfficiency(
      task.option.expertise,
      options.cogcIndustry,
      options.experts,
      task.option.building.Ticker,
      ctx.config.agricultureFertility,
      ctx.config.companyHq,
      ctx.config.corporateHq,
    );
    const probeKey = `${task.option.id}|${options.cogcIndustry}|${expertsKey}`;
    let singleProbe: ChainPlannedBase | undefined;
    if (ctx.singleProbeCache.has(probeKey)) {
      singleProbe = ctx.singleProbeCache.get(probeKey) ?? undefined;
    } else {
      singleProbe = packAndFillSingleBase(
        ctx,
        [{ ...task, minDailyOutput: 0 }],
        {
          key: `probe:${task.option.id}`,
          index: 0,
          label: task.option.outputTicker,
          industry: options.industry,
          isHybridMining: options.isHybridMining,
          cogcIndustry: options.cogcIndustry,
          experts: options.experts,
        },
        'output',
      );
      ctx.singleProbeCache.set(probeKey, singleProbe ?? null);
    }
    const maxSingleBaseOut =
      singleProbe?.production.flatMap(p => p.lines).find(l => l.option.id === task.option.id)
        ?.dailyNetOutput ??
      ((DAY_MS * eff) / task.option.recipe.DurationMs) * task.option.netOutput;

    if (
      singleProbe === undefined ||
      maxSingleBaseOut <= EPS ||
      task.minDailyOutput <= maxSingleBaseOut
    ) {
      residuals.push(task);
      continue;
    }

    // 限制单种物料最多拆 64 座同构满编基地（防止用户输入极端天文目标产量导致循环卡死）
    const fullCount = Math.min(64, Math.floor((task.minDailyOutput - EPS) / maxSingleBaseOut));
    if (fullCount > 0) {
      fullBaseTemplate.push({ task, count: fullCount, base: singleProbe });
    }
    const rem = Math.min(maxSingleBaseOut, task.minDailyOutput - fullCount * maxSingleBaseOut);
    if (rem > EPS) {
      residuals.push({ ...task, minDailyOutput: rem });
    }
  }

  const sortedResiduals = [...residuals].sort((a, b) => {
    const areaA = a.option.building.AreaCost * a.minDailyOutput;
    const areaB = b.option.building.AreaCost * b.minDailyOutput;
    return areaB - areaA;
  });

  // FFD 装箱可行性探测只做 1 次最小面积校验（不重复跑 40 轮填满与 STO 循环）
  const residualBins: PackingTask[][] = [];
  for (const task of sortedResiduals) {
    let placed = false;
    for (const bin of residualBins) {
      const sameBuildingCount = bin.filter(
        x => x.option.building.Ticker === task.option.building.Ticker,
      ).length;
      if (sameBuildingCount + 1 > ctx.config.queueSlots) {
        continue;
      }
      const combined = [...bin, task];
      const minSpecs = computeMinBuildingCounts(
        combined,
        options.cogcIndustry,
        options.experts,
        ctx.config.agricultureFertility,
        ctx.config.companyHq,
        ctx.config.corporateHq,
      );
      const fits =
        evaluateBaseLayout(
          ctx,
          minSpecs,
          {
            key: `trial:${options.groupKey}`,
            index: 0,
            label: options.labelPrefix,
            industry: options.industry,
            isHybridMining: options.isHybridMining,
            cogcIndustry: options.cogcIndustry,
            experts: options.experts,
          },
          0,
          options.expandMode,
        ) !== undefined;
      if (fits) {
        bin.push(task);
        placed = true;
        break;
      }
    }
    if (!placed) {
      residualBins.push([task]);
    }
  }

  const bases: ChainPlannedBase[] = [];
  const totalBaseCount = fullBaseTemplate.reduce((s, x) => s + x.count, 0) + residualBins.length;
  let seq = 0;

  // 同构满编大块直接克隆模板，零重复求解！
  for (const tpl of fullBaseTemplate) {
    for (let k = 0; k < tpl.count; k++) {
      seq++;
      bases.push({
        ...tpl.base,
        key: `${options.groupKey}#${seq}`,
        index: options.startIndex + seq - 1,
        label: totalBaseCount === 1 ? options.labelPrefix : `${options.labelPrefix} #${seq}`,
        netFlows: new Map(tpl.base.netFlows),
      });
    }
  }

  for (const bin of residualBins) {
    seq++;
    const base = packAndFillSingleBase(
      ctx,
      bin,
      {
        key: `${options.groupKey}#${seq}`,
        index: options.startIndex + seq - 1,
        label: totalBaseCount === 1 ? options.labelPrefix : `${options.labelPrefix} #${seq}`,
        industry: options.industry,
        isHybridMining: options.isHybridMining,
        cogcIndustry: options.cogcIndustry,
        experts: options.experts,
      },
      options.expandMode,
    );
    if (base !== undefined) {
      bases.push(base);
    }
  }

  return bases;
}
