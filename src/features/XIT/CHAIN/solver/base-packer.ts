import {
  BUILDING_DEGRADATION_DAYS,
  calcFertilityFactor,
} from '@src/features/XIT/PLAN/plan-production';
import { wfTiers, type WfTier } from '@src/features/XIT/PLAN/plan-housing';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import {
  BASE_EXPERT_LIMIT,
  INDUSTRY_EXPERT_LIMIT,
} from '@src/features/XIT/IND/industry-efficiency';
import { formatBaseKey } from '../domain/base-key';
import {
  addRecipeFlows,
  calcBuildingBuildCost,
  calcPaybackDays,
  calcProductionCashflow,
  calcRecipeBatchMargin,
  calcUnabsorbableSurplusValue,
  getMarketSellCap,
} from '../domain/economics';
import {
  calcChainEfficiencyBreakdown,
  collectBuildingWorkforceCogcs,
  isWorkforceCogc,
  resolveConfigAddedPermits,
  resolvePlanetBaseCogc,
  resolveSiteCorporateHq,
} from '../domain/efficiency';
import {
  aggregateBuildingsAreaAndWorkforce,
  calcFinancials as calcDomainFinancials,
  calcWorkforceConsumption,
  isFarmBuilding,
  subtractIntraDemand,
} from '../domain/evaluator';
import {
  buildFallbackSingleTierHousing,
  buildHabOptions,
  buildHousingSol as buildDomainHousingSol,
  createEmptyWorkforce,
  solveMinAreaHousing as solveDomainMinAreaHousing,
  workforceToBilledCounts,
  type HabOpt,
  type HousingSolution,
} from '../domain/housing';
import { withExtractionFactor } from '../domain/recipes';
import { computeBaseStorage, getStoArea, optimizeStoCount } from '../domain/storage';
import {
  CORE_MODULE_AREA_FALLBACK,
  MAX_AUTO_STO,
  MAX_BASE_AREA,
  MAX_FREE_STO_CYCLE_DAYS,
  type BasePackingConstraints,
  type ChainBaseProductionGroup,
  type ChainBaseRecipeLine,
  type ChainBaseSiteSpec,
  type ChainConfig,
  type ChainEconomics,
  type ChainPlanetConstraints,
  type ChainPlannedBase,
  type ChainRecipeBenchmark,
  type ChainRecipeOption,
  type ChainStorageSummary,
  type ExtractableResourceType,
} from '../domain/types';
import { quantizeGroupBatches } from './queue-quantizer';

const DAY_MS = 86_400_000;
const EPS = 1e-8;
const EMPTY_STORAGE: ChainStorageSummary = {
  capacityWeight: 0,
  capacityVolume: 0,
  importWeight: 0,
  importVolume: 0,
  exportWeight: 0,
  exportVolume: 0,
  cycleDays: Infinity,
  fillDays: Infinity,
  cycleLimiting: 't',
  fillLimiting: 't',
  stoCount: 0,
  meetsTargetCycle: true,
};

export interface PackingTask {
  option: ChainRecipeOption;
  minDailyOutput: number;
  isTarget: boolean;
  /** 纯“按基地数”终端产物（且未被链内其它产线消耗）的精确目标基地数。 */
  targetBaseCount?: number;
  verticalBundleId?: string;
  verticalBundleKind?: 'terminal' | 'component';
  verticalBatchPerUnit?: number;
}

export interface BuildingSpec {
  building: FioBuilding;
  count: number;
  tasks: PackingTask[];
}

export interface BaseEvalMeta {
  key: string;
  index: number;
  label: string;
  industry: string;
  isHybridMining: boolean;
  cogcIndustry: string;
  experts: Record<string, number>;
  fertilityOverride?: number;
  plannedResourceFactors?: Readonly<Record<string, number>>;
  hasCorporateHq?: boolean;
  /** 可选动态面积上限（默认 MAX_BASE_AREA = 500）。 */
  maxArea?: number;
}

export interface BuiltGroupInput {
  building: FioBuilding;
  count: number;
  efficiency: number;
  fertilityFactor: number;
  lines: { option: ChainRecipeOption; batches: number; req: number; share: number }[];
}

interface SingleFit {
  maxBuildings: number;
  area: number;
  dailyRepairs: number;
  wfConsumption: Record<string, number>;
}

export interface PackerContext {
  catalog: readonly FioBuilding[];
  buildingByTicker: ReadonlyMap<string, FioBuilding>;
  housingOptionByTicker: ReadonlyMap<string, HabOpt>;
  coreArea: number;
  coreBuildCost: number;
  stoArea: number;
  stoBuildCost: number;
  workforceNeeds: readonly WorkforceNeed[];
  economics: ChainEconomics;
  config: ChainConfig;
  planetConstraints?: ChainPlanetConstraints;
  /** Pool of permit-scoped contexts sharing base caches while preserving per-permit eff/probe/grp maps. */
  permitPool?: Map<number, PackerContext>;
  c: {
    bc: Map<string, { cost: number; unpriced: string[] }>;
    rm: Map<string, { revenue: number; materialCost: number; margin: number; unpriced: string[] }>;
    hab: Map<string, HousingSolution | null>;
    wf: Map<string, { cost: number; consumption: Record<string, number> }>;
    fit: Map<string, SingleFit | null>;
    probe: Map<string, ChainPlannedBase | null>;
    grp: Map<string, ChainPlannedBase[]>;
    eff: Map<string, number>;
  };
}

const safeInt = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);
const hasPos = (v: number | undefined): v is number =>
  v !== undefined && Number.isFinite(v) && v > 0;
const addMap = (m: Map<string, number>, k: string, v: number) => {
  if (k && Math.abs(v) >= EPS) {
    m.set(k, (m.get(k) ?? 0) + v);
  }
};
const memo = <T>(fn: (k: string) => T) => {
  const m = new Map<string, T>();
  return (k: string) => (m.has(k) ? m.get(k)! : (m.set(k, fn(k)), m.get(k)!));
};
const getOr = <T>(m: Map<string, T>, k: string, make: () => T): T => {
  let v = m.get(k);
  if (v === undefined) {
    v = make();
    m.set(k, v);
  }
  return v;
};
const bisectMax = <T>(lo: number, hi: number, probe: (n: number) => T | undefined) => {
  let n = lo - 1;
  let val: T | undefined;
  for (let l = lo, r = hi; l <= r;) {
    const mid = (l + r) >> 1;
    const v = probe(mid);
    if (v !== undefined) {
      n = mid;
      val = v;
      l = mid + 1;
    } else {
      r = mid - 1;
    }
  }
  return { n, val };
};

const validPosArea = (v: number | undefined): number | undefined =>
  v !== undefined && Number.isFinite(v) && v > 0 ? v : undefined;

export function resolvePackingMaxArea(
  maxArea?: number,
  site?: Pick<ChainBaseSiteSpec, 'maxArea'>,
  constraints?: Partial<BasePackingConstraints>,
  allowExpandExisting = false,
): number {
  const fromExisting =
    constraints?.existingSite !== undefined
      ? allowExpandExisting
        ? Math.max(MAX_BASE_AREA, validPosArea(constraints.existingSite.area) ?? MAX_BASE_AREA)
        : validPosArea(constraints.existingSite.area)
      : undefined;
  return (
    validPosArea(site?.maxArea) ??
    validPosArea(constraints?.maxArea) ??
    validPosArea(maxArea) ??
    fromExisting ??
    MAX_BASE_AREA
  );
}

export function calcStorage(
  ctx: PackerContext,
  net: ReadonlyMap<string, number>,
  sto: number,
): ChainStorageSummary {
  return computeBaseStorage(
    net,
    sto,
    { weight: ctx.config.baseStorageWeight, volume: ctx.config.baseStorageVolume },
    ctx.economics.getMaterialMass,
    ctx.config.minStorageDays,
  );
}

export function fitsQueueSlots(tasks: readonly PackingTask[], limit: number): boolean {
  const byB = new Map<string, Set<string>>();
  for (const t of tasks) {
    const s = getOr(byB, t.option.building.Ticker, () => new Set());
    if (s.add(t.option.id).size > limit) {
      return false;
    }
  }
  return true;
}

const cachedBuildCost = (ctx: PackerContext, b: FioBuilding) =>
  getOr(ctx.c.bc, b.Ticker, () => calcBuildingBuildCost(b, ctx.economics));
const cachedRecipeMargin = (ctx: PackerContext, opt: ChainRecipeOption) =>
  getOr(
    ctx.c.rm,
    opt.isExtraction ? `${opt.id}|${opt.recipe.DurationMs}|${opt.netOutput}` : opt.id,
    () => calcRecipeBatchMargin(opt, ctx.economics),
  );
const cachedWfCost = (ctx: PackerContext, billed: Record<string, number>) =>
  getOr(
    ctx.c.wf,
    `${billed.PIONEER ?? 0},${billed.SETTLER ?? 0},${billed.TECHNICIAN ?? 0},${billed.ENGINEER ?? 0},${billed.SCIENTIST ?? 0}`,
    () => calcWorkforceConsumption(billed, ctx.workforceNeeds, ctx.economics),
  );
const cachedWfCostFromWf = (ctx: PackerContext, reqWf: Readonly<Record<WfTier, number>>) => {
  const key = `${reqWf.Pioneers},${reqWf.Settlers},${reqWf.Technicians},${reqWf.Engineers},${reqWf.Scientists}`;
  let hit = ctx.c.wf.get(key);
  if (hit === undefined) {
    hit = calcWorkforceConsumption(
      workforceToBilledCounts(reqWf),
      ctx.workforceNeeds,
      ctx.economics,
    );
    ctx.c.wf.set(key, hit);
  }
  return hit;
};

const unitHabCost = (ctx: PackerContext) => (ticker: string) => {
  const fb = ctx.buildingByTicker.get(ticker);
  return fb ? cachedBuildCost(ctx, fb).cost : 0;
};

export function buildHousingSol(
  ctx: PackerContext,
  entries: Iterable<readonly [string, number]>,
): HousingSolution {
  return buildDomainHousingSol(ctx.housingOptionByTicker, entries, unitHabCost(ctx));
}

export function solveMinAreaHousing(
  ctx: PackerContext,
  req: Readonly<Record<WfTier, number>>,
  maxArea = MAX_BASE_AREA,
): HousingSolution | null {
  return solveDomainMinAreaHousing(req, ctx.housingOptionByTicker, {
    maxArea,
    getUnitBuildCost: unitHabCost(ctx),
    cache: ctx.c.hab,
  });
}

const objectIds = new WeakMap<object, number>();
let nextObjectId = 1;
const getObjectId = (obj: object): number => {
  let id = objectIds.get(obj);
  if (id === undefined) {
    id = nextObjectId++;
    objectIds.set(obj, id);
  }
  return id;
};

const HAB_LRU_MAX_BUCKETS = 16;
const HAB_LRU_MAX_ENTRIES = 4096;

const habCacheLru = new Map<string, Map<string, HousingSolution | null>>();

