import { envMaterials, type PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import {
  BUILDING_DEGRADATION_DAYS,
  calcFertilityFactor,
  calcRequiredPermits,
  getPlanProductionFees,
  sumProductionFeesForMarket,
  type ProductionFeeLine,
} from '@src/features/XIT/PLAN/plan-production';
import {
  getActiveCogcProgram,
  getPlanetRecipes,
  type PlanetEnvironment,
} from '@src/features/XIT/PLAN/plan-planet';
import type { PlannedBuilding } from '@src/features/XIT/PLAN/tile-state';
import type { FioBuilding, FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import {
  freePlots,
  type PlanetDetail,
  type SearchPlanet,
  type Workforce,
} from '@src/features/XIT/PSEARCH/psearch-index';
import {
  CX_SYSTEMS,
  getSystemDistanceMap,
  jumpsFor,
  systemOfPlanet,
  type ExchangeCode,
  type Jumps,
} from '@src/features/XIT/PSEARCH/psearch-jumps';
import {
  adaptBaseToExistingRetrofitSite,
  addRecipeFlows,
  calcBuildingCogcFactor,
  calcChainEfficiencyBreakdown,
  calcProductionCashflow,
  calcUnabsorbableSurplusValue,
  cogcCodeToProgramType,
  cogcProgramTypeToCode,
  collectBaseCogcBonusCodes,
  collectBuildingWorkforceCogcs,
  computeGroupRecipeRatios,
  createPackerContext,
  isCorporateHqPlanet,
  resolveConfigAddedPermits,
  resolvePlanetBaseCogc,
  resolveSiteCorporateHq,
  STANDARD_ROCKY_ENV,
} from './chain-packer';
import { planIndustrialChain } from './chain-planner';
import { buildExtractionRecipe } from './chain-recipes';
import { computeBaseStorage } from './chain-storage';
import {
  DEFAULT_CHAIN_QUEUE_SLOTS,
  type ChainBaseRealEvaluation,
  type ChainBaseSiteSpec,
  type ChainConfig,
  type ChainEconomics,
  type ChainExistingSite,
  type ChainPlanetCandidate,
  type ChainPlanetConstraints,
  type ChainPlanResult,
  type ChainPlannedBase,
  type ExtractableResourceMap,
  type ExtractableResourceType,
  type PlanetRecommendationOptions,
} from './chain-types';

const DAY_MS = 86_400_000;
const BASE_DAILY: Record<string, number> = { MINERAL: 70, LIQUID: 70, GASEOUS: 60 };
const CX_CODES = Object.keys(CX_SYSTEMS) as ExchangeCode[];
const ZERO_WF = { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 };
const RELAXED = {
  maxCxJumps: undefined,
  normalEnvOnly: false,
  allowGasPlanets: true,
  requireUnemployedWorkforce: false,
} as const;

interface PoolParams {
  planets: readonly SearchPlanet[];
  pool?: IndexedPlanetPool;
  details?: Readonly<Record<string, PlanetDetail>>;
  planetEnvs?: Readonly<Record<string, PlanetEnvironment>>;
  /** 游戏实时 cogcsStore 覆盖（key: 星球 ID，value: 当前生效的 CoGC programType 列表，空数组代表明确无激活/罢工）。 */
  liveCogcByPlanet?: Readonly<Record<string, readonly string[]>>;
  popr?: Readonly<Record<string, Workforce>>;
  manualSelections?: Readonly<Record<string, string>>;
  /** 改造模式选中的现有基地快照（按选择顺序参与选星）。 */
  retrofitSites?: readonly ChainExistingSite[];
}
interface EvalCtx {
  pool?: IndexedPlanetPool;
  details: Readonly<Partial<Record<string, PlanetDetail>>>;
  planetEnvs?: Readonly<Partial<Record<string, PlanetEnvironment>>>;
  liveCogcByPlanet?: Readonly<Partial<Record<string, readonly string[]>>>;
  popr: Readonly<Partial<Record<string, Workforce>>>;
  options: PlanetRecommendationOptions;
  corporateHqPlanetId?: string;
}
interface SiteReq {
  extracts: readonly string[];
  extractTypes?: Readonly<Record<string, ExtractableResourceType>>;
  hasFarming: boolean;
  cogcIndustry?: string;
  /** 改造模式下目标基地实际可受益的 CoGC 代码（按生产建筑专业与人口层级推导）。 */
  cogcBonusCodes?: ReadonlySet<string>;
  hasGasExtraction?: boolean;
  inferGas?: boolean;
  wf?: ChainPlannedBase['requiredWorkforce'];
}
interface Scored {
  planet: SearchPlanet;
  score: number;
  scoreBonus: number;
  cxJumps: number | undefined;
  chainAvgJumps: number | undefined;
  terminalJumps?: number;
  cogcMatched: boolean;
  cogcActive: boolean;
  isExistingSite: boolean;
}

const normalizeRetrofitOptions = (
  options: PlanetRecommendationOptions,
  retrofitSites?: readonly ChainExistingSite[],
): PlanetRecommendationOptions => {
  const siteIds = (retrofitSites ?? []).map(s => s.planetId.toUpperCase());
  if (options.retrofitPlanetIds === undefined && siteIds.length === 0) {
    return options;
  }
  const ids = new Set([
    ...(options.retrofitPlanetIds ?? []).map(id => id.toUpperCase()),
    ...siteIds,
  ]);
  return { ...options, retrofitPlanetIds: [...ids] };
};

const poolMatchesOptions = (
  pool: IndexedPlanetPool,
  options: PlanetRecommendationOptions,
): boolean => {
  const retrofitMode = options.retrofitPlanetIds !== undefined;
  if (pool.retrofitMode !== retrofitMode) {
    return false;
  }
  if (retrofitMode) {
    const want = options.retrofitPlanetIds ?? [];
    return (
      want.length === pool.retrofitIds.size &&
      want.every(id => pool.retrofitIds.has(id.toUpperCase()))
    );
  }
  const hasMax = options.maxCxJumps !== undefined && Number.isFinite(options.maxCxJumps);
  const maxCx = hasMax ? options.maxCxJumps : undefined;
  if (
    pool.anchorExchange !== options.anchorExchange ||
    pool.maxCxJumps !== maxCx ||
    pool.normalEnvOnly !== options.normalEnvOnly ||
    pool.allowGasPlanets !== options.allowGasPlanets
  ) {
    return false;
  }
  const owned = new Set((options.ownedPlanetIds ?? []).map(id => id.toUpperCase()));
  return owned.size === pool.ownedIds.size && [...owned].every(id => pool.ownedIds.has(id));
};

export interface TargetBuildingCount {
  ticker: string;
  count: number;
}

/** 目标基地的建筑清单（与 BPLAN/JH 导出口径一致，零批次产线不计入）。 */
export function targetBuildingsOfBase(base: ChainPlannedBase): TargetBuildingCount[] {
  const counts = new Map<string, number>();
  const add = (ticker: string, count: number) => {
    if (!ticker || count <= 0) {
      return;
    }
    counts.set(ticker, (counts.get(ticker) ?? 0) + count);
  };
  add('CM', 1);
  for (const g of base.production) {
    if (g.count > 0 && g.lines.some(l => l.dailyBatches > 1e-6)) {
      add(g.building.Ticker, g.count);
    }
  }
  for (const h of base.housing) {
    add(h.ticker, h.count);
  }
  add('STO', base.stoCount);
  return [...counts.entries()]
    .map(([ticker, count]) => ({ ticker, count }))
    .sort((a, b) => a.ticker.localeCompare(b.ticker));
}

interface RetrofitMatch {
  keepRatio: number;
  excess: number;
  exact: boolean;
  score: number;
}

const retrofitMatch = (base: ChainPlannedBase, site: ChainExistingSite): RetrofitMatch => {
  const target = new Map(targetBuildingsOfBase(base).map(x => [x.ticker, x.count]));
  const existing = new Map(site.buildings.map(b => [b.ticker, b.count]));
  let targetTotal = 0;
  let kept = 0;
  for (const [ticker, need] of target) {
    targetTotal += need;
    kept += Math.min(need, existing.get(ticker) ?? 0);
  }
  let excess = 0;
  for (const b of site.buildings) {
    if (b.ticker === 'CM' || b.moduleType === 'CORE') {
      continue;
    }
    excess += Math.max(0, b.count - (target.get(b.ticker) ?? 0));
  }
  const keepRatio = targetTotal > 0 ? kept / targetTotal : 0;
  const exact = kept === targetTotal && excess === 0;
  // 改造模式优先避免拆旧补新：保留率权重远高于距离/环境/CoGC，额外建筑按拆除量扣分。
  return { keepRatio, excess, exact, score: keepRatio * 10_000 - excess * 100 };
};
export interface CachedPlanetMeta {
  system: string;
  plots: number;
  isNormalEnv: boolean;
  envPenaltyRocky: number;
  envPenaltyGas: number;
  envTags: string[];
  cxJumps: Jumps | undefined;
  resourceFactorByTicker: Map<string, number>;
  resourceFactorByTyped: Map<string, number>;
}
export interface IndexedPlanetPool {
  anchorExchange: ExchangeCode | 'UNIVERSE';
  maxCxJumps: number | undefined;
  normalEnvOnly: boolean;
  allowGasPlanets: boolean;
  ownedIds: ReadonlySet<string>;
  retrofitIds: ReadonlySet<string>;
  retrofitMode: boolean;
  allBuildable: SearchPlanet[];
  planetById: Map<string, SearchPlanet>;
  metaById: Map<string, CachedPlanetMeta>;
  byProgram: Map<string, SearchPlanet[]>;
  byResource: Map<string, SearchPlanet[]>;
  byTypedResource: Map<string, SearchPlanet[]>;
  fertile: SearchPlanet[];
}

const cxListFor = (a: ExchangeCode | 'UNIVERSE'): ExchangeCode[] =>
  a === 'UNIVERSE' ? CX_CODES : [a];
const envFor = (
  envs: Readonly<Partial<Record<string, PlanetEnvironment>>> | undefined,
  id: string,
) => {
  if (!envs) {
    return undefined;
  }
  const hit = envs[id] ?? envs[id.toUpperCase()];
  if (hit !== undefined) {
    return hit;
  }
  const upper = id.toUpperCase();
  for (const [key, value] of Object.entries(envs)) {
    if (key.toUpperCase() === upper) {
      return value;
    }
  }
  return undefined;
};
const liveCogcFor = (
  liveMap: Readonly<Partial<Record<string, readonly string[]>>> | undefined,
  id: string,
): readonly string[] | undefined => {
  if (!liveMap) {
    return undefined;
  }
  const hit = liveMap[id] ?? liveMap[id.toUpperCase()];
  if (hit !== undefined) {
    return hit;
  }
  const upper = id.toUpperCase();
  for (const [key, value] of Object.entries(liveMap)) {
    if (key.toUpperCase() === upper) {
      return value;
    }
  }
  return undefined;
};
const hasId = (ids: ReadonlySet<string> | undefined, id: string) =>
  ids !== undefined && (ids.has(id) || ids.has(id.toUpperCase()));
const pushMap = <K, V>(m: Map<K, V[]>, k: K, v: V) => m.get(k)?.push(v) ?? m.set(k, [v]);
const addNum = (m: Map<string, number>, k: string, v: number) =>
  k && Math.abs(v) >= 1e-8 ? m.set(k, (m.get(k) ?? 0) + v) : m;
const indexFactor = (type: string, daily: number, maxDaily: number) => {
  const b = BASE_DAILY[type] ?? 70;
  return daily > 0
    ? Math.max(0.01, Math.min(1.5, daily / b))
    : Math.max(0.01, Math.min(1, maxDaily / (b * 1.5)));
};
const minCxJump = (j: Jumps | undefined, cxs: readonly ExchangeCode[]) =>
  !j ? undefined : cxs.length === 1 ? j[cxs[0]] : Math.min(...cxs.map(cx => j[cx]));

export const planetToSyntheticEnv = (p: SearchPlanet): PlanetEnv => ({
  surface: p.surface,
  gravity: p.gravity === 'LOW' ? 0.1 : p.gravity === 'HIGH' ? 3 : 1,
  pressure: p.pressure === 'LOW' ? 0.1 : p.pressure === 'HIGH' ? 3 : 1,
  temperature: p.temperature === 'LOW' ? -50 : p.temperature === 'HIGH' ? 100 : 20,
});
export const getPlanetEnvTags = (p: SearchPlanet) => {
  const t = [
    !p.surface ? '气态' : '',
    p.gravity === 'LOW' ? '低重' : p.gravity === 'HIGH' ? '高重' : '',
    p.pressure === 'LOW' ? '低压' : p.pressure === 'HIGH' ? '高压' : '',
    p.temperature === 'LOW' ? '低温' : p.temperature === 'HIGH' ? '高温' : '',
  ].filter(Boolean);
  return t.length > 0 ? t : ['三正常'];
};
export const isNormalPlanetEnv = (p: SearchPlanet) =>
  p.surface && p.gravity === 'NORMAL' && p.pressure === 'NORMAL' && p.temperature === 'NORMAL';
export const isFertilePlanet = (p: SearchPlanet, env?: PlanetEnvironment) => {
  const f = env?.fertility ?? p.fertility;
  return Number.isFinite(f) && f > -1;
};

export function estimateResourceFactor(
  planet: SearchPlanet,
  ticker: string,
  detail?: PlanetDetail,
  env?: PlanetEnvironment,
  reqType?: ExtractableResourceType,
): number | undefined {
  if (env) {
    const h = env.resources.find(r => r.ticker === ticker && (!reqType || r.type === reqType));
    if (h) {
      return Number.isFinite(h.factor) && h.factor > 0 ? h.factor : undefined;
    }
    if (reqType) {
      return undefined;
    }
  }
  const hit = planet.resources.find(
    r => r.ticker === ticker && (r.maxDaily > 0 || r.daily > 0) && (!reqType || r.type === reqType),
  );
  if (reqType && !hit) {
    return undefined;
  }
  const exact = detail?.factors[ticker];
  return exact !== undefined
    ? Number.isFinite(exact) && exact > 0
      ? exact
      : undefined
    : hit
      ? indexFactor(hit.type, hit.daily, hit.maxDaily)
      : undefined;
}

const fastFactor = (
  p: SearchPlanet,
  m: CachedPlanetMeta | undefined,
  t: string,
  ctx: EvalCtx,
  rt?: ExtractableResourceType,
) => {
  const e = envFor(ctx.planetEnvs, p.id);
  const d = ctx.details[p.id];
  return !e && !d && m
    ? rt
      ? m.resourceFactorByTyped.get(`${t}:${rt}`)
      : m.resourceFactorByTicker.get(t)
    : estimateResourceFactor(p, t, d, e, rt);
};

export function getPlanetActiveCogcIndustries(
  p: SearchPlanet | undefined,
  env?: PlanetEnvironment,
  livePrograms?: readonly string[],
): string[] {
  return getPlanetActiveCogcProgramTypes(p, env, Date.now(), livePrograms)
    .map(cogcProgramTypeToCode)
    .filter((c): c is string => Boolean(c));
}

export function getPlanetActiveCogcProgramTypes(
  p: SearchPlanet | undefined,
  env?: PlanetEnvironment,
  now = Date.now(),
  livePrograms?: readonly string[],
): string[] {
  // 游戏内实时 cogcsStore 优先级最高（显式空数组表示未激活或罢工）。
  if (livePrograms !== undefined) {
    return [...new Set(livePrograms.filter(Boolean))];
  }
  // 实时环境优先：env 存在但 cogcPrograms 缺失，表示当前没有生效的 CoGC
  // （未激活/罢工），不能回退到索引里的历史或未来项目。
  if (env !== undefined) {
    if (env.cogcPrograms === undefined) {
      return [];
    }
    const active = getActiveCogcProgram(env, now);
    return active ? [active] : [];
  }
  if (!p || p.cogcStatus !== 'ACTIVE') {
    return [];
  }
  if (p.cogcProgramWindows !== undefined) {
    return [
      ...new Set(
        p.cogcProgramWindows
          .filter(w => w.startEpochMs <= now && now < w.endEpochMs)
          .map(w => w.programType)
          .filter(Boolean),
      ),
    ];
  }
  // 旧缓存没有时间窗时兼容回退到索引列表。
  return [...new Set(p.cogcPrograms)];
}

const isCogcMatched = (
  p: SearchPlanet,
  reqProg: string | undefined,
  env?: PlanetEnvironment,
  livePrograms?: readonly string[],
) =>
  reqProg === undefined
    ? true
    : getPlanetActiveCogcProgramTypes(p, env, Date.now(), livePrograms).includes(reqProg);

const isReqCogcMatched = (
  p: SearchPlanet,
  req: Pick<SiteReq, 'cogcIndustry' | 'cogcBonusCodes'>,
  env?: PlanetEnvironment,
  livePrograms?: readonly string[],
) => {
  if (req.cogcBonusCodes !== undefined) {
    return (
      req.cogcBonusCodes.size === 0 ||
      getPlanetActiveCogcIndustries(p, env, livePrograms).some(c => req.cogcBonusCodes!.has(c))
    );
  }
  return isCogcMatched(p, cogcCodeToProgramType(req.cogcIndustry), env, livePrograms);
};

const reqHasCogc = (req: Pick<SiteReq, 'cogcIndustry' | 'cogcBonusCodes'>) =>
  req.cogcBonusCodes !== undefined
    ? req.cogcBonusCodes.size > 0
    : cogcCodeToProgramType(req.cogcIndustry) !== undefined;

function cogcCandidatePlanets(
  pool: IndexedPlanetPool,
  programType: string,
  planetEnvs?: Readonly<Partial<Record<string, PlanetEnvironment>>>,
  liveCogcByPlanet?: Readonly<Partial<Record<string, readonly string[]>>>,
): SearchPlanet[] {
  const candidates = new Map<string, SearchPlanet>();
  for (const planet of pool.byProgram.get(programType) ?? []) {
    if (
      liveCogcFor(liveCogcByPlanet, planet.id) !== undefined ||
      envFor(planetEnvs, planet.id) !== undefined
    ) {
      continue;
    }
    if (pool.metaById.has(planet.id) && isCogcMatched(planet, programType)) {
      candidates.set(planet.id, planet);
    }
  }
  for (const [id, env] of Object.entries(planetEnvs ?? {})) {
    if (!env || liveCogcFor(liveCogcByPlanet, id) !== undefined) {
      continue;
    }
    const planet = pool.planetById.get(id) ?? pool.planetById.get(id.toUpperCase());
    if (planet && pool.metaById.has(planet.id) && isCogcMatched(planet, programType, env)) {
      candidates.set(planet.id, planet);
    }
  }
  for (const [id, live] of Object.entries(liveCogcByPlanet ?? {})) {
    if (live === undefined) {
      continue;
    }
    const planet = pool.planetById.get(id) ?? pool.planetById.get(id.toUpperCase());
    if (
      planet &&
      pool.metaById.has(planet.id) &&
      isCogcMatched(planet, programType, envFor(planetEnvs, planet.id), live)
    ) {
      candidates.set(planet.id, planet);
    }
  }
  return [...candidates.values()];
}

function cogcCandidatePlanetsForReq(
  pool: IndexedPlanetPool,
  req: Pick<SiteReq, 'cogcIndustry' | 'cogcBonusCodes'>,
  planetEnvs?: Readonly<Partial<Record<string, PlanetEnvironment>>>,
  liveCogcByPlanet?: Readonly<Partial<Record<string, readonly string[]>>>,
): SearchPlanet[] | undefined {
  if (req.cogcBonusCodes !== undefined) {
    if (req.cogcBonusCodes.size === 0) {
      return undefined;
    }
    const candidates = new Map<string, SearchPlanet>();
    for (const code of req.cogcBonusCodes) {
      const programType = cogcCodeToProgramType(code);
      if (!programType) {
        continue;
      }
      for (const planet of cogcCandidatePlanets(pool, programType, planetEnvs, liveCogcByPlanet)) {
        if (
          isReqCogcMatched(
            planet,
            req,
            envFor(planetEnvs, planet.id),
            liveCogcFor(liveCogcByPlanet, planet.id),
          )
        ) {
          candidates.set(planet.id, planet);
        }
      }
    }
    return [...candidates.values()];
  }
  const programType = cogcCodeToProgramType(req.cogcIndustry);
  return programType !== undefined
    ? cogcCandidatePlanets(pool, programType, planetEnvs, liveCogcByPlanet)
    : undefined;
}

const hasWf = (req: ChainPlannedBase['requiredWorkforce'], wf: Workforce) =>
  wf.pioneer >= req.Pioneers &&
  wf.settler >= req.Settlers &&
  wf.technician >= req.Technicians &&
  wf.engineer >= req.Engineers &&
  wf.scientist >= req.Scientists;

const envPenalty = (p: SearchPlanet, gas = false) =>
  (p.surface ? 0 : gas ? 10 : 18) +
  (p.pressure === 'LOW' ? 22 : p.pressure === 'HIGH' ? 8 : 0) +
  (p.temperature === 'LOW' ? 22 : p.temperature === 'HIGH' ? 8 : 0) +
  (p.gravity !== 'NORMAL' ? 8 : 0);

const matchesReq = (p: SearchPlanet, req: SiteReq, ctx: EvalCtx) => {
  const meta = ctx.pool?.metaById.get(p.id);
  return (
    (!req.hasFarming || isFertilePlanet(p, envFor(ctx.planetEnvs, p.id))) &&
    req.extracts.every(t => fastFactor(p, meta, t, ctx, req.extractTypes?.[t]) !== undefined)
  );
};

function buildSiteSpec(
  planet: SearchPlanet,
  extracts: readonly string[],
  hasFarming: boolean,
  resourceTypes: Readonly<Record<string, ExtractableResourceType>> | undefined,
  detail?: PlanetDetail,
  env?: PlanetEnvironment,
  corporateHqPlanetId?: string,
  livePrograms?: readonly string[],
): ChainBaseSiteSpec | undefined {
  if (hasFarming && !isFertilePlanet(planet, env)) {
    return undefined;
  }
  const resourceFactors: Record<string, number> = {};
  const resolved: Record<string, ExtractableResourceType> = {};
  for (const res of extracts) {
    const rt = resourceTypes?.[res];
    const f = estimateResourceFactor(planet, res, detail, env, rt);
    if (f === undefined || f <= 0) {
      return undefined;
    }
    resourceFactors[res] = f;
    const actual =
      rt ??
      env?.resources.find(r => r.ticker === res)?.type ??
      (planet.resources.find(r => r.ticker === res)?.type as ExtractableResourceType | undefined);
    if (actual) {
      resolved[res] = actual;
    }
  }
  return {
    planetId: planet.id,
    fertility: hasFarming ? (env?.fertility ?? planet.fertility) : undefined,
    resourceFactors,
    resourceTypes: Object.keys(resolved).length > 0 ? resolved : undefined,
    cogcIndustries: getPlanetActiveCogcIndustries(planet, env, livePrograms),
    hasCorporateHq: isCorporateHqPlanet(planet.id, corporateHqPlanetId) || undefined,
  };
}

export function buildIndexedPlanetPool(
  planets: readonly SearchPlanet[],
  options: PlanetRecommendationOptions,
): IndexedPlanetPool {
  const retrofitMode = options.retrofitPlanetIds !== undefined;
  const retrofitIds = new Set((options.retrofitPlanetIds ?? []).map(id => id.toUpperCase()));
  const ownedIds = retrofitMode
    ? new Set<string>()
    : new Set((options.ownedPlanetIds ?? []).map(id => id.toUpperCase()));
  const allBuildable: SearchPlanet[] = [];
  const planetById = new Map<string, SearchPlanet>();
  const metaById = new Map<string, CachedPlanetMeta>();
  const byProgram = new Map<string, SearchPlanet[]>();
  const byResource = new Map<string, SearchPlanet[]>();
  const byTypedResource = new Map<string, SearchPlanet[]>();
  const fertile: SearchPlanet[] = [];
  const hasMax = options.maxCxJumps !== undefined && Number.isFinite(options.maxCxJumps);
  const cxs = cxListFor(options.anchorExchange);

  for (const p of planets) {
    if (planetById.has(p.id)) {
      continue;
    }
    const upperId = p.id.toUpperCase();
    const retrofit = retrofitIds.has(upperId);
    if (retrofitMode && !retrofit) {
      continue;
    }
    planetById.set(p.id, p);
    if (!planetById.has(upperId)) {
      planetById.set(upperId, p);
    }
    const plots = freePlots(p);
    const isNormalEnv = isNormalPlanetEnv(p);
    const cxJumps = jumpsFor(p.id);
    const owned = ownedIds.has(upperId);
    if (
      !retrofit &&
      ((plots < 1 && !owned) ||
        (!options.allowGasPlanets && !p.surface) ||
        (options.normalEnvOnly && !isNormalEnv) ||
        (hasMax && (!cxJumps || !cxs.some(cx => cxJumps[cx] <= options.maxCxJumps!))))
    ) {
      continue;
    }
    const byT = new Map<string, number>();
    const byTy = new Map<string, number>();
    for (const r of p.resources) {
      if (r.maxDaily <= 0 && r.daily <= 0) {
        continue;
      }
      const f = indexFactor(r.type, r.daily, r.maxDaily);
      if (!byT.has(r.ticker)) {
        byT.set(r.ticker, f);
        pushMap(byResource, r.ticker, p);
      }
      if (r.type === 'MINERAL' || r.type === 'LIQUID' || r.type === 'GASEOUS') {
        const k = `${r.ticker}:${r.type}`;
        if (!byTy.has(k)) {
          byTy.set(k, f);
          pushMap(byTypedResource, k, p);
        }
      }
    }
    metaById.set(p.id, {
      system: systemOfPlanet(p.id),
      plots,
      isNormalEnv,
      envPenaltyRocky: envPenalty(p, false),
      envPenaltyGas: envPenalty(p, true),
      envTags: getPlanetEnvTags(p),
      cxJumps,
      resourceFactorByTicker: byT,
      resourceFactorByTyped: byTy,
    });
    allBuildable.push(p);
    if (isFertilePlanet(p)) {
      fertile.push(p);
    }
    if (p.cogcStatus === 'ACTIVE') {
      // 索引时间窗内全部可能生效的项目类型，避免 CoGC 轮换后复用候选池漏掉新生效星球；
      // 查询时 cogcCandidatePlanets 仍会调用 isCogcMatched(planet, programType) 按当前时刻校验。
      const indexablePrograms =
        p.cogcProgramWindows !== undefined
          ? [...new Set(p.cogcProgramWindows.map(w => w.programType).filter(Boolean))]
          : [...new Set(p.cogcPrograms.filter(Boolean))];
      for (const prog of indexablePrograms) {
        pushMap(byProgram, prog, p);
      }
    }
  }
  return {
    anchorExchange: options.anchorExchange,
    maxCxJumps: hasMax ? options.maxCxJumps : undefined,
    normalEnvOnly: options.normalEnvOnly,
    allowGasPlanets: options.allowGasPlanets,
    ownedIds,
    retrofitIds,
    retrofitMode,
    allBuildable,
    planetById,
    metaById,
    byProgram,
    byResource,
    byTypedResource,
    fertile,
  };
}

function collectHardLists(
  pool: IndexedPlanetPool,
  req: Pick<SiteReq, 'extracts' | 'extractTypes' | 'hasFarming'>,
) {
  const lists: SearchPlanet[][] = [];
  for (const res of req.extracts) {
    const rt = req.extractTypes?.[res];
    const list = rt ? pool.byTypedResource.get(`${res}:${rt}`) : pool.byResource.get(res);
    if (!list || list.length === 0) {
      return undefined;
    }
    lists.push(list);
  }
  if (req.hasFarming) {
    if (pool.fertile.length === 0) {
      return undefined;
    }
    lists.push(pool.fertile);
  }
  return lists.sort((a, b) => a.length - b.length);
}

function selectSubset(
  pool: IndexedPlanetPool,
  req: SiteReq,
  ctx: EvalCtx,
  usedIds?: ReadonlySet<string>,
  cxs?: readonly ExchangeCode[],
  strictCogc = false,
) {
  const hard = collectHardLists(pool, req);
  if (!hard) {
    return [];
  }
  // 改造模式的池里只有选中的现有基地，允许 CoGC 不匹配并由候选警告表达。
  if (pool.retrofitMode) {
    const list = hard.length > 0 ? hard[0] : pool.allBuildable;
    return usedIds ? list.filter(p => !hasId(usedIds, p.id)) : list;
  }
  const hasCogc = reqHasCogc(req);
  const addOwned = (list: SearchPlanet[]) => {
    if (pool.ownedIds.size === 0) {
      return list;
    }
    const seen = new Set(list.map(p => p.id.toUpperCase()));
    const extra: SearchPlanet[] = [];
    for (const id of pool.ownedIds) {
      if (seen.has(id.toUpperCase()) || hasId(usedIds, id)) {
        continue;
      }
      const planet = pool.planetById.get(id) ?? pool.planetById.get(id.toUpperCase());
      if (
        planet &&
        pool.metaById.has(planet.id) &&
        matchesReq(planet, req, ctx) &&
        (!strictCogc ||
          isReqCogcMatched(
            planet,
            req,
            envFor(ctx.planetEnvs, planet.id),
            liveCogcFor(ctx.liveCogcByPlanet, planet.id),
          )) &&
        (!ctx.options.requireUnemployedWorkforce ||
          (() => {
            const wf = ctx.popr[planet.id];
            return wf !== undefined && (!req.wf || hasWf(req.wf, wf));
          })())
      ) {
        extra.push(planet);
      }
    }
    return extra.length > 0 ? [...list, ...extra] : list;
  };
  const progList = hasCogc
    ? cogcCandidatePlanetsForReq(pool, req, ctx.planetEnvs, ctx.liveCogcByPlanet)
    : undefined;
  if (hasCogc && progList && progList.length > 0) {
    const narrow = hard.length > 0 && hard[0].length < progList.length ? hard[0] : progList;
    const hasMax =
      cxs !== undefined &&
      ctx.options.maxCxJumps !== undefined &&
      Number.isFinite(ctx.options.maxCxJumps);
    const exact = narrow.filter(p => {
      const wf = ctx.popr[p.id];
      const d = hasMax ? minCxJump(pool.metaById.get(p.id)?.cxJumps ?? jumpsFor(p.id), cxs) : 0;
      return (
        pool.metaById.has(p.id) &&
        !hasId(usedIds, p.id) &&
        isReqCogcMatched(
          p,
          req,
          envFor(ctx.planetEnvs, p.id),
          liveCogcFor(ctx.liveCogcByPlanet, p.id),
        ) &&
        matchesReq(p, req, ctx) &&
        (!ctx.options.requireUnemployedWorkforce ||
          (wf !== undefined && (!req.wf || hasWf(req.wf, wf)))) &&
        (!hasMax || (d !== undefined && d <= ctx.options.maxCxJumps!))
      );
    });
    if (exact.length > 0) {
      return addOwned(exact);
    }
  }
  if (strictCogc && hasCogc) {
    return [];
  }
  return addOwned(hard.length > 0 ? hard[0] : pool.allBuildable);
}

function scoreTop(
  req: SiteReq,
  planets: readonly SearchPlanet[],
  ctx: EvalCtx,
  cxs: readonly ExchangeCode[],
  opts: {
    limit?: number;
    used?: ReadonlySet<string>;
    neighbors?: readonly ReadonlyMap<string, number>[];
    terminalDistanceMap?: ReadonlyMap<string, number>;
    preferCogc?: boolean;
    requireCogcMatch?: boolean;
    scoreBonuses?: Readonly<Record<string, number>>;
  } = {},
): Scored[] {
  const { pool, details, planetEnvs, liveCogcByPlanet, popr, options } = ctx;
  const {
    limit = 1,
    used,
    neighbors = [],
    terminalDistanceMap,
    preferCogc = true,
    requireCogcMatch = false,
    scoreBonuses,
  } = opts;
  const retrofitMode = pool ? pool.retrofitMode : options.retrofitPlanetIds !== undefined;
  const hasMax = options.maxCxJumps !== undefined && Number.isFinite(options.maxCxJumps);
  const extLen = req.extracts.length;
  const hasGasReq =
    req.hasGasExtraction === true ||
    (req.extractTypes !== undefined && req.extracts.some(r => req.extractTypes![r] === 'GASEOUS'));
  const cap = Math.max(1, limit);
  const evaluated: { item: Scored; owned: boolean }[] = [];
  const ownedFallback = pool
    ? undefined
    : new Set((options.ownedPlanetIds ?? []).map(id => id.toUpperCase()));

  for (const planet of planets) {
    const pid = planet.id;
    if (hasId(used, pid)) {
      continue;
    }
    const meta = pool?.metaById.get(pid);
    const plots = meta ? meta.plots : freePlots(planet);
    const owned = pool
      ? pool.ownedIds.has(pid.toUpperCase())
      : ownedFallback!.has(pid.toUpperCase());
    const existingSite = pool
      ? pool.retrofitIds.has(pid.toUpperCase())
      : (options.retrofitPlanetIds ?? []).some(id => id.toUpperCase() === pid.toUpperCase());
    const env = envFor(planetEnvs, pid);
    const liveCogc = liveCogcFor(liveCogcByPlanet, pid);
    const wf = popr[pid];
    const cxJumps = minCxJump(meta ? meta.cxJumps : jumpsFor(pid), cxs);
    const activeCogc = getPlanetActiveCogcIndustries(planet, env, liveCogc);
    const cogcMatched = isReqCogcMatched(planet, req, env, liveCogc);
    if (requireCogcMatch && !retrofitMode && reqHasCogc(req) && !cogcMatched) {
      continue;
    }
    if (
      (plots < 1 && !owned && !existingSite) ||
      (!existingSite && !options.allowGasPlanets && !planet.surface) ||
      (!existingSite &&
        options.normalEnvOnly &&
        !(meta ? meta.isNormalEnv : isNormalPlanetEnv(planet))) ||
      (req.hasFarming && !isFertilePlanet(planet, env)) ||
      (!existingSite &&
        options.requireUnemployedWorkforce &&
        (!wf || (req.wf !== undefined && !hasWf(req.wf, wf)))) ||
      (!existingSite && hasMax && (cxJumps === undefined || cxJumps > options.maxCxJumps!))
    ) {
      continue;
    }
    let avgF = 0;
    let ok = true;
    for (const r of req.extracts) {
      const f = fastFactor(planet, meta, r, ctx, req.extractTypes?.[r]);
      if (f === undefined || f <= 0) {
        ok = false;
        break;
      }
      avgF += f;
    }
    if (!ok) {
      continue;
    }
    if (extLen > 0) {
      avgF /= extLen;
    }
    let chainAvgJumps: number | undefined;
    let terminalJumps: number | undefined;
    const sys = meta ? meta.system : systemOfPlanet(pid);
    if (neighbors.length > 0) {
      const ds = neighbors.map(dm => dm.get(sys)).filter((d): d is number => d !== undefined);
      chainAvgJumps = ds.length > 0 ? ds.reduce((a, b) => a + b, 0) / ds.length : undefined;
    }
    if (terminalDistanceMap !== undefined) {
      terminalJumps = terminalDistanceMap.get(sys);
    }
    const cogcActive = cogcMatched && activeCogc.length > 0;
    const hasGas =
      hasGasReq ||
      (req.inferGas === true &&
        extLen > 0 &&
        req.extracts.some(r =>
          planet.resources.some(pr => pr.ticker === r && pr.type === 'GASEOUS'),
        ));
    const det = details[pid];
    const scoreBonus = scoreBonuses?.[pid] ?? scoreBonuses?.[pid.toUpperCase()] ?? 0;
    const score =
      100 +
      (cogcMatched ? (cogcActive ? 60 : 45) : -80) +
      (extLen > 0 ? avgF * 60 : 0) +
      (req.hasFarming && isFertilePlanet(planet, env)
        ? (env?.fertility ?? planet.fertility) * 50
        : 0) -
      (cxJumps !== undefined ? cxJumps * 8.5 : 80) -
      (chainAvgJumps !== undefined ? chainAvgJumps * 5 - (chainAvgJumps === 0 ? 12 : 0) : 0) -
      (terminalDistanceMap !== undefined
        ? terminalJumps !== undefined
          ? terminalJumps * 9 - (terminalJumps === 0 ? 18 : 0)
          : 60
        : 0) -
      (meta ? (hasGas ? meta.envPenaltyGas : meta.envPenaltyRocky) : envPenalty(planet, hasGas)) +
      ((det?.facilities.hasLocalMarket ?? planet.hasLocalMarket) ? 6 : 0) +
      ((det?.facilities.hasWarehouse ?? planet.hasWarehouse) ? 4 : 0) +
      (isCorporateHqPlanet(pid, ctx.corporateHqPlanetId) ? 15 : 0) +
      Math.min(10, plots * 0.5) -
      (plots < 1 && !existingSite ? 30 : 0) +
      scoreBonus +
      (wf && req.wf ? (hasWf(req.wf, wf) ? 8 : -10) : 0);

    const item: Scored = {
      planet,
      score,
      scoreBonus,
      cxJumps,
      chainAvgJumps,
      terminalJumps,
      cogcMatched,
      cogcActive,
      isExistingSite: existingSite,
    };
    evaluated.push({ item, owned });
  }
  // 改造模式只表达 CoGC 差异（通过分数与警告），不能把选中的现有基地过滤掉。
  const hasCogcMatch =
    !retrofitMode &&
    preferCogc &&
    reqHasCogc(req) &&
    evaluated.some(({ item }) => item.cogcMatched);
  const candidates = hasCogcMatch ? evaluated.filter(({ item }) => item.cogcMatched) : evaluated;
  const ranked = candidates.map(({ item }) => item).sort((a, b) => b.score - a.score);
  const topK = ranked.slice(0, cap);
  const mustKeep = candidates
    .filter(({ owned, item }) => owned || item.isExistingSite)
    .map(({ item }) => item);
  const combined = new Map<string, Scored>();
  for (const item of mustKeep) {
    combined.set(item.planet.id, item);
  }
  for (const item of topK) {
    combined.set(item.planet.id, item);
  }
  const preferMatched = !retrofitMode && preferCogc && hasCogcMatch;
  return [...combined.values()].sort((a, b) => {
    if (preferMatched && a.cogcMatched !== b.cogcMatched) {
      return a.cogcMatched ? -1 : 1;
    }
    return b.score - a.score;
  });
}

function toCandidate(
  item: Scored,
  req: SiteReq,
  ctx: EvalCtx,
  anchorCx: ExchangeCode,
  isManualSelection = false,
): ChainPlanetCandidate {
  const {
    planet,
    score,
    cxJumps,
    chainAvgJumps,
    terminalJumps,
    cogcMatched,
    cogcActive,
    isExistingSite,
  } = item;
  const meta = ctx.pool?.metaById.get(planet.id);
  const detail = ctx.details[planet.id];
  const env = envFor(ctx.planetEnvs, planet.id);
  const liveCogc = liveCogcFor(ctx.liveCogcByPlanet, planet.id);
  const rawActiveCogc = getPlanetActiveCogcIndustries(planet, env, liveCogc);
  // 普通模式的推荐星球只展示与本基地匹配的 CoGC，避免旧索引里的多项目/历史项目干扰。
  const matchedActiveCogc =
    !isExistingSite && !isManualSelection && cogcMatched && reqHasCogc(req)
      ? rawActiveCogc.filter(c =>
          req.cogcBonusCodes !== undefined ? req.cogcBonusCodes.has(c) : c === req.cogcIndustry,
        )
      : rawActiveCogc;
  const activeCogc = matchedActiveCogc.length > 0 ? matchedActiveCogc : rawActiveCogc;
  const resourceFactors: Record<string, number> = {};
  const missingResources: string[] = [];
  for (const t of req.extracts) {
    const f = estimateResourceFactor(planet, t, detail, env, req.extractTypes?.[t]);
    if (f !== undefined) {
      resourceFactors[t] = f;
    } else {
      missingResources.push(t);
    }
  }
  const wf = ctx.popr[planet.id];
  const plots = meta ? meta.plots : freePlots(planet);
  const fertile = isFertilePlanet(planet, env);
  return {
    planet,
    detail,
    cxCode: anchorCx,
    cxJumps,
    chainAvgJumps,
    terminalJumps,
    freePlots: plots,
    cogcMatched,
    cogcActive,
    activeCogc,
    isExistingSite,
    isManualSelection: isManualSelection || undefined,
    envTags: meta ? meta.envTags : getPlanetEnvTags(planet),
    isNormalEnv: meta ? meta.isNormalEnv : isNormalPlanetEnv(planet),
    fertilityPercent: fertile
      ? Math.round(calcFertilityFactor('FRM', env?.fertility ?? planet.fertility) * 100)
      : undefined,
    resourceFactors,
    missingResources,
    warnings: [
      plots < 1 && !isExistingSite ? (isManualSelection ? '无空位' : '无空位（已有基地）') : '',
      planet.cogcStatus === 'ON_STRIKE' && env === undefined && liveCogc === undefined
        ? 'CoGC 罢工'
        : !cogcMatched
          ? '无匹配 CoGC'
          : '',
      req.hasFarming && !fertile ? '不可耕作' : '',
      missingResources.length > 0 ? `缺少矿藏：${missingResources.join('/')}` : '',
      wf && req.wf && !hasWf(req.wf, wf) ? '失业人口不足' : '',
    ].filter(Boolean),
    score,
  };
}

function buildBaseSiteReq(base: ChainPlannedBase, retrofitMode: boolean): SiteReq {
  const bonusCodes = collectBaseCogcBonusCodes(base);
  const effectiveCogc =
    base.cogcIndustry && base.cogcIndustry !== 'GENERAL' ? base.cogcIndustry : '';
  return {
    extracts: base.extractsResources,
    extractTypes: base.extractResourceTypes,
    hasFarming: base.hasFarming,
    cogcIndustry: effectiveCogc,
    cogcBonusCodes: retrofitMode
      ? bonusCodes
      : !effectiveCogc && !base.isManuallyEdited && bonusCodes.size > 0
        ? bonusCodes
        : undefined,
    hasGasExtraction: base.production.some(g => g.building.Ticker === 'COL'),
    wf: base.requiredWorkforce,
  };
}

/** 为用户手动填写的星球构造完整候选信息（即使不满足推荐筛选或 CoGC 也可展示并给出风险提示）。 */
export function buildManualPlanetCandidate(params: {
  base: ChainPlannedBase;
  planet: SearchPlanet;
  detail?: PlanetDetail;
  planetEnv?: PlanetEnvironment;
  liveCogcPrograms?: readonly string[];
  popr?: Workforce;
  anchorExchange: ExchangeCode | 'UNIVERSE';
  isExistingSite?: boolean;
  corporateHqPlanetId?: string;
  retrofitMode?: boolean;
}): ChainPlanetCandidate {
  const {
    base,
    planet,
    detail,
    planetEnv,
    liveCogcPrograms,
    popr,
    anchorExchange,
    isExistingSite = false,
    corporateHqPlanetId,
    retrofitMode = false,
  } = params;
  const req = buildBaseSiteReq(base, retrofitMode);
  const anchorCx: ExchangeCode = anchorExchange === 'UNIVERSE' ? 'IC1' : anchorExchange;
  const cxs = cxListFor(anchorExchange);
  const cxJumps = minCxJump(jumpsFor(planet.id), cxs);
  const activeCogc = getPlanetActiveCogcIndustries(planet, planetEnv, liveCogcPrograms);
  const cogcMatched = isReqCogcMatched(planet, req, planetEnv, liveCogcPrograms);
  const ctx: EvalCtx = {
    details: detail ? { [planet.id]: detail } : {},
    planetEnvs: planetEnv ? { [planet.id]: planetEnv } : undefined,
    liveCogcByPlanet:
      liveCogcPrograms !== undefined ? { [planet.id]: liveCogcPrograms } : undefined,
    popr: popr ? { [planet.id]: popr } : {},
    options: {
      anchorExchange,
      normalEnvOnly: false,
      allowGasPlanets: true,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    },
    corporateHqPlanetId,
  };
  return toCandidate(
    {
      planet,
      score: 0,
      scoreBonus: 0,
      cxJumps,
      chainAvgJumps: undefined,
      terminalJumps: undefined,
      cogcMatched,
      cogcActive: cogcMatched && activeCogc.length > 0,
      isExistingSite,
    },
    req,
    ctx,
    anchorCx,
    true,
  );
}

export function pickRecommendedAgriculturePlanet(params: {
  planets: readonly SearchPlanet[];
  details: Readonly<Record<string, PlanetDetail>>;
  popr: Readonly<Record<string, Workforce>>;
  options: PlanetRecommendationOptions;
  manualPlanetId?: string;
}): ChainPlanetCandidate | undefined {
  const { planets, details, popr, options, manualPlanetId } = params;
  if (planets.length === 0) {
    return undefined;
  }
  const req: SiteReq = { extracts: [], hasFarming: true, cogcIndustry: 'AGRICULTURE', wf: ZERO_WF };
  const found = manualPlanetId ? planets.find(p => p.id === manualPlanetId) : undefined;
  if (found && isFertilePlanet(found)) {
    const cx: ExchangeCode = options.anchorExchange === 'UNIVERSE' ? 'IC1' : options.anchorExchange;
    const ctx: EvalCtx = { details, popr, options: { ...options, ...RELAXED } };
    const top = scoreTop(req, [found], ctx, [cx]);
    return top.length > 0 ? toCandidate(top[0], req, ctx, cx) : undefined;
  }
  const ownedIds = new Set((options.ownedPlanetIds ?? []).map(id => id.toUpperCase()));
  const fertile = planets.filter(
    p => (freePlots(p) >= 1 || ownedIds.has(p.id.toUpperCase())) && isFertilePlanet(p),
  );
  const ctx: EvalCtx = { details, popr, options };
  let best: { item: Scored; cx: ExchangeCode } | undefined;
  for (const cx of cxListFor(options.anchorExchange)) {
    const top = scoreTop(req, fertile, ctx, [cx]);
    if (top.length > 0 && (!best || top[0].score > best.item.score)) {
      best = { item: top[0], cx };
    }
  }
  return best ? toCandidate(best.item, req, ctx, best.cx) : undefined;
}

const keyGroupPrefix = (key: string) => {
  const i = key.indexOf('#');
  return i >= 0 ? key.slice(0, i) : key;
};

const isProbeOrTempKey = (key: string) =>
  key.startsWith('probe:') || key.startsWith('bench:') || key.startsWith('trial:');

/** 判断两个基地 key 是否属于互斥方案对比（如混合开采 vs 拆分、合并采矿 vs 单矿），避免 Pass 2 互锁。 */
const isCompetingBaseKey = (a: string, b: string): boolean => {
  const pa = keyGroupPrefix(a);
  const pb = keyGroupPrefix(b);
  if (pa === pb) {
    return false;
  }
  const isExtGroup = (p: string) =>
    p.startsWith('ext:') || p.startsWith('ind:RESOURCE_EXTRACTION:');
  const hybridCompetes = (h: string, other: string) => {
    if (!h.startsWith('hybrid:')) {
      return false;
    }
    const ind = h.slice('hybrid:'.length);
    return (
      other === `ind:${ind}` ||
      other === `ind:RESOURCE_EXTRACTION:${ind}` ||
      other.startsWith('ext:')
    );
  };
  if (hybridCompetes(pa, pb) || hybridCompetes(pb, pa)) {
    return true;
  }
  if (
    isExtGroup(pa) &&
    isExtGroup(pb) &&
    (pa === 'ext:RESOURCE_EXTRACTION' ||
      pb === 'ext:RESOURCE_EXTRACTION' ||
      pa.startsWith('ind:RESOURCE_EXTRACTION:') ||
      pb.startsWith('ind:RESOURCE_EXTRACTION:'))
  ) {
    return true;
  }
  return false;
};

/** 改造模式最大基数最大权二分图匹配（Min-Cost Max-Flow / SPFA）。 */
function matchRetrofitSites(
  bases: readonly { key: string; req: SiteReq }[],
  sites: readonly SearchPlanet[],
  edgeWeight: (baseIdx: number, siteIdx: number) => number | undefined,
): Map<string, SearchPlanet> {
  const L = bases.length;
  const R = sites.length;
  const result = new Map<string, SearchPlanet>();
  if (L === 0 || R === 0) {
    return result;
  }
  const S = L + R;
  const T = S + 1;
  const N = T + 1;
  interface Edge {
    to: number;
    rev: number;
    cap: number;
    cost: number;
  }
  const adj: Edge[][] = Array.from({ length: N }, () => []);
  const addEdge = (u: number, v: number, cap: number, cost: number) => {
    adj[u].push({ to: v, rev: adj[v].length, cap, cost });
    adj[v].push({ to: u, rev: adj[u].length - 1, cap: 0, cost: -cost });
  };
  for (let i = 0; i < L; i++) {
    addEdge(S, i, 1, 0);
  }
  for (let j = 0; j < R; j++) {
    addEdge(L + j, T, 1, 0);
  }
  for (let i = 0; i < L; i++) {
    for (let j = 0; j < R; j++) {
      const w = edgeWeight(i, j);
      if (w !== undefined && Number.isFinite(w)) {
        addEdge(i, L + j, 1, -w);
      }
    }
  }
  const maxFlow = Math.min(L, R);
  for (let iter = 0; iter < maxFlow; iter++) {
    const dist = new Array<number>(N).fill(Infinity);
    const prevNode = new Array<number>(N).fill(-1);
    const prevEdge = new Array<number>(N).fill(-1);
    const inQ = new Array<boolean>(N).fill(false);
    dist[S] = 0;
    const q: number[] = [S];
    inQ[S] = true;
    for (let head = 0; head < q.length; head++) {
      const u = q[head];
      inQ[u] = false;
      for (let ei = 0; ei < adj[u].length; ei++) {
        const e = adj[u][ei];
        if (e.cap > 0 && dist[u] + e.cost < dist[e.to] - 1e-9) {
          dist[e.to] = dist[u] + e.cost;
          prevNode[e.to] = u;
          prevEdge[e.to] = ei;
          if (!inQ[e.to]) {
            inQ[e.to] = true;
            q.push(e.to);
          }
        }
      }
    }
    if (prevNode[T] === -1) {
      break;
    }
    for (let v = T; v !== S; v = prevNode[v]) {
      const u = prevNode[v];
      const e = adj[u][prevEdge[v]];
      e.cap -= 1;
      adj[v][e.rev].cap += 1;
    }
  }
  for (let i = 0; i < L; i++) {
    for (const e of adj[i]) {
      if (e.to >= L && e.to < L + R && e.cap === 0) {
        result.set(bases[i].key, sites[e.to - L]);
        break;
      }
    }
  }
  return result;
}

export function createPlanetConstraints(
  params: PoolParams & {
    options: PlanetRecommendationOptions;
    pinnedSites?: ReadonlyMap<string, ChainBaseSiteSpec>;
    corporateHqPlanetId?: string;
  },
): ChainPlanetConstraints {
  const { planets, pinnedSites, corporateHqPlanetId } = params;
  const normalizedOptions = normalizeRetrofitOptions(params.options, params.retrofitSites);
  const retrofitMode = normalizedOptions.retrofitPlanetIds !== undefined;
  const details: Readonly<Partial<Record<string, PlanetDetail>>> = params.details ?? {};
  const planetEnvs: Readonly<Partial<Record<string, PlanetEnvironment>>> = params.planetEnvs ?? {};
  const liveCogcByPlanet: Readonly<Partial<Record<string, readonly string[]>>> =
    params.liveCogcByPlanet ?? {};
  const popr: Readonly<Partial<Record<string, Workforce>>> = params.popr ?? {};
  const manual: Readonly<Partial<Record<string, string>>> = params.manualSelections ?? {};
  const pool =
    params.pool && poolMatchesOptions(params.pool, normalizedOptions)
      ? params.pool
      : buildIndexedPlanetPool(planets, normalizedOptions);
  const ctx: EvalCtx = {
    pool,
    details,
    planetEnvs,
    liveCogcByPlanet,
    popr,
    options: normalizedOptions,
    corporateHqPlanetId,
  };
  const cxs = cxListFor(normalizedOptions.anchorExchange);
  const cache = new Map<string, ChainBaseSiteSpec | null>();
  const hasPopr = (list?: readonly SearchPlanet[]) =>
    Boolean(
      list &&
      list.length > 0 &&
      (!normalizedOptions.requireUnemployedWorkforce ||
        retrofitMode ||
        list.some(p => popr[p.id] !== undefined)),
    );

  return {
    hasResource: (t, rt) =>
      hasPopr(rt ? pool.byTypedResource.get(`${t}:${rt}`) : pool.byResource.get(t)),
    hasFertilePlanet: () => hasPopr(pool.fertile),
    hasCogcProgram: prog =>
      cogcCandidatePlanets(pool, prog, planetEnvs, liveCogcByPlanet).some(p =>
        isCogcMatched(p, prog, envFor(planetEnvs, p.id), liveCogcFor(liveCogcByPlanet, p.id)),
      ),
    resolveSite({ extractsResources, resourceTypes, hasFarming, cogcIndustry, baseKey }) {
      if (baseKey !== undefined) {
        const pin = pinnedSites?.get(baseKey);
        if (
          pin &&
          (!retrofitMode || pool.retrofitIds.has(pin.planetId.toUpperCase())) &&
          extractsResources.every(
            r =>
              (pin.resourceFactors[r] ?? 0) > 0 &&
              (!resourceTypes?.[r] ||
                !pin.resourceTypes?.[r] ||
                pin.resourceTypes[r] === resourceTypes[r]),
          ) &&
          (!hasFarming || (pin.fertility !== undefined && pin.fertility > -1))
        ) {
          return pin;
        }
        const mPid = manual[baseKey];
        const mp = mPid
          ? (pool.planetById.get(mPid) ??
            pool.planetById.get(mPid.toUpperCase()) ??
            (retrofitMode
              ? undefined
              : planets.find(p => p.id.toUpperCase() === mPid.toUpperCase())))
          : undefined;
        const ms = mp
          ? buildSiteSpec(
              mp,
              extractsResources,
              hasFarming,
              resourceTypes,
              details[mp.id],
              envFor(planetEnvs, mp.id),
              corporateHqPlanetId,
              liveCogcFor(liveCogcByPlanet, mp.id),
            )
          : undefined;
        if (ms) {
          return ms;
        }
      }
      const excluded = new Set<string>();
      if (pinnedSites && baseKey !== undefined && !isProbeOrTempKey(baseKey)) {
        for (const [k, s] of pinnedSites) {
          if (k !== baseKey && !isCompetingBaseKey(k, baseKey)) {
            excluded.add(s.planetId);
            excluded.add(s.planetId.toUpperCase());
          }
        }
      }
      // 普通模式下纯加工基地不需要站点；改造模式仍需落到选中的现有基地以带入实际 CoGC/环境。
      if (extractsResources.length === 0 && !hasFarming && !retrofitMode) {
        return undefined;
      }
      const sorted = [...extractsResources].sort();
      const excludedKey = excluded.size > 0 ? [...excluded].sort().join(',') : '';
      const key = `${sorted.map(r => `${r}:${resourceTypes?.[r] ?? ''}`).join(',')}|${hasFarming ? 1 : 0}|${cogcIndustry ?? ''}|${excludedKey}`;
      if (cache.has(key)) {
        return cache.get(key) ?? undefined;
      }
      const req: SiteReq = {
        extracts: sorted,
        extractTypes: resourceTypes,
        hasFarming,
        cogcIndustry,
        inferGas: true,
      };
      const top = scoreTop(
        req,
        selectSubset(pool, req, ctx, excluded.size > 0 ? excluded : undefined, cxs),
        ctx,
        cxs,
      );
      const spec =
        top.length > 0
          ? buildSiteSpec(
              top[0].planet,
              sorted,
              hasFarming,
              resourceTypes,
              details[top[0].planet.id],
              envFor(planetEnvs, top[0].planet.id),
              corporateHqPlanetId,
              liveCogcFor(liveCogcByPlanet, top[0].planet.id),
            )
          : undefined;
      cache.set(key, spec ?? null);
      return spec;
    },
  };
}

export function recommendChainPlanets(
  params: PoolParams & {
    bases: readonly ChainPlannedBase[];
    details: Readonly<Record<string, PlanetDetail>>;
    popr: Readonly<Record<string, Workforce>>;
    options: PlanetRecommendationOptions;
    corporateHqPlanetId?: string;
    topN?: number;
  },
) {
  const { bases, planets, details, popr, options, corporateHqPlanetId, topN = 5 } = params;
  const normalizedOptions = normalizeRetrofitOptions(options, params.retrofitSites);
  const retrofitMode = normalizedOptions.retrofitPlanetIds !== undefined;
  const selectedIds = retrofitMode
    ? [...new Set((normalizedOptions.retrofitPlanetIds ?? []).map(id => id.toUpperCase()))]
    : [];
  const noSelectionWarning = '改造模式需要至少选择 1 座现有基地，未自动改用新星球';
  const anchorCx = (
    normalizedOptions.anchorExchange === 'UNIVERSE' ? 'IC1' : normalizedOptions.anchorExchange
  ) as ExchangeCode;
  const planetEnvs: Readonly<Partial<Record<string, PlanetEnvironment>>> = params.planetEnvs ?? {};
  const liveCogcByPlanet: Readonly<Partial<Record<string, readonly string[]>>> =
    params.liveCogcByPlanet ?? {};
  const manual = params.manualSelections ?? {};
  if (bases.length === 0 || planets.length === 0) {
    const warnings =
      retrofitMode && selectedIds.length === 0
        ? [noSelectionWarning]
        : retrofitMode && planets.length === 0 && selectedIds.length > 0
          ? ['星球索引为空，无法找到所选现有基地']
          : [];
    return {
      anchorCx,
      candidatesByBase: new Map<string, ChainPlanetCandidate[]>(),
      selectedByBase: new Map<string, ChainPlanetCandidate | undefined>(),
      avgCxJumps: undefined,
      warnings,
      unmatchedBaseKeys: bases.map(b => b.key),
      unusedSiteIds: retrofitMode ? selectedIds : [],
    };
  }
  const pool =
    params.pool && poolMatchesOptions(params.pool, normalizedOptions)
      ? params.pool
      : buildIndexedPlanetPool(planets, normalizedOptions);
  const ctx: EvalCtx = {
    pool,
    details,
    planetEnvs,
    liveCogcByPlanet,
    popr,
    options: normalizedOptions,
    corporateHqPlanetId,
  };
  const retrofitSitesById = new Map(
    (params.retrofitSites ?? []).map(site => [site.planetId.toUpperCase(), site]),
  );
  const producers = new Map<string, string[]>();
  const links = new Map(bases.map(b => [b.key, new Set<string>()]));
  const suppliers = new Map(bases.map(b => [b.key, new Set<string>()]));
  for (const b of bases) {
    for (const t of b.producedTickers) {
      pushMap(producers, t, b.key);
    }
  }
  for (const b of bases) {
    for (const g of b.production) {
      for (const l of g.lines) {
        for (const inp of l.option.recipe?.Inputs ?? []) {
          for (const sup of inp.CommodityTicker && inp.Amount > 0
            ? (producers.get(inp.CommodityTicker) ?? [])
            : []) {
            if (sup !== b.key) {
              links.get(b.key)!.add(sup);
              links.get(sup)!.add(b.key);
              suppliers.get(b.key)!.add(sup);
            }
          }
        }
      }
    }
  }
  const terminalKeys = new Set(bases.filter(b => b.isTerminal).map(b => b.key));
  if (terminalKeys.size === 0) {
    const consumed = new Set<string>();
    for (const set of suppliers.values()) {
      for (const sup of set) {
        consumed.add(sup);
      }
    }
    for (const b of bases) {
      if (!consumed.has(b.key)) {
        terminalKeys.add(b.key);
      }
    }
  }
  const levelByBase = new Map<string, number>();
  const levelQueue = [...terminalKeys];
  for (const k of terminalKeys) {
    levelByBase.set(k, 0);
  }
  for (let head = 0; head < levelQueue.length; head++) {
    const cur = levelQueue[head];
    const level = levelByBase.get(cur)!;
    for (const sup of suppliers.get(cur) ?? []) {
      if (!levelByBase.has(sup)) {
        levelByBase.set(sup, level + 1);
        levelQueue.push(sup);
      }
    }
  }

  const allPlanetsByUpper = new Map(planets.map(p => [p.id.toUpperCase(), p]));
  const metaByBase = new Map(
    bases.map(b => {
      const req = buildBaseSiteReq(b, retrofitMode);
      const hl = collectHardLists(pool, req);
      const hardCount = !hl ? 0 : hl.length > 0 ? hl[0].length : pool.allBuildable.length;
      const exactIds =
        retrofitMode && retrofitSitesById.size > 0
          ? pool.allBuildable
              .filter(p => {
                const site = retrofitSitesById.get(p.id.toUpperCase());
                return (
                  site !== undefined && matchesReq(p, req, ctx) && retrofitMatch(b, site).exact
                );
              })
              .map(p => p.id)
          : selectSubset(pool, req, ctx, undefined, undefined, true)
              .filter(
                p =>
                  matchesReq(p, req, ctx) &&
                  (retrofitMode ||
                    isReqCogcMatched(
                      p,
                      req,
                      envFor(planetEnvs, p.id),
                      liveCogcFor(liveCogcByPlanet, p.id),
                    )),
              )
              .map(p => p.id);
      return [b.key, { req, exactIds, hardCount }] as const;
    }),
  );
  // 改造模式：同配置绝对优先；非完全一致时按保留率/拆除量排序，
  // CoGC 差异由 scoreTop 的统一 CoGC 分值表达，不再双重计分。
  const RETROFIT_EXACT_BONUS = 1_000_000;
  const bonusesByBase = retrofitMode
    ? new Map(
        bases.map(base => {
          const bonuses: Record<string, number> = {};
          for (const planet of pool.allBuildable) {
            const site = retrofitSitesById.get(planet.id.toUpperCase());
            if (!site) {
              continue;
            }
            const match = retrofitMatch(base, site);
            const bonus = match.score + (match.exact ? RETROFIT_EXACT_BONUS : 0);
            bonuses[planet.id] = bonus;
            bonuses[planet.id.toUpperCase()] = bonus;
          }
          return [base.key, bonuses] as const;
        }),
      )
    : undefined;

  let best:
    | {
        anchorCx: ExchangeCode;
        candidatesByBase: Map<string, ChainPlanetCandidate[]>;
        selectedByBase: Map<string, ChainPlanetCandidate | undefined>;
        totalScore: number;
      }
    | undefined;
  for (const anchorCx of cxListFor(normalizedOptions.anchorExchange)) {
    const used = new Set<string>();
    const assigned = new Map<string, string>();
    const candidatesByBase = new Map<string, ChainPlanetCandidate[]>();
    const selectedByBase = new Map<string, ChainPlanetCandidate | undefined>();
    // 所有已确定终端星球到各星系的最近跳数合并成一张表，
    // 避免每个候选星球重复遍历所有终端距离图（多终端时可快一个量级）。
    let terminalDistanceMap: Map<string, number> | undefined;
    const addTerminalDistance = (pid: string) => {
      const dm = getSystemDistanceMap(systemOfPlanet(pid));
      if (!dm) {
        return;
      }
      terminalDistanceMap ??= new Map<string, number>();
      for (const [sys, d] of dm) {
        const prev = terminalDistanceMap.get(sys);
        if (prev === undefined || d < prev) {
          terminalDistanceMap.set(sys, d);
        }
      }
    };
    let totalScore = 0;
    for (const [k, rawPid] of Object.entries(manual)) {
      const m = rawPid ? metaByBase.get(k) : undefined;
      const p =
        m && rawPid
          ? (pool.planetById.get(rawPid) ??
            pool.planetById.get(rawPid.toUpperCase()) ??
            (retrofitMode ? undefined : allPlanetsByUpper.get(rawPid.toUpperCase())))
          : undefined;
      if (!m || !p || hasId(used, p.id)) {
        continue;
      }
      const pid = p.id;
      if (!retrofitMode || (pool.retrofitIds.has(pid.toUpperCase()) && matchesReq(p, m.req, ctx))) {
        assigned.set(k, pid);
        used.add(pid.toUpperCase());
        if (terminalKeys.has(k)) {
          addTerminalDistance(pid);
        }
      }
    }
    // 改造模式先执行最大基数最大权二分图匹配，避免终端加工基地先手抢走唯一矿/农星球。
    if (retrofitMode) {
      const unassigned = bases
        .filter(b => !assigned.has(b.key))
        .map(b => ({ key: b.key, req: metaByBase.get(b.key)!.req }));
      const availSites = pool.allBuildable.filter(p => !hasId(used, p.id));
      const matched = matchRetrofitSites(unassigned, availSites, (bi, si) => {
        const b = unassigned[bi];
        const site = availSites[si];
        if (!matchesReq(site, b.req, ctx)) {
          return undefined;
        }
        const scored = scoreTop(b.req, [site], ctx, [anchorCx], {
          limit: 1,
          terminalDistanceMap,
          requireCogcMatch: false,
          scoreBonuses: bonusesByBase?.get(b.key),
        });
        return scored[0]?.score;
      });
      for (const [k, planet] of matched) {
        assigned.set(k, planet.id);
        used.add(planet.id.toUpperCase());
        if (terminalKeys.has(k)) {
          addTerminalDistance(planet.id);
        }
      }
    }
    const rem = [...bases];
    while (rem.length > 0) {
      let bestI = 0;
      let bestPriority = Number.MAX_SAFE_INTEGER;
      let bestR = Number.MAX_SAFE_INTEGER;
      for (let i = 0; i < rem.length; i++) {
        const k = rem[i].key;
        const m = metaByBase.get(k)!;
        // 先落终端，再按供应链层级从下游到上游选星；同层再按候选受限程度排序。
        const priority = assigned.has(k) ? -1 : (levelByBase.get(k) ?? Number.MAX_SAFE_INTEGER);
        const exact = assigned.has(k) ? -1 : m.exactIds.filter(id => !hasId(used, id)).length;
        const rank = exact < 0 ? -1 : exact > 0 ? exact : 1_000_000 + m.hardCount;
        if (priority < bestPriority || (priority === bestPriority && rank < bestR)) {
          bestPriority = priority;
          bestR = rank;
          bestI = i;
        }
      }
      const base = rem.splice(bestI, 1)[0];
      const { req } = metaByBase.get(base.key)!;
      const manPid = assigned.get(base.key);
      const blocked = new Set(used);
      if (manPid) {
        blocked.delete(manPid.toUpperCase());
      }
      const neighbors = [...(links.get(base.key) ?? [])]
        .map(nKey => assigned.get(nKey))
        .map(pid => (pid ? getSystemDistanceMap(systemOfPlanet(pid)) : undefined))
        .filter((dm): dm is ReadonlyMap<string, number> => dm !== undefined);
      const list = scoreTop(
        req,
        selectSubset(pool, req, ctx, blocked, [anchorCx], true),
        ctx,
        [anchorCx],
        {
          limit: topN,
          used: blocked,
          neighbors,
          terminalDistanceMap,
          requireCogcMatch: !retrofitMode,
          scoreBonuses: bonusesByBase?.get(base.key),
        },
      ).map(item => toCandidate(item, req, ctx, anchorCx));
      let picked = manPid
        ? list.find(x => x.planet.id.toUpperCase() === manPid.toUpperCase())
        : undefined;
      if (manPid && !picked) {
        const mp =
          pool.planetById.get(manPid) ??
          pool.planetById.get(manPid.toUpperCase()) ??
          (retrofitMode ? undefined : allPlanetsByUpper.get(manPid.toUpperCase()));
        if (mp && (!retrofitMode || pool.retrofitIds.has(mp.id.toUpperCase()))) {
          picked = buildManualPlanetCandidate({
            base,
            planet: mp,
            detail: details[mp.id],
            planetEnv: envFor(planetEnvs, mp.id),
            liveCogcPrograms: liveCogcFor(liveCogcByPlanet, mp.id),
            popr: popr[mp.id],
            anchorExchange: anchorCx,
            isExistingSite: pool.retrofitIds.has(mp.id.toUpperCase()),
            corporateHqPlanetId,
            retrofitMode,
          });
          list.unshift(picked);
        }
      }
      const corpHqPid = corporateHqPlanetId?.trim().toUpperCase();
      const blockedUpper = new Set([...blocked].map(id => id.toUpperCase()));
      if (
        corpHqPid &&
        !blockedUpper.has(corpHqPid) &&
        !list.some(x => x.planet.id.toUpperCase() === corpHqPid)
      ) {
        const cp = pool.planetById.get(corpHqPid) ?? pool.planetById.get(corpHqPid.toUpperCase());
        const cpWf = cp ? popr[cp.id] : undefined;
        if (
          cp &&
          pool.metaById.has(cp.id) &&
          matchesReq(cp, req, ctx) &&
          (!normalizedOptions.requireUnemployedWorkforce ||
            retrofitMode ||
            (cpWf !== undefined && (!req.wf || hasWf(req.wf, cpWf)))) &&
          (retrofitMode ||
            isReqCogcMatched(
              cp,
              req,
              envFor(planetEnvs, cp.id),
              liveCogcFor(liveCogcByPlanet, cp.id),
            ))
        ) {
          const s = scoreTop(req, [cp], ctx, [anchorCx], {
            neighbors,
            terminalDistanceMap,
            requireCogcMatch: !retrofitMode,
            scoreBonuses: bonusesByBase?.get(base.key),
          });
          if (s.length > 0) {
            list.push(toCandidate(s[0], req, ctx, anchorCx));
          }
        }
      }
      picked ??= list.length > 0 ? list[0] : undefined;
      candidatesByBase.set(base.key, list);
      selectedByBase.set(base.key, picked);
      if (picked) {
        assigned.set(base.key, picked.planet.id);
        used.add(picked.planet.id.toUpperCase());
        if (terminalKeys.has(base.key)) {
          addTerminalDistance(picked.planet.id);
        }
        totalScore += picked.score;
      } else {
        totalScore -= 500;
      }
    }
    if (!best || totalScore > best.totalScore) {
      best = { anchorCx, candidatesByBase, selectedByBase, totalScore };
    }
  }
  const jumps = [...best!.selectedByBase.values()]
    .map(c => c?.cxJumps)
    .filter((d): d is number => d !== undefined);
  const usedIds = new Set(
    [...best!.selectedByBase.values()]
      .filter((c): c is ChainPlanetCandidate => c !== undefined)
      .map(c => c.planet.id.toUpperCase()),
  );
  const unmatchedBaseKeys = bases.filter(b => !best!.selectedByBase.get(b.key)).map(b => b.key);
  const siteDisplayId = (id: string) => pool.planetById.get(id)?.id ?? id;
  const unusedSiteIds = retrofitMode
    ? selectedIds.filter(id => !usedIds.has(id)).map(siteDisplayId)
    : [];
  const warnings: string[] = [];
  if (retrofitMode) {
    if (selectedIds.length === 0) {
      warnings.push(noSelectionWarning);
    } else {
      if (unusedSiteIds.length > 0) {
        warnings.push(`以下所选现有基地未匹配目标基地：${unusedSiteIds.join('、')}`);
      }
      const availableIds = new Set(pool.allBuildable.map(p => p.id.toUpperCase()));
      const missingIndexIds = selectedIds.filter(id => !availableIds.has(id)).map(siteDisplayId);
      if (missingIndexIds.length > 0) {
        warnings.push(`所选现有基地未在星球索引中找到：${missingIndexIds.join('、')}`);
      }
      if (bases.length > selectedIds.length) {
        warnings.push(
          `目标基地数（${bases.length}）超过所选现有基地数（${selectedIds.length}），多出的 ${bases.length - selectedIds.length} 座未落位（未自动改用未选星球）`,
        );
      }
      for (const base of bases) {
        const picked = best!.selectedByBase.get(base.key);
        if (!picked) {
          const { req } = metaByBase.get(base.key)!;
          const missingRes: string[] = [];
          for (const r of req.extracts) {
            const rt = req.extractTypes?.[r];
            const has = pool.allBuildable.some(
              p => fastFactor(p, pool.metaById.get(p.id), r, ctx, rt) !== undefined,
            );
            if (!has) {
              missingRes.push(r);
            }
          }
          const missingFertility =
            req.hasFarming &&
            !pool.allBuildable.some(p => isFertilePlanet(p, envFor(planetEnvs, p.id)));
          if (missingRes.length > 0 || missingFertility) {
            const parts = [
              ...(missingFertility ? ['可耕作肥力'] : []),
              ...(missingRes.length > 0 ? [`矿藏 ${missingRes.join('/')}`] : []),
            ];
            warnings.push(
              `目标基地「${base.label}」在所选现有基地中缺少${parts.join('、')}，无法落位（未自动改用未选星球）`,
            );
          } else if (pool.allBuildable.length > 0) {
            warnings.push(
              `目标基地「${base.label}」在所选现有基地中无空闲落点（每座现有基地仅匹配 1 座目标基地，未自动改用未选星球）`,
            );
          }
          continue;
        }
        const cogcNeeded = metaByBase.get(base.key)?.req.cogcBonusCodes;
        if (cogcNeeded && cogcNeeded.size > 0 && !picked.cogcMatched) {
          const actual = getPlanetActiveCogcIndustries(
            picked.planet,
            envFor(planetEnvs, picked.planet.id),
            liveCogcFor(liveCogcByPlanet, picked.planet.id),
          );
          warnings.push(
            `目标基地「${base.label}」落在 ${picked.planet.id}，该星 CoGC（${actual.join('/') || '无'}）与产线不匹配，无 CoGC 加成`,
          );
        }
      }
    }
  }
  return {
    anchorCx: best!.anchorCx,
    candidatesByBase: best!.candidatesByBase,
    selectedByBase: best!.selectedByBase,
    avgCxJumps: jumps.length > 0 ? jumps.reduce((a, b) => a + b, 0) / jumps.length : undefined,
    warnings,
    unmatchedBaseKeys,
    unusedSiteIds,
  };
}

export function planChainWithPlanets(
  params: PoolParams & {
    catalog: readonly FioBuilding[];
    workforceNeeds: readonly WorkforceNeed[];
    extractableResources: ExtractableResourceMap;
    economics: ChainEconomics;
    config: ChainConfig;
    planetOptions: PlanetRecommendationOptions;
    selectedRouteId?: string;
    onlyRouteId?: string;
    topN?: number;
  },
): { plan: ChainPlanResult; recommendation: ReturnType<typeof recommendChainPlanets> } {
  const {
    catalog,
    workforceNeeds,
    extractableResources,
    economics,
    config,
    planets,
    planetOptions,
    selectedRouteId,
    onlyRouteId,
    topN = 5,
  } = params;
  const details = params.details ?? {};
  const planetEnvs = params.planetEnvs ?? {};
  const liveCogcByPlanet = params.liveCogcByPlanet ?? {};
  const popr = params.popr ?? {};
  const manual = params.manualSelections ?? {};
  let normalizedOptions = normalizeRetrofitOptions(planetOptions, params.retrofitSites);
  const retrofitMode =
    config.planMode === 'retrofit' || normalizedOptions.retrofitPlanetIds !== undefined;
  if (retrofitMode && normalizedOptions.retrofitPlanetIds === undefined) {
    normalizedOptions = { ...normalizedOptions, retrofitPlanetIds: [] };
  }
  const sharedPool =
    params.pool && poolMatchesOptions(params.pool, normalizedOptions)
      ? params.pool
      : buildIndexedPlanetPool(planets, normalizedOptions);
  const hasManual =
    (config.baseEdits !== undefined && Object.keys(config.baseEdits).length > 0) ||
    Object.keys(config.stoOverrides).length > 0 ||
    Object.values(manual).some(Boolean);
  const common = {
    planets,
    pool: sharedPool,
    details,
    planetEnvs,
    liveCogcByPlanet,
    popr,
    retrofitSites: params.retrofitSites,
  };
  const runPlan = (
    pinned?: ReadonlyMap<string, ChainBaseSiteSpec>,
    routeId?: string,
    pinOnly?: string,
    addedPermitsOverride?: number,
  ) =>
    planIndustrialChain({
      catalog,
      workforceNeeds,
      extractableResources,
      economics,
      config:
        addedPermitsOverride !== undefined
          ? { ...config, companyHqAddedPermits: addedPermitsOverride }
          : config,
      planetConstraints: createPlanetConstraints({
        ...common,
        options: normalizedOptions,
        manualSelections: manual,
        pinnedSites: pinned,
        corporateHqPlanetId: config.corporateHqPlanetId,
      }),
      selectedRouteId: routeId,
      onlyRouteId: pinOnly,
    });
  const runRec = (bases: readonly ChainPlannedBase[], man: Readonly<Record<string, string>>) =>
    recommendChainPlanets({
      ...common,
      bases,
      options: normalizedOptions,
      manualSelections: man,
      corporateHqPlanetId: config.corporateHqPlanetId,
      topN,
    });

  let plan = runPlan(
    undefined,
    selectedRouteId,
    onlyRouteId ?? (selectedRouteId && hasManual ? selectedRouteId : undefined),
  );
  let recommendation = runRec(plan.bases, manual);
  const pinned = new Map<string, ChainBaseSiteSpec>();
  // 改造模式下必须使用推荐结果（同配置优先）的落点重建基地，不能用
  // constraints.resolveSite 仅按 CoGC/距离挑出的另一座星球，否则效率、CoGC
  // 与改造工程量会与推荐落点不一致。
  let needsSync = retrofitMode && plan.bases.length > 0;

  for (const b of plan.bases) {
    const picked = recommendation.selectedByBase.get(b.key);
    if (!picked) {
      continue;
    }
    const spec = buildSiteSpec(
      picked.planet,
      b.extractsResources,
      b.hasFarming,
      b.extractResourceTypes,
      details[picked.planet.id],
      envFor(planetEnvs, picked.planet.id),
      config.corporateHqPlanetId,
      liveCogcFor(liveCogcByPlanet, picked.planet.id),
    );
    if (!spec) {
      needsSync = needsSync || b.extractsResources.length > 0 || b.hasFarming;
      continue;
    }
    pinned.set(b.key, spec);
    const inds = new Set(b.industries.filter(i => i !== '' && i !== 'GENERAL'));
    const fertDiff =
      b.hasFarming &&
      spec.fertility !== undefined &&
      (b.plannedFertility === undefined || Math.abs(spec.fertility - b.plannedFertility) > 1e-4);
    const resDiff = b.extractsResources.some(
      r =>
        spec.resourceFactors[r] !== undefined &&
        (b.plannedResourceFactors[r] === undefined ||
          Math.abs(spec.resourceFactors[r] - b.plannedResourceFactors[r]) > 1e-4),
    );
    const isDual = b.isHybridMining || inds.size > 1;
    const cogcDiff =
      spec.cogcIndustries !== undefined &&
      resolvePlanetBaseCogc(
        b.cogcIndustry,
        spec,
        inds,
        collectBuildingWorkforceCogcs(b.production.filter(g => g.count > 0).map(g => g.building)),
        isDual,
        retrofitMode,
      ) !== b.cogcIndustry;
    const corpHqDiff = Boolean(spec.hasCorporateHq) !== Boolean(b.hasCorporateHq);
    if (fertDiff || resDiff || cogcDiff || corpHqDiff) {
      needsSync = true;
    }
  }

  const retrofitSiteById = new Map(
    (params.retrofitSites ?? []).map(site => [site.planetId.toUpperCase(), site]),
  );
  let retrofitAddedPermits: number | undefined;
  if (
    retrofitMode &&
    config.companyHq !== undefined &&
    config.companyHqAddedPermits === undefined &&
    retrofitSiteById.size > 0
  ) {
    let totalAdded = 0;
    for (const b of plan.bases) {
      const picked = recommendation.selectedByBase.get(b.key);
      const existing = picked ? retrofitSiteById.get(picked.planet.id.toUpperCase()) : undefined;
      if (existing) {
        totalAdded += Math.max(0, calcRequiredPermits(b.area) - existing.investedPermits);
      }
    }
    if (totalAdded !== (plan.plannedAddedPermits ?? 0)) {
      retrofitAddedPermits = totalAdded;
      needsSync = true;
    }
  }

  if (needsSync && pinned.size > 0) {
    const routeId = selectedRouteId ?? plan.selectedRouteId;
    const synced = runPlan(pinned, routeId, routeId, retrofitAddedPermits);
    plan = {
      ...synced,
      alternatives: plan.alternatives.length > 0 ? plan.alternatives : synced.alternatives,
    };
    const merged: Record<string, string> = {};
    const claimed = new Set<string>();
    for (const [k, pid] of [
      ...Object.entries(manual),
      ...[...pinned].map(([k, s]): [string, string] => [k, s.planetId]),
    ]) {
      const upper = pid?.toUpperCase();
      if (pid && upper && merged[k] === undefined && !claimed.has(upper)) {
        merged[k] = pid;
        claimed.add(upper);
      }
    }
    recommendation = runRec(plan.bases, merged);
  }
  if (retrofitMode && retrofitSiteById.size > 0 && plan.bases.length > 0) {
    const packerCtx = createPackerContext(catalog, workforceNeeds, economics, config);
    let adaptedAny = false;
    const adaptedBases = plan.bases.map(b => {
      const picked = recommendation.selectedByBase.get(b.key);
      const existing = picked ? retrofitSiteById.get(picked.planet.id.toUpperCase()) : undefined;
      if (!existing) {
        return b;
      }
      const next = adaptBaseToExistingRetrofitSite(packerCtx, b, existing);
      if (next !== b) {
        adaptedAny = true;
      }
      return next;
    });
    if (adaptedAny) {
      let totalBuildCost = 0;
      let minStorageCycleDays = Infinity;
      for (const b of adaptedBases) {
        totalBuildCost += b.buildCost;
        minStorageCycleDays = Math.min(minStorageCycleDays, b.storage.cycleDays);
      }
      plan = {
        ...plan,
        bases: adaptedBases,
        totalBuildCost,
        paybackDays:
          plan.totalDailyProfit > 0 && totalBuildCost > 0
            ? totalBuildCost / plan.totalDailyProfit
            : undefined,
        minStorageCycleDays,
      };
    }
  }
  return { plan, recommendation };
}

export function evaluateBaseOnPlanet(params: {
  base: ChainPlannedBase;
  planet: SearchPlanet;
  detail?: PlanetDetail;
  planetEnv?: PlanetEnvironment;
  liveCogcPrograms?: readonly string[];
  marketCurrency?: string;
  allowAnyFeeCurrency?: boolean;
  buildingByTicker: ReadonlyMap<string, FioBuilding>;
  economics: ChainEconomics;
  config: ChainConfig;
  addedPermits?: number;
  includeRealFertility: boolean;
}): ChainBaseRealEvaluation {
  const {
    base,
    planet,
    detail,
    planetEnv,
    liveCogcPrograms,
    buildingByTicker,
    economics,
    config,
    addedPermits,
    marketCurrency,
    allowAnyFeeCurrency = false,
    includeRealFertility,
  } = params;
  const effectiveAddedPermits =
    addedPermits !== undefined && Number.isFinite(addedPermits)
      ? Math.max(0, Math.floor(addedPermits))
      : resolveConfigAddedPermits(config);
  const env: PlanetEnv = planetEnv ?? planetToSyntheticEnv(planet);
  const envDelta = (area: number) => {
    const r = envMaterials(area, env);
    const s = envMaterials(area, STANDARD_ROCKY_ENV);
    return [...new Set([...Object.keys(r), ...Object.keys(s)])].reduce(
      (d, t) => d + (economics.getBuyPrice(t) ?? 0) * ((r[t] ?? 0) - (s[t] ?? 0)),
      0,
    );
  };
  const bDelta = (ticker: string, count: number) => {
    const b = count > 0 ? buildingByTicker.get(ticker) : undefined;
    return b ? envDelta(b.AreaCost) * count : 0;
  };
  const prodEnvDelta = base.production.reduce(
    (s, g) => s + envDelta(g.building.AreaCost) * g.count,
    0,
  );
  const realBuildCost =
    base.buildCost +
    prodEnvDelta +
    bDelta('CM', 1) +
    bDelta('STO', base.stoCount) +
    base.housing.reduce((s, h) => s + bDelta(h.ticker, h.count), 0);
  const realDailyRepairs = base.dailyRepairs + prodEnvDelta / BUILDING_DEGRADATION_DAYS;
  const activeCogc = getPlanetActiveCogcIndustries(planet, planetEnv, liveCogcPrograms);
  const cogcMatched = isCogcMatched(
    planet,
    cogcCodeToProgramType(base.cogcIndustry),
    planetEnv,
    liveCogcPrograms,
  );
  const realFertility =
    includeRealFertility && base.hasFarming
      ? calcFertilityFactor('FRM', planetEnv?.fertility ?? planet.fertility)
      : 1;
  const corporateHqActive = resolveSiteCorporateHq(config, { planetId: planet.id });
  const plannedCorpHq = base.hasCorporateHq === true;
  const corpHqScale = corporateHqActive === plannedCorpHq ? 1 : corporateHqActive ? 1.1 : 1 / 1.1;

  const resourceFactors: Record<string, number> = {};
  let usedRealFactors = base.extractsResources.length > 0;
  const feeLines: ProductionFeeLine[] = [];
  const realNet = new Map<string, number>();
  const outs = new Map<string, number>();
  const ins = new Map<string, number>();
  const internalDemand = new Map<string, number>();
  const lineOutputs: Record<string, number> = {};
  for (const [t, amt] of Object.entries(base.workforceConsumption)) {
    if (amt > 0) {
      addNum(realNet, t, -amt);
    }
  }
  for (const g of base.production) {
    const isFarm = g.building.Ticker === 'FRM' || g.building.Ticker === 'ORC';
    const assumed = calcBuildingCogcFactor(g.building, base.cogcIndustry);
    const actual =
      activeCogc.length > 0
        ? Math.max(1, ...activeCogc.map(c => calcBuildingCogcFactor(g.building, c)))
        : 1;
    const cogcScale = actual / assumed;
    const nonFertEff =
      isFarm && g.fertilityFactor <= 0 && realFertility > 0
        ? calcChainEfficiencyBreakdown(
            g.building.Expertise ?? 'GENERAL',
            '',
            base.experts,
            g.building,
            undefined,
            config.companyHq,
            corporateHqActive,
            config.buildingCondition ?? 1,
            effectiveAddedPermits,
          ).total * actual
        : 0;
    const fallbackShare = g.lines.length > 0 ? 1 / g.lines.length : 0;
    for (const line of g.lines) {
      if (line.requiredDailyOutput > 1e-8) {
        addNum(internalDemand, line.option.outputTicker, line.requiredDailyOutput);
      }
      if (line.option.isExtraction && line.option.extractionResourceType !== undefined) {
        const { outputTicker: t, extractionResourceType: rt } = line.option;
        const hasExact =
          planetEnv?.resources.some(r => r.ticker === t && r.type === rt && r.factor > 0) ||
          (detail?.factors[t] !== undefined &&
            planet.resources.some(r => r.ticker === t && r.type === rt));
        const f = estimateResourceFactor(planet, t, detail, planetEnv, rt);
        if (!hasExact) {
          usedRealFactors = false;
        }
        if (f === undefined) {
          resourceFactors[t] = 0;
          lineOutputs[line.option.id] = 0;
          continue;
        }
        resourceFactors[t] = f;
        const realRecipe = buildExtractionRecipe(t, rt, f);
        const batches =
          ((DAY_MS * g.efficiency * cogcScale * corpHqScale) / realRecipe.DurationMs) *
          g.count *
          line.orderShare;
        lineOutputs[line.option.id] = batches * realRecipe.Outputs[0].Amount;
        addRecipeFlows(realRecipe, batches, outs, ins, realNet);
        feeLines.push({ building: g.building, recipe: realRecipe, batches });
      } else {
        const targetFert = isFarm && includeRealFertility ? realFertility : 1;
        const share = line.orderShare > 1e-8 ? line.orderShare : fallbackShare;
        const batches =
          isFarm && g.fertilityFactor <= 0 && targetFert > 0 && line.option.recipe.DurationMs > 0
            ? ((DAY_MS * nonFertEff * targetFert) / line.option.recipe.DurationMs) * g.count * share
            : line.dailyBatches *
              (targetFert / (isFarm && g.fertilityFactor > 0 ? g.fertilityFactor : 1)) *
              cogcScale *
              corpHqScale;
        lineOutputs[line.option.id] = batches * line.option.netOutput;
        addRecipeFlows(line.option.recipe, batches, outs, ins, realNet);
        feeLines.push({ building: g.building, recipe: line.option.recipe, batches });
      }
    }
  }

  for (const [t, amt] of internalDemand) {
    const rem = amt - (ins.get(t) ?? 0);
    if (rem > 1e-8) {
      internalDemand.set(t, rem);
    } else {
      internalDemand.delete(t);
    }
  }

  const feeMap = planetEnv?.productionFees
    ? getPlanProductionFees(feeLines, planetEnv.productionFees)
    : undefined;
  const productionFees = feeMap
    ? [...feeMap]
        .filter(([, a]) => a > 1e-6)
        .map(([currency, dailyAmount]) => ({ currency, dailyAmount }))
        .sort((a, b) => b.dailyAmount - a.dailyAmount)
    : [];
  const { revenue, materialCost, workforceCost } = calcProductionCashflow(
    outs,
    ins,
    base.workforceConsumption,
    economics,
  );
  const targets = new Set(
    config.targets && config.targets.length > 0
      ? config.targets.map(t => t.ticker.trim().toUpperCase())
      : [config.targetTicker.trim().toUpperCase()],
  );
  const unabs = calcUnabsorbableSurplusValue(
    outs,
    ins,
    internalDemand,
    targets,
    economics,
    config.maxSurplusMarketShare,
    base.workforceConsumption,
  );
  const dailyProfit = revenue - materialCost - workforceCost - realDailyRepairs;

  return {
    planetId: planet.id,
    revenue,
    materialCost,
    workforceCost,
    dailyProfit,
    effectiveDailyProfit: dailyProfit - unabs,
    unabsorbableSurplusValue: unabs > 1e-6 ? unabs : undefined,
    margin: revenue !== 0 ? dailyProfit / revenue : 0,
    profitPerArea: base.area > 0 ? dailyProfit / base.area : undefined,
    profitDelta:
      dailyProfit -
      (base.finDailyProfit ?? base.dailyProfit + (base.unabsorbableSurplusValue ?? 0)),
    dailyProductionFee:
      sumProductionFeesForMarket(feeMap, marketCurrency, allowAnyFeeCurrency) ?? 0,
    productionFees,
    dailyRepairs: realDailyRepairs,
    buildCost: realBuildCost,
    buildCostDelta: realBuildCost - base.buildCost,
    paybackDays: dailyProfit > 0 && realBuildCost > 0 ? realBuildCost / dailyProfit : undefined,
    netFlows: realNet,
    storage: computeBaseStorage(
      realNet,
      base.stoCount,
      { weight: config.baseStorageWeight, volume: config.baseStorageVolume },
      economics.getMaterialMass,
      config.minStorageDays,
    ),
    resourceFactors,
    usedRealFactors,
    fertilityFactor: realFertility,
    cogcMatched,
    activeCogc,
    corporateHqActive,
    lineOutputs,
  };
}

export function buildBasePlanForExport(params: {
  base: ChainPlannedBase;
  planName: string;
  exchange: string;
  planetId?: string;
  planetEnv?: PlanetEnvironment;
  corporateHq?: boolean;
}): UserData.BasePlan {
  const { base, planName, exchange, planetId = '', planetEnv, corporateHq = false } = params;
  const idxOf = (
    opt: { isExtraction: boolean; recipeIdx: number; outputTicker: string },
    rs: FioRecipe[],
  ) => {
    const idx = opt.isExtraction
      ? rs.findIndex(r => r.Outputs.some(o => o.CommodityTicker === opt.outputTicker))
      : opt.recipeIdx;
    if (idx < 0 || idx >= rs.length) {
      throw new Error(
        `无法导出配方 ${opt.outputTicker}（星球 ${planetId || '未选择'}）：缺少对应配方数据。`,
      );
    }
    return idx;
  };
  const buildings: PlannedBuilding[] = [
    { ticker: 'CM', count: 1, recipes: [] },
    ...base.production
      .filter(g => g.count > 0)
      .flatMap(g => {
        const rs = getPlanetRecipes(g.building, planetEnv);
        const active = g.lines.filter(l => l.dailyBatches > 1e-6);
        if (active.length === 0) {
          return [];
        }
        const ratios =
          active.length > 1 ? computeGroupRecipeRatios(active, DEFAULT_CHAIN_QUEUE_SLOTS) : [1];
        return [
          {
            ticker: g.building.Ticker,
            count: g.count,
            recipes: active.map((l, i) => ({
              recipeIdx: idxOf(l.option, rs),
              count: ratios[i] ?? 1,
            })),
          },
        ];
      }),
    ...base.housing.map(h => ({ ticker: h.ticker, count: h.count, recipes: [] })),
    ...(base.stoCount > 0 ? [{ ticker: 'STO', count: base.stoCount, recipes: [] }] : []),
  ];
  return {
    id: crypto.randomUUID(),
    name: planName,
    savedAt: Date.now(),
    planet: planetId,
    permits: calcRequiredPermits(base.area),
    exchange,
    buildings,
    experts: { ...base.experts },
    cogcIndustry: base.cogcIndustry,
    corporateHq,
    customInputPrices: {},
    customOutputPrices: {},
    customWfPrices: {},
  };
}
