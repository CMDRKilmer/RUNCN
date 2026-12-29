import { EXPERTISE_LABELS } from '@src/core/experts';
import {
  BUILDING_DEGRADATION_DAYS,
  calcFertilityFactor,
  calcRequiredPermits,
  planEfficiencyBreakdown,
  type PlanCompanyHq,
  type PlanEfficiencyBreakdown,
} from '@src/features/XIT/PLAN/plan-production';
import { envMaterials, type PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import { HABITATION_FALLBACK, wfTiers, type WfTier } from '@src/features/XIT/PLAN/plan-housing';
import type { FioBuilding, FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import {
  BASE_EXPERT_LIMIT,
  INDUSTRY_EXPERT_LIMIT,
} from '@src/features/XIT/IND/industry-efficiency';
import { computeBaseStorage, getStoArea } from './chain-storage';
import {
  buildProductionRecipeOptions,
  createExtractionRecipeOption,
  withExtractionFactor,
} from './chain-recipes';
import {
  CORE_MODULE_AREA_FALLBACK,
  MAX_BASE_AREA,
  MAX_FREE_STO_CYCLE_DAYS,
  type ChainBaseManualEdit,
  type ChainBaseProductionGroup,
  type ChainManualProductionGroup,
  type ChainBaseRecipeLine,
  type ChainBaseSiteSpec,
  type ChainConfig,
  type ChainEconomics,
  type ChainExistingSite,
  type ChainPlanMode,
  type ChainPlanetConstraints,
  type ChainPlannedBase,
  type ChainRecipeBenchmark,
  type ChainRecipeOption,
  type ChainStorageSummary,
  type ExtractableResourceType,
} from './chain-types';

const DAY_MS = 86_400_000;
const EPS = 1e-8;
const MAX_AUTO_STO = 8;
const SINGLE_HAB = ['HB1', 'HB2', 'HB3', 'HB4', 'HB5'] as const;
const DUAL_HAB = ['HBB', 'HBC', 'HBM', 'HBL'] as const;
const BLD_TO_RES: Readonly<Record<string, ExtractableResourceType>> = {
  EXT: 'MINERAL',
  RIG: 'LIQUID',
  COL: 'GASEOUS',
};
const ZERO_WF: Record<WfTier, number> = {
  Pioneers: 0,
  Settlers: 0,
  Technicians: 0,
  Engineers: 0,
  Scientists: 0,
};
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
export const STANDARD_ROCKY_ENV: PlanetEnv = {
  surface: true,
  gravity: 1,
  pressure: 1,
  temperature: 20,
};
export const WORKFORCE_COGC_CODES = [
  'WORKFORCE_PIONEERS',
  'WORKFORCE_SETTLERS',
  'WORKFORCE_TECHNICIANS',
  'WORKFORCE_ENGINEERS',
  'WORKFORCE_SCIENTISTS',
] as const;

export interface PackingTask {
  option: ChainRecipeOption;
  minDailyOutput: number;
  isTarget: boolean;
  /** 纯“按基地数”终端产物（且未被链内其它产线消耗）的精确目标基地数。 */
  targetBaseCount?: number;
  verticalBundleId?: string;
  verticalBatchPerUnit?: number;
}
type HabOpt = { ticker: string; area: number; caps: Record<WfTier, number> };
type HousingSol = {
  housing: { ticker: string; count: number; area: number }[];
  totalArea: number;
  providedWorkforce: Record<WfTier, number>;
  buildCost: number;
};
type BuildingSpec = { building: FioBuilding; count: number; tasks: PackingTask[] };
type BaseEvalMeta = {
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
};
type BuiltGroupInput = {
  building: FioBuilding;
  count: number;
  efficiency: number;
  fertilityFactor: number;
  lines: { option: ChainRecipeOption; batches: number; req: number; share: number }[];
};
type SingleFit = {
  maxBuildings: number;
  area: number;
  dailyRepairs: number;
  wfConsumption: Record<string, number>;
};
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
  verticalProbeCache: Map<string, number | null>;
  c: {
    bc: Map<string, { cost: number; unpriced: string[] }>;
    rm: Map<string, { revenue: number; materialCost: number; margin: number; unpriced: string[] }>;
    hab: Map<string, HousingSol | null>;
    wf: Map<string, { cost: number; consumption: Record<string, number> }>;
    fit: Map<string, SingleFit | null>;
    probe: Map<string, ChainPlannedBase | null>;
    grp: Map<string, ChainPlannedBase[]>;
    eff: Map<string, number>;
  };
}

const emptyWf = () => ({ ...ZERO_WF });
const wfCounts = (n: Record<WfTier, number>): Record<string, number> => ({
  PIONEER: n.Pioneers,
  SETTLER: n.Settlers,
  TECHNICIAN: n.Technicians,
  ENGINEER: n.Engineers,
  SCIENTIST: n.Scientists,
});
const isFarm = (t: string) => t === 'FRM' || t === 'ORC';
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
const calcStorage = (ctx: PackerContext, net: ReadonlyMap<string, number>, sto: number) =>
  computeBaseStorage(
    net,
    sto,
    { weight: ctx.config.baseStorageWeight, volume: ctx.config.baseStorageVolume },
    ctx.economics.getMaterialMass,
    ctx.config.minStorageDays,
  );
const configTargets = (c: ChainConfig) =>
  new Set(
    c.targets && c.targets.length > 0
      ? c.targets.map(t => t.ticker.trim().toUpperCase())
      : [c.targetTicker.trim().toUpperCase()],
  );
const fitsQueueSlots = (tasks: readonly PackingTask[], limit: number) => {
  const byB = new Map<string, Set<string>>();
  for (const t of tasks) {
    const s = getOr(byB, t.option.building.Ticker, () => new Set());
    if (s.add(t.option.id).size > limit) {
      return false;
    }
  }
  return true;
};
const sumPriced = (
  items: readonly { CommodityTicker: string; Amount: number }[],
  getP: (t: string) => number | undefined,
  unpriced: string[],
) => {
  let tot = 0;
  for (const it of items) {
    if (it.CommodityTicker && it.Amount > 0) {
      const p = getP(it.CommodityTicker);
      if (p === undefined) {
        unpriced.push(it.CommodityTicker);
      } else {
        tot += p * it.Amount;
      }
    }
  }
  return tot;
};
export function addRecipeFlows(
  recipe: FioRecipe,
  batches: number,
  outs: Map<string, number>,
  ins: Map<string, number>,
  net?: Map<string, number>,
) {
  for (const o of recipe.Outputs) {
    if (o.CommodityTicker && o.Amount > 0) {
      addMap(outs, o.CommodityTicker, o.Amount * batches);
      if (net) {
        addMap(net, o.CommodityTicker, o.Amount * batches);
      }
    }
  }
  for (const i of recipe.Inputs) {
    if (i.CommodityTicker && i.Amount > 0) {
      addMap(ins, i.CommodityTicker, i.Amount * batches);
      if (net) {
        addMap(net, i.CommodityTicker, -i.Amount * batches);
      }
    }
  }
}
const subtractIntra = (req: Map<string, number>, ins: ReadonlyMap<string, number>) => {
  for (const [t, amt] of req) {
    const rem = amt - (ins.get(t) ?? 0);
    if (rem > EPS) {
      req.set(t, rem);
    } else {
      req.delete(t);
    }
  }
};

export function calcBuildingBuildCost(
  building: FioBuilding,
  economics: ChainEconomics,
  env: PlanetEnv = STANDARD_ROCKY_ENV,
) {
  const unpriced: string[] = [];
  let cost = sumPriced(building.BuildingCosts, t => economics.getBuyPrice(t), unpriced);
  for (const [t, a] of Object.entries(envMaterials(building.AreaCost, env))) {
    cost += (economics.getBuyPrice(t) ?? 0) * a;
  }
  return { cost, unpriced };
}
export function calcRecipeBatchMargin(option: ChainRecipeOption, economics: ChainEconomics) {
  const unpriced: string[] = [];
  const revenue = sumPriced(option.recipe.Outputs, t => economics.getSellPrice(t), unpriced);
  const materialCost = sumPriced(option.recipe.Inputs, t => economics.getBuyPrice(t), unpriced);
  return { revenue, materialCost, margin: revenue - materialCost, unpriced };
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
    () => {
      const consumption: Record<string, number> = {};
      for (const e of ctx.workforceNeeds) {
        const c = billed[e.WorkforceType] ?? 0;
        if (c > 0) {
          for (const n of e.Needs) {
            if (n.Amount > 0) {
              consumption[n.MaterialTicker] =
                (consumption[n.MaterialTicker] ?? 0) + (n.Amount * c) / 100;
            }
          }
        }
      }
      return {
        cost: Object.entries(consumption).reduce(
          (s, [t, a]) => s + (ctx.economics.getBuyPrice(t) ?? 0) * a,
          0,
        ),
        consumption,
      };
    },
  );

export function getMarketSellCap(
  ticker: string,
  economics: ChainEconomics,
  maxShare: number | undefined,
): number | undefined {
  const liq = hasPos(maxShare) ? economics.getMarketLiquidity?.(ticker) : undefined;
  return !liq ||
    liq.hasMmBuy === true ||
    liq.dailyMarketVolume === undefined ||
    !Number.isFinite(liq.dailyMarketVolume)
    ? undefined
    : Math.max(0, liq.dailyMarketVolume * maxShare!);
}
export function calcUnabsorbableSurplusValue(
  outs: ReadonlyMap<string, number>,
  ins: ReadonlyMap<string, number>,
  extDemand: ReadonlyMap<string, number>,
  targets: ReadonlySet<string>,
  econ: ChainEconomics,
  maxShare: number | undefined,
  wfCons?: Readonly<Record<string, number>>,
): number {
  if (!hasPos(maxShare)) {
    return 0;
  }
  let total = 0;
  for (const [t, outAmt] of outs) {
    if (targets.has(t)) {
      continue;
    }
    const surplus =
      outAmt - (ins.get(t) ?? 0) - (wfCons?.[t] ?? 0) - Math.max(0, extDemand.get(t) ?? 0);
    const cap = surplus > EPS ? getMarketSellCap(t, econ, maxShare) : undefined;
    if (cap !== undefined && surplus > cap + EPS) {
      total += (surplus - cap) * Math.max(0, econ.getSellPrice(t) ?? 0);
    }
  }
  return total;
}
export function calcProductionCashflow(
  outs: ReadonlyMap<string, number>,
  ins: ReadonlyMap<string, number>,
  wfCons: Readonly<Record<string, number>>,
  econ: ChainEconomics,
) {
  let revenue = 0;
  let materialCost = 0;
  let workforceCost = 0;
  for (const [t, outAmt] of outs) {
    if (outAmt > EPS) {
      const sp = econ.getSellPrice(t) ?? 0;
      const selfIn = Math.min(outAmt, Math.max(0, ins.get(t) ?? 0));
      revenue += outAmt * sp;
      materialCost += selfIn * sp;
      workforceCost += Math.min(outAmt - selfIn, Math.max(0, wfCons[t] ?? 0)) * sp;
    }
  }
  for (const [t, inAmt] of ins) {
    const net = inAmt - Math.min(inAmt, Math.max(0, outs.get(t) ?? 0));
    if (net > EPS) {
      materialCost += net * (econ.getBuyPrice(t) ?? 0);
    }
  }
  for (const [t, wfAmt] of Object.entries(wfCons)) {
    const remOut = Math.max(0, Math.max(0, outs.get(t) ?? 0) - Math.max(0, ins.get(t) ?? 0));
    const net = wfAmt - Math.min(remOut, wfAmt);
    if (net > EPS) {
      workforceCost += net * (econ.getBuyPrice(t) ?? 0);
    }
  }
  return { revenue, materialCost, workforceCost };
}

function buildHousingSol(
  ctx: PackerContext,
  entries: Iterable<readonly [string, number]>,
): HousingSol {
  const housing: { ticker: string; count: number; area: number }[] = [];
  const providedWorkforce = emptyWf();
  let totalArea = 0;
  let buildCost = 0;
  for (const [ticker, raw] of entries) {
    const count = safeInt(raw);
    const opt = count > 0 ? ctx.housingOptionByTicker.get(ticker) : undefined;
    if (!opt) {
      continue;
    }
    housing.push({ ticker, count, area: opt.area * count });
    totalArea += opt.area * count;
    for (const tier of wfTiers) {
      providedWorkforce[tier] += (opt.caps[tier] ?? 0) * count;
    }
    const fb = ctx.buildingByTicker.get(ticker);
    if (fb) {
      buildCost += cachedBuildCost(ctx, fb).cost * count;
    }
  }
  return { housing, totalArea, providedWorkforce, buildCost };
}
function solveMinAreaHousing(ctx: PackerContext, req: Record<WfTier, number>): HousingSol | null {
  const def = wfTiers.map(t => Math.max(0, Math.ceil(req[t])));
  const nz = def.reduce<number[]>((a, d, i) => (d > 0 ? [...a, i] : a), []);
  if (nz.length === 0) {
    return { housing: [], totalArea: 0, providedWorkforce: emptyWf(), buildCost: 0 };
  }
  const key = def.join(',');
  const hit = ctx.c.hab.get(key);
  if (hit !== undefined) {
    return hit;
  }
  if (nz.length === 1) {
    const s = ctx.housingOptionByTicker.get(SINGLE_HAB[nz[0]]);
    const cap = s?.caps[wfTiers[nz[0]]] ?? 0;
    if (s && cap > 0) {
      const sc = Math.ceil(def[nz[0]] / cap);
      const sol = sc * s.area <= MAX_BASE_AREA ? buildHousingSol(ctx, [[s.ticker, sc]]) : null;
      ctx.c.hab.set(key, sol);
      return sol;
    }
  }
  type Dp = { area: number; pop: number; sc: number[]; dc: number[] };
  let states = new Map<number, Dp>([[def[0], { area: 0, pop: 0, sc: [], dc: [] }]]);
  for (let t = 0; t < 5; t++) {
    const sOpt = ctx.housingOptionByTicker.get(SINGLE_HAB[t]);
    const sCap = sOpt?.caps[wfTiers[t]] ?? 0;
    const dOpt = t < 4 ? ctx.housingOptionByTicker.get(DUAL_HAB[t]) : undefined;
    const dA = dOpt?.caps[wfTiers[t]] ?? 0;
    const dB = dOpt && t < 4 ? (dOpt.caps[wfTiers[t + 1]] ?? 0) : 0;
    const nextDef = t < 4 ? def[t + 1] : 0;
    const next = new Map<number, Dp>();
    for (const [remT, st] of states) {
      const maxD =
        dOpt && dOpt.area > 0 && (remT > 0 || nextDef > 0)
          ? Math.min(
              Math.floor((MAX_BASE_AREA - st.area) / dOpt.area),
              Math.max(dA > 0 ? Math.ceil(remT / dA) : 0, dB > 0 ? Math.ceil(nextDef / dB) : 0),
            )
          : 0;
      for (let dc = 0; dc <= maxD; dc++) {
        const after = Math.max(0, remT - dc * dA);
        if (after > 0 && (!sOpt || sCap <= 0)) {
          continue;
        }
        const sc = after > 0 && sOpt ? Math.ceil(after / sCap) : 0;
        const area = st.area + (dOpt ? dc * dOpt.area : 0) + (sOpt ? sc * sOpt.area : 0);
        if (area > MAX_BASE_AREA) {
          continue;
        }
        const pop = st.pop + dc * (dA + dB) + sc * sCap;
        const rem = t < 4 ? Math.max(0, nextDef - dc * dB) : 0;
        const prev = next.get(rem);
        if (!prev || area < prev.area || (area === prev.area && pop < prev.pop)) {
          next.set(rem, { area, pop, sc: [...st.sc, sc], dc: t < 4 ? [...st.dc, dc] : st.dc });
        }
      }
    }
    states = next;
    if (states.size === 0) {
      ctx.c.hab.set(key, null);
      return null;
    }
  }
  const best = states.get(0);
  const sol = best
    ? buildHousingSol(ctx, [
        ...SINGLE_HAB.map((t, i) => [t, best.sc[i] ?? 0] as const),
        ...DUAL_HAB.map((t, i) => [t, best.dc[i] ?? 0] as const),
      ])
    : null;
  ctx.c.hab.set(key, sol);
  return sol;
}

export function createPackerContext(
  catalog: readonly FioBuilding[],
  workforceNeeds: readonly WorkforceNeed[],
  economics: ChainEconomics,
  config: ChainConfig,
  planetConstraints?: ChainPlanetConstraints,
): PackerContext {
  const buildingByTicker = new Map(catalog.map(b => [b.Ticker, b]));
  const habMap = new Map<string, HabOpt>(
    catalog
      .filter(b => HABITATION_FALLBACK[b.Ticker] !== undefined)
      .map(b => [
        b.Ticker,
        {
          ticker: b.Ticker,
          area: b.AreaCost,
          caps: Object.fromEntries(
            wfTiers.map(t => [t, HABITATION_FALLBACK[b.Ticker][t] ?? 0]),
          ) as Record<WfTier, number>,
        },
      ]),
  );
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
  return {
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
    verticalProbeCache: new Map(),
    c: {
      bc: new Map(),
      rm: new Map(),
      hab: new Map(),
      wf: new Map(),
      fit: new Map(),
      probe: new Map(),
      grp: new Map(),
      eff: new Map(),
    },
  };
}

export const isWorkforceCogc = (code: string) => code.startsWith('WORKFORCE_');

export function resolveConfigAddedPermits(
  config: Pick<ChainConfig, 'planMode' | 'companyHqAddedPermits'>,
): number {
  if (config.companyHqAddedPermits !== undefined && Number.isFinite(config.companyHqAddedPermits)) {
    return Math.max(0, Math.floor(config.companyHqAddedPermits));
  }
  return config.planMode === 'retrofit' ? 0 : 1;
}

export function calcBasesAddedPermits(
  bases: readonly Pick<ChainPlannedBase, 'area'>[],
  planMode?: ChainPlanMode,
): number {
  if (planMode === 'retrofit') {
    return 0;
  }
  return bases.reduce((sum, b) => sum + calcRequiredPermits(b.area), 0);
}

export function withAddedPermits(ctx: PackerContext, addedPermits: number): PackerContext {
  const safe = Math.max(0, Math.floor(addedPermits));
  return {
    ...ctx,
    config: { ...ctx.config, companyHqAddedPermits: safe },
    verticalProbeCache: new Map(),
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
}
export const cogcCodeToProgramType = (code?: string) =>
  !code || code === 'GENERAL'
    ? undefined
    : code.startsWith('WORKFORCE_') || code.startsWith('ADVERTISING_')
      ? code
      : `ADVERTISING_${code}`;
export const cogcProgramTypeToCode = (p?: string) =>
  !p
    ? undefined
    : p.startsWith('ADVERTISING_')
      ? p.slice(12) || undefined
      : p.startsWith('WORKFORCE_')
        ? p
        : undefined;
export const calcBuildingCogcFactor = (b: FioBuilding | undefined, cogc: string) =>
  !cogc || cogc === 'GENERAL' || !b
    ? 1
    : isWorkforceCogc(cogc)
      ? wfTiers.some(t => b[t] > 0 && cogc === `WORKFORCE_${t.toUpperCase()}`)
        ? 1.1
        : 1
      : b.Expertise === cogc
        ? 1.25
        : 1;
export const collectBuildingWorkforceCogcs = (buildings: readonly FioBuilding[]) =>
  new Set(
    buildings.flatMap(b => wfTiers.filter(t => b[t] > 0).map(t => `WORKFORCE_${t.toUpperCase()}`)),
  );
export const collectBaseCogcBonusCodes = (
  base: Pick<ChainPlannedBase, 'production'>,
): Set<string> => {
  const buildings = base.production
    .filter(g => g.count > 0 && g.lines.some(l => l.dailyBatches > 1e-6))
    .map(g => g.building);
  const codes = collectBuildingWorkforceCogcs(buildings);
  for (const b of buildings) {
    if (b.Expertise && b.Expertise !== 'GENERAL') {
      codes.add(b.Expertise);
    }
  }
  return codes;
};

export function calcChainEfficiencyBreakdown(
  expertise: string,
  cogcIndustry: string,
  experts: Readonly<Record<string, number>>,
  building?: FioBuilding,
  agricultureFertility?: number,
  companyHq?: PlanCompanyHq,
  corporateHq?: boolean,
  buildingCondition = 1,
  addedPermits = 1,
): PlanEfficiencyBreakdown {
  const condition =
    Number.isFinite(buildingCondition) && buildingCondition >= 0
      ? Math.min(1, buildingCondition)
      : 1;
  const bd = planEfficiencyBreakdown(
    expertise === 'GENERAL' ? null : expertise,
    experts as Record<string, number>,
    cogcIndustry === 'GENERAL' ? '' : cogcIndustry,
    {
      building,
      buildingTicker: building?.Ticker,
      fertility: agricultureFertility,
      companyHq,
      addedPermits,
      corporateHq,
    },
  );
  return { ...bd, total: bd.total * condition };
}

export const isCorporateHqPlanet = (
  planetId: string | undefined,
  corporateHqPlanetId: string | undefined,
): boolean => {
  const hq = corporateHqPlanetId?.trim().toUpperCase();
  return Boolean(hq && planetId && planetId.trim().toUpperCase() === hq);
};
export const resolveSiteCorporateHq = (
  config: Pick<ChainConfig, 'corporateHq' | 'corporateHqPlanetId'>,
  site?: Pick<ChainBaseSiteSpec, 'planetId' | 'hasCorporateHq'>,
): boolean => {
  const hq = config.corporateHqPlanetId?.trim().toUpperCase();
  if (hq) {
    return (
      site?.hasCorporateHq === true ||
      (site?.planetId !== undefined && site.planetId.trim().toUpperCase() === hq)
    );
  }
  return site?.hasCorporateHq ?? config.corporateHq === true;
};

const effOf = (
  ctx: PackerContext,
  b: FioBuilding,
  cogc: string,
  experts: Readonly<Record<string, number>>,
  fert: number | undefined,
  exp = b.Expertise ?? 'GENERAL',
  hasCorpHq = resolveSiteCorporateHq(ctx.config),
) => {
  const fKey = isFarm(b.Ticker)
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
};
const applySiteToTasks = (tasks: readonly PackingTask[], site?: ChainBaseSiteSpec) =>
  !site
    ? [...tasks]
    : tasks.map(t => {
        const f = t.option.isExtraction ? site.resourceFactors[t.option.outputTicker] : undefined;
        return hasPos(f) ? { ...t, option: withExtractionFactor(t.option, f) } : t;
      });

export function resolvePlanetBaseCogc(
  requestedCogc: string,
  site?: ChainBaseSiteSpec,
  baseInds?: ReadonlySet<string>,
  baseWfCogcs?: ReadonlySet<string>,
  isDual = true,
  retrofit = false,
): string {
  const list = site?.cogcIndustries;
  if (list === undefined) {
    return requestedCogc;
  }
  if (retrofit) {
    // 改造模式落点已固定：直接采用该现有基地当前实际生效的 CoGC。
    // 即使该 CoGC 与产线不匹配，也要如实暴露给评估与 UI，避免把目标 CoGC
    // 当作实际加成。
    if (list.length === 0) {
      return '';
    }
    return (
      (requestedCogc && list.includes(requestedCogc) ? requestedCogc : undefined) ??
      (baseInds && list.find(c => baseInds.has(c))) ??
      (baseWfCogcs && list.find(c => isWorkforceCogc(c) && baseWfCogcs.has(c))) ??
      list[0]
    );
  }
  if (requestedCogc && list.includes(requestedCogc)) {
    return requestedCogc;
  }
  const wf = baseWfCogcs && list.find(c => isWorkforceCogc(c) && baseWfCogcs.has(c));
  if (!isDual) {
    // 单行业基地保留目标 CoGC；落星没有该 CoGC 时由落地评估和 UI 提示不生效，
    // 不能拿星球上无关行业的 CoGC 覆盖，否则会误判效率并导出错误 CoGC。
    // 若本星有确实作用于该基地人口的教育 CoGC，则采用该实际可生效的加成。
    return wf ?? requestedCogc;
  }
  return (baseInds && list.find(c => baseInds.has(c))) ?? wf ?? '';
}

function summarizeSiteReq(tasks: readonly PackingTask[]) {
  const res = new Set<string>();
  const resourceTypes: Record<string, ExtractableResourceType> = {};
  let hasFarming = false;
  for (const t of tasks) {
    if (t.option.isExtraction) {
      res.add(t.option.outputTicker);
      if (t.option.extractionResourceType) {
        resourceTypes[t.option.outputTicker] = t.option.extractionResourceType;
      }
    }
    hasFarming = hasFarming || isFarm(t.option.building.Ticker);
  }
  return { extractsResources: [...res], resourceTypes, hasFarming };
}

function calcFinancials(
  ctx: PackerContext,
  outs: ReadonlyMap<string, number>,
  ins: ReadonlyMap<string, number>,
  wfCons: Readonly<Record<string, number>>,
  extDemand: ReadonlyMap<string, number>,
  targets: ReadonlySet<string>,
  repairs: number,
  buildCost: number,
) {
  const {
    revenue: grossRevenue,
    materialCost,
    workforceCost,
  } = calcProductionCashflow(outs, ins, wfCons, ctx.economics);
  const unabs = calcUnabsorbableSurplusValue(
    outs,
    ins,
    extDemand,
    targets,
    ctx.economics,
    ctx.config.maxSurplusMarketShare,
    wfCons,
  );
  const revenue = Math.max(0, grossRevenue - unabs);
  const finDailyProfit = grossRevenue - materialCost - workforceCost - repairs;
  const dailyProfit = revenue - materialCost - workforceCost - repairs;
  return {
    revenue,
    grossRevenue,
    materialCost,
    workforceCost,
    dailyProfit,
    finDailyProfit,
    paybackDays: dailyProfit > 0 && buildCost > 0 ? buildCost / dailyProfit : undefined,
    unabsorbableSurplusValue: unabs > EPS ? unabs : undefined,
  };
}

/** 统一核心：由产线批次汇总面积、人口、物流、折旧、收支与仓储（evaluateBaseLayout & applyManualBaseEdit 共用） */
function buildPlannedBase(
  ctx: PackerContext,
  shell: Pick<ChainPlannedBase, 'key' | 'index' | 'label' | 'industry' | 'cogcIndustry'> &
    Partial<ChainPlannedBase>,
  groups: readonly BuiltGroupInput[],
  opts: {
    experts: Record<string, number>;
    isHybridMining: boolean;
    targets: ReadonlySet<string>;
    extDemandInit?: Map<string, number>;
    habOverride?: HousingSol;
    stoOverride?: number;
    autoSto?: boolean;
    factors?: Readonly<Record<string, number>>;
    fert?: number;
    hasCorporateHq?: boolean;
    skipStorage?: boolean;
    manual?: boolean;
  },
): ChainPlannedBase {
  const reqWf = emptyWf();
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
      hasFarming = hasFarming || isFarm(g.building.Ticker);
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
      if (!opts.manual && l.batches <= EPS) {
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
      const prev = !opts.manual ? idxByOpt.get(l.option.id) : undefined;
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
  if (opts.manual) {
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
    solveMinAreaHousing(ctx, reqWf) ??
    buildHousingSol(
      ctx,
      SINGLE_HAB.flatMap((t, i) => {
        const d = Math.max(0, Math.ceil(reqWf[wfTiers[i]]));
        const s = ctx.housingOptionByTicker.get(t);
        const cap = s?.caps[wfTiers[i]] ?? 0;
        return d > 0 && s && cap > 0 ? [[t, Math.ceil(d / cap)] as const] : [];
      }),
    );
  const billedWorkforce = wfCounts(reqWf);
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
    MAX_BASE_AREA - areaNoSto >= ctx.stoArea
  ) {
    const maxSto = Math.floor((MAX_BASE_AREA - areaNoSto) / ctx.stoArea);
    let st = calcStorage(ctx, netFlows, 0);
    for (let s = 1; !st.meetsTargetCycle && s <= Math.min(MAX_AUTO_STO, maxSto); s++) {
      st = calcStorage(ctx, netFlows, (stoCount = s));
    }
    while (
      ctx.config.fillLeftoverWithSto &&
      stoCount < Math.min(MAX_AUTO_STO + 4, maxSto) &&
      st.cycleDays < MAX_FREE_STO_CYCLE_DAYS
    ) {
      st = calcStorage(ctx, netFlows, ++stoCount);
    }
    computedStorage = st;
  }

  const totalArea = areaNoSto + stoCount * ctx.stoArea;
  const buildCost = ctx.coreBuildCost + ctx.stoBuildCost * stoCount + hab.buildCost + prodBuildCost;
  if (!opts.manual) {
    subtractIntra(extDemand, ins);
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
  const experts = opts.manual
    ? opts.experts
    : Object.fromEntries(Object.entries(opts.experts).filter(([i, c]) => c > 0 && indSet.has(i)));
  const totExp = Object.values(experts).reduce((s, c) => s + c, 0);
  const warnings = opts.manual
    ? [
        totalArea > MAX_BASE_AREA ? `面积超限 (${totalArea}/${MAX_BASE_AREA})` : '',
        wfTiers.some(t => hab.providedWorkforce[t] < reqWf[t]) ? '住房容量不足' : '',
        totExp > BASE_EXPERT_LIMIT ? `专家总数超过单基地上限 (${totExp}/${BASE_EXPERT_LIMIT})` : '',
      ].filter(Boolean)
    : undefined;
  return {
    ...shell,
    industry:
      opts.manual && indSet.size > 0 && !indSet.has(shell.industry)
        ? industries[0]
        : shell.industry,
    industries,
    isHybridMining: (opts.manual || opts.isHybridMining) && extracts.size > 0 && indSet.size > 1,
    experts,
    area: totalArea,
    maxArea: MAX_BASE_AREA,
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
    isVerticalLine: opts.manual ? isBaseVerticalLineProduction(production) : shell.isVerticalLine,
    isManuallyEdited: opts.manual ? true : shell.isManuallyEdited,
    editWarnings: warnings && warnings.length > 0 ? warnings : undefined,
    producedTickers: [...produced],
  };
}

function finalizeStorage(ctx: PackerContext, base: ChainPlannedBase): ChainPlannedBase {
  if (base.storage !== EMPTY_STORAGE) {
    return base;
  }
  const net = new Map<string, number>();
  const o = new Map<string, number>();
  const i = new Map<string, number>();
  for (const g of base.production) {
    for (const l of g.lines) {
      if (l.dailyBatches > EPS) {
        addRecipeFlows(l.option.recipe, l.dailyBatches, o, i, net);
      }
    }
  }
  for (const [t, a] of Object.entries(base.workforceConsumption)) {
    if (a > 0) {
      addMap(net, t, -a);
    }
  }
  base.netFlows = net;
  base.storage = calcStorage(ctx, net, base.stoCount);
  return base;
}

const sumTargetOut = (base: ChainPlannedBase, targets: ReadonlySet<string>) =>
  base.production.reduce(
    (s, g) =>
      s +
      g.lines.reduce(
        (ls, l) => ls + (targets.has(l.option.outputTicker) ? l.dailyNetOutput : 0),
        0,
      ),
    0,
  );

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
  let prodArea = 0;
  const reqWf = emptyWf();
  for (const s of active) {
    prodArea += s.building.AreaCost * s.count;
    for (const tier of wfTiers) {
      reqWf[tier] += s.building[tier] * s.count;
    }
  }
  const safeSto = safeInt(stoCount);
  const remForHab = MAX_BASE_AREA - ctx.coreArea - prodArea - safeSto * ctx.stoArea;
  const hab = remForHab >= 0 ? solveMinAreaHousing(ctx, reqWf) : null;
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
    const eff = effOf(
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
        if (
          m.task.isTarget ||
          m.bpb <= EPS ||
          m.marginPb <= 0 ||
          m.task.verticalBundleId?.startsWith('vcomp:')
        ) {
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
    skipStorage,
  });
}

function findBestIntegerRatios(
  shares: readonly number[],
  safeMax: number,
  isFeasible?: (counts: readonly number[]) => boolean,
): number[] | undefined {
  let best: { counts: number[]; err: number; sum: number } | undefined;
  for (let total = shares.length; total <= safeMax; total++) {
    const counts = shares.map(s => Math.max(1, Math.round(s * total)));
    let sum = counts.reduce((a, b) => a + b, 0);
    while (sum > safeMax) {
      let drop = -1;
      let maxEx = -Infinity;
      for (let j = 0; j < counts.length; j++) {
        if (counts[j] > 1 && counts[j] / sum - shares[j] > maxEx) {
          maxEx = counts[j] / sum - shares[j];
          drop = j;
        }
      }
      if (drop < 0) {
        break;
      }
      counts[drop]--;
      sum--;
    }
    if (sum <= 0 || sum > safeMax || (isFeasible && !isFeasible(counts))) {
      continue;
    }
    const err = counts.reduce((m, c, j) => Math.max(m, Math.abs(c / sum - shares[j])), 0);
    if (!best || err < best.err - 1e-6 || (Math.abs(err - best.err) <= 1e-6 && sum < best.sum)) {
      best = { counts, err, sum };
    }
  }
  return best?.counts;
}

function quantizeGroupBatches(
  metrics: readonly { task: PackingTask; bpb: number }[],
  rawBatches: readonly number[],
  floors: readonly number[],
  count: number,
  eff: number,
  spare: number,
  maxSlots: number,
): number[] {
  const activeIdx = rawBatches.reduce<number[]>((acc, b, i) => (b > EPS ? [...acc, i] : acc), []);
  if (activeIdx.length < 2 || count <= 0 || eff <= EPS) {
    return [...rawBatches];
  }
  const usedLoad = activeIdx.reduce((s, i) => s + rawBatches[i] / metrics[i].bpb, 0);
  if (usedLoad <= EPS) {
    return [...rawBatches];
  }
  const runScale = spare <= 1e-4 ? count : Math.min(count, usedLoad);
  const weights = activeIdx.map(i => rawBatches[i]);
  const totalW = weights.reduce((s, w) => s + w, 0);
  const shares = weights.map(w => w / totalW);
  const safeMax = Math.max(activeIdx.length, safeInt(maxSlots));

  // 若在队列槽位上限内找不到同时满足全部任务最低产出的整数配比，
  // 宁可退回原始批次（允许非整数批比）也不能产出低于需求的任务行。
  const chosen = findBestIntegerRatios(shares, safeMax, counts => {
    const totalTime = counts.reduce(
      (s, c, j) => s + (metrics[activeIdx[j]].task.option.recipe.DurationMs * c) / eff,
      0,
    );
    const runs = totalTime > EPS ? (DAY_MS * runScale) / totalTime : 0;
    return counts.every((c, j) => c * runs >= floors[activeIdx[j]] - 1e-5);
  });
  if (!chosen) {
    return [...rawBatches];
  }
  const totalTime = chosen.reduce(
    (s, c, j) => s + (metrics[activeIdx[j]].task.option.recipe.DurationMs * c) / eff,
    0,
  );
  const runs = totalTime > EPS ? (DAY_MS * runScale) / totalTime : 0;
  const out = rawBatches.map(() => 0);
  for (let j = 0; j < activeIdx.length; j++) {
    out[activeIdx[j]] = chosen[j] * runs;
  }
  return out;
}

function minBuildingSpecs(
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
      (DAY_MS * effOf(ctx, t.option.building, cogc, experts, fert, t.option.expertise, hasCorpHq)) /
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

function fillBaseWithFixedSto(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  meta: BaseEvalMeta,
  sto: number,
  mode: 'profit' | 'output',
): ChainPlannedBase | undefined {
  const fert = meta.fertilityOverride ?? ctx.config.agricultureFertility;
  const hasCorpHq = meta.hasCorporateHq ?? resolveSiteCorporateHq(ctx.config);
  const specs = minBuildingSpecs(ctx, tasks, meta.cogcIndustry, meta.experts, fert, hasCorpHq);
  const layoutCache = new Map<string, ChainPlannedBase | undefined>();
  const evalVec = (vec: readonly number[]) => {
    const key = vec.join(',');
    if (layoutCache.has(key)) {
      return layoutCache.get(key);
    }
    const res = evaluateBaseLayout(
      ctx,
      specs.map((s, i) => ({ ...s, count: vec[i] })),
      meta,
      sto,
      mode,
      true,
    );
    layoutCache.set(key, res);
    return res;
  };
  let current = evalVec(specs.map(s => s.count));
  if (!current) {
    return undefined;
  }
  const availArea = MAX_BASE_AREA - ctx.coreArea - sto * ctx.stoArea;
  const fitsVec = (vec: readonly number[]) => {
    let area = 0;
    const wf = emptyWf();
    for (let i = 0; i < specs.length; i++) {
      area += vec[i] * specs[i].building.AreaCost;
      for (const tier of wfTiers) {
        wf[tier] += specs[i].building[tier] * vec[i];
      }
    }
    const hab = area <= availArea ? solveMinAreaHousing(ctx, wf) : null;
    return hab !== null && area + hab.totalArea <= availArea;
  };

  const demandSized =
    specs.length > 0 &&
    specs.every(
      sp =>
        sp.tasks.length > 0 &&
        sp.tasks.every(t => t.option.isExtraction && !t.isTarget && !t.verticalBundleId),
    );
  if (specs.length === 1) {
    const sp = specs[0];
    // 非终端、非垂直束的单配方基地（典型如上游开采）只按需求配置建筑，
    // 不为了吃满 500 面积而盲目扩产造成大量过剩。
    const maxBld = demandSized
      ? sp.count
      : Math.max(sp.count, Math.floor(availArea / Math.max(1, sp.building.AreaCost)));
    const maxR = bisectMax(sp.count, maxBld, n => evalVec([n]));
    const maxFit = maxR.val ? maxR.n : sp.count;
    const maxBase = maxR.val ?? current;
    if (mode === 'output') {
      return finalizeStorage(ctx, maxBase);
    }
    let best = maxBase.dailyProfit > current.dailyProfit + 1e-4 ? maxBase : current;
    const cands = new Set<number>();
    for (let c = maxFit - 1; c >= Math.max(sp.count, maxFit - 4); c--) {
      cands.add(c);
    }
    if (hasPos(ctx.config.maxSurplusMarketShare) && sp.tasks.every(t => !t.isTarget)) {
      const eff = effOf(
        ctx,
        sp.building,
        meta.cogcIndustry,
        meta.experts,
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
      if (p && p.dailyProfit > best.dailyProfit + 1e-4) {
        best = p;
      }
    }
    return finalizeStorage(ctx, best);
  }
  const targetSet = new Set(
    specs
      .flatMap(s => s.tasks)
      .filter(t => t.isTarget)
      .map(t => t.option.outputTicker),
  );
  const bId = tasks[0]?.verticalBundleId;
  if (bId && tasks.every(t => t.verticalBundleId === bId && hasPos(t.verticalBatchPerUnit))) {
    const loads: number[] = [];
    let minSc = 0;
    let valid = true;
    for (const s of specs) {
      const eff = effOf(
        ctx,
        s.building,
        meta.cogcIndustry,
        meta.experts,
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
      if (MAX_BASE_AREA - current.area < Math.min(...specs.map(s => s.building.AreaCost))) {
        return finalizeStorage(ctx, current);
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
      const evs: { base: ChainPlannedBase; out: number }[] = [];
      for (const vec of [specs.map(s => s.count), ...scales.map(vecOf)]) {
        const sig = vec.join(',');
        if (!seen.has(sig) && fitsVec(vec)) {
          seen.add(sig);
          const p = evalVec(vec);
          if (p) {
            evs.push({ base: p, out: sumTargetOut(p, targetSet) });
          }
        }
      }
      if (evs.length > 0) {
        const byP = mode === 'profit' && evs.some(e => e.base.dailyProfit > EPS);
        evs.sort((a, b) => {
          const pd = b.base.dailyProfit - a.base.dailyProfit;
          const od = b.out - a.out;
          const f = byP ? pd : od;
          const s = byP ? od : pd;
          return Math.abs(f) > 1e-3 ? f : Math.abs(s) > 1e-4 ? s : b.base.area - a.base.area;
        });
        return finalizeStorage(ctx, evs[0].base);
      }
      return finalizeStorage(ctx, current);
    }
  }
  if (demandSized) {
    return finalizeStorage(ctx, current);
  }

  const counts = specs.map(s => s.count);
  const outIdx = new Map(
    specs.flatMap((s, i) => s.tasks.map(t => [t.option.outputTicker, i] as const)),
  );
  const minArea = Math.min(...specs.map(s => s.building.AreaCost));
  for (let iter = 0; iter < (specs.length >= 4 ? 25 : 40); iter++) {
    const rem = MAX_BASE_AREA - current.area;
    if (rem < minArea) {
      break;
    }
    let bestNext: ChainPlannedBase | undefined;
    let bestCounts: number[] | undefined;
    let bestKey: [number, number, number] = [-1, -Infinity, -Infinity];
    const curOut = mode === 'output' && targetSet.size > 0 ? sumTargetOut(current, targetSet) : 0;
    const tryStep = (nc: number[]) => {
      const next = evalVec(nc);
      if (!next) {
        return undefined;
      }
      const dP = next.dailyProfit - current!.dailyProfit;
      const dA = Math.max(1, next.area - current!.area);
      const dO =
        mode === 'output' && targetSet.size > 0 ? sumTargetOut(next, targetSet) - curOut : 0;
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
        bestCounts = nc;
      }
      return next;
    };
    for (let i = 0; i < specs.length; i++) {
      const uArea = specs[i].building.AreaCost;
      if (uArea > rem) {
        continue;
      }
      const e1 = tryStep(counts.map((c, idx) => (idx === i ? c + 1 : c)));
      if (
        specs.length <= 3 &&
        e1 &&
        e1.dailyProfit <= current.dailyProfit + 1e-4 &&
        uArea * 2 <= rem
      ) {
        tryStep(counts.map((c, idx) => (idx === i ? c + 2 : c)));
      }
      for (const si of new Set(
        specs[i].tasks.flatMap(t =>
          t.option.recipe.Inputs.map(inp => outIdx.get(inp.CommodityTicker)).filter(
            (x): x is number => x !== undefined && x !== i,
          ),
        ),
      )) {
        if (uArea + specs[si].building.AreaCost <= rem) {
          tryStep(counts.map((c, idx) => (idx === i || idx === si ? c + 1 : c)));
        }
      }
    }
    if (!bestNext || !bestCounts) {
      break;
    }
    current = bestNext;
    counts.splice(0, counts.length, ...bestCounts);
  }
  return finalizeStorage(ctx, current);
}

export function packAndFillSingleBase(
  ctx: PackerContext,
  tasks: readonly PackingTask[],
  meta: BaseEvalMeta,
  expandMode: 'profit' | 'output',
): ChainPlannedBase | undefined {
  const manualSto = ctx.config.stoOverrides[meta.key];
  if (manualSto !== undefined && Number.isFinite(manualSto) && manualSto >= 0) {
    for (let sto = Math.floor(manualSto); sto >= 0; sto--) {
      const fitted = fillBaseWithFixedSto(ctx, tasks, meta, sto, expandMode);
      if (fitted) {
        return fitted;
      }
    }
    return undefined;
  }
  const base0 = fillBaseWithFixedSto(ctx, tasks, meta, 0, expandMode);
  if (!base0) {
    return undefined;
  }
  let chosen: ChainPlannedBase | undefined = base0.storage.meetsTargetCycle ? base0 : undefined;
  const evals = [base0];
  if (!chosen) {
    const c1 = fillBaseWithFixedSto(ctx, tasks, meta, 1, expandMode);
    if (c1) {
      evals.push(c1);
      if (c1.storage.meetsTargetCycle) {
        chosen = c1;
      } else {
        for (let lo = 2, hi = MAX_AUTO_STO; lo <= hi;) {
          const mid = (lo + hi) >> 1;
          const cand = fillBaseWithFixedSto(ctx, tasks, meta, mid, expandMode);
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
  const maxAdd = Math.min(
    Math.floor((MAX_BASE_AREA - chosen.area) / ctx.stoArea),
    MAX_AUTO_STO + 4 - chosen.stoCount,
  );
  let add = 0;
  let storage = chosen.storage;
  while (add < maxAdd && storage.cycleDays < MAX_FREE_STO_CYCLE_DAYS) {
    storage = calcStorage(ctx, chosen.netFlows, chosen.stoCount + ++add);
  }
  if (add <= 0) {
    return chosen;
  }
  const buildCost = chosen.buildCost + ctx.stoBuildCost * add;
  return {
    ...chosen,
    stoCount: chosen.stoCount + add,
    stoArea: chosen.stoArea + ctx.stoArea * add,
    area: chosen.area + ctx.stoArea * add,
    buildCost,
    paybackDays:
      chosen.dailyProfit > 0 && buildCost > 0 ? buildCost / chosen.dailyProfit : undefined,
    storage,
  };
}

export function benchmarkSingleRecipe(
  ctx: PackerContext,
  option: ChainRecipeOption,
  baseKey?: string,
  exact = baseKey !== undefined,
): ChainRecipeBenchmark {
  const farm = isFarm(option.building.Ticker);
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
    site?.cogcIndustries !== undefined
      ? resolvePlanetBaseCogc(
          opt.expertise,
          site,
          indSet,
          collectBuildingWorkforceCogcs([opt.building]),
          false,
          retrofitMode,
        )
      : opt.expertise;
  const eff = effOf(ctx, opt.building, cogcIndustry, experts, fert, opt.expertise, hasCorpHq);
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
  if (
    batchEcon.unpriced.length > 0 ||
    (ctx.planetConstraints && (option.isExtraction || farm) && !site)
  ) {
    return mk(0, 0, -Infinity, 0, 0);
  }
  if (!exact) {
    const fit = getOr(ctx.c.fit, opt.building.Ticker, () => {
      const b = opt.building;
      const avail = MAX_BASE_AREA - ctx.coreArea;
      const wfFor = (n: number) =>
        Object.fromEntries(wfTiers.map(t => [t, b[t] * n])) as Record<WfTier, number>;
      const r = bisectMax(1, Math.floor(avail / Math.max(1, b.AreaCost)), n => {
        const h = solveMinAreaHousing(ctx, wfFor(n));
        return h && n * b.AreaCost + h.totalArea <= avail ? h : undefined;
      });
      return r.val
        ? {
            maxBuildings: r.n,
            area: ctx.coreArea + r.n * b.AreaCost + r.val.totalArea,
            dailyRepairs: (cachedBuildCost(ctx, b).cost * r.n) / BUILDING_DEGRADATION_DAYS,
            wfConsumption: cachedWfCost(ctx, wfCounts(wfFor(r.n))).consumption,
          }
        : null;
    });
    if (!fit) {
      return mk(0, 0, -Infinity, 0, 0);
    }
    const batches = fit.maxBuildings * ((DAY_MS * eff) / opt.recipe.DurationMs);
    const outs = new Map<string, number>();
    const ins = new Map<string, number>();
    addRecipeFlows(opt.recipe, batches, outs, ins);
    const cash = calcProductionCashflow(outs, ins, fit.wfConsumption, ctx.economics);
    return mk(
      fit.maxBuildings,
      batches * opt.netOutput,
      cash.revenue - cash.materialCost - cash.workforceCost - fit.dailyRepairs,
      fit.area,
      0,
    );
  }
  const base = packAndFillSingleBase(
    ctx,
    [{ option: opt, minDailyOutput: 0, isTarget: true }],
    {
      key: baseKey ?? `bench:${opt.id}`,
      index: 0,
      label: opt.outputTicker,
      industry: opt.expertise,
      isHybridMining: false,
      cogcIndustry,
      experts,
      fertilityOverride: farm ? site?.fertility : undefined,
      plannedResourceFactors: site?.resourceFactors,
      hasCorporateHq: hasCorpHq,
    },
    'output',
  );
  if (!base) {
    return mk(0, 0, -Infinity, 0, 0);
  }
  const line = base.production.flatMap(p => p.lines).find(l => l.option.id === opt.id);
  return mk(
    base.production[0]?.count ?? 0,
    line?.dailyNetOutput ?? 0,
    base.dailyProfit,
    base.area,
    base.stoCount,
  );
}

const gcdInt = (a: number, b: number) => {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    [x, y] = [y, x % y];
  }
  return x > 0 ? x : 1;
};
export function computeGroupRecipeRatios(
  lines: readonly ChainBaseRecipeLine[],
  maxSlots = 20,
): number[] {
  if (lines.length <= 1) {
    return lines.map(() => 1);
  }
  const weights = lines.map(l =>
    Number.isFinite(l.dailyBatches) ? Math.max(0, l.dailyBatches) : 0,
  );
  const activeIdx = weights.reduce<number[]>((acc, w, i) => (w > EPS ? [...acc, i] : acc), []);
  if (activeIdx.length === 0) {
    return lines.map(() => 1);
  }
  if (activeIdx.length === 1) {
    return lines.map((_, i) => (i === activeIdx[0] ? 1 : 0));
  }
  const safeMax = Math.max(activeIdx.length, safeInt(maxSlots));
  const actWeights = activeIdx.map(i => weights[i]);
  const totalW = actWeights.reduce((s, w) => s + w, 0);
  const shares = actWeights.map(w => w / totalW);
  const best = findBestIntegerRatios(shares, safeMax) ?? activeIdx.map(() => 1);
  const g = best.reduce(gcdInt);
  const reduced = g > 1 ? best.map(c => c / g) : best;
  const out = lines.map(() => 0);
  for (let j = 0; j < activeIdx.length; j++) {
    out[activeIdx[j]] = reduced[j];
  }
  return out;
}

export function enumerateExpertSplits(
  primary: string,
  secondary: string,
  defaultExperts: number,
): Record<string, number>[] {
  const def = Math.min(INDUSTRY_EXPERT_LIMIT, safeInt(defaultExperts));
  if (def === 0) {
    return [{}];
  }
  if (primary === secondary) {
    return [{ [primary]: def }];
  }
  const budget =
    def >= INDUSTRY_EXPERT_LIMIT ? BASE_EXPERT_LIMIT : Math.min(BASE_EXPERT_LIMIT, def);
  const seen = new Set<string>();
  return [
    [Math.min(INDUSTRY_EXPERT_LIMIT, budget), Math.max(0, budget - INDUSTRY_EXPERT_LIMIT)],
    [Math.ceil(budget / 2), Math.floor(budget / 2)],
    [Math.max(0, budget - INDUSTRY_EXPERT_LIMIT), Math.min(INDUSTRY_EXPERT_LIMIT, budget)],
  ].flatMap(([e1, e2]) => {
    const k = `${e1},${e2}`;
    if (seen.has(k)) {
      return [];
    }
    seen.add(k);
    return [{ ...(e1 > 0 ? { [primary]: e1 } : {}), ...(e2 > 0 ? { [secondary]: e2 } : {}) }];
  });
}

export const hasManualBaseEdit = (e: ChainBaseManualEdit | undefined): boolean =>
  e !== undefined &&
  (e.productionGroups !== undefined ||
    (e.buildingCounts !== undefined && Object.keys(e.buildingCounts).length > 0) ||
    (e.recipeRatios !== undefined && Object.keys(e.recipeRatios).length > 0) ||
    e.housingCounts !== undefined ||
    e.stoCount !== undefined ||
    e.cogcIndustry !== undefined ||
    e.experts !== undefined);

function resolveManualOption(
  ctx: PackerContext,
  bTicker: string,
  optionId: string,
  base: ChainPlannedBase,
  factors: Record<string, number>,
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
  const extPfx = `${bTicker}#EXT:`;
  if (optionId.startsWith(extPfx)) {
    const res = optionId.slice(extPfx.length);
    const rt = BLD_TO_RES[bTicker];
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
  if (!optionId.startsWith(`${bTicker}#`)) {
    return undefined;
  }
  const hi = optionId.indexOf('#');
  const ci = optionId.indexOf(':', hi + 1);
  const idx = hi >= 0 && ci > hi ? Number.parseInt(optionId.slice(hi + 1, ci), 10) : -1;
  if (!Number.isInteger(idx) || idx < 0 || idx >= b.Recipes.length) {
    return undefined;
  }
  const opts = buildProductionRecipeOptions(b, b.Recipes[idx], idx, ctx.economics);
  return opts.find(x => x.outputTicker === optionId.slice(ci + 1)) ?? opts[0];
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
  const areaLimit = existing.area > 0 ? existing.area : MAX_BASE_AREA;

  let chosenHab: HousingSol | undefined;
  if (!hasManualHousing) {
    const existingHabEntries = existing.buildings
      .filter(b => b.count > 0 && ctx.housingOptionByTicker.has(b.ticker))
      .map(b => [b.ticker, b.count] as const);
    if (existingHabEntries.length > 0) {
      const existingHab = buildHousingSol(ctx, existingHabEntries);
      const deficit = emptyWf();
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
        const extra = solveMinAreaHousing(ctx, deficit);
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
    paybackDays:
      base.dailyProfit > 0 && newBuildCost > 0 ? newBuildCost / base.dailyProfit : undefined,
    storage: newStorage,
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
    reqFarm = reqFarm || isFarm(mg.buildingTicker);
    const pfx = `${mg.buildingTicker}#EXT:`;
    for (const ml of mg.lines) {
      if (ml.ratio > 0 && ml.optionId.startsWith(pfx)) {
        const res = ml.optionId.slice(pfx.length);
        if (res && !reqExts.includes(res)) {
          reqExts.push(res);
        }
        if (res && BLD_TO_RES[mg.buildingTicker]) {
          reqTypes[res] = BLD_TO_RES[mg.buildingTicker];
        }
      }
    }
  }

  const explicitCogc =
    edit.cogcIndustry !== undefined
      ? edit.cogcIndustry === 'GENERAL'
        ? ''
        : edit.cogcIndustry
      : undefined;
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
      const w = edit.productionGroups ? safeInt(ml.ratio) : Math.max(0, ml.ratio);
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
    const eff = effOf(ctx, building, cogcIndustry, experts, fert, undefined, hasCorpHq);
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
  return buildPlannedBase(ctx, { ...base, cogcIndustry }, built, {
    experts,
    isHybridMining: false,
    targets: configTargets(ctx.config),
    habOverride:
      edit.housingCounts !== undefined
        ? buildHousingSol(ctx, Object.entries(edit.housingCounts))
        : undefined,
    stoOverride: edit.stoCount ?? ctx.config.stoOverrides[base.key],
    autoSto: true,
    factors,
    fert,
    hasCorporateHq: hasCorpHq,
    manual: true,
  });
}

const cloneBase = (b: ChainPlannedBase, index: number): ChainPlannedBase => ({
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
});

export function stripCoveredTerminalTargets(
  ctx: PackerContext,
  bases: readonly ChainPlannedBase[],
  coveredTickers: ReadonlySet<string>,
): ChainPlannedBase[] {
  if (coveredTickers.size === 0) {
    return [...bases];
  }
  const out: ChainPlannedBase[] = [];
  for (const b of bases) {
    if (b.isManuallyEdited || !b.producedTickers.some(t => coveredTickers.has(t))) {
      out.push(b);
      continue;
    }
    const groups: ChainManualProductionGroup[] = [];
    for (const g of b.production) {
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
      continue;
    }
    const keptBlds = groups
      .map(g => ctx.buildingByTicker.get(g.buildingTicker))
      .filter((x): x is FioBuilding => x !== undefined);
    const keptInds = new Set(
      keptBlds.map(x => x.Expertise).filter((x): x is string => Boolean(x) && x !== 'GENERAL'),
    );
    const keptWfCogcs = new Set(collectBuildingWorkforceCogcs(keptBlds));
    const experts = Object.fromEntries(
      Object.entries(b.experts).filter(([ind]) => keptInds.has(ind)),
    );
    const keptCogc =
      b.cogcIndustry && !keptInds.has(b.cogcIndustry) && !keptWfCogcs.has(b.cogcIndustry)
        ? ([...keptInds][0] ?? '')
        : b.cogcIndustry;
    const upstream = applyManualBaseEdit(ctx, b, {
      productionGroups: groups,
      experts,
      cogcIndustry: keptCogc,
    });
    upstream.isManuallyEdited = false;
    upstream.editWarnings = undefined;
    if (upstream.producedTickers.length > 0) {
      out.push(upstream);
    }
  }
  return out;
}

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
    siteSpec?: ChainBaseSiteSpec;
    reservedKeys?: ReadonlySet<string>;
  },
): ChainPlannedBase[] {
  if (tasks.length === 0) {
    return [];
  }
  const pfx = `${options.groupKey}#`;
  const hasReserved = (options.reservedKeys?.size ?? 0) > 0;
  const nextSeq = (from: number) => {
    let s = from + 1;
    while (options.reservedKeys?.has(`${pfx}${s}`)) {
      s++;
    }
    return s;
  };
  const resolveSite = (key: string, bin: readonly PackingTask[]) => {
    const req = summarizeSiteReq(bin);
    if (!ctx.planetConstraints) {
      return { req, site: options.siteSpec, missing: false };
    }
    const s = ctx.planetConstraints.resolveSite({
      extractsResources: req.extractsResources,
      resourceTypes: Object.keys(req.resourceTypes).length > 0 ? req.resourceTypes : undefined,
      hasFarming: req.hasFarming,
      cogcIndustry: options.cogcIndustry,
      baseKey: key || undefined,
    });
    const needs = req.extractsResources.length > 0 || req.hasFarming;
    const site = s ?? (needs ? undefined : options.siteSpec);
    return { req, site, missing: needs && !site };
  };
  const firstSeq = nextSeq(0);
  const singleKey = `${pfx}${firstSeq}`;
  const hasManual =
    hasReserved ||
    options.siteSpec !== undefined ||
    Boolean(ctx.config.corporateHqPlanetId) ||
    Object.entries(ctx.config.baseEdits ?? {}).some(
      ([k, v]) => k.startsWith(pfx) && hasManualBaseEdit(v),
    ) ||
    Object.keys(ctx.config.stoOverrides).some(k => k.startsWith(pfx));
  let cacheKey: string | undefined;
  if (!hasManual) {
    const previewSite = ctx.planetConstraints ? resolveSite(singleKey, tasks).site : undefined;
    cacheKey = JSON.stringify([
      options.groupKey,
      options.labelPrefix,
      options.industry,
      options.cogcIndustry,
      options.expandMode,
      options.isHybridMining,
      ctx.config.preferDedicatedBuildings === true ? 1 : 0,
      resolveConfigAddedPermits(ctx.config),
      previewSite
        ? [
            previewSite.planetId,
            previewSite.fertility ?? '',
            Object.entries(previewSite.resourceFactors).sort(([a], [b]) => a.localeCompare(b)),
            previewSite.cogcIndustries ?? '',
            previewSite.hasCorporateHq ? 1 : 0,
          ]
        : 0,
      Object.entries(options.experts)
        .filter(([, v]) => v > 0)
        .sort(([a], [b]) => a.localeCompare(b)),
      tasks.map(t => [
        t.option.id,
        t.option.isExtraction ? [t.option.recipe.DurationMs, t.option.netOutput] : 0,
        t.minDailyOutput.toPrecision(8),
        t.isTarget ? 1 : 0,
        t.targetBaseCount ?? 0,
        t.verticalBundleId ?? '',
        t.verticalBatchPerUnit?.toPrecision(6) ?? '',
      ]),
    ]);
    const hit = ctx.c.grp.get(cacheKey);
    if (hit) {
      return hit.map((b, i) => cloneBase(b, options.startIndex + i));
    }
  }
  const save = (res: ChainPlannedBase[]) =>
    !cacheKey
      ? res
      : (ctx.c.grp.set(cacheKey, res), res.map((b, i) => cloneBase(b, options.startIndex + i)));
  const applyEdit = (b: ChainPlannedBase) => {
    const e = ctx.config.baseEdits?.[b.key];
    return hasManualBaseEdit(e) ? applyManualBaseEdit(ctx, b, e!) : b;
  };
  const binProf = (bin: readonly PackingTask[], site?: ChainBaseSiteSpec) => {
    const inds = new Set(bin.map(t => t.option.expertise).filter(e => e !== '' && e !== 'GENERAL'));
    const wfCogcs = collectBuildingWorkforceCogcs(bin.map(t => t.option.building));
    const retrofitMode = ctx.config.planMode === 'retrofit';
    // 已解析到具体星球时，改造现有基地按该星球实际可生效的 CoGC 计算；
    // 普通模式下双行业基地可以在本星现有行业 CoGC 中切换，单行业基地则保留目标 CoGC。
    const resolveCogc = (requested: string, isDual: boolean) =>
      site?.cogcIndustries !== undefined
        ? resolvePlanetBaseCogc(requested, site, inds, wfCogcs, isDual, retrofitMode)
        : requested;
    const hybrid =
      options.isHybridMining &&
      bin.some(t => t.option.isExtraction) &&
      bin.some(t => !t.option.isExtraction) &&
      inds.size > 1;
    if (options.isHybridMining && !hybrid && inds.size === 1) {
      const only = [...inds][0];
      const exp = Math.min(INDUSTRY_EXPERT_LIMIT, safeInt(ctx.config.defaultExperts));
      return {
        industry: only,
        isHybridMining: false,
        cogcIndustry: resolveCogc(only, false),
        experts: exp > 0 ? { [only]: exp } : {},
        labelPrefix: EXPERTISE_LABELS[only] ?? options.labelPrefix,
      };
    }
    const isDual = options.isHybridMining || inds.size > 1;
    const cogcIndustry = resolveCogc(options.cogcIndustry, isDual);
    return {
      industry: options.industry,
      isHybridMining: hybrid,
      cogcIndustry,
      experts: options.experts,
      labelPrefix: options.labelPrefix,
    };
  };
  const packBin = (
    key: string,
    idx: number,
    bin: readonly PackingTask[],
    site: ChainBaseSiteSpec | undefined,
    mode: 'profit' | 'output',
    label: string | number,
  ) => {
    const req = summarizeSiteReq(bin);
    const adapted = applySiteToTasks(bin, site);
    const prof = binProf(adapted, site);
    const base = packAndFillSingleBase(
      ctx,
      adapted,
      {
        key,
        index: idx,
        label:
          typeof label === 'string'
            ? label
            : label === 0
              ? prof.labelPrefix
              : `${prof.labelPrefix} #${label}`,
        industry: prof.industry,
        isHybridMining: prof.isHybridMining,
        cogcIndustry: prof.cogcIndustry,
        experts: prof.experts,
        fertilityOverride: req.hasFarming ? site?.fertility : undefined,
        plannedResourceFactors: site?.resourceFactors,
        hasCorporateHq: resolveSiteCorporateHq(ctx.config, site),
      },
      mode,
    );
    return { adapted, base };
  };

  const taskOutputs = (list: readonly PackingTask[]) => {
    const outs = new Set<string>();
    for (const t of list) {
      outs.add(t.option.outputTicker);
      for (const o of t.option.recipe.Outputs) {
        if (o.CommodityTicker && o.Amount > 0) {
          outs.add(o.CommodityTicker);
        }
      }
    }
    return outs;
  };
  const hasVerticalLink = (a: readonly PackingTask[], b: readonly PackingTask[]) => {
    const aOuts = taskOutputs(a);
    const bOuts = taskOutputs(b);
    for (const t of a) {
      if (
        t.option.recipe.Inputs.some(
          i => i.CommodityTicker && i.Amount > 0 && bOuts.has(i.CommodityTicker),
        )
      ) {
        return true;
      }
    }
    for (const t of b) {
      if (
        t.option.recipe.Inputs.some(
          i => i.CommodityTicker && i.Amount > 0 && aOuts.has(i.CommodityTicker),
        )
      ) {
        return true;
      }
    }
    return false;
  };
  const preferDedicated = ctx.config.preferDedicatedBuildings === true;

  // 单基地快速路径
  const singleEdit = ctx.config.baseEdits?.[singleKey];
  const hasOtherGroupEdit = Object.entries(ctx.config.baseEdits ?? {}).some(
    ([k, v]) => k.startsWith(pfx) && k !== singleKey && hasManualBaseEdit(v),
  );
  const allowSingleBaseFastPath = (() => {
    const baseCountTargets = tasks.filter(t => t.isTarget && hasPos(t.targetBaseCount));
    if (baseCountTargets.length > 0) {
      if (baseCountTargets.length > 1) {
        return false;
      }
      const bt = baseCountTargets[0];
      if (Math.floor(bt.targetBaseCount!) !== 1) {
        return false;
      }
      if (!options.isHybridMining) {
        const hasOtherUnit = bt.verticalBundleId
          ? tasks.some(t => t.verticalBundleId !== bt.verticalBundleId)
          : tasks.some(t => t.option.id !== bt.option.id);
        if (hasOtherUnit) {
          return false;
        }
      }
    }
    if (hasOtherGroupEdit) {
      return false;
    }
    if (hasManualBaseEdit(singleEdit)) {
      return true;
    }
    if (!preferDedicated) {
      return true;
    }
    const bldSet = new Set(tasks.map(t => t.option.building.Ticker));
    if (bldSet.size <= 1) {
      return true;
    }
    // 同厂优先模式下，仅当所有任务通过相同建筑或垂直投入产出连通为一个整体时才直接单基地合并。
    const byOut = new Map<string, number[]>();
    for (let i = 0; i < tasks.length; i++) {
      const addOut = (ticker: string) => {
        if (!ticker) {
          return;
        }
        const arr = byOut.get(ticker);
        if (arr) {
          arr.push(i);
        } else {
          byOut.set(ticker, [i]);
        }
      };
      addOut(tasks[i].option.outputTicker);
      for (const o of tasks[i].option.recipe.Outputs) {
        if (o.CommodityTicker && o.Amount > 0) {
          addOut(o.CommodityTicker);
        }
      }
    }
    const adj: number[][] = tasks.map(() => []);
    const link = (i: number, j: number) => {
      if (i !== j) {
        adj[i].push(j);
        adj[j].push(i);
      }
    };
    for (let i = 0; i < tasks.length; i++) {
      for (const inp of tasks[i].option.recipe.Inputs) {
        if (inp.CommodityTicker && inp.Amount > 0) {
          for (const j of byOut.get(inp.CommodityTicker) ?? []) {
            link(i, j);
          }
        }
      }
      for (let j = i + 1; j < tasks.length; j++) {
        if (
          tasks[i].option.building.Ticker === tasks[j].option.building.Ticker ||
          (tasks[i].verticalBundleId !== undefined &&
            tasks[i].verticalBundleId === tasks[j].verticalBundleId)
        ) {
          link(i, j);
        }
      }
    }
    const seen = new Set<number>([0]);
    const q = [0];
    for (let head = 0; head < q.length; head++) {
      for (const nxt of adj[q[head]]) {
        if (!seen.has(nxt)) {
          seen.add(nxt);
          q.push(nxt);
        }
      }
    }
    return seen.size === tasks.length;
  })();
  if (allowSingleBaseFastPath && fitsQueueSlots(tasks, ctx.config.queueSlots)) {
    const rs = resolveSite(singleKey, tasks);
    if (!rs.missing) {
      const { adapted, base: single } = packBin(
        singleKey,
        options.startIndex,
        tasks,
        rs.site,
        options.expandMode,
        firstSeq,
      );
      if (single) {
        if (
          hasManualBaseEdit(singleEdit) &&
          (singleEdit?.productionGroups || singleEdit?.buildingCounts || singleEdit?.recipeRatios)
        ) {
          const byT = new Map(single.production.map(g => [g.building.Ticker, g]));
          for (const o of adapted) {
            const g = getOr(byT, o.option.building.Ticker, () => {
              const ng: ChainBaseProductionGroup = {
                building: o.option.building,
                count: 1,
                efficiency: 1,
                fertilityFactor: 1,
                lines: [],
              };
              single.production.push(ng);
              return ng;
            });
            const ex = g.lines.find(l => l.option.id === o.option.id);
            if (!ex) {
              g.lines.push({
                option: o.option,
                dailyBatches: 0,
                dailyNetOutput: 0,
                requiredDailyOutput: o.minDailyOutput,
                orderShare: 0,
              });
            }
          }
        }
        return save([applyEdit(single)]);
      }
    }
  }

  type Unit = { tasks: PackingTask[]; vertical: boolean; id?: string };
  const units: Unit[] = [];
  const byBundle = new Map<string, number>();
  for (const t of tasks) {
    if (t.verticalBundleId) {
      const idx = byBundle.get(t.verticalBundleId);
      if (idx !== undefined) {
        units[idx].tasks.push(t);
      } else {
        byBundle.set(t.verticalBundleId, units.length);
        units.push({ tasks: [t], vertical: true, id: t.verticalBundleId });
      }
    } else {
      units.push({ tasks: [t], vertical: false });
    }
  }
  for (const u of units) {
    if (u.vertical && u.tasks.length < 2) {
      u.vertical = false;
    }
  }

  const templates: {
    tasks: PackingTask[];
    count: number;
    base: ChainPlannedBase;
    site?: ChainBaseSiteSpec;
    mode: 'profit' | 'output';
    vertical: boolean;
    anchorId: string;
  }[] = [];
  const residuals: Unit[] = [];
  for (const u of units) {
    const anchor = u.tasks.find(t => t.isTarget) ?? u.tasks[0];
    const pLabel = u.id ?? anchor.option.id;
    const targetCountInUnit = u.tasks.filter(t => t.isTarget).length;
    const exactTargetBases =
      targetCountInUnit === 1 && anchor.isTarget && hasPos(anchor.targetBaseCount)
        ? Math.min(64, Math.max(1, Math.floor(anchor.targetBaseCount)))
        : undefined;
    let rs =
      exactTargetBases === 1
        ? resolveSite(singleKey, u.tasks)
        : resolveSite(`probe:${pLabel}`, u.tasks);
    if (rs.missing) {
      rs =
        exactTargetBases === 1
          ? resolveSite(`probe:${pLabel}`, u.tasks)
          : resolveSite(singleKey, u.tasks);
    }
    if (rs.missing) {
      continue;
    }
    const adapted = applySiteToTasks(u.tasks, rs.site);
    const aAnchor = adapted.find(t => t.isTarget) ?? adapted[0];
    const prof = binProf(adapted, rs.site);
    const pMode: 'profit' | 'output' =
      u.vertical && ctx.config.mode !== 'output' ? 'profit' : 'output';
    const pKey = JSON.stringify([
      adapted.map(t => [
        t.option.id,
        t.isTarget ? 1 : 0,
        (t.verticalBatchPerUnit ?? 0).toPrecision(5),
        t.option.isExtraction ? [t.option.recipe.DurationMs, t.option.netOutput] : 0,
      ]),
      pMode,
      prof.industry,
      prof.isHybridMining,
      prof.cogcIndustry,
      prof.experts,
      rs.req.hasFarming ? (rs.site?.fertility ?? ctx.config.agricultureFertility ?? '') : '',
      resolveSiteCorporateHq(ctx.config, rs.site) ? 1 : 0,
      resolveConfigAddedPermits(ctx.config),
    ]);
    const probe = getOr(
      ctx.c.probe,
      pKey,
      () =>
        packBin(
          `probe:${pLabel}`,
          0,
          adapted.map(t => ({
            ...t,
            minDailyOutput: 0,
            isTarget: t.isTarget || (!u.vertical && t === aAnchor),
          })),
          rs.site,
          pMode,
          aAnchor.option.outputTicker,
        ).base ?? null,
    );
    const maxOut =
      probe?.production.flatMap(p => p.lines).find(l => l.option.id === aAnchor.option.id)
        ?.dailyNetOutput ?? 0;
    // 纯“按基地数”终端产物严格按设定座数创建模板基地，避免因集团总部/CoGC/STO 探针差异把 1 座拆成 2 座。
    if (exactTargetBases !== undefined && probe && maxOut > EPS) {
      templates.push({
        tasks: adapted,
        count: exactTargetBases,
        base: probe,
        site: rs.site,
        mode: pMode,
        vertical: u.vertical,
        anchorId: aAnchor.option.id,
      });
      continue;
    }
    const reqOut = aAnchor.minDailyOutput;
    if (
      !probe ||
      maxOut <= EPS ||
      (!u.vertical && reqOut <= maxOut) ||
      (u.vertical && reqOut < maxOut * (1 - 1e-4))
    ) {
      residuals.push({ tasks: adapted, vertical: u.vertical, id: u.id });
      continue;
    }
    const fullCount = Math.min(
      64,
      u.vertical
        ? Math.floor((reqOut + maxOut * 1e-4) / maxOut)
        : Math.floor((reqOut - EPS) / maxOut),
    );
    if (fullCount > 0) {
      templates.push({
        tasks: adapted,
        count: fullCount,
        base: probe,
        site: rs.site,
        mode: pMode,
        vertical: u.vertical,
        anchorId: aAnchor.option.id,
      });
    }
    const rem = Math.max(0, reqOut - fullCount * maxOut);
    // 终端垂直产线剩余需求极小（不足满基 1%）时直接接受整数建筑带来的微小缺口，
    // 不再为此额外建一座完整/残余终端基地。
    const negligibleTerminalRem =
      u.vertical && adapted.some(t => t.isTarget) && rem <= maxOut * 0.01;
    if (!negligibleTerminalRem && rem > maxOut * 1e-4 && rem > EPS) {
      const clamped = Math.min(maxOut, rem);
      const ratio = reqOut > EPS ? clamped / reqOut : 0;
      residuals.push(
        u.vertical
          ? {
              tasks: adapted.map(t => ({
                ...t,
                minDailyOutput: hasPos(t.verticalBatchPerUnit)
                  ? clamped * t.verticalBatchPerUnit * t.option.netOutput
                  : t.minDailyOutput * ratio,
              })),
              vertical: true,
              id: u.id,
            }
          : { tasks: [{ ...aAnchor, minDailyOutput: clamped }], vertical: false },
      );
    }
  }

  // 先满足垂直产线束，再按实际所需建筑占地降序并以亲和度（垂直上下游 > 同建筑 > 紧致度）装箱。
  const estUnitArea = (u: Unit) => {
    const prof = binProf(u.tasks);
    return u.tasks.reduce((sum, t) => {
      const eff = Math.max(
        EPS,
        effOf(
          ctx,
          t.option.building,
          prof.cogcIndustry,
          prof.experts,
          ctx.config.agricultureFertility,
          undefined,
          resolveSiteCorporateHq(ctx.config),
        ),
      );
      const opb = ((DAY_MS * eff) / Math.max(1, t.option.recipe.DurationMs)) * t.option.netOutput;
      const needBlds = opb > EPS ? Math.max(1, t.minDailyOutput / opb) : 1;
      return sum + needBlds * t.option.building.AreaCost;
    }, 0);
  };
  const residualAreas = new Map(residuals.map(u => [u, estUnitArea(u)]));
  residuals.sort((a, b) => {
    if (a.vertical !== b.vertical) {
      return a.vertical ? -1 : 1;
    }
    return (residualAreas.get(b) ?? 0) - (residualAreas.get(a) ?? 0);
  });
  const residualBins: PackingTask[][] = [];
  for (const u of residuals) {
    const uBlds = new Set(u.tasks.map(t => t.option.building.Ticker));
    let bestBinIdx = -1;
    let bestAffinity = -Infinity;
    for (let bi = 0; bi < residualBins.length; bi++) {
      const bin = residualBins[bi];
      const binBlds = new Set(bin.map(t => t.option.building.Ticker));
      const sharedBld = [...uBlds].some(bt => binBlds.has(bt));
      const addedNewBld = [...uBlds].some(bt => !binBlds.has(bt));
      const vertical = hasVerticalLink(bin, u.tasks);
      if (
        preferDedicated &&
        !vertical &&
        (!sharedBld || addedNewBld || binBlds.size > uBlds.size)
      ) {
        continue;
      }
      const comb = [...bin, ...u.tasks];
      if (!fitsQueueSlots(comb, ctx.config.queueSlots)) {
        continue;
      }
      const rs = resolveSite('', comb);
      if (rs.missing) {
        continue;
      }
      const adapted = applySiteToTasks(comb, rs.site);
      const prof = binProf(adapted, rs.site);
      const fert = rs.req.hasFarming
        ? (rs.site?.fertility ?? ctx.config.agricultureFertility)
        : ctx.config.agricultureFertility;
      const hasCorpHq = resolveSiteCorporateHq(ctx.config, rs.site);
      const trialSpecs = minBuildingSpecs(
        ctx,
        adapted,
        prof.cogcIndustry,
        prof.experts,
        fert,
        hasCorpHq,
      );
      let quickArea = ctx.coreArea;
      for (const sp of trialSpecs) {
        quickArea += sp.count * sp.building.AreaCost;
      }
      if (quickArea > MAX_BASE_AREA) {
        continue;
      }
      const trialBase = evaluateBaseLayout(
        ctx,
        trialSpecs,
        {
          key: `trial:${options.groupKey}`,
          index: 0,
          label: prof.labelPrefix,
          industry: prof.industry,
          isHybridMining: prof.isHybridMining,
          cogcIndustry: prof.cogcIndustry,
          experts: prof.experts,
          fertilityOverride: rs.req.hasFarming ? rs.site?.fertility : undefined,
          plannedResourceFactors: rs.site?.resourceFactors,
          hasCorporateHq: hasCorpHq,
        },
        0,
        options.expandMode,
        true,
      );
      if (!trialBase) {
        continue;
      }
      const affinity =
        (vertical ? 10_000 : 0) +
        (sharedBld ? (addedNewBld ? 1_500 : 3_000) : 0) -
        (addedNewBld ? 500 : 0) +
        trialBase.area * 0.1;
      if (affinity > bestAffinity) {
        bestAffinity = affinity;
        bestBinIdx = bi;
      }
    }
    if (bestBinIdx >= 0) {
      residualBins[bestBinIdx].push(...u.tasks);
    } else {
      residualBins.push([...u.tasks]);
    }
  }

  const bases: ChainPlannedBase[] = [];
  const totalCnt =
    templates.reduce((s, x) => s + x.count, 0) +
    residualBins.length +
    (options.reservedKeys?.size ?? 0);
  let seq = 0;
  const cfgTargets = configTargets(ctx.config);
  const assignDemand = (
    b: ChainPlannedBase,
    rem: Map<string, number>,
    tSet: ReadonlySet<string>,
    tplIntraTickers?: ReadonlySet<string>,
  ) => {
    const c = cloneBase(b, b.index);
    const ext = new Map<string, number>();
    const outs = new Map<string, number>();
    const ins = new Map<string, number>();
    for (const g of c.production) {
      for (const l of g.lines) {
        if (l.dailyBatches > EPS) {
          addRecipeFlows(l.option.recipe, l.dailyBatches, outs, ins);
        }
      }
    }
    const intraRem = c.isManuallyEdited ? new Map(ins) : undefined;
    for (const g of c.production) {
      for (const l of g.lines) {
        const alloc = Math.min(rem.get(l.option.id) ?? 0, l.dailyNetOutput);
        rem.set(l.option.id, Math.max(0, (rem.get(l.option.id) ?? 0) - alloc));
        if (c.isManuallyEdited) {
          const ticker = l.option.outputTicker;
          const intra = intraRem?.get(ticker) ?? 0;
          if (intra > EPS) {
            intraRem!.set(ticker, 0);
          }
          // 模板需求本身仅对模板内互相消耗的物料包含站内消耗；其它产线的 alloc 是纯外部需求，
          // 不能再减一次手动编辑新增的站内消耗，同时保留站内需求展示。
          const extAlloc =
            tplIntraTickers?.has(ticker) === true ? Math.max(0, alloc - intra) : alloc;
          l.requiredDailyOutput = extAlloc + intra;
          if (extAlloc > EPS) {
            addMap(ext, ticker, extAlloc);
          }
        } else {
          l.requiredDailyOutput = alloc;
          if (l.requiredDailyOutput > EPS) {
            addMap(ext, l.option.outputTicker, l.requiredDailyOutput);
          }
        }
      }
    }
    if (hasPos(ctx.config.maxSurplusMarketShare)) {
      if (!c.isManuallyEdited) {
        subtractIntra(ext, ins);
      }
      Object.assign(
        c,
        calcFinancials(
          ctx,
          outs,
          ins,
          c.workforceConsumption,
          ext,
          tSet,
          c.dailyRepairs,
          c.buildCost,
        ),
      );
    }
    return c;
  };

  const templateEdited = new Set<string>();
  for (const tpl of templates) {
    const rem = new Map<string, number>();
    const tSet = new Set(cfgTargets);
    const tplOutputs = new Set<string>();
    const tplIntraTickers = new Set<string>();
    for (const t of tpl.tasks) {
      addMap(rem, t.option.id, t.minDailyOutput);
      tplOutputs.add(t.option.outputTicker);
      if (t.isTarget) {
        tSet.add(t.option.outputTicker);
      }
    }
    for (const t of tpl.tasks) {
      for (const inp of t.option.recipe.Inputs) {
        if (inp.CommodityTicker && inp.Amount > 0 && tplOutputs.has(inp.CommodityTicker)) {
          tplIntraTickers.add(inp.CommodityTicker);
        }
      }
    }
    const targetOptionIds = tpl.tasks.filter(t => t.isTarget).map(t => t.option.id);
    for (let k = 0; k < tpl.count; k++) {
      // 手动编辑过的终端基地已能覆盖目标需求时，不再额外补建终端基地。
      if (
        k > 0 &&
        templateEdited.size > 0 &&
        targetOptionIds.length > 0 &&
        targetOptionIds.every(id => (rem.get(id) ?? 0) <= EPS)
      ) {
        break;
      }
      const nSeq = nextSeq(seq);
      const key = `${pfx}${nSeq}`;
      const rs = resolveSite(key, tpl.tasks);
      if (rs.missing) {
        continue;
      }
      seq = nSeq;
      let custom =
        ctx.config.stoOverrides[key] !== undefined ||
        rs.site?.planetId !== tpl.site?.planetId ||
        resolveSiteCorporateHq(ctx.config, rs.site) !== resolveSiteCorporateHq(ctx.config, tpl.site)
          ? packBin(
              key,
              options.startIndex + seq - 1,
              tpl.tasks.map(t => ({
                ...t,
                minDailyOutput: 0,
                isTarget: t.isTarget || (!tpl.vertical && t.option.id === tpl.anchorId),
              })),
              rs.site,
              tpl.mode,
              totalCnt === 1 ? 0 : seq,
            ).base
          : undefined;
      const prof = binProf(tpl.tasks, rs.site);
      let raw = custom ?? {
        ...tpl.base,
        key,
        index: options.startIndex + seq - 1,
        label: totalCnt === 1 ? prof.labelPrefix : `${prof.labelPrefix} #${seq}`,
      };
      // 最后一座终端垂直基地如果只剩部分需求，按剩余需求量缩容，不再复制整座满编基地。
      if (targetOptionIds.length > 0) {
        const anchorId = targetOptionIds[0];
        const anchorTask = tpl.tasks.find(t => t.option.id === anchorId);
        const fullTargetOut =
          (custom ?? tpl.base).production.flatMap(g => g.lines).find(l => l.option.id === anchorId)
            ?.dailyNetOutput ?? 0;
        const remTarget = rem.get(anchorId) ?? 0;
        const isVerticalBundle =
          tpl.tasks.length > 0 &&
          tpl.tasks.every(
            t => t.verticalBundleId && t.verticalBundleId === tpl.tasks[0].verticalBundleId,
          );
        if (
          isVerticalBundle &&
          anchorTask &&
          !hasPos(anchorTask.targetBaseCount) &&
          fullTargetOut > EPS &&
          remTarget > EPS &&
          remTarget < fullTargetOut * (1 - 1e-4) &&
          anchorTask.minDailyOutput > EPS
        ) {
          const ratio = remTarget / anchorTask.minDailyOutput;
          const partialTasks = tpl.tasks.map(t => ({
            ...t,
            minDailyOutput: t.minDailyOutput * ratio,
          }));
          const partial = packBin(
            key,
            options.startIndex + seq - 1,
            partialTasks,
            rs.site,
            tpl.mode,
            totalCnt === 1 ? 0 : seq,
          ).base;
          if (partial) {
            custom = partial;
            raw = partial;
          }
        }
      }
      // 先应用手动编辑再按实际产出扣减需求，避免手动改动后的终端基地仍按原计划扩产/补建。
      if (hasManualBaseEdit(ctx.config.baseEdits?.[key])) {
        raw = applyEdit(raw);
        templateEdited.add(key);
      }
      bases.push(assignDemand(raw, rem, tSet, tplIntraTickers));
    }
  }

  for (const bin of residualBins) {
    const nSeq = nextSeq(seq);
    const key = `${pfx}${nSeq}`;
    const rs = resolveSite(key, bin);
    if (rs.missing) {
      continue;
    }
    const packed = packBin(
      key,
      options.startIndex + nSeq - 1,
      bin,
      rs.site,
      options.expandMode,
      totalCnt === 1 && seq === 0 && !hasReserved ? 0 : nSeq,
    ).base;
    if (packed) {
      seq = nSeq;
      bases.push(packed);
      continue;
    }
    for (const task of bin) {
      let rem = task.minDailyOutput;
      const keepZeroOnce =
        task.isTarget || ctx.config.overrides[task.option.outputTicker]?.mode === 'produce';
      for (let g = 0; g < 16 && (rem > EPS || (g === 0 && keepZeroOnce)); g++) {
        const oSeq = nextSeq(seq);
        const oKey = `${pfx}${oSeq}`;
        const cur = { ...task, minDailyOutput: rem };
        const ors = resolveSite(oKey, [cur]);
        if (ors.missing) {
          break;
        }
        const direct = packBin(
          oKey,
          options.startIndex + oSeq - 1,
          [cur],
          ors.site,
          options.expandMode,
          oSeq,
        ).base;
        if (direct) {
          seq = oSeq;
          bases.push(direct);
          break;
        }
        const full = packBin(
          oKey,
          options.startIndex + oSeq - 1,
          [{ ...cur, minDailyOutput: 0, isTarget: true }],
          ors.site,
          'output',
          oSeq,
        ).base;
        const prod =
          full?.production.flatMap(p => p.lines).find(l => l.option.id === cur.option.id)
            ?.dailyNetOutput ?? 0;
        if (!full || prod <= EPS) {
          break;
        }
        seq = oSeq;
        const tSet = new Set(cfgTargets);
        if (task.isTarget) {
          tSet.add(task.option.outputTicker);
        }
        bases.push(assignDemand(full, new Map([[cur.option.id, rem]]), tSet));
        rem -= prod;
      }
    }
  }
  return save(bases.map(b => (templateEdited.has(b.key) ? b : applyEdit(b))));
}