function getOrCreatePersistentHabCache(
  catalog: readonly FioBuilding[],
  buildingByTicker: ReadonlyMap<string, FioBuilding>,
  habMap: ReadonlyMap<string, HabOpt>,
  economics: ChainEconomics,
): Map<string, HousingSolution | null> {
  const matTickers = new Set<string>(['MCG']);
  for (const ticker of habMap.keys()) {
    const b = buildingByTicker.get(ticker);
    if (b) {
      for (const c of b.BuildingCosts) {
        if (c.CommodityTicker) {
          matTickers.add(c.CommodityTicker);
        }
      }
    }
  }
  const sortedTickers = [...matTickers].sort();
  const priceSig = sortedTickers.map(t => `${t}=${economics.getBuyPrice(t) ?? 'u'}`).join(',');
  const bucketKey = `${getObjectId(catalog)}|${priceSig}`;
  let entries = habCacheLru.get(bucketKey);
  if (entries) {
    habCacheLru.delete(bucketKey);
    habCacheLru.set(bucketKey, entries);
    if (entries.size > HAB_LRU_MAX_ENTRIES) {
      entries.clear();
    }
    return entries;
  }
  if (habCacheLru.size >= HAB_LRU_MAX_BUCKETS) {
    const oldest = habCacheLru.keys().next().value;
    if (oldest !== undefined) {
      habCacheLru.delete(oldest);
    }
  }
  entries = new Map();
  habCacheLru.set(bucketKey, entries);
  return entries;
}

export function createPackerContext(
  catalog: readonly FioBuilding[],
  workforceNeeds: readonly WorkforceNeed[],
  economics: ChainEconomics,
  config: ChainConfig,
  planetConstraints?: ChainPlanetConstraints,
): PackerContext {
  const buildingByTicker = new Map(catalog.map(b => [b.Ticker, b]));
  const habMap = buildHabOptions(catalog);
  const cachedEcon: ChainEconomics = {
    getBuyPrice: memo(t => economics.getBuyPrice(t)),
    getSellPrice: memo(t => economics.getSellPrice(t)),
    getMaterialMass: memo(t => economics.getMaterialMass(t)),
    getMarketLiquidity: economics.getMarketLiquidity
      ? memo(t => economics.getMarketLiquidity!(t))
      : undefined,
  };
  const cm = buildingByTicker.get('CM');
  const sto = buildingByTicker.get('STO');
  const permitPool = new Map<number, PackerContext>();
  const habCache = getOrCreatePersistentHabCache(catalog, buildingByTicker, habMap, cachedEcon);
  const ctx: PackerContext = {
    catalog,
    buildingByTicker,
    housingOptionByTicker: habMap,
    coreArea: cm?.AreaCost ?? CORE_MODULE_AREA_FALLBACK,
    coreBuildCost: cm ? calcBuildingBuildCost(cm, cachedEcon).cost : 0,
    stoArea: getStoArea(catalog),
    stoBuildCost: sto ? calcBuildingBuildCost(sto, cachedEcon).cost : 0,
    workforceNeeds,
    economics: cachedEcon,
    config,
    planetConstraints,
    permitPool,
    c: {
      bc: new Map(),
      rm: new Map(),
      hab: habCache,
      wf: new Map(),
      fit: new Map(),
      probe: new Map(),
      grp: new Map(),
      eff: new Map(),
    },
  };
  permitPool.set(resolveConfigAddedPermits(config), ctx);
  return ctx;
}

/**
 * Reuses a Pass-1 PackerContext's immutable lookups and economic/housing/fit caches
 * (`bc`, `rm`, `hab`, `wf`, `fit`) while isolating site-sensitive `probe`, `grp`, `eff`,
 * and `permitPool` for Pass 2 or retrofit adaptation.
 */
export function clonePackerContextForPass2(
  prevCtx: PackerContext,
  nextConfig: ChainConfig,
  nextPlanetConstraints?: ChainPlanetConstraints,
): PackerContext {
  const permitPool = new Map<number, PackerContext>();
  const nextCtx: PackerContext = {
    ...prevCtx,
    config: nextConfig,
    planetConstraints: nextPlanetConstraints,
    permitPool,
    c: {
      bc: prevCtx.c.bc,
      rm: prevCtx.c.rm,
      hab: prevCtx.c.hab,
      wf: prevCtx.c.wf,
      fit: prevCtx.c.fit,
      probe: new Map(),
      grp: new Map(),
      eff: new Map(),
    },
  };
  permitPool.set(resolveConfigAddedPermits(nextConfig), nextCtx);
  return nextCtx;
}

/**
 * Returns a pooled PackerContext for `addedPermits` so HQ permit convergence preserves
 * cached `eff`, `probe`, and `grp` maps across iterations instead of rebuilding from scratch.
 */
export function getOrCreatePermitContext(ctx: PackerContext, addedPermits: number): PackerContext {
  const safe = Math.max(0, Math.floor(addedPermits));
  const curPermits = resolveConfigAddedPermits(ctx.config);
  if (curPermits === safe) {
    return ctx;
  }
  let pool = ctx.permitPool;
  if (!pool) {
    pool = new Map<number, PackerContext>();
    pool.set(curPermits, ctx);
    ctx.permitPool = pool;
  }
  const hit = pool.get(safe);
  if (hit) {
    return hit;
  }
  const nextCtx: PackerContext = {
    ...ctx,
    config: { ...ctx.config, companyHqAddedPermits: safe },
    permitPool: pool,
    c: {
      bc: ctx.c.bc,
      rm: ctx.c.rm,
      hab: ctx.c.hab,
      wf: ctx.c.wf,
      fit: ctx.c.fit,
      probe: new Map(),
      grp: new Map(),
      eff: new Map(),
    },
  };
  pool.set(safe, nextCtx);
  return nextCtx;
}

export function withAddedPermits(ctx: PackerContext, addedPermits: number): PackerContext {
  return getOrCreatePermitContext(ctx, addedPermits);
}

export function getBuildingEfficiency(
  ctx: PackerContext,
  b: FioBuilding,
  cogc: string,
  experts: Readonly<Record<string, number>>,
  fert: number | undefined,
  exp = b.Expertise ?? 'GENERAL',
  hasCorpHq = resolveSiteCorporateHq(ctx.config),
): number {
  const fKey = isFarmBuilding(b.Ticker)
    ? fert === undefined
      ? 'u'
      : fert <= -1
        ? 'infertile'
        : String(fert)
    : '';
  const condition = ctx.config.buildingCondition ?? 1;
  const addedPermits = resolveConfigAddedPermits(ctx.config);
  return getOr(
    ctx.c.eff,
    `${exp}|${cogc}|${experts[exp] ?? 0}|${fKey}|${isWorkforceCogc(cogc) ? b.Ticker : ''}|${hasCorpHq ? 1 : 0}|${condition}|${addedPermits}`,
    () =>
      calcChainEfficiencyBreakdown(
        exp,
        cogc,
        experts,
        b,
        fert,
        ctx.config.companyHq,
        hasCorpHq,
        condition,
        addedPermits,
      ).total,
  );
}

export function applySiteToTasks(
  tasks: readonly PackingTask[],
  site?: ChainBaseSiteSpec,
): PackingTask[] {
  return !site
    ? [...tasks]
    : tasks.map(t => {
        const f = t.option.isExtraction ? site.resourceFactors[t.option.outputTicker] : undefined;
        return hasPos(f) ? { ...t, option: withExtractionFactor(t.option, f) } : t;
      });
}

export function calcFinancials(
  ctx: PackerContext,
  outs: ReadonlyMap<string, number>,
  ins: ReadonlyMap<string, number>,
  wfCons: Readonly<Record<string, number>>,
  extDemand: ReadonlyMap<string, number>,
  targets: ReadonlySet<string>,
  repairs: number,
  buildCost: number,
) {
  const fin = calcDomainFinancials({
    outputs: outs,
    inputs: ins,
    workforceConsumption: wfCons,
    externalDemand: extDemand,
    targets,
    dailyRepairs: repairs,
    buildCost,
    economics: ctx.economics,
    maxSurplusMarketShare: ctx.config.maxSurplusMarketShare,
  });
  return {
    revenue: fin.revenue,
    grossRevenue: fin.grossRevenue,
    materialCost: fin.materialCost,
    workforceCost: fin.workforceCost,
    dailyProfit: fin.dailyProfit,
    finDailyProfit: fin.finDailyProfit,
    paybackDays: fin.paybackDays,
    unabsorbableSurplusValue: fin.unabsorbableSurplusValue,
  };
}

export function cloneBase(b: ChainPlannedBase, index: number): ChainPlannedBase {
  return {
    ...b,
    index,
    industries: [...b.industries],
    experts: { ...b.experts },
    housing: b.housing.map(h => ({ ...h })),
    requiredWorkforce: { ...b.requiredWorkforce },
    providedWorkforce: { ...b.providedWorkforce },
    billedWorkforce: { ...b.billedWorkforce },
    workforceConsumption: { ...b.workforceConsumption },
    netFlows: new Map(b.netFlows),
    storage: { ...b.storage },
    extractsResources: [...b.extractsResources],
    extractResourceTypes: b.extractResourceTypes ? { ...b.extractResourceTypes } : undefined,
    plannedResourceFactors: { ...b.plannedResourceFactors },
    editWarnings: b.editWarnings ? [...b.editWarnings] : undefined,
    producedTickers: [...b.producedTickers],
    production: b.production.map(g => ({ ...g, lines: g.lines.map(l => ({ ...l })) })),
  };
}

/** 统一核心：由产线批次汇总面积、人口、物流、折旧、收支与仓储（evaluateBaseLayout & manual-edits 共用） */
export function buildPlannedBase(
  ctx: PackerContext,
  shell: Pick<ChainPlannedBase, 'key' | 'index' | 'label' | 'industry' | 'cogcIndustry'> &
    Partial<ChainPlannedBase>,
  groups: readonly BuiltGroupInput[],
  opts: {
    experts: Record<string, number>;
    isHybridMining: boolean;
    targets: ReadonlySet<string>;
    extDemandInit?: Map<string, number>;
    habOverride?: HousingSolution;
    stoOverride?: number;
    autoSto?: boolean;
    factors?: Readonly<Record<string, number>>;
    fert?: number;
    hasCorporateHq?: boolean;
    maxArea?: number;
    skipStorage?: boolean;
    manual?: boolean;
    /** 由产线组重建基地（手动编辑与剥离覆盖产线共用），保持外部需求口径与行业推导。 */
    rebuiltFromGroups?: boolean;
  },
): ChainPlannedBase {
  const maxArea = resolvePackingMaxArea(opts.maxArea ?? shell.maxArea);
  const isManual = opts.manual === true;
  const isRebuilt = isManual || opts.rebuiltFromGroups === true;
  const reqWf = createEmptyWorkforce();
  let prodArea = 0;
  let dailyRepairs = 0;
  let prodBuildCost = 0;
  let hasFarming = false;
  const indSet = new Set<string>();
  const outs = new Map<string, number>();
  const ins = new Map<string, number>();
  const netFlows = new Map<string, number>();
  const extracts = new Set<string>();
  const extTypes: Record<string, ExtractableResourceType> = {};
  const produced = new Set<string>();
  const production: ChainBaseProductionGroup[] = [];

  for (const g of groups) {
    const exp = g.building.Expertise ?? 'GENERAL';
    if (g.count > 0) {
      indSet.add(exp);
      hasFarming = hasFarming || isFarmBuilding(g.building.Ticker);
      prodArea += g.building.AreaCost * g.count;
      for (const tier of wfTiers) {
        reqWf[tier] += g.building[tier] * g.count;
      }
      const uc = cachedBuildCost(ctx, g.building).cost * g.count;
      prodBuildCost += uc;
      dailyRepairs += uc / BUILDING_DEGRADATION_DAYS;
    }
    const lines: ChainBaseRecipeLine[] = [];
    const idxByOpt = new Map<string, number>();
    for (const l of g.lines) {
      if (!isManual && l.batches <= EPS) {
        continue;
      }
      const netOut = l.batches * l.option.netOutput;
      if (l.batches > EPS) {
        if (l.option.isExtraction) {
          extracts.add(l.option.outputTicker);
          if (l.option.extractionResourceType) {
            extTypes[l.option.outputTicker] = l.option.extractionResourceType;
          }
        }
        produced.add(l.option.outputTicker);
        addRecipeFlows(
          l.option.recipe,
          l.batches,
          outs,
          ins,
          opts.skipStorage ? undefined : netFlows,
        );
      }
      const prev = !isManual ? idxByOpt.get(l.option.id) : undefined;
      if (prev !== undefined) {
        lines[prev].dailyBatches += l.batches;
        lines[prev].dailyNetOutput += netOut;
        lines[prev].requiredDailyOutput += l.req;
        lines[prev].orderShare += l.share;
      } else {
        idxByOpt.set(l.option.id, lines.length);
        lines.push({
          option: l.option,
          dailyBatches: l.batches,
          dailyNetOutput: netOut,
          requiredDailyOutput: l.req,
          orderShare: l.share,
        });
      }
    }
    production.push({
      building: g.building,
      count: g.count,
      efficiency: g.efficiency,
      fertilityFactor: g.fertilityFactor,
      lines,
    });
  }

  const extDemand = opts.extDemandInit ?? new Map<string, number>();
  if (isRebuilt) {
    const intraRem = new Map(ins);
    for (const g of production) {
      for (const l of g.lines) {
        if (l.requiredDailyOutput > EPS) {
          addMap(extDemand, l.option.outputTicker, l.requiredDailyOutput);
        }
        const intra = intraRem.get(l.option.outputTicker) ?? 0;
        if (intra > EPS) {
          l.requiredDailyOutput += intra;
          intraRem.set(l.option.outputTicker, 0);
        }
      }
    }
  }
  const hab =
    opts.habOverride ??
    solveMinAreaHousing(ctx, reqWf, maxArea) ??
    buildFallbackSingleTierHousing(reqWf, ctx.housingOptionByTicker, unitHabCost(ctx));
  const billedWorkforce = workforceToBilledCounts(reqWf);
  const wf = cachedWfCost(ctx, billedWorkforce);
  if (!opts.skipStorage) {
    for (const [t, a] of Object.entries(wf.consumption)) {
      if (a > 0) {
        addMap(netFlows, t, -a);
      }
    }
  }

  const areaNoSto = ctx.coreArea + prodArea + hab.totalArea;
  let stoCount = opts.stoOverride !== undefined ? safeInt(opts.stoOverride) : 0;
  let computedStorage: ChainStorageSummary | undefined;
  if (
    opts.autoSto &&
    opts.stoOverride === undefined &&
    ctx.stoArea > 0 &&
    maxArea - areaNoSto >= ctx.stoArea
  ) {
    const optSto = optimizeStoCount({
      netFlows,
      baseStorage: { weight: ctx.config.baseStorageWeight, volume: ctx.config.baseStorageVolume },
      getMaterialMass: ctx.economics.getMaterialMass,
      minStorageDays: ctx.config.minStorageDays,
      stoArea: ctx.stoArea,
      availableArea: maxArea - areaNoSto,
      initialSto: 0,
      fillLeftoverWithSto: ctx.config.fillLeftoverWithSto,
      ensureTargetCycle: true,
      maxAutoSto: MAX_AUTO_STO,
      maxFillSto: MAX_AUTO_STO + 4,
      maxFreeStoCycleDays: MAX_FREE_STO_CYCLE_DAYS,
    });
    stoCount = optSto.stoCount;
    computedStorage = optSto.storage;
  }

  const totalArea = areaNoSto + stoCount * ctx.stoArea;
  const buildCost = ctx.coreBuildCost + ctx.stoBuildCost * stoCount + hab.buildCost + prodBuildCost;
  if (!isRebuilt) {
    subtractIntraDemand(extDemand, ins);
  }
  const fin = calcFinancials(
    ctx,
    outs,
    ins,
    wf.consumption,
    extDemand,
    opts.targets,
    dailyRepairs,
    buildCost,
  );
  const industries = indSet.size > 0 ? [...indSet] : (shell.industries ?? [shell.industry]);
  const experts = isManual
    ? opts.experts
    : Object.fromEntries(Object.entries(opts.experts).filter(([i, c]) => c > 0 && indSet.has(i)));
  const totExp = Object.values(experts).reduce((s, c) => s + c, 0);
  const warnings = isManual
    ? [
        totalArea > maxArea ? `面积超限 (${totalArea}/${maxArea})` : '',
        wfTiers.some(t => hab.providedWorkforce[t] < reqWf[t]) ? '住房容量不足' : '',
        totExp > BASE_EXPERT_LIMIT ? `专家总数超过单基地上限 (${totExp}/${BASE_EXPERT_LIMIT})` : '',
      ].filter(Boolean)
    : undefined;
  return {
    ...shell,
    industry:
      isRebuilt && indSet.size > 0 && !indSet.has(shell.industry) ? industries[0] : shell.industry,
    industries,
    isHybridMining: (isRebuilt || opts.isHybridMining) && extracts.size > 0 && indSet.size > 1,
    experts,
    area: totalArea,
    maxArea,
    production,
    housing: hab.housing,
    stoCount,
    stoArea: stoCount * ctx.stoArea,
    requiredWorkforce: reqWf,
    providedWorkforce: hab.providedWorkforce,
    billedWorkforce,
    workforceConsumption: { ...wf.consumption },
    ...fin,
    dailyRepairs,
    buildCost,
    netFlows,
    storage: opts.skipStorage
      ? EMPTY_STORAGE
      : (computedStorage ?? calcStorage(ctx, netFlows, stoCount)),
    extractsResources: [...extracts],
    extractResourceTypes: Object.keys(extTypes).length > 0 ? extTypes : undefined,
    plannedResourceFactors: Object.fromEntries(
      [...extracts].flatMap(r => (hasPos(opts.factors?.[r]) ? [[r, opts.factors![r]]] : [])),
    ),
    hasFarming,
    plannedFertility: hasFarming ? opts.fert : undefined,
    hasCorporateHq: opts.hasCorporateHq === true,
    isVerticalLine: shell.isVerticalLine,
    isManuallyEdited: isManual ? true : shell.isManuallyEdited,
    editWarnings: warnings && warnings.length > 0 ? warnings : undefined,
    producedTickers: [...produced],
  };
}

export function evaluateBaseLayout(
  ctx: PackerContext,
  specs: readonly BuildingSpec[],
  meta: BaseEvalMeta,
  stoCount: number,
  expandMode: 'profit' | 'output',
  skipStorage = false,
): ChainPlannedBase | undefined {
  const active = specs.filter(x => x.count > 0);
  if (active.length === 0) {
    return undefined;
  }
  const maxArea = resolvePackingMaxArea(meta.maxArea);
  const { area: prodArea, requiredWorkforce: reqWf } = aggregateBuildingsAreaAndWorkforce(active);
  const safeSto = safeInt(stoCount);
  const remForHab = maxArea - ctx.coreArea - prodArea - safeSto * ctx.stoArea;
  const hab = remForHab >= 0 ? solveMinAreaHousing(ctx, reqWf, maxArea) : null;
  if (!hab || hab.totalArea > remForHab) {
    return undefined;
  }

  const fert = meta.fertilityOverride ?? ctx.config.agricultureFertility;
  const hasCorpHq = meta.hasCorporateHq ?? resolveSiteCorporateHq(ctx.config);
  const preps: {
    spec: BuildingSpec;
    eff: number;
    metrics: { task: PackingTask; bpb: number; minB: number; marginPb: number }[];
    spare: number;
    extra: number[];
    bundleExtra: number[];
  }[] = [];
  for (const spec of active) {
    const eff = getBuildingEfficiency(
      ctx,
      spec.building,
      meta.cogcIndustry,
      meta.experts,
      fert,
      undefined,
      hasCorpHq,
    );
    let minTotal = 0;
    const metrics = spec.tasks.map(task => {
      const bpb = (DAY_MS * eff) / task.option.recipe.DurationMs;
      const minB = task.minDailyOutput > 0 ? task.minDailyOutput / task.option.netOutput : 0;
      minTotal += bpb > 0 ? minB / bpb : Infinity;
      return { task, bpb, minB, marginPb: cachedRecipeMargin(ctx, task.option).margin * bpb };
    });
    if (minTotal > spec.count + 1e-6) {
      return undefined;
    }
    preps.push({
      spec,
      eff,
      metrics,
      spare: Math.max(0, spec.count - minTotal),
      extra: metrics.map(() => 0),
      bundleExtra: metrics.map(() => 0),
    });
  }

  // 耦合垂直产线束同步扩张 + 空余产能扩张
  const bMap = new Map<string, { s: number; t: number; w: number }[]>();
  for (let s = 0; s < preps.length; s++) {
    for (let t = 0; t < preps[s].metrics.length; t++) {
      const { verticalBundleId: id, verticalBatchPerUnit: w } = preps[s].metrics[t].task;
      if (id && hasPos(w)) {
        getOr(bMap, id, () => []).push({ s, t, w });
      }
    }
  }
  const bundled = new Set<string>();
  const multiSpecs = new Set<number>();
  const bundles: {
    entries: { s: number; t: number; w: number }[];
    loads: Map<number, number>;
    marginPb: number;
    hasTarget: boolean;
    idleTarget: boolean;
  }[] = [];
  for (const entries of bMap.values()) {
    if (entries.length < 2) {
      continue;
    }
    const loads = new Map<number, number>();
    const netUnit = new Map<string, number>();
    let hasTarget = false;
    let idleTarget = false;
    let ok = true;
    for (const e of entries) {
      const m = preps[e.s].metrics[e.t];
      if (m.bpb <= EPS) {
        ok = false;
        break;
      }
      loads.set(e.s, (loads.get(e.s) ?? 0) + e.w / m.bpb);
      if (m.task.isTarget) {
        hasTarget = true;
        idleTarget = idleTarget || m.minB <= EPS;
      }
      addRecipeFlows(m.task.option.recipe, e.w, new Map(), new Map(), netUnit);
    }
    const totLoad = [...loads.values()].reduce((a, b) => a + b, 0);
    if (!ok || totLoad <= EPS) {
      continue;
    }
    for (const e of entries) {
      bundled.add(`${e.s}:${e.t}`);
      if (loads.size > 1) {
        multiSpecs.add(e.s);
      }
    }
    const netM = [...netUnit].reduce(
      (s, [t, n]) =>
        s + n * ((n > 0 ? ctx.economics.getSellPrice(t) : ctx.economics.getBuyPrice(t)) ?? 0),
      0,
    );
    bundles.push({ entries, loads, marginPb: netM / totLoad, hasTarget, idleTarget });
  }
  bundles.sort((a, b) =>
    expandMode === 'output' && a.hasTarget !== b.hasTarget
      ? a.hasTarget
        ? -1
        : 1
      : b.marginPb - a.marginPb,
  );
  for (const b of bundles) {
    if (!((expandMode === 'output' && b.hasTarget) || b.marginPb > 0 || b.idleTarget)) {
      continue;
    }
    let avail = Infinity;
    for (const [s, l] of b.loads) {
      if (l > EPS) {
        avail = Math.min(avail, preps[s].spare / l);
      }
    }
    if (Number.isFinite(avail) && avail > EPS) {
      for (const e of b.entries) {
        preps[e.s].extra[e.t] += avail * e.w;
        preps[e.s].bundleExtra[e.t] += avail * e.w;
      }
      for (const [s, l] of b.loads) {
        preps[s].spare = Math.max(0, preps[s].spare - avail * l);
      }
    }
  }
  for (let sIdx = 0; sIdx < preps.length; sIdx++) {
    const p = preps[sIdx];
    if (p.spare <= EPS) {
      continue;
    }
    const free = p.metrics
      .map((m, idx) => ({ idx, ...m }))
      .filter(c => !bundled.has(`${sIdx}:${c.idx}`) && c.bpb > EPS);
    let win = expandMode === 'output' ? free.find(c => c.task.isTarget) : undefined;
    if (!win) {
      for (const c of free) {
        if (c.marginPb > (win?.marginPb ?? 0)) {
          win = c;
        }
      }
    }
    win ??= free.find(c => c.task.isTarget && c.minB <= EPS);
    if (win) {
      p.extra[win.idx] += p.spare * win.bpb;
      p.spare = 0;
    } else if (multiSpecs.has(sIdx)) {
      let bestI = -1;
      let bestM = 0;
      let bestCap = Infinity;
      for (let i = 0; i < p.metrics.length; i++) {
        const m = p.metrics[i];
        // 通用垂直产线束（跨建筑按需求配平）的剩余产能必须整体等比放大，
        // 不能单独给高利润配方补产，否则上下游会失衡（某些中间品大量过剩）。
        const isComponentBundle =
          m.task.verticalBundleKind === 'component' ||
          m.task.verticalBundleId?.startsWith('vcomp:') === true;
        if (m.task.isTarget || m.bpb <= EPS || m.marginPb <= 0 || isComponentBundle) {
          continue;
        }
        const cap = getMarketSellCap(
          m.task.option.outputTicker,
          ctx.economics,
          ctx.config.maxSurplusMarketShare,
        );
        const capB =
          cap !== undefined && m.task.option.netOutput > EPS
            ? cap / m.task.option.netOutput
            : Infinity;
        if (capB > EPS && m.marginPb > bestM) {
          bestM = m.marginPb;
          bestI = i;
          bestCap = capB;
        }
      }
      if (bestI >= 0) {
        const added = Math.min(p.spare * p.metrics[bestI].bpb, bestCap);
        p.extra[bestI] += added;
        p.spare = Math.max(0, p.spare - added / p.metrics[bestI].bpb);
      }
    }
  }

  const extDemand = new Map<string, number>();
  const targets = new Set<string>();
  const built: BuiltGroupInput[] = preps.map(p => {
    // 合并同建筑内的重复 option.id 任务，避免 quantizeGroupBatches 误占多余队列槽位。
    const mergedIndices = new Map<string, number>();
    const mMetrics: { task: PackingTask; bpb: number }[] = [];
    const mRaw: number[] = [];
    const mFloors: number[] = [];
    const mReq: number[] = [];
    for (let i = 0; i < p.metrics.length; i++) {
      const m = p.metrics[i];
      const raw = m.minB + p.extra[i];
      const floor = m.minB + p.bundleExtra[i];
      const prev = mergedIndices.get(m.task.option.id);
      if (prev !== undefined) {
        mRaw[prev] += raw;
        mFloors[prev] += floor;
        mReq[prev] += m.task.minDailyOutput;
        if (m.task.isTarget) {
          mMetrics[prev] = {
            ...mMetrics[prev],
            task: { ...mMetrics[prev].task, isTarget: true },
          };
        }
      } else {
        mergedIndices.set(m.task.option.id, mMetrics.length);
        mMetrics.push(m);
        mRaw.push(raw);
        mFloors.push(floor);
        mReq.push(m.task.minDailyOutput);
      }
    }
    const finalBatches = quantizeGroupBatches(
      mMetrics,
      mRaw,
      mFloors,
      p.spec.count,
      p.eff,
      p.spare,
      ctx.config.queueSlots,
    );
    return {
      building: p.spec.building,
      count: p.spec.count,
      efficiency: p.eff,
      fertilityFactor: calcFertilityFactor(p.spec.building.Ticker, fert),
      lines: mMetrics.map((m, i) => {
        const batches = finalBatches[i];
        const req = mReq[i];
        if (m.task.isTarget) {
          targets.add(m.task.option.outputTicker);
        }
        if (req > EPS) {
          addMap(extDemand, m.task.option.outputTicker, req);
        }
        return {
          option: m.task.option,
          batches,
          req,
          share: p.spec.count > 0 ? batches / m.bpb / p.spec.count : 0,
        };
      }),
    };
  });
  return buildPlannedBase(ctx, meta, built, {
    experts: meta.experts,
    isHybridMining: meta.isHybridMining,
    targets,
    extDemandInit: extDemand,
    habOverride: hab,
    stoOverride: safeSto,
    factors: meta.plannedResourceFactors,
    fert,
    hasCorporateHq: hasCorpHq,
    maxArea,
    skipStorage,
  });
}

export function minBuildingSpecs(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  cogc: string,
  experts: Readonly<Record<string, number>>,
  fert?: number,
  hasCorpHq = resolveSiteCorporateHq(ctx.config),
): BuildingSpec[] {
  const byB = new Map<string, { building: FioBuilding; tasks: PackingTask[]; load: number }>();
  for (const t of tasks) {
    const bpb =
      (DAY_MS *
        getBuildingEfficiency(
          ctx,
          t.option.building,
          cogc,
          experts,
          fert,
          t.option.expertise,
          hasCorpHq,
        )) /
      t.option.recipe.DurationMs;
    const g = getOr(byB, t.option.building.Ticker, () => ({
      building: t.option.building,
      tasks: [],
      load: 0,
    }));
    g.tasks.push(t);
    g.load +=
      bpb > 0 ? (t.minDailyOutput > 0 ? t.minDailyOutput / t.option.netOutput : 0) / bpb : 1;
  }
  return [...byB.values()].map(g => ({
    building: g.building,
    count: Math.max(1, Math.ceil(g.load - EPS)),
    tasks: g.tasks,
  }));
}

interface VecScore {
  areaNoSto: number;
  dailyProfit: number;
  targetOut: number;
}

interface ScoredVecResult {
  area: number;
  dailyProfit: number;
  targetOut: number;
}

interface PreparedSpec {
  spec: BuildingSpec;
  areaCost: number;
  unitBuildCost: number;
  wf0: number;
  wf1: number;
  wf2: number;
  wf3: number;
  wf4: number;
  eff: number;
  minTotal: number;
  metrics: { task: PackingTask; bpb: number; minB: number; marginPb: number }[];
  winIdx: number;
  multiBestIdx: number;
  multiBestCap: number;
  metricToMerged: number[];
  mMetrics: { task: PackingTask; bpb: number }[];
  mReq: number[];
  mIsTargetOut: boolean[];
  fertilityFactor: number;
  needsQuantize: boolean;
}

interface PreparedBundle {
  entries: { s: number; t: number; w: number }[];
  loads: [number, number][];
}

interface FixedStoScorer {
  specs: BuildingSpec[];
  evalMeta: BaseEvalMeta;
  maxArea: number;
  fert: number | undefined;
  hasCorpHq: boolean;
  targetSet: Set<string>;
  demandSized: boolean;
  upstreamSpecIdxs: number[][];
  scoreVec: (vec: readonly number[], stoAreaUsed: number) => ScoredVecResult | undefined;
  materialize: (vec: readonly number[], sto: number) => ChainPlannedBase | undefined;
}

function createFixedStoScorer(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  meta: BaseEvalMeta,
  mode: 'profit' | 'output',
): FixedStoScorer | undefined {
  const maxArea = resolvePackingMaxArea(meta.maxArea);
  const evalMeta = maxArea === meta.maxArea ? meta : { ...meta, maxArea };
  const fert = evalMeta.fertilityOverride ?? ctx.config.agricultureFertility;
  const hasCorpHq = evalMeta.hasCorporateHq ?? resolveSiteCorporateHq(ctx.config);
  const specs = minBuildingSpecs(
    ctx,
    tasks,
    evalMeta.cogcIndustry,
    evalMeta.experts,
    fert,
    hasCorpHq,
  );
  if (specs.length === 0) {
    return undefined;
  }

  // Fast fail when even minimum required buildings + housing cannot fit within maxArea (sto = 0).
  let initProdArea = 0;
  const initWf = createEmptyWorkforce();
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    initProdArea += s.building.AreaCost * s.count;
    initWf.Pioneers += s.building.Pioneers * s.count;
    initWf.Settlers += s.building.Settlers * s.count;
    initWf.Technicians += s.building.Technicians * s.count;
    initWf.Engineers += s.building.Engineers * s.count;
    initWf.Scientists += s.building.Scientists * s.count;
  }
  if (ctx.coreArea + initProdArea > maxArea) {
    return undefined;
  }
  const initHab = solveMinAreaHousing(ctx, initWf, maxArea);
  if (!initHab || ctx.coreArea + initProdArea + initHab.totalArea > maxArea) {
    return undefined;
  }

  const targetSet = new Set<string>();
  for (const s of specs) {
    for (const t of s.tasks) {
      if (t.isTarget) {
        targetSet.add(t.option.outputTicker);
      }
    }
  }

  // Precompute all vec-invariant spec metrics, vertical bundles, spare expansion targets, and line merges.
  const rawPreps = specs.map(spec => {
    const eff = getBuildingEfficiency(
      ctx,
      spec.building,
      evalMeta.cogcIndustry,
      evalMeta.experts,
      fert,
      undefined,
      hasCorpHq,
    );
    let minTotal = 0;
    const metrics = spec.tasks.map(task => {
      const bpb = (DAY_MS * eff) / task.option.recipe.DurationMs;
      const minB = task.minDailyOutput > 0 ? task.minDailyOutput / task.option.netOutput : 0;
      minTotal += bpb > 0 ? minB / bpb : Infinity;
      return { task, bpb, minB, marginPb: cachedRecipeMargin(ctx, task.option).margin * bpb };
    });
    return { spec, eff, minTotal, metrics };
  });

  const bMap = new Map<string, { s: number; t: number; w: number }[]>();
  for (let s = 0; s < rawPreps.length; s++) {
    const metrics = rawPreps[s].metrics;
    for (let t = 0; t < metrics.length; t++) {
      const { verticalBundleId: id, verticalBatchPerUnit: w } = metrics[t].task;
      if (id && hasPos(w)) {
        getOr(bMap, id, () => []).push({ s, t, w });
      }
    }
  }
  const bundled = new Set<string>();
  const multiSpecs = new Set<number>();
  const rawBundles: {
    entries: { s: number; t: number; w: number }[];
    loads: Map<number, number>;
    marginPb: number;
    hasTarget: boolean;
    idleTarget: boolean;
  }[] = [];
  for (const entries of bMap.values()) {
    if (entries.length < 2) {
      continue;
    }
    const loads = new Map<number, number>();
    const netUnit = new Map<string, number>();
    let hasTarget = false;
    let idleTarget = false;
    let ok = true;
    for (const e of entries) {
      const m = rawPreps[e.s].metrics[e.t];
      if (m.bpb <= EPS) {
        ok = false;
        break;
      }
      loads.set(e.s, (loads.get(e.s) ?? 0) + e.w / m.bpb);
      if (m.task.isTarget) {
        hasTarget = true;
        idleTarget = idleTarget || m.minB <= EPS;
      }
      addRecipeFlows(m.task.option.recipe, e.w, new Map(), new Map(), netUnit);
    }
    const totLoad = [...loads.values()].reduce((a, b) => a + b, 0);
    if (!ok || totLoad <= EPS) {
      continue;
    }
    for (const e of entries) {
      bundled.add(`${e.s}:${e.t}`);
      if (loads.size > 1) {
        multiSpecs.add(e.s);
      }
    }
    const netM = [...netUnit].reduce(
      (s, [t, n]) =>
        s + n * ((n > 0 ? ctx.economics.getSellPrice(t) : ctx.economics.getBuyPrice(t)) ?? 0),
      0,
    );
    rawBundles.push({ entries, loads, marginPb: netM / totLoad, hasTarget, idleTarget });
  }
  rawBundles.sort((a, b) =>
    mode === 'output' && a.hasTarget !== b.hasTarget
      ? a.hasTarget
        ? -1
        : 1
      : b.marginPb - a.marginPb,
  );
  const activeBundles: PreparedBundle[] = [];
  for (const b of rawBundles) {
    if ((mode === 'output' && b.hasTarget) || b.marginPb > 0 || b.idleTarget) {
      activeBundles.push({ entries: b.entries, loads: [...b.loads.entries()] });
    }
  }

  const baseTargets = new Set<string>();
  const baseExtDemand = new Map<string, number>();
  const prepared: PreparedSpec[] = rawPreps.map((p, sIdx) => {
    let winIdx = -1;
    if (mode === 'output') {
      for (let idx = 0; idx < p.metrics.length; idx++) {
        const m = p.metrics[idx];
        if (!bundled.has(`${sIdx}:${idx}`) && m.bpb > EPS && m.task.isTarget) {
          winIdx = idx;
          break;
        }
      }
    }
    if (winIdx < 0) {
      let bestM = 0;
      for (let idx = 0; idx < p.metrics.length; idx++) {
        const m = p.metrics[idx];
        if (!bundled.has(`${sIdx}:${idx}`) && m.bpb > EPS && m.marginPb > bestM) {
          bestM = m.marginPb;
          winIdx = idx;
        }
      }
    }
    if (winIdx < 0) {
      for (let idx = 0; idx < p.metrics.length; idx++) {
        const m = p.metrics[idx];
        if (!bundled.has(`${sIdx}:${idx}`) && m.bpb > EPS && m.task.isTarget && m.minB <= EPS) {
          winIdx = idx;
          break;
        }
      }
    }
    let multiBestIdx = -1;
    let multiBestCap = Infinity;
    if (winIdx < 0 && multiSpecs.has(sIdx)) {
      let bestM = 0;
      for (let i = 0; i < p.metrics.length; i++) {
        const m = p.metrics[i];
        const isComponentBundle =
          m.task.verticalBundleKind === 'component' ||
          m.task.verticalBundleId?.startsWith('vcomp:') === true;
        if (m.task.isTarget || m.bpb <= EPS || m.marginPb <= 0 || isComponentBundle) {
          continue;
        }
        const cap = getMarketSellCap(
          m.task.option.outputTicker,
          ctx.economics,
          ctx.config.maxSurplusMarketShare,
        );
        const capB =
          cap !== undefined && m.task.option.netOutput > EPS
            ? cap / m.task.option.netOutput
            : Infinity;
        if (capB > EPS && m.marginPb > bestM) {
          bestM = m.marginPb;
          multiBestIdx = i;
          multiBestCap = capB;
        }
      }
    }

    const mergedIndices = new Map<string, number>();
    const metricToMerged: number[] = [];
    const mMetrics: { task: PackingTask; bpb: number }[] = [];
    const mReq: number[] = [];
    for (let i = 0; i < p.metrics.length; i++) {
      const m = p.metrics[i];
      const prev = mergedIndices.get(m.task.option.id);
      if (prev !== undefined) {
        metricToMerged.push(prev);
        mReq[prev] += m.task.minDailyOutput;
        if (m.task.isTarget) {
          mMetrics[prev] = {
            ...mMetrics[prev],
            task: { ...mMetrics[prev].task, isTarget: true },
          };
        }
      } else {
        const ni = mMetrics.length;
        mergedIndices.set(m.task.option.id, ni);
        metricToMerged.push(ni);
        mMetrics.push(m);
        mReq.push(m.task.minDailyOutput);
      }
    }
    const mIsTargetOut = mMetrics.map(m => targetSet.has(m.task.option.outputTicker));
    for (let i = 0; i < mMetrics.length; i++) {
      if (mMetrics[i].task.isTarget) {
        baseTargets.add(mMetrics[i].task.option.outputTicker);
      }
      if (mReq[i] > EPS) {
        addMap(baseExtDemand, mMetrics[i].task.option.outputTicker, mReq[i]);
      }
    }

    const b = p.spec.building;
    return {
      spec: p.spec,
      areaCost: b.AreaCost,
      unitBuildCost: cachedBuildCost(ctx, b).cost,
      wf0: b.Pioneers,
      wf1: b.Settlers,
      wf2: b.Technicians,
      wf3: b.Engineers,
      wf4: b.Scientists,
      eff: p.eff,
      minTotal: p.minTotal,
      metrics: p.metrics,
      winIdx,
      multiBestIdx,
      multiBestCap,
      metricToMerged,
      mMetrics,
      mReq,
      mIsTargetOut,
      fertilityFactor: calcFertilityFactor(b.Ticker, fert),
      needsQuantize: mMetrics.length >= 2,
    };
  });

  const demandSized =
    specs.length > 0 &&
    specs.every(
      sp =>
        sp.tasks.length > 0 &&
        sp.tasks.every(t => t.option.isExtraction && !t.isTarget && !t.verticalBundleId),
    );
  const outIdx = new Map<string, number>();
  for (let i = 0; i < specs.length; i++) {
    for (const t of specs[i].tasks) {
      outIdx.set(t.option.outputTicker, i);
    }
  }
  const upstreamSpecIdxs: number[][] = specs.map((sp, i) => {
    const seen = new Set<number>();
    const list: number[] = [];
    for (const t of sp.tasks) {
      for (const inp of t.option.recipe.Inputs) {
        const si = outIdx.get(inp.CommodityTicker);
        if (si !== undefined && si !== i && !seen.has(si)) {
          seen.add(si);
          list.push(si);
        }
      }
    }
    return list;
  });

  const hasMarketCap = hasPos(ctx.config.maxSurplusMarketShare);
  const scoreCache = new Map<string, VecScore | null>();
  const specCount = prepared.length;
  const reqWfScratch: Record<WfTier, number> = createEmptyWorkforce();
  const sparesScratch = new Array<number>(specCount);
  const extraScratch = prepared.map(p => new Array<number>(p.metrics.length));
  const bundleExtraScratch = prepared.map(p => new Array<number>(p.metrics.length));

  const solveSparesForVec = (vec: readonly number[]) => {
    for (let s = 0; s < specCount; s++) {
      const pre = prepared[s];
      sparesScratch[s] = vec[s] > pre.minTotal ? vec[s] - pre.minTotal : 0;
      const ex = extraScratch[s];
      const bex = bundleExtraScratch[s];
      for (let t = 0; t < pre.metrics.length; t++) {
        ex[t] = 0;
        bex[t] = 0;
      }
    }
    for (let bi = 0; bi < activeBundles.length; bi++) {
      const b = activeBundles[bi];
      let avail = Infinity;
      for (let li = 0; li < b.loads.length; li++) {
        const [s, l] = b.loads[li];
        if (l > EPS) {
          const r = sparesScratch[s] / l;
          if (r < avail) {
            avail = r;
          }
        }
      }
      if (Number.isFinite(avail) && avail > EPS) {
        for (let ei = 0; ei < b.entries.length; ei++) {
          const e = b.entries[ei];
          const delta = avail * e.w;
          extraScratch[e.s][e.t] += delta;
          bundleExtraScratch[e.s][e.t] += delta;
        }
        for (let li = 0; li < b.loads.length; li++) {
          const [s, l] = b.loads[li];
          const rem = sparesScratch[s] - avail * l;
          sparesScratch[s] = rem > 0 ? rem : 0;
        }
      }
    }
    for (let s = 0; s < specCount; s++) {
      const sp = sparesScratch[s];
      if (sp <= EPS) {
        continue;
      }
      const pre = prepared[s];
      if (pre.winIdx >= 0) {
        extraScratch[s][pre.winIdx] += sp * pre.metrics[pre.winIdx].bpb;
        sparesScratch[s] = 0;
      } else if (pre.multiBestIdx >= 0) {
        const bpb = pre.metrics[pre.multiBestIdx].bpb;
        const added = Math.min(sp * bpb, pre.multiBestCap);
        extraScratch[s][pre.multiBestIdx] += added;
        const rem = sp - added / bpb;
        sparesScratch[s] = rem > 0 ? rem : 0;
      }
    }
  };

  const scoreVec = (vec: readonly number[], stoAreaUsed: number): ScoredVecResult | undefined => {
    if (specCount === 0) {
      return undefined;
    }
    const key = vec.join(',');
    const cached = scoreCache.get(key);
    if (cached !== undefined) {
      if (cached === null) {
        return undefined;
      }
      const area = cached.areaNoSto + stoAreaUsed;
      return area <= maxArea
        ? { area, dailyProfit: cached.dailyProfit, targetOut: cached.targetOut }
        : undefined;
    }

    let prodArea = 0;
    let wf0 = 0;
    let wf1 = 0;
    let wf2 = 0;
    let wf3 = 0;
    let wf4 = 0;
    let dailyRepairs = 0;
    for (let s = 0; s < specCount; s++) {
      const cnt = vec[s];
      const pre = prepared[s];
      if (cnt <= 0 || pre.minTotal > cnt + 1e-6) {
        scoreCache.set(key, null);
        return undefined;
      }
      prodArea += pre.areaCost * cnt;
      wf0 += pre.wf0 * cnt;
      wf1 += pre.wf1 * cnt;
      wf2 += pre.wf2 * cnt;
      wf3 += pre.wf3 * cnt;
      wf4 += pre.wf4 * cnt;
      dailyRepairs += (pre.unitBuildCost * cnt) / BUILDING_DEGRADATION_DAYS;
    }
    if (ctx.coreArea + prodArea > maxArea) {
      scoreCache.set(key, null);
      return undefined;
    }
    reqWfScratch.Pioneers = wf0;
    reqWfScratch.Settlers = wf1;
    reqWfScratch.Technicians = wf2;
    reqWfScratch.Engineers = wf3;
    reqWfScratch.Scientists = wf4;
    const hab = solveMinAreaHousing(ctx, reqWfScratch, maxArea);
    if (!hab) {
      scoreCache.set(key, null);
      return undefined;
    }
    const areaNoSto = ctx.coreArea + prodArea + hab.totalArea;
    if (areaNoSto > maxArea) {
      scoreCache.set(key, null);
      return undefined;
    }

    solveSparesForVec(vec);

    const outs = new Map<string, number>();
    const ins = new Map<string, number>();
    let targetOut = 0;
    for (let s = 0; s < specCount; s++) {
      const pre = prepared[s];
      if (!pre.needsQuantize) {
        let batches = 0;
        for (let i = 0; i < pre.metrics.length; i++) {
          batches += pre.metrics[i].minB + extraScratch[s][i];
        }
        if (batches > EPS) {
          const opt = pre.mMetrics[0].task.option;
          addRecipeFlows(opt.recipe, batches, outs, ins);
          if (pre.mIsTargetOut[0]) {
            targetOut += batches * opt.netOutput;
          }
        }
      } else {
        const mLen = pre.mMetrics.length;
        const mRaw = new Array<number>(mLen).fill(0);
        const mFloors = new Array<number>(mLen).fill(0);
        for (let i = 0; i < pre.metrics.length; i++) {
          const mi = pre.metricToMerged[i];
          mRaw[mi] += pre.metrics[i].minB + extraScratch[s][i];
          mFloors[mi] += pre.metrics[i].minB + bundleExtraScratch[s][i];
        }
        const finalBatches = quantizeGroupBatches(
          pre.mMetrics,
          mRaw,
          mFloors,
          vec[s],
          pre.eff,
          sparesScratch[s],
          ctx.config.queueSlots,
        );
        for (let i = 0; i < mLen; i++) {
          const batches = finalBatches[i];
          if (batches > EPS) {
            const opt = pre.mMetrics[i].task.option;
            addRecipeFlows(opt.recipe, batches, outs, ins);
            if (pre.mIsTargetOut[i]) {
              targetOut += batches * opt.netOutput;
            }
          }
        }
      }
    }

    const wf = cachedWfCostFromWf(ctx, reqWfScratch);
    const cash = calcProductionCashflow(outs, ins, wf.consumption, ctx.economics);
    let unabs = 0;
    if (hasMarketCap) {
      const extDemand = new Map(baseExtDemand);
      subtractIntraDemand(extDemand, ins);
      unabs = calcUnabsorbableSurplusValue(
        outs,
        ins,
        extDemand,
        baseTargets,
        ctx.economics,
        ctx.config.maxSurplusMarketShare,
        wf.consumption,
      );
    }
    const revenue = cash.revenue > unabs ? cash.revenue - unabs : 0;
    const dailyProfit = revenue - cash.materialCost - cash.workforceCost - dailyRepairs;
    const entry: VecScore = { areaNoSto, dailyProfit, targetOut };
    scoreCache.set(key, entry);
    const area = areaNoSto + stoAreaUsed;
    return area <= maxArea ? { area, dailyProfit, targetOut } : undefined;
  };

  const materializedCache = new Map<string, ChainPlannedBase>();
  const materialize = (vec: readonly number[], sto: number): ChainPlannedBase | undefined => {
    const safeSto = safeInt(sto);
    const key = vec.join(',');
    const prev = materializedCache.get(key);
    if (prev) {
      const deltaSto = safeSto - prev.stoCount;
      if (deltaSto === 0) {
        return cloneBase(prev, prev.index);
      }
      const nextArea = prev.area + deltaSto * ctx.stoArea;
      if (nextArea > maxArea) {
        return undefined;
      }
      const cloned = cloneBase(prev, prev.index);
      cloned.stoCount = safeSto;
      cloned.stoArea = safeSto * ctx.stoArea;
      cloned.area = nextArea;
      cloned.buildCost = prev.buildCost + deltaSto * ctx.stoBuildCost;
      cloned.paybackDays = calcPaybackDays(cloned.buildCost, cloned.dailyProfit);
      cloned.storage = calcStorage(ctx, cloned.netFlows, safeSto);
      return cloned;
    }

    let prodArea = 0;
    reqWfScratch.Pioneers = 0;
    reqWfScratch.Settlers = 0;
    reqWfScratch.Technicians = 0;
    reqWfScratch.Engineers = 0;
    reqWfScratch.Scientists = 0;
    for (let s = 0; s < specCount; s++) {
      const cnt = vec[s];
      const pre = prepared[s];
      if (cnt <= 0 || pre.minTotal > cnt + 1e-6) {
        return undefined;
      }
      prodArea += pre.areaCost * cnt;
      reqWfScratch.Pioneers += pre.wf0 * cnt;
      reqWfScratch.Settlers += pre.wf1 * cnt;
      reqWfScratch.Technicians += pre.wf2 * cnt;
      reqWfScratch.Engineers += pre.wf3 * cnt;
      reqWfScratch.Scientists += pre.wf4 * cnt;
    }
    const remForHab = maxArea - ctx.coreArea - prodArea - safeSto * ctx.stoArea;
    const hab = remForHab >= 0 ? solveMinAreaHousing(ctx, reqWfScratch, maxArea) : null;
    if (!hab || hab.totalArea > remForHab) {
      return undefined;
    }

    solveSparesForVec(vec);

    const built: BuiltGroupInput[] = new Array(specCount);
    for (let s = 0; s < specCount; s++) {
      const pre = prepared[s];
      const cnt = vec[s];
      if (!pre.needsQuantize) {
        let batches = 0;
        for (let i = 0; i < pre.metrics.length; i++) {
          batches += pre.metrics[i].minB + extraScratch[s][i];
        }
        const m = pre.mMetrics[0];
        built[s] = {
          building: pre.spec.building,
          count: cnt,
          efficiency: pre.eff,
          fertilityFactor: pre.fertilityFactor,
          lines: [
            {
              option: m.task.option,
              batches,
              req: pre.mReq[0],
              share: cnt > 0 ? batches / m.bpb / cnt : 0,
            },
          ],
        };
      } else {
        const mLen = pre.mMetrics.length;
        const mRaw = new Array<number>(mLen).fill(0);
        const mFloors = new Array<number>(mLen).fill(0);
        for (let i = 0; i < pre.metrics.length; i++) {
          const mi = pre.metricToMerged[i];
          mRaw[mi] += pre.metrics[i].minB + extraScratch[s][i];
          mFloors[mi] += pre.metrics[i].minB + bundleExtraScratch[s][i];
        }
        const finalBatches = quantizeGroupBatches(
          pre.mMetrics,
          mRaw,
          mFloors,
          cnt,
          pre.eff,
          sparesScratch[s],
          ctx.config.queueSlots,
        );
        const lines = new Array<{
          option: ChainRecipeOption;
          batches: number;
          req: number;
          share: number;
        }>(mLen);
        for (let i = 0; i < mLen; i++) {
          const m = pre.mMetrics[i];
          const batches = finalBatches[i];
          lines[i] = {
            option: m.task.option,
            batches,
            req: pre.mReq[i],
            share: cnt > 0 ? batches / m.bpb / cnt : 0,
          };
        }
        built[s] = {
          building: pre.spec.building,
          count: cnt,
          efficiency: pre.eff,
          fertilityFactor: pre.fertilityFactor,
          lines,
        };
      }
    }

    const base = buildPlannedBase(ctx, evalMeta, built, {
      experts: evalMeta.experts,
      isHybridMining: evalMeta.isHybridMining,
      targets: baseTargets,
      extDemandInit: new Map(baseExtDemand),
      habOverride: hab,
      stoOverride: safeSto,
      factors: evalMeta.plannedResourceFactors,
      fert,
      hasCorporateHq: hasCorpHq,
      maxArea,
      skipStorage: false,
    });
    materializedCache.set(key, base);
    return base;
  };

  return {
    specs,
    evalMeta,
    maxArea,
    fert,
    hasCorpHq,
    targetSet,
    demandSized,
    upstreamSpecIdxs,
    scoreVec,
    materialize,
  };
}

function fillBaseWithFixedStoUsingScorer(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  scorer: FixedStoScorer,
  sto: number,
  mode: 'profit' | 'output',
): ChainPlannedBase | undefined {
  const { specs, evalMeta, maxArea, fert, hasCorpHq, targetSet, demandSized, upstreamSpecIdxs } =
    scorer;
  const stoAreaUsed = safeInt(sto) * ctx.stoArea;
  const evalVec = (vec: readonly number[]) => scorer.scoreVec(vec, stoAreaUsed);
  const initVec = specs.map(s => s.count);
  let current = evalVec(initVec);
  if (!current) {
    return undefined;
  }
  const availArea = maxArea - ctx.coreArea - stoAreaUsed;
  const fitsVec = (vec: readonly number[]) => {
    let area = 0;
    const wf = createEmptyWorkforce();
    for (let i = 0; i < specs.length; i++) {
      area += vec[i] * specs[i].building.AreaCost;
      for (const tier of wfTiers) {
        wf[tier] += specs[i].building[tier] * vec[i];
      }
    }
    const hab = area <= availArea ? solveMinAreaHousing(ctx, wf, maxArea) : null;
    return hab !== null && area + hab.totalArea <= availArea;
  };

  if (specs.length === 1) {
    const sp = specs[0];
    // 非终端、非垂直束的单配方基地（典型如上游开采）只按需求配置建筑，
    // 不为了吃满面积上限而盲目扩产造成大量过剩。
    const maxBld = demandSized
      ? sp.count
      : Math.max(sp.count, Math.floor(availArea / Math.max(1, sp.building.AreaCost)));
    const maxR = bisectMax(sp.count, maxBld, n => evalVec([n]));
    const maxFit = maxR.val ? maxR.n : sp.count;
    const maxScore = maxR.val ?? current;
    if (mode === 'output') {
      return scorer.materialize([maxFit], sto);
    }
    let bestCount = maxScore.dailyProfit > current.dailyProfit + 1e-4 ? maxFit : sp.count;
    let bestScore = maxScore.dailyProfit > current.dailyProfit + 1e-4 ? maxScore : current;
    const cands = new Set<number>();
    for (let c = maxFit - 1; c >= Math.max(sp.count, maxFit - 4); c--) {
      cands.add(c);
    }
    if (hasPos(ctx.config.maxSurplusMarketShare) && sp.tasks.every(t => !t.isTarget)) {
      const eff = getBuildingEfficiency(
        ctx,
        sp.building,
        evalMeta.cogcIndustry,
        evalMeta.experts,
        fert,
        undefined,
        hasCorpHq,
      );
      let useful = 0;
      let hasCap = false;
      for (const t of sp.tasks) {
        const cap = getMarketSellCap(
          t.option.outputTicker,
          ctx.economics,
          ctx.config.maxSurplusMarketShare,
        );
        const opb = ((DAY_MS * eff) / t.option.recipe.DurationMs) * t.option.netOutput;
        if (opb > EPS) {
          hasCap = hasCap || cap !== undefined;
          useful += (t.minDailyOutput + (cap ?? 0)) / opb;
        }
      }
      if (hasCap) {
        const ctr = Math.max(sp.count, Math.min(maxFit, Math.floor(useful)));
        for (let d = -1; d <= 2; d++) {
          if (ctr + d >= sp.count && ctr + d <= maxFit) {
            cands.add(ctr + d);
          }
        }
      }
    }
    for (const c of cands) {
      const p = evalVec([c]);
      if (p && p.dailyProfit > bestScore.dailyProfit + 1e-4) {
        bestScore = p;
        bestCount = c;
      }
    }
    return scorer.materialize([bestCount], sto);
  }

  const bId = tasks[0]?.verticalBundleId;
  if (bId && tasks.every(t => t.verticalBundleId === bId && hasPos(t.verticalBatchPerUnit))) {
    const loads: number[] = [];
    let minSc = 0;
    let valid = true;
    for (const s of specs) {
      const eff = getBuildingEfficiency(
        ctx,
        s.building,
        evalMeta.cogcIndustry,
        evalMeta.experts,
        fert,
        undefined,
        hasCorpHq,
      );
      let l = 0;
      for (const t of s.tasks) {
        const bpb = (DAY_MS * eff) / t.option.recipe.DurationMs;
        if (bpb <= EPS) {
          valid = false;
          break;
        }
        l += t.verticalBatchPerUnit! / bpb;
        if (t.minDailyOutput > EPS && t.option.netOutput > EPS) {
          minSc = Math.max(minSc, t.minDailyOutput / t.option.netOutput / t.verticalBatchPerUnit!);
        }
      }
      if (!valid || l <= EPS) {
        valid = false;
        break;
      }
      loads.push(l);
    }
    if (valid) {
      if (maxArea - current.area < Math.min(...specs.map(s => s.building.AreaCost))) {
        return scorer.materialize(initVec, sto);
      }
      const apu = specs.reduce((s, sp, i) => s + loads[i] * sp.building.AreaCost, 0);
      const upper = apu > EPS ? availArea / apu : 0;
      const vecOf = (sc: number) =>
        specs.map((s, i) => Math.max(s.count, Math.ceil(sc * loads[i] - 1e-5)));
      let lo = minSc;
      let hi = Math.max(minSc, upper);
      let maxSc = minSc;
      // 有明确最低产出需求时按需求规模配平建筑，不用把剩余面积盲目铺满；
      // 无需求（探针/满基基准）时才扩展到面积上限。
      if (minSc <= EPS && fitsVec(vecOf(lo))) {
        for (let i = 0; i < 12; i++) {
          const mid = (lo + hi) * 0.5;
          if (fitsVec(vecOf(mid))) {
            maxSc = mid;
            lo = mid;
          } else {
            hi = mid;
          }
        }
      }
      const vecMax = vecOf(maxSc);
      const scales = [minSc, maxSc].filter(s => s > EPS);
      if (minSc <= EPS) {
        for (let j = 0; j < specs.length; j++) {
          for (let d = -1; d <= 1; d++) {
            const sc = vecMax[j] + d >= specs[j].count ? (vecMax[j] + d) / loads[j] : -1;
            if (sc >= minSc - EPS && sc <= upper + EPS) {
              scales.push(sc);
            }
          }
        }
      }
      const seen = new Set<string>();
      const evs: { vec: number[]; score: ScoredVecResult; out: number }[] = [];
      for (const vec of [initVec, ...scales.map(vecOf)]) {
        const sig = vec.join(',');
        if (!seen.has(sig) && fitsVec(vec)) {
          seen.add(sig);
          const p = evalVec(vec);
          if (p) {
            evs.push({ vec, score: p, out: p.targetOut });
          }
        }
      }
      if (evs.length > 0) {
        const byP = mode === 'profit' && evs.some(e => e.score.dailyProfit > EPS);
        evs.sort((a, b) => {
          const pd = b.score.dailyProfit - a.score.dailyProfit;
          const od = b.out - a.out;
          const f = byP ? pd : od;
          const s = byP ? od : pd;
          return Math.abs(f) > 1e-3 ? f : Math.abs(s) > 1e-4 ? s : b.score.area - a.score.area;
        });
        return scorer.materialize(evs[0].vec, sto);
      }
      return scorer.materialize(initVec, sto);
    }
  }
  if (demandSized) {
    return scorer.materialize(initVec, sto);
  }

  const counts = [...initVec];
  const trialVec = [...initVec];
  const minArea = Math.min(...specs.map(s => s.building.AreaCost));
  const trackOut = mode === 'output' && targetSet.size > 0;
  for (let iter = 0; iter < (specs.length >= 4 ? 25 : 40); iter++) {
    const rem = maxArea - current.area;
    if (rem < minArea) {
      break;
    }
    let bestNext: ScoredVecResult | undefined;
    let bestCounts: number[] | undefined;
    let bestKey: [number, number, number] = [-1, -Infinity, -Infinity];
    const curOut = trackOut ? current.targetOut : 0;
    const tryStep = (nc: readonly number[]) => {
      const next = evalVec(nc);
      if (!next) {
        return undefined;
      }
      const dP = next.dailyProfit - current!.dailyProfit;
      const dA = Math.max(1, next.area - current!.area);
      const dO = trackOut ? next.targetOut - curOut : 0;
      const k: [number, number, number] | undefined =
        dO > EPS ? [1, dO / dA, dP] : dP > 1e-4 ? [0, dP / dA, dP] : undefined;
      if (
        k &&
        (k[0] !== bestKey[0]
          ? k[0] > bestKey[0]
          : Math.abs(k[1] - bestKey[1]) > EPS
            ? k[1] > bestKey[1]
            : k[2] > bestKey[2])
      ) {
        bestKey = k;
        bestNext = next;
        bestCounts = [...nc];
      }
      return next;
    };
    for (let i = 0; i < specs.length; i++) {
      const uArea = specs[i].building.AreaCost;
      if (uArea > rem) {
        continue;
      }
      trialVec[i] = counts[i] + 1;
      const e1 = tryStep(trialVec);
      if (
        specs.length <= 3 &&
        e1 &&
        e1.dailyProfit <= current.dailyProfit + 1e-4 &&
        uArea * 2 <= rem
      ) {
        trialVec[i] = counts[i] + 2;
        tryStep(trialVec);
      }
      const upstreams = upstreamSpecIdxs[i];
      if (upstreams.length > 0) {
        trialVec[i] = counts[i] + 1;
        for (let ui = 0; ui < upstreams.length; ui++) {
          const si = upstreams[ui];
          if (uArea + specs[si].building.AreaCost <= rem) {
            trialVec[si] = counts[si] + 1;
            tryStep(trialVec);
            trialVec[si] = counts[si];
          }
        }
      }
      trialVec[i] = counts[i];
    }
    if (!bestNext || !bestCounts) {
      break;
    }
    current = bestNext;
    for (let i = 0; i < counts.length; i++) {
      counts[i] = bestCounts[i];
      trialVec[i] = bestCounts[i];
    }
  }
  return scorer.materialize(counts, sto);
}

export function fillBaseWithFixedSto(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  meta: BaseEvalMeta,
  sto: number,
  mode: 'profit' | 'output',
): ChainPlannedBase | undefined {
  const scorer = createFixedStoScorer(ctx, tasks, meta, mode);
  return scorer ? fillBaseWithFixedStoUsingScorer(ctx, tasks, scorer, sto, mode) : undefined;
}

export function packAndFillSingleBase(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  meta: BaseEvalMeta,
  expandMode: 'profit' | 'output',
  constraints?: Partial<BasePackingConstraints>,
): ChainPlannedBase | undefined {
  const maxArea = resolvePackingMaxArea(
    meta.maxArea,
    undefined,
    constraints,
    ctx.config.allowExpandExisting === true,
  );
  const cogcIndustry =
    constraints?.fixedCogc !== undefined ? constraints.fixedCogc : meta.cogcIndustry;
  const evalMeta: BaseEvalMeta =
    maxArea !== meta.maxArea || cogcIndustry !== meta.cogcIndustry
      ? { ...meta, maxArea, cogcIndustry }
      : meta;
  const scorer = createFixedStoScorer(ctx, tasks, evalMeta, expandMode);
  if (!scorer) {
    return undefined;
  }
  const manualSto = ctx.config.stoOverrides[evalMeta.key];
  if (manualSto !== undefined && Number.isFinite(manualSto) && manualSto >= 0) {
    for (let sto = Math.floor(manualSto); sto >= 0; sto--) {
      const fitted = fillBaseWithFixedStoUsingScorer(ctx, tasks, scorer, sto, expandMode);
      if (fitted) {
        return fitted;
      }
    }
    return undefined;
  }
  const base0 = fillBaseWithFixedStoUsingScorer(ctx, tasks, scorer, 0, expandMode);
  if (!base0) {
    return undefined;
  }
  let chosen: ChainPlannedBase | undefined = base0.storage.meetsTargetCycle ? base0 : undefined;
  const evals = [base0];
  if (!chosen) {
    const c1 = fillBaseWithFixedStoUsingScorer(ctx, tasks, scorer, 1, expandMode);
    if (c1) {
      evals.push(c1);
      if (c1.storage.meetsTargetCycle) {
        chosen = c1;
      } else {
        for (let lo = 2, hi = MAX_AUTO_STO; lo <= hi;) {
          const mid = (lo + hi) >> 1;
          const cand = fillBaseWithFixedStoUsingScorer(ctx, tasks, scorer, mid, expandMode);
          if (!cand) {
            hi = mid - 1;
            continue;
          }
          evals.push(cand);
          if (cand.storage.meetsTargetCycle) {
            chosen = cand;
            hi = mid - 1;
          } else {
            lo = mid + 1;
          }
        }
      }
    }
    chosen ??= evals.reduce((b, x) =>
      x.storage.cycleDays > b.storage.cycleDays + 0.1 ||
      (Math.abs(x.storage.cycleDays - b.storage.cycleDays) <= 0.1 && x.dailyProfit > b.dailyProfit)
        ? x
        : b,
    );
  }
  if (
    !ctx.config.fillLeftoverWithSto ||
    chosen.storage.cycleDays >= MAX_FREE_STO_CYCLE_DAYS ||
    ctx.stoArea <= 0
  ) {
    return chosen;
  }
  const optSto = optimizeStoCount({
    netFlows: chosen.netFlows,
    baseStorage: { weight: ctx.config.baseStorageWeight, volume: ctx.config.baseStorageVolume },
    getMaterialMass: ctx.economics.getMaterialMass,
    minStorageDays: ctx.config.minStorageDays,
    stoArea: ctx.stoArea,
    availableArea: maxArea - chosen.area,
    initialSto: chosen.stoCount,
    initialStorage: chosen.storage,
    fillLeftoverWithSto: true,
    ensureTargetCycle: false,
    maxAutoSto: MAX_AUTO_STO,
    maxFillSto: MAX_AUTO_STO + 4,
    maxFreeStoCycleDays: MAX_FREE_STO_CYCLE_DAYS,
  });
  if (optSto.addedSto <= 0) {
    return chosen;
  }
  const buildCost = chosen.buildCost + ctx.stoBuildCost * optSto.addedSto;
  return {
    ...chosen,
    stoCount: optSto.stoCount,
    stoArea: chosen.stoArea + ctx.stoArea * optSto.addedSto,
    area: chosen.area + ctx.stoArea * optSto.addedSto,
    buildCost,
    paybackDays: calcPaybackDays(buildCost, chosen.dailyProfit),
    storage: optSto.storage,
  };
}

const BENCHMARK_LRU_MAX_BUCKETS = 16;
const BENCHMARK_LRU_MAX_ENTRIES_PER_BUCKET = 512;

interface BenchPriceCheck {
  ticker: string;
  buy: number | undefined;
  sell: number | undefined;
  weight?: number;
  volume?: number;
  liqVol?: number;
  hasMmBuy?: boolean;
}

interface CachedBenchmarkEntry {
  benchmark: ChainRecipeBenchmark;
  checks: readonly BenchPriceCheck[];
}

interface BenchmarkBucket {
  staticTickers: readonly string[];
  entries: Map<string, CachedBenchmarkEntry>;
}

const benchmarkLru = new Map<string, BenchmarkBucket>();

export function clearBenchmarkCache(): void {
  benchmarkLru.clear();
  habCacheLru.clear();
}

function buildBenchmarkBucketKey(ctx: PackerContext): string {
  const c = ctx.config;
  const hq = c.companyHq;
  const hqSig = hq ? `${hq.faction ?? 'none'}:${hq.usedPermits}:${hq.totalPermits}` : 'none';
  const permits = resolveConfigAddedPermits(c);
  return [
    getObjectId(ctx.catalog),
    getObjectId(ctx.workforceNeeds),
    safeInt(c.defaultExperts),
    c.agricultureFertility ?? 'u',
    c.buildingCondition ?? 1,
    hqSig,
    permits,
    c.minStorageDays,
    c.baseStorageWeight,
    c.baseStorageVolume,
    c.fillLeftoverWithSto ? 1 : 0,
    c.maxSurplusMarketShare ?? 'u',
    c.queueSlots,
    c.planMode ?? 'new',
    c.allowExpandExisting ? 1 : 0,
  ].join('|');
}

function collectStaticBenchTickers(ctx: PackerContext): string[] {
  const tickers = new Set<string>(['MCG']);
  for (const wf of ctx.workforceNeeds) {
    for (const need of wf.Needs) {
      if (need.MaterialTicker) {
        tickers.add(need.MaterialTicker);
      }
    }
  }
  for (const ticker of ['CM', 'STO', ...ctx.housingOptionByTicker.keys()]) {
    const b = ctx.buildingByTicker.get(ticker);
    if (b) {
      for (const c of b.BuildingCosts) {
        if (c.CommodityTicker) {
          tickers.add(c.CommodityTicker);
        }
      }
    }
  }
  return [...tickers];
}

function getOrCreateBenchmarkBucket(ctx: PackerContext): BenchmarkBucket {
  const key = buildBenchmarkBucketKey(ctx);
  let bucket = benchmarkLru.get(key);
  if (bucket) {
    // Refresh LRU recency
    benchmarkLru.delete(key);
    benchmarkLru.set(key, bucket);
    return bucket;
  }
  if (benchmarkLru.size >= BENCHMARK_LRU_MAX_BUCKETS) {
    const oldest = benchmarkLru.keys().next().value;
    if (oldest !== undefined) {
      benchmarkLru.delete(oldest);
    }
  }
  bucket = {
    staticTickers: collectStaticBenchTickers(ctx),
    entries: new Map(),
  };
  benchmarkLru.set(key, bucket);
  return bucket;
}

function snapshotPriceChecks(
  ctx: PackerContext,
  opt: ChainRecipeOption,
  staticTickers: readonly string[],
  exact: boolean,
): BenchPriceCheck[] {
  const seen = new Set<string>(staticTickers);
  for (const c of opt.building.BuildingCosts) {
    if (c.CommodityTicker) {
      seen.add(c.CommodityTicker);
    }
  }
  for (const i of opt.recipe.Inputs) {
    if (i.CommodityTicker) {
      seen.add(i.CommodityTicker);
    }
  }
  for (const o of opt.recipe.Outputs) {
    if (o.CommodityTicker) {
      seen.add(o.CommodityTicker);
    }
  }
  const checkLiq = exact && hasPos(ctx.config.maxSurplusMarketShare);
  const checks: BenchPriceCheck[] = [];
  for (const ticker of seen) {
    const mass = exact ? ctx.economics.getMaterialMass(ticker) : undefined;
    const liq = checkLiq ? ctx.economics.getMarketLiquidity?.(ticker) : undefined;
    checks.push({
      ticker,
      buy: ctx.economics.getBuyPrice(ticker),
      sell: ctx.economics.getSellPrice(ticker),
      weight: mass?.weight,
      volume: mass?.volume,
      liqVol: liq?.dailyMarketVolume,
      hasMmBuy: liq?.hasMmBuy,
    });
  }
  return checks;
}

function priceChecksMatch(
  ctx: PackerContext,
  checks: readonly BenchPriceCheck[],
  exact: boolean,
): boolean {
  const checkLiq = exact && hasPos(ctx.config.maxSurplusMarketShare);
  for (let i = 0; i < checks.length; i++) {
    const c = checks[i];
    if (
      ctx.economics.getBuyPrice(c.ticker) !== c.buy ||
      ctx.economics.getSellPrice(c.ticker) !== c.sell
    ) {
      return false;
    }
    if (exact) {
      const mass = ctx.economics.getMaterialMass(c.ticker);
      if (mass?.weight !== c.weight || mass?.volume !== c.volume) {
        return false;
      }
      if (checkLiq) {
        const liq = ctx.economics.getMarketLiquidity?.(c.ticker);
        if (liq?.dailyMarketVolume !== c.liqVol || liq?.hasMmBuy !== c.hasMmBuy) {
          return false;
        }
      }
    }
  }
  return true;
}

export function benchmarkSingleRecipe(
  ctx: PackerContext,
  option: ChainRecipeOption,
  baseKey?: string,
  exact = baseKey !== undefined,
  constraints?: Partial<BasePackingConstraints>,
): ChainRecipeBenchmark {
  const farm = isFarmBuilding(option.building.Ticker);
  const retrofitMode = ctx.config.planMode === 'retrofit';
  const site =
    ctx.planetConstraints && (option.isExtraction || farm || retrofitMode || baseKey !== undefined)
      ? ctx.planetConstraints.resolveSite({
          extractsResources: option.isExtraction ? [option.outputTicker] : [],
          resourceTypes:
            option.isExtraction && option.extractionResourceType
              ? { [option.outputTicker]: option.extractionResourceType }
              : undefined,
          hasFarming: farm,
          cogcIndustry: option.expertise,
          baseKey,
        })
      : undefined;
  const maxArea = resolvePackingMaxArea(
    undefined,
    site,
    constraints,
    ctx.config.allowExpandExisting === true,
  );
  const opt =
    option.isExtraction && site?.resourceFactors[option.outputTicker] !== undefined
      ? withExtractionFactor(option, site.resourceFactors[option.outputTicker])
      : option;
  const fert = farm
    ? (site?.fertility ?? ctx.config.agricultureFertility)
    : ctx.config.agricultureFertility;
  const hasCorpHq = resolveSiteCorporateHq(ctx.config, site);
  const expC = Math.min(INDUSTRY_EXPERT_LIMIT, safeInt(ctx.config.defaultExperts));
  const experts: Record<string, number> =
    opt.expertise && expC > 0 ? { [opt.expertise]: expC } : {};
  const indSet =
    opt.expertise && opt.expertise !== 'GENERAL' ? new Set([opt.expertise]) : new Set<string>();
  const cogcIndustry =
    constraints?.fixedCogc !== undefined
      ? constraints.fixedCogc
      : site?.cogcIndustries !== undefined
        ? resolvePlanetBaseCogc(
            opt.expertise,
            site,
            indSet,
            collectBuildingWorkforceCogcs([opt.building]),
            false,
            retrofitMode,
          )
        : opt.expertise;

  const benchKey = baseKey ?? formatBaseKey({ kind: 'bench', scope: opt.id });
  const canUseCache =
    baseKey === undefined &&
    constraints === undefined &&
    !(ctx.planetConstraints && (option.isExtraction || farm) && !site) &&
    ctx.config.stoOverrides[benchKey] === undefined;
  let cacheBucket: BenchmarkBucket | undefined;
  let cacheEntryKey: string | undefined;
  if (canUseCache) {
    cacheBucket = getOrCreateBenchmarkBucket(ctx);
    cacheEntryKey = `${opt.id}|${opt.recipe.DurationMs}|${opt.netOutput}|${exact ? 1 : 0}|${maxArea}|${cogcIndustry}|${farm ? (fert ?? 'u') : ''}|${hasCorpHq ? 1 : 0}`;
    const hit = cacheBucket.entries.get(cacheEntryKey);
    if (hit && priceChecksMatch(ctx, hit.checks, exact)) {
      return hit.benchmark.option === opt ? hit.benchmark : { ...hit.benchmark, option: opt };
    }
  }

  const eff = getBuildingEfficiency(
    ctx,
    opt.building,
    cogcIndustry,
    experts,
    fert,
    opt.expertise,
    hasCorpHq,
  );
  const opb = ((DAY_MS * eff) / opt.recipe.DurationMs) * opt.netOutput;
  const batchEcon = cachedRecipeMargin(ctx, opt);
  const unpriced = [
    ...new Set([...batchEcon.unpriced, ...cachedBuildCost(ctx, opt.building).unpriced]),
  ];
  const mk = (
    cnt: number,
    out: number,
    profit: number,
    area: number,
    sto: number,
  ): ChainRecipeBenchmark => {
    const attr =
      opt.isMultiOutput && opt.outputTicker !== opt.primaryOutputTicker && profit > 0
        ? profit * opt.outputValueShare
        : profit;
    return {
      option: opt,
      dailyOutputPerBuilding: opb,
      fullBaseBuildings: cnt,
      fullBaseDailyOutput: out,
      fullBaseDailyProfit: profit,
      attributedDailyProfit: attr,
      fullBaseArea: area,
      fullBaseStoCount: sto,
      profitPerArea: area > 0 ? attr / area : -Infinity,
      outputPerArea: area > 0 ? out / area : 0,
      unpricedTickers: unpriced,
    };
  };
  const storeCache = (result: ChainRecipeBenchmark): ChainRecipeBenchmark => {
    if (cacheBucket && cacheEntryKey) {
      if (cacheBucket.entries.size >= BENCHMARK_LRU_MAX_ENTRIES_PER_BUCKET) {
        const oldest = cacheBucket.entries.keys().next().value;
        if (oldest !== undefined) {
          cacheBucket.entries.delete(oldest);
        }
      }
      cacheBucket.entries.set(cacheEntryKey, {
        benchmark: result,
        checks: snapshotPriceChecks(ctx, opt, cacheBucket.staticTickers, exact),
      });
    }
    return result;
  };
  if (
    batchEcon.unpriced.length > 0 ||
    (ctx.planetConstraints && (option.isExtraction || farm) && !site)
  ) {
    return mk(0, 0, -Infinity, 0, 0);
  }
  if (!exact) {
    const fitKey =
      maxArea === MAX_BASE_AREA ? opt.building.Ticker : `${opt.building.Ticker}@${maxArea}`;
    const fit = getOr(ctx.c.fit, fitKey, () => {
      const b = opt.building;
      const avail = maxArea - ctx.coreArea;
      const wfFor = (n: number) =>
        Object.fromEntries(wfTiers.map(t => [t, b[t] * n])) as Record<WfTier, number>;
      const r = bisectMax(1, Math.floor(avail / Math.max(1, b.AreaCost)), n => {
        const h = solveMinAreaHousing(ctx, wfFor(n), maxArea);
        return h && n * b.AreaCost + h.totalArea <= avail ? h : undefined;
      });
      return r.val
        ? {
            maxBuildings: r.n,
            area: ctx.coreArea + r.n * b.AreaCost + r.val.totalArea,
            dailyRepairs: (cachedBuildCost(ctx, b).cost * r.n) / BUILDING_DEGRADATION_DAYS,
            wfConsumption: cachedWfCost(ctx, workforceToBilledCounts(wfFor(r.n))).consumption,
          }
        : null;
    });
    if (!fit) {
      return storeCache(mk(0, 0, -Infinity, 0, 0));
    }
    const batches = fit.maxBuildings * ((DAY_MS * eff) / opt.recipe.DurationMs);
    const outs = new Map<string, number>();
    const ins = new Map<string, number>();
    addRecipeFlows(opt.recipe, batches, outs, ins);
    const cash = calcProductionCashflow(outs, ins, fit.wfConsumption, ctx.economics);
    return storeCache(
      mk(
        fit.maxBuildings,
        batches * opt.netOutput,
        cash.revenue - cash.materialCost - cash.workforceCost - fit.dailyRepairs,
        fit.area,
        0,
      ),
    );
  }
  const base = packAndFillSingleBase(
    ctx,
    [{ option: opt, minDailyOutput: 0, isTarget: true }],
    {
      key: benchKey,
      index: 0,
      label: opt.outputTicker,
      industry: opt.expertise,
      isHybridMining: false,
      cogcIndustry,
      experts,
      fertilityOverride: farm ? site?.fertility : undefined,
      plannedResourceFactors: site?.resourceFactors,
      hasCorporateHq: hasCorpHq,
      maxArea,
    },
    'output',
    constraints,
  );
  if (!base) {
    return storeCache(mk(0, 0, -Infinity, 0, 0));
  }
  const line = base.production.flatMap(p => p.lines).find(l => l.option.id === opt.id);
  return storeCache(
    mk(
      base.production[0]?.count ?? 0,
      line?.dailyNetOutput ?? 0,
      base.dailyProfit,
      base.area,
      base.stoCount,
    ),
  );
}
