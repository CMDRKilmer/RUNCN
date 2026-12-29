import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import { getActiveCogcProgram, type PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import {
  calcFertilityFactor,
  getPlanProductionFees,
  sumProductionFeesForMarket,
  type ProductionFeeLine,
} from '@src/features/XIT/PLAN/plan-production';
import {
  freePlots,
  type PlanetDetail,
  type SearchPlanet,
  type Workforce,
} from '@src/features/XIT/PSEARCH/psearch-index';
import {
  CX_SYSTEMS,
  jumpsFor,
  systemOfPlanet,
  type ExchangeCode,
  type Jumps,
} from '@src/features/XIT/PSEARCH/psearch-jumps';
import { addRecipeFlows } from '../domain/economics';
import {
  calcBuildingCogcFactor,
  calcChainEfficiencyBreakdown,
  cogcCodeToProgramType,
  cogcProgramTypeToCode,
  collectBaseCogcBonusCodes,
  isCorporateHqPlanet,
  resolveConfigAddedPermits,
  resolveSiteCorporateHq,
} from '../domain/efficiency';
import {
  calcBaseEnvCostDelta,
  calcFinancials,
  getConfigTargetTickers,
  subtractIntraDemand,
} from '../domain/evaluator';
import { buildExtractionRecipe } from '../domain/recipes';
import { computeBaseStorage } from '../domain/storage';
import type {
  ChainBaseRealEvaluation,
  ChainBaseSiteSpec,
  ChainConfig,
  ChainEconomics,
  ChainPlanetCandidate,
  ChainPlannedBase,
  ExtractableResourceType,
  PlanetRecommendationOptions,
} from '../domain/types';

const DAY_MS = 86_400_000;
const BASE_DAILY: Record<string, number> = { MINERAL: 70, LIQUID: 70, GASEOUS: 60 };
const CX_CODES = Object.keys(CX_SYSTEMS) as ExchangeCode[];
const ZERO_WF = { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 };
const EMPTY_STRINGS: readonly string[] = [];
const EMPTY_FACTOR_MAP = new Map<string, number>();
const EMPTY_INDEXED_PLANETS: readonly IndexedCxPlanet[] = [];
const ENV_TAGS_CACHE = new Map<number, string[]>();
const RELAXED = {
  maxCxJumps: undefined,
  normalEnvOnly: false,
  allowGasPlanets: true,
  requireUnemployedWorkforce: false,
} as const;

export interface CachedPlanetMeta {
  upperId: string;
  system: string;
  plots: number;
  isNormalEnv: boolean;
  envPenaltyRocky: number;
  envPenaltyGas: number;
  facilityBonus: number;
  staticRockyKeyBase: number;
  staticGasKeyBase: number;
  envTags: string[];
  cxJumps: Jumps | undefined;
  staticCogcIndustries: readonly string[] | undefined;
  resourceFactorByTicker: Map<string, number>;
  resourceFactorByTyped: Map<string, number>;
}

/** Pre-sorted per-CX planet entry with cached jump distance and exact static score key. */
export interface IndexedCxPlanet {
  planet: SearchPlanet;
  meta: CachedPlanetMeta;
  cxJumps: number | undefined;
  sortKey: number;
  factor?: number;
}

export interface PlanetPoolOptions extends PlanetRecommendationOptions {
  /** Unified existing site planet IDs participating in planning. */
  existingSiteIds?: readonly string[];
  /** Whether new planets are allowed in addition to existing sites (defaults to true unless legacy retrofitPlanetIds is set). */
  allowNewBases?: boolean;
}

export interface IndexedPlanetPool {
  anchorExchange: ExchangeCode | 'UNIVERSE';
  maxCxJumps: number | undefined;
  normalEnvOnly: boolean;
  allowGasPlanets: boolean;
  ownedIds: ReadonlySet<string>;
  retrofitIds: ReadonlySet<string>;
  /** True when the pool is strictly limited to existing sites (pure retrofit mode). */
  retrofitMode: boolean;
  allBuildable: SearchPlanet[];
  planetById: Map<string, SearchPlanet>;
  metaById: Map<string, CachedPlanetMeta>;
  byProgram: Map<string, SearchPlanet[]>;
  byResource: Map<string, SearchPlanet[]>;
  byTypedResource: Map<string, SearchPlanet[]>;
  fertile: SearchPlanet[];
  /** Lazily populated per `(programType, cx)` planets sorted for O(K) top-K retrieval. */
  byCogcAndCx: Map<string, readonly IndexedCxPlanet[]>;
  /** Lazily populated per `(ticker, cx)` planets sorted for O(K) mining top-K retrieval. */
  byResourceAndCx: Map<string, readonly IndexedCxPlanet[]>;
  /** Lazily populated per `(ticker:type, cx)` planets sorted for O(K) typed mining top-K retrieval. */
  byTypedResourceAndCx: Map<string, readonly IndexedCxPlanet[]>;
  /** Lazily populated per `cx` fertile planets sorted for O(K) farming top-K retrieval. */
  fertileByCx: Map<ExchangeCode, readonly IndexedCxPlanet[]>;
  /** Lazily populated per `cx` all buildable planets sorted for O(K) general top-K retrieval. */
  allBuildableByCx: Map<ExchangeCode, readonly IndexedCxPlanet[]>;
}

export interface NormalizedPlanetLookup {
  readonly details: ReadonlyMap<string, PlanetDetail>;
  readonly planetEnvs: ReadonlyMap<string, PlanetEnvironment>;
  readonly liveCogcByPlanet: ReadonlyMap<string, readonly string[]>;
  readonly popr: ReadonlyMap<string, Workforce>;
  readonly now: number;
}

export interface PlanetSiteRequirement {
  extracts: readonly string[];
  extractTypes?: Readonly<Record<string, ExtractableResourceType>>;
  hasFarming: boolean;
  cogcIndustry?: string;
  cogcBonusCodes?: ReadonlySet<string>;
  hasGasExtraction?: boolean;
  inferGas?: boolean;
  wf?: ChainPlannedBase['requiredWorkforce'];
}

export interface PlanetEligibilityFilter {
  lookup?: NormalizedPlanetLookup;
  cxs?: readonly ExchangeCode[];
  maxCxJumps?: number;
  normalEnvOnly?: boolean;
  allowGasPlanets?: boolean;
  requireUnemployedWorkforce?: boolean;
  requireCogcMatch?: boolean;
  ownedIds?: ReadonlySet<string>;
  existingSiteIds?: ReadonlySet<string>;
  usedIds?: ReadonlySet<string>;
  /** Set false during pool pre-indexing where per-base physical reqs are not yet checked. */
  checkPhysicalReq?: boolean;
  now?: number;
}

export interface PlanetEvalContext {
  pool?: IndexedPlanetPool;
  lookup: NormalizedPlanetLookup;
  options: PlanetPoolOptions;
  corporateHqPlanetId?: string;
}

export interface ScoredPlanet {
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

const pushMap = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
};

const addNum = (map: Map<string, number>, key: string, value: number) => {
  if (key && Math.abs(value) >= 1e-8) {
    map.set(key, (map.get(key) ?? 0) + value);
  }
};

const hasUpperId = (ids: ReadonlySet<string> | undefined, upperId: string): boolean =>
  ids !== undefined && ids.has(upperId);

const toUpperMap = <V>(
  source?: Readonly<Partial<Record<string, V>>> | ReadonlyMap<string, V>,
): Map<string, V> => {
  const out = new Map<string, V>();
  if (!source) {
    return out;
  }
  if (source instanceof Map) {
    for (const [k, v] of source) {
      if (v !== undefined) {
        out.set(k.toUpperCase(), v);
      }
    }
    return out;
  }
  for (const [k, v] of Object.entries(source)) {
    if (v !== undefined) {
      out.set(k.toUpperCase(), v);
    }
  }
  return out;
};

/** Pre-normalizes planet metadata dictionaries to uppercase maps ONCE and captures `now` ONCE. */
export function createNormalizedPlanetLookup(params: {
  details?: Readonly<Partial<Record<string, PlanetDetail>>> | ReadonlyMap<string, PlanetDetail>;
  planetEnvs?:
    Readonly<Partial<Record<string, PlanetEnvironment>>> | ReadonlyMap<string, PlanetEnvironment>;
  liveCogcByPlanet?:
    Readonly<Partial<Record<string, readonly string[]>>> | ReadonlyMap<string, readonly string[]>;
  popr?: Readonly<Partial<Record<string, Workforce>>> | ReadonlyMap<string, Workforce>;
  now?: number;
}): NormalizedPlanetLookup {
  return {
    details: toUpperMap(params.details),
    planetEnvs: toUpperMap(params.planetEnvs),
    liveCogcByPlanet: toUpperMap(params.liveCogcByPlanet),
    popr: toUpperMap(params.popr),
    now: params.now ?? Date.now(),
  };
}

export const lookupPlanetEnv = (
  lookup: NormalizedPlanetLookup | undefined,
  planetId: string,
): PlanetEnvironment | undefined => lookup?.planetEnvs.get(planetId.toUpperCase());

export const lookupLiveCogc = (
  lookup: NormalizedPlanetLookup | undefined,
  planetId: string,
): readonly string[] | undefined => lookup?.liveCogcByPlanet.get(planetId.toUpperCase());

export const lookupPlanetDetail = (
  lookup: NormalizedPlanetLookup | undefined,
  planetId: string,
): PlanetDetail | undefined => lookup?.details.get(planetId.toUpperCase());

export const lookupPlanetPopr = (
  lookup: NormalizedPlanetLookup | undefined,
  planetId: string,
): Workforce | undefined => lookup?.popr.get(planetId.toUpperCase());

export const cxListFor = (anchor: ExchangeCode | 'UNIVERSE'): ExchangeCode[] =>
  anchor === 'UNIVERSE' ? CX_CODES : [anchor];

export const minCxJump = (
  jumps: Jumps | undefined,
  cxs: readonly ExchangeCode[],
): number | undefined =>
  !jumps ? undefined : cxs.length === 1 ? jumps[cxs[0]] : Math.min(...cxs.map(cx => jumps[cx]));

export const hasWorkforceAvailable = (
  req: ChainPlannedBase['requiredWorkforce'],
  wf: Workforce,
): boolean =>
  wf.pioneer >= req.Pioneers &&
  wf.settler >= req.Settlers &&
  wf.technician >= req.Technicians &&
  wf.engineer >= req.Engineers &&
  wf.scientist >= req.Scientists;

const indexFactor = (type: string, daily: number, maxDaily: number) => {
  const base = BASE_DAILY[type] ?? 70;
  return daily > 0
    ? Math.max(0.01, Math.min(1.5, daily / base))
    : Math.max(0.01, Math.min(1, maxDaily / (base * 1.5)));
};

const envPenalty = (planet: SearchPlanet, gas = false) =>
  (planet.surface ? 0 : gas ? 10 : 18) +
  (planet.pressure === 'LOW' ? 22 : planet.pressure === 'HIGH' ? 8 : 0) +
  (planet.temperature === 'LOW' ? 22 : planet.temperature === 'HIGH' ? 8 : 0) +
  (planet.gravity !== 'NORMAL' ? 8 : 0);

export const planetToSyntheticEnv = (planet: SearchPlanet): PlanetEnv => ({
  surface: planet.surface,
  gravity: planet.gravity === 'LOW' ? 0.1 : planet.gravity === 'HIGH' ? 3 : 1,
  pressure: planet.pressure === 'LOW' ? 0.1 : planet.pressure === 'HIGH' ? 3 : 1,
  temperature: planet.temperature === 'LOW' ? -50 : planet.temperature === 'HIGH' ? 100 : 20,
});

/** Compact 7-bit environment key matching `envMaterials` thresholds (0 === standard rocky env). */
export const planetEnvBitmask = (env: PlanetEnv): number =>
  (env.surface ? 0 : 1) |
  ((env.gravity < 0.25 ? 1 : env.gravity > 2.5 ? 2 : 0) << 1) |
  ((env.pressure < 0.25 ? 1 : env.pressure > 2.0 ? 2 : 0) << 3) |
  ((env.temperature < -25 ? 1 : env.temperature > 75 ? 2 : 0) << 5);

export const getPlanetEnvTags = (planet: SearchPlanet): string[] => {
  const key =
    (planet.surface ? 1 : 0) |
    ((planet.gravity === 'LOW' ? 1 : planet.gravity === 'HIGH' ? 2 : 0) << 1) |
    ((planet.pressure === 'LOW' ? 1 : planet.pressure === 'HIGH' ? 2 : 0) << 3) |
    ((planet.temperature === 'LOW' ? 1 : planet.temperature === 'HIGH' ? 2 : 0) << 5);
  const hit = ENV_TAGS_CACHE.get(key);
  if (hit) {
    return hit;
  }
  const tags: string[] = [];
  if (!planet.surface) {
    tags.push('气态');
  }
  if (planet.gravity === 'LOW') {
    tags.push('低重');
  } else if (planet.gravity === 'HIGH') {
    tags.push('高重');
  }
  if (planet.pressure === 'LOW') {
    tags.push('低压');
  } else if (planet.pressure === 'HIGH') {
    tags.push('高压');
  }
  if (planet.temperature === 'LOW') {
    tags.push('低温');
  } else if (planet.temperature === 'HIGH') {
    tags.push('高温');
  }
  const res = tags.length > 0 ? tags : ['三正常'];
  ENV_TAGS_CACHE.set(key, res);
  return res;
};

export const isNormalPlanetEnv = (planet: SearchPlanet): boolean =>
  planet.surface &&
  planet.gravity === 'NORMAL' &&
  planet.pressure === 'NORMAL' &&
  planet.temperature === 'NORMAL';

export const isFertilePlanet = (planet: SearchPlanet, env?: PlanetEnvironment): boolean => {
  const f = env?.fertility ?? planet.fertility;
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
    const hit = env.resources.find(r => r.ticker === ticker && (!reqType || r.type === reqType));
    if (hit) {
      return Number.isFinite(hit.factor) && hit.factor > 0 ? hit.factor : undefined;
    }
    if (reqType) {
      return undefined;
    }
  }
  const idxHit = planet.resources.find(
    r => r.ticker === ticker && (r.maxDaily > 0 || r.daily > 0) && (!reqType || r.type === reqType),
  );
  if (reqType && !idxHit) {
    return undefined;
  }
  const exact = detail?.factors[ticker];
  if (exact !== undefined) {
    return Number.isFinite(exact) && exact > 0 ? exact : undefined;
  }
  return idxHit ? indexFactor(idxHit.type, idxHit.daily, idxHit.maxDaily) : undefined;
}

export function fastResourceFactor(
  planet: SearchPlanet,
  meta: CachedPlanetMeta | undefined,
  ticker: string,
  lookup: NormalizedPlanetLookup | undefined,
  reqType?: ExtractableResourceType,
): number | undefined {
  const env = lookupPlanetEnv(lookup, planet.id);
  const detail = lookupPlanetDetail(lookup, planet.id);
  if (!env && !detail && meta) {
    return reqType
      ? meta.resourceFactorByTyped.get(`${ticker}:${reqType}`)
      : meta.resourceFactorByTicker.get(ticker);
  }
  return estimateResourceFactor(planet, ticker, detail, env, reqType);
}

export function getPlanetActiveCogcProgramTypes(
  planet: SearchPlanet | undefined,
  env?: PlanetEnvironment,
  now = Date.now(),
  livePrograms?: readonly string[],
): string[] {
  if (livePrograms !== undefined) {
    return [...new Set(livePrograms.filter(Boolean))];
  }
  if (env !== undefined) {
    if (env.cogcPrograms === undefined) {
      return [];
    }
    const active = getActiveCogcProgram(env, now);
    return active ? [active] : [];
  }
  if (!planet || planet.cogcStatus !== 'ACTIVE') {
    return [];
  }
  if (planet.cogcProgramWindows !== undefined) {
    return [
      ...new Set(
        planet.cogcProgramWindows
          .filter(w => w.startEpochMs <= now && now < w.endEpochMs)
          .map(w => w.programType)
          .filter(Boolean),
      ),
    ];
  }
  return [...new Set(planet.cogcPrograms)];
}

export function getPlanetActiveCogcIndustries(
  planet: SearchPlanet | undefined,
  env?: PlanetEnvironment,
  livePrograms?: readonly string[],
  now = Date.now(),
): string[] {
  return getPlanetActiveCogcProgramTypes(planet, env, now, livePrograms)
    .map(cogcProgramTypeToCode)
    .filter((code): code is string => Boolean(code));
}

export function isCogcMatched(
  planet: SearchPlanet,
  reqProg: string | undefined,
  env?: PlanetEnvironment,
  livePrograms?: readonly string[],
  now = Date.now(),
): boolean {
  return reqProg === undefined
    ? true
    : getPlanetActiveCogcProgramTypes(planet, env, now, livePrograms).includes(reqProg);
}

function fastActiveCogcIndustries(
  planet: SearchPlanet,
  meta: CachedPlanetMeta | undefined,
  env: PlanetEnvironment | undefined,
  livePrograms: readonly string[] | undefined,
  now: number,
): readonly string[] {
  if (livePrograms === undefined && env === undefined && meta?.staticCogcIndustries !== undefined) {
    return meta.staticCogcIndustries;
  }
  return getPlanetActiveCogcIndustries(planet, env, livePrograms, now);
}

function matchesActiveCogcReq(
  activeCogc: readonly string[],
  req: Pick<PlanetSiteRequirement, 'cogcIndustry' | 'cogcBonusCodes'>,
): boolean {
  if (req.cogcBonusCodes !== undefined) {
    if (req.cogcBonusCodes.size === 0) {
      return true;
    }
    for (let i = 0; i < activeCogc.length; i++) {
      if (req.cogcBonusCodes.has(activeCogc[i])) {
        return true;
      }
    }
    return false;
  }
  const reqProg = cogcCodeToProgramType(req.cogcIndustry);
  if (reqProg === undefined) {
    return true;
  }
  const reqCode = cogcProgramTypeToCode(reqProg);
  return reqCode !== undefined && activeCogc.includes(reqCode);
}

export function isReqCogcMatched(
  planet: SearchPlanet,
  req: Pick<PlanetSiteRequirement, 'cogcIndustry' | 'cogcBonusCodes'>,
  env?: PlanetEnvironment,
  livePrograms?: readonly string[],
  now = Date.now(),
): boolean {
  if (req.cogcBonusCodes !== undefined) {
    return (
      req.cogcBonusCodes.size === 0 ||
      getPlanetActiveCogcIndustries(planet, env, livePrograms, now).some(code =>
        req.cogcBonusCodes!.has(code),
      )
    );
  }
  return isCogcMatched(planet, cogcCodeToProgramType(req.cogcIndustry), env, livePrograms, now);
}

export function reqHasCogc(
  req: Pick<PlanetSiteRequirement, 'cogcIndustry' | 'cogcBonusCodes'>,
): boolean {
  return req.cogcBonusCodes !== undefined
    ? req.cogcBonusCodes.size > 0
    : cogcCodeToProgramType(req.cogcIndustry) !== undefined;
}

/**
 * Unified multi-CoGC matching predicate consistent between site recommendation and real-planet
 * evaluation: true when the base needs no CoGC bonus or when at least one active planet CoGC
 * boosts an active production building on the base (industry or workforce tier).
 */
export function doesPlanetMatchBaseCogc(
  base: Pick<ChainPlannedBase, 'production' | 'cogcIndustry'>,
  activeCogcIndustries: readonly string[],
  precomputedBonusCodes?: ReadonlySet<string>,
): boolean {
  const bonusCodes = precomputedBonusCodes ?? collectBaseCogcBonusCodes(base);
  if (bonusCodes.size === 0) {
    if (base.cogcIndustry && base.cogcIndustry !== 'GENERAL') {
      return activeCogcIndustries.includes(base.cogcIndustry);
    }
    return true;
  }
  for (let i = 0; i < activeCogcIndustries.length; i++) {
    if (bonusCodes.has(activeCogcIndustries[i])) {
      return true;
    }
  }
  return false;
}

export function buildBaseSiteReq(
  base: ChainPlannedBase,
  allowMultiCogc: boolean,
): PlanetSiteRequirement {
  const bonusCodes = collectBaseCogcBonusCodes(base);
  const effectiveCogc =
    base.cogcIndustry && base.cogcIndustry !== 'GENERAL' ? base.cogcIndustry : '';
  return {
    extracts: base.extractsResources,
    extractTypes: base.extractResourceTypes,
    hasFarming: base.hasFarming,
    cogcIndustry: effectiveCogc,
    cogcBonusCodes:
      allowMultiCogc && bonusCodes.size > 0
        ? bonusCodes
        : !effectiveCogc && base.isManuallyEdited !== true && bonusCodes.size > 0
          ? bonusCodes
          : undefined,
    hasGasExtraction: base.production.some(g => g.building.Ticker === 'COL'),
    wf: base.requiredWorkforce,
  };
}

/**
 * Single unified planet eligibility predicate replacing the 5 duplicated filter blocks in
 * legacy `chain-planets.ts`.
 */
export function isPlanetEligible(
  planet: SearchPlanet,
  meta: CachedPlanetMeta | undefined,
  req: PlanetSiteRequirement | undefined,
  filter: PlanetEligibilityFilter,
): boolean {
  const upperId = meta ? meta.upperId : planet.id.toUpperCase();
  if (hasUpperId(filter.usedIds, upperId)) {
    return false;
  }
  const isExistingSite = hasUpperId(filter.existingSiteIds, upperId);
  const isOwned = hasUpperId(filter.ownedIds, upperId);
  const plots = meta ? meta.plots : freePlots(planet);

  if (!isExistingSite) {
    if (plots < 1 && !isOwned) {
      return false;
    }
    if (filter.allowGasPlanets === false && !planet.surface) {
      return false;
    }
    if (filter.normalEnvOnly === true && !(meta ? meta.isNormalEnv : isNormalPlanetEnv(planet))) {
      return false;
    }
    if (
      filter.maxCxJumps !== undefined &&
      Number.isFinite(filter.maxCxJumps) &&
      filter.cxs &&
      filter.cxs.length > 0
    ) {
      const dist = minCxJump(meta ? meta.cxJumps : jumpsFor(planet.id), filter.cxs);
      if (dist === undefined || dist > filter.maxCxJumps) {
        return false;
      }
    }
    if (filter.requireUnemployedWorkforce === true) {
      const wf = lookupPlanetPopr(filter.lookup, upperId);
      if (!wf || (req?.wf !== undefined && !hasWorkforceAvailable(req.wf, wf))) {
        return false;
      }
    }
  }

  if (req && filter.checkPhysicalReq !== false) {
    const env = lookupPlanetEnv(filter.lookup, upperId);
    if (req.hasFarming && !isFertilePlanet(planet, env)) {
      return false;
    }
    for (const ticker of req.extracts) {
      const factor = fastResourceFactor(
        planet,
        meta,
        ticker,
        filter.lookup,
        req.extractTypes?.[ticker],
      );
      if (factor === undefined || factor <= 0) {
        return false;
      }
    }
    if (filter.requireCogcMatch === true && !isExistingSite && reqHasCogc(req)) {
      const live = lookupLiveCogc(filter.lookup, upperId);
      const now = filter.now ?? filter.lookup?.now ?? Date.now();
      if (!isReqCogcMatched(planet, req, env, live, now)) {
        return false;
      }
    }
  }

  return true;
}

export function buildSiteSpec(
  planet: SearchPlanet,
  extracts: readonly string[],
  hasFarming: boolean,
  resourceTypes: Readonly<Record<string, ExtractableResourceType>> | undefined,
  detail?: PlanetDetail,
  env?: PlanetEnvironment,
  corporateHqPlanetId?: string,
  livePrograms?: readonly string[],
  now = Date.now(),
): ChainBaseSiteSpec | undefined {
  if (hasFarming && !isFertilePlanet(planet, env)) {
    return undefined;
  }
  const resourceFactors: Record<string, number> = {};
  const resolved: Record<string, ExtractableResourceType> = {};
  for (const res of extracts) {
    const reqType = resourceTypes?.[res];
    const factor = estimateResourceFactor(planet, res, detail, env, reqType);
    if (factor === undefined || factor <= 0) {
      return undefined;
    }
    resourceFactors[res] = factor;
    const actual =
      reqType ??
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
    cogcIndustries: getPlanetActiveCogcIndustries(planet, env, livePrograms, now),
    hasCorporateHq: isCorporateHqPlanet(planet.id, corporateHqPlanetId) || undefined,
  };
}

function resolvePoolExistingConfig(options: PlanetPoolOptions): {
  strictExistingOnly: boolean;
  existingIds: Set<string>;
} {
  const existingIds = new Set<string>();
  for (const id of options.retrofitPlanetIds ?? []) {
    if (id) {
      existingIds.add(id.toUpperCase());
    }
  }
  for (const id of options.existingSiteIds ?? []) {
    if (id) {
      existingIds.add(id.toUpperCase());
    }
  }
  const strictExistingOnly =
    options.allowNewBases === false ||
    (options.allowNewBases === undefined && options.retrofitPlanetIds !== undefined);
  return { strictExistingOnly, existingIds };
}

export function poolMatchesOptions(pool: IndexedPlanetPool, options: PlanetPoolOptions): boolean {
  const { strictExistingOnly, existingIds } = resolvePoolExistingConfig(options);
  if (pool.retrofitMode !== strictExistingOnly) {
    return false;
  }
  if (
    existingIds.size !== pool.retrofitIds.size ||
    ![...existingIds].every(id => pool.retrofitIds.has(id))
  ) {
    return false;
  }
  if (strictExistingOnly) {
    return true;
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
}

export function buildIndexedPlanetPool(
  planets: readonly SearchPlanet[],
  options: PlanetPoolOptions,
): IndexedPlanetPool {
  const { strictExistingOnly, existingIds } = resolvePoolExistingConfig(options);
  const ownedIds = strictExistingOnly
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
  const sysJumpsCache = new Map<string, Jumps | undefined>();

  for (let pi = 0; pi < planets.length; pi++) {
    const planet = planets[pi];
    const upperId = planet.id.toUpperCase();
    if (planetById.has(upperId)) {
      continue;
    }
    const isExisting = existingIds.size > 0 && existingIds.has(upperId);
    if (strictExistingOnly && !isExisting) {
      continue;
    }
    planetById.set(planet.id, planet);
    if (upperId !== planet.id) {
      planetById.set(upperId, planet);
    }
    const plots = freePlots(planet);
    const isNormalEnv = isNormalPlanetEnv(planet);
    const system = upperId.slice(0, 6);
    let cxJumps = sysJumpsCache.get(system);
    if (cxJumps === undefined && !sysJumpsCache.has(system)) {
      cxJumps = jumpsFor(planet.id);
      sysJumpsCache.set(system, cxJumps);
    }
    if (!isExisting) {
      if (plots < 1 && !ownedIds.has(upperId)) {
        continue;
      }
      if (!options.allowGasPlanets && !planet.surface) {
        continue;
      }
      if (options.normalEnvOnly && !isNormalEnv) {
        continue;
      }
      if (hasMax && cxs.length > 0) {
        const dist = minCxJump(cxJumps, cxs);
        if (dist === undefined || dist > options.maxCxJumps!) {
          continue;
        }
      }
    }
    const hasResources = planet.resources.length > 0;
    const byT = hasResources ? new Map<string, number>() : EMPTY_FACTOR_MAP;
    const byTy = hasResources ? new Map<string, number>() : EMPTY_FACTOR_MAP;
    let staticCogcIndustries: readonly string[] | undefined;
    if (planet.cogcStatus !== 'ACTIVE') {
      staticCogcIndustries = EMPTY_STRINGS;
    } else if (planet.cogcProgramWindows === undefined) {
      if (planet.cogcPrograms.length === 0) {
        staticCogcIndustries = EMPTY_STRINGS;
      } else {
        const codes: string[] = [];
        for (let i = 0; i < planet.cogcPrograms.length; i++) {
          const code = cogcProgramTypeToCode(planet.cogcPrograms[i]);
          if (code && !codes.includes(code)) {
            codes.push(code);
          }
        }
        staticCogcIndustries = codes.length > 0 ? codes : EMPTY_STRINGS;
      }
    }
    const envPenaltyRocky = envPenalty(planet, false);
    const envPenaltyGas = envPenalty(planet, true);
    const facilityBonus = (planet.hasLocalMarket ? 6 : 0) + (planet.hasWarehouse ? 4 : 0);
    const plotScore = Math.min(10, plots * 0.5) - (plots < 1 ? 30 : 0);
    const meta: CachedPlanetMeta = {
      upperId,
      system,
      plots,
      isNormalEnv,
      envPenaltyRocky,
      envPenaltyGas,
      facilityBonus,
      staticRockyKeyBase: -envPenaltyRocky + facilityBonus + plotScore,
      staticGasKeyBase: -envPenaltyGas + facilityBonus + plotScore,
      envTags: getPlanetEnvTags(planet),
      cxJumps,
      staticCogcIndustries,
      resourceFactorByTicker: byT,
      resourceFactorByTyped: byTy,
    };
    if (hasResources) {
      for (const r of planet.resources) {
        if (r.maxDaily <= 0 && r.daily <= 0) {
          continue;
        }
        const factor = indexFactor(r.type, r.daily, r.maxDaily);
        if (!byT.has(r.ticker)) {
          byT.set(r.ticker, factor);
          pushMap(byResource, r.ticker, planet);
        }
        if (r.type === 'MINERAL' || r.type === 'LIQUID' || r.type === 'GASEOUS') {
          const key = `${r.ticker}:${r.type}`;
          if (!byTy.has(key)) {
            byTy.set(key, factor);
            pushMap(byTypedResource, key, planet);
          }
        }
      }
    }
    metaById.set(planet.id, meta);
    allBuildable.push(planet);
    if (isFertilePlanet(planet)) {
      fertile.push(planet);
    }
    if (planet.cogcStatus === 'ACTIVE') {
      if (planet.cogcProgramWindows !== undefined) {
        const seen = new Set<string>();
        for (let i = 0; i < planet.cogcProgramWindows.length; i++) {
          const prog = planet.cogcProgramWindows[i].programType;
          if (prog && !seen.has(prog)) {
            seen.add(prog);
            pushMap(byProgram, prog, planet);
          }
        }
      } else if (planet.cogcPrograms.length === 1) {
        const prog = planet.cogcPrograms[0];
        if (prog) {
          pushMap(byProgram, prog, planet);
        }
      } else if (planet.cogcPrograms.length > 1) {
        const seen = new Set<string>();
        for (let i = 0; i < planet.cogcPrograms.length; i++) {
          const prog = planet.cogcPrograms[i];
          if (prog && !seen.has(prog)) {
            seen.add(prog);
            pushMap(byProgram, prog, planet);
          }
        }
      }
    }
  }

  return {
    anchorExchange: options.anchorExchange,
    maxCxJumps: hasMax ? options.maxCxJumps : undefined,
    normalEnvOnly: options.normalEnvOnly,
    allowGasPlanets: options.allowGasPlanets,
    ownedIds,
    retrofitIds: existingIds,
    retrofitMode: strictExistingOnly,
    allBuildable,
    planetById,
    metaById,
    byProgram,
    byResource,
    byTypedResource,
    fertile,
    byCogcAndCx: new Map(),
    byResourceAndCx: new Map(),
    byTypedResourceAndCx: new Map(),
    fertileByCx: new Map(),
    allBuildableByCx: new Map(),
  };
}

const compareCxJumpsAsc = (a: number | undefined, b: number | undefined): number => {
  if (a === b) {
    return 0;
  }
  if (a === undefined) {
    return 1;
  }
  if (b === undefined) {
    return -1;
  }
  return a - b;
};

const compareIndexedGeneral = (a: IndexedCxPlanet, b: IndexedCxPlanet): number => {
  if (b.sortKey !== a.sortKey) {
    return b.sortKey - a.sortKey;
  }
  const jDiff = compareCxJumpsAsc(a.cxJumps, b.cxJumps);
  if (jDiff !== 0) {
    return jDiff;
  }
  if (a.meta.envPenaltyRocky !== b.meta.envPenaltyRocky) {
    return a.meta.envPenaltyRocky - b.meta.envPenaltyRocky;
  }
  if (b.meta.plots !== a.meta.plots) {
    return b.meta.plots - a.meta.plots;
  }
  return a.planet.id < b.planet.id ? -1 : a.planet.id > b.planet.id ? 1 : 0;
};

const compareIndexedResource = (a: IndexedCxPlanet, b: IndexedCxPlanet): number => {
  if (b.sortKey !== a.sortKey) {
    return b.sortKey - a.sortKey;
  }
  const fDiff = (b.factor ?? 0) - (a.factor ?? 0);
  if (fDiff !== 0) {
    return fDiff;
  }
  const jDiff = compareCxJumpsAsc(a.cxJumps, b.cxJumps);
  if (jDiff !== 0) {
    return jDiff;
  }
  if (a.meta.envPenaltyRocky !== b.meta.envPenaltyRocky) {
    return a.meta.envPenaltyRocky - b.meta.envPenaltyRocky;
  }
  if (b.meta.plots !== a.meta.plots) {
    return b.meta.plots - a.meta.plots;
  }
  return a.planet.id < b.planet.id ? -1 : a.planet.id > b.planet.id ? 1 : 0;
};

const buildGeneralCxList = (
  pool: IndexedPlanetPool,
  source: readonly SearchPlanet[] | undefined,
  cx: ExchangeCode,
): readonly IndexedCxPlanet[] => {
  if (!source || source.length === 0) {
    return EMPTY_INDEXED_PLANETS;
  }
  const out: IndexedCxPlanet[] = [];
  for (let i = 0; i < source.length; i++) {
    const planet = source[i];
    const meta = pool.metaById.get(planet.id);
    if (!meta) {
      continue;
    }
    const cxJumps = meta.cxJumps ? meta.cxJumps[cx] : undefined;
    out.push({
      planet,
      meta,
      cxJumps,
      sortKey: -(cxJumps !== undefined ? cxJumps * 8.5 : 80) + meta.staticRockyKeyBase,
    });
  }
  out.sort(compareIndexedGeneral);
  return out;
};

/** Lazily builds and caches the pre-sorted CoGC planet list for `(programType, cx)`. */
export function getPoolCogcByCx(
  pool: IndexedPlanetPool,
  programType: string,
  cx: ExchangeCode,
): readonly IndexedCxPlanet[] {
  const key = `${programType}|${cx}`;
  const hit = pool.byCogcAndCx.get(key);
  if (hit) {
    return hit;
  }
  const sorted = buildGeneralCxList(pool, pool.byProgram.get(programType), cx);
  pool.byCogcAndCx.set(key, sorted);
  return sorted;
}

/** Lazily builds and caches the pre-sorted mining planet list for `(ticker, reqType?, cx)`. */
export function getPoolResourceByCx(
  pool: IndexedPlanetPool,
  ticker: string,
  cx: ExchangeCode,
  reqType?: ExtractableResourceType,
): readonly IndexedCxPlanet[] {
  if (reqType) {
    const typedKey = `${ticker}:${reqType}`;
    const cacheKey = `${typedKey}|${cx}`;
    const hit = pool.byTypedResourceAndCx.get(cacheKey);
    if (hit) {
      return hit;
    }
    const source = pool.byTypedResource.get(typedKey);
    if (!source || source.length === 0) {
      pool.byTypedResourceAndCx.set(cacheKey, EMPTY_INDEXED_PLANETS);
      return EMPTY_INDEXED_PLANETS;
    }
    const isGas = reqType === 'GASEOUS';
    const out: IndexedCxPlanet[] = [];
    for (let i = 0; i < source.length; i++) {
      const planet = source[i];
      const meta = pool.metaById.get(planet.id);
      if (!meta) {
        continue;
      }
      const factor = meta.resourceFactorByTyped.get(typedKey) ?? 0;
      const cxJumps = meta.cxJumps ? meta.cxJumps[cx] : undefined;
      out.push({
        planet,
        meta,
        cxJumps,
        factor,
        sortKey:
          factor * 60 -
          (cxJumps !== undefined ? cxJumps * 8.5 : 80) +
          (isGas ? meta.staticGasKeyBase : meta.staticRockyKeyBase),
      });
    }
    out.sort(compareIndexedResource);
    pool.byTypedResourceAndCx.set(cacheKey, out);
    return out;
  }

  const cacheKey = `${ticker}|${cx}`;
  const hit = pool.byResourceAndCx.get(cacheKey);
  if (hit) {
    return hit;
  }
  const source = pool.byResource.get(ticker);
  if (!source || source.length === 0) {
    pool.byResourceAndCx.set(cacheKey, EMPTY_INDEXED_PLANETS);
    return EMPTY_INDEXED_PLANETS;
  }
  const out: IndexedCxPlanet[] = [];
  for (let i = 0; i < source.length; i++) {
    const planet = source[i];
    const meta = pool.metaById.get(planet.id);
    if (!meta) {
      continue;
    }
    const factor = meta.resourceFactorByTicker.get(ticker) ?? 0;
    const cxJumps = meta.cxJumps ? meta.cxJumps[cx] : undefined;
    out.push({
      planet,
      meta,
      cxJumps,
      factor,
      sortKey: factor * 60 - (cxJumps !== undefined ? cxJumps * 8.5 : 80) + meta.staticRockyKeyBase,
    });
  }
  out.sort(compareIndexedResource);
  pool.byResourceAndCx.set(cacheKey, out);
  return out;
}

/** Lazily builds and caches the pre-sorted fertile planet list for `cx`. */
export function getPoolFertileByCx(
  pool: IndexedPlanetPool,
  cx: ExchangeCode,
): readonly IndexedCxPlanet[] {
  const hit = pool.fertileByCx.get(cx);
  if (hit) {
    return hit;
  }
  const source = pool.fertile;
  if (source.length === 0) {
    pool.fertileByCx.set(cx, EMPTY_INDEXED_PLANETS);
    return EMPTY_INDEXED_PLANETS;
  }
  const out: IndexedCxPlanet[] = [];
  for (let i = 0; i < source.length; i++) {
    const planet = source[i];
    const meta = pool.metaById.get(planet.id);
    if (!meta) {
      continue;
    }
    const cxJumps = meta.cxJumps ? meta.cxJumps[cx] : undefined;
    out.push({
      planet,
      meta,
      cxJumps,
      factor: planet.fertility,
      sortKey:
        planet.fertility * 50 -
        (cxJumps !== undefined ? cxJumps * 8.5 : 80) +
        meta.staticRockyKeyBase,
    });
  }
  out.sort(compareIndexedResource);
  pool.fertileByCx.set(cx, out);
  return out;
}

/** Lazily builds and caches all buildable planets pre-sorted for `cx`. */
export function getPoolAllBuildableByCx(
  pool: IndexedPlanetPool,
  cx: ExchangeCode,
): readonly IndexedCxPlanet[] {
  const hit = pool.allBuildableByCx.get(cx);
  if (hit) {
    return hit;
  }
  const sorted = buildGeneralCxList(pool, pool.allBuildable, cx);
  pool.allBuildableByCx.set(cx, sorted);
  return sorted;
}

class TopKScoredTracker {
  readonly items: ScoredPlanet[] = [];
  minScore = Infinity;
  private minIdx = -1;

  constructor(private readonly cap: number) {}

  get full(): boolean {
    return this.items.length >= this.cap;
  }

  push(item: ScoredPlanet): void {
    const len = this.items.length;
    if (len < this.cap) {
      this.items.push(item);
      if (item.score < this.minScore) {
        this.minScore = item.score;
        this.minIdx = len;
      }
      return;
    }
    if (item.score <= this.minScore) {
      return;
    }
    this.items[this.minIdx] = item;
    let nextMin = this.items[0].score;
    let nextIdx = 0;
    for (let i = 1; i < len; i++) {
      if (this.items[i].score < nextMin) {
        nextMin = this.items[i].score;
        nextIdx = i;
      }
    }
    this.minScore = nextMin;
    this.minIdx = nextIdx;
  }
}

/**
 * O(K) top-K planet selector backed by lazy per-CX pre-sorted indices on `IndexedPlanetPool`.
 * Provably exact via monotonic upper-bound early termination, while ALWAYS merging all dynamic
 * overrides (`liveCogcByPlanet`, `planetEnvs`, `details`, `ownedIds`, `retrofitIds`, `corporateHqPlanetId`)
 * and checking live `cogcProgramWindows` rotation against `ctx.lookup.now`.
 */
export function selectTopKPlanetsForCx(
  pool: IndexedPlanetPool,
  req: PlanetSiteRequirement,
  ctx: PlanetEvalContext,
  anchorCx: ExchangeCode,
  opts: {
    limit: number;
    used?: ReadonlySet<string>;
    preferCogc?: boolean;
    requireCogcMatch?: boolean;
    excludeExistingSites?: boolean;
  },
): ScoredPlanet[] {
  const { lookup, options } = ctx;
  const {
    limit,
    used,
    preferCogc = true,
    requireCogcMatch = false,
    excludeExistingSites = false,
  } = opts;
  const cap = Math.max(1, limit);
  const upperUsed = normalizeUsedSet(used);

  if (pool.retrofitMode) {
    return scoreTopPlanets(req, pool.allBuildable, ctx, [anchorCx], {
      limit: cap,
      used: upperUsed,
      preferCogc,
      requireCogcMatch,
    });
  }

  const existingSiteIds = pool.retrofitIds;
  const ownedIds = pool.ownedIds;
  const hasMax = options.maxCxJumps !== undefined && Number.isFinite(options.maxCxJumps);
  const maxCxJumps = hasMax ? options.maxCxJumps! : Infinity;
  const extLen = req.extracts.length;
  const hasCogc = reqHasCogc(req);
  const enforceCogc = requireCogcMatch && hasCogc;
  const wantPreferCogc = !enforceCogc && preferCogc && hasCogc;
  const hasGasReq =
    req.hasGasExtraction === true ||
    (req.extractTypes !== undefined && req.extracts.some(r => req.extractTypes![r] === 'GASEOUS'));
  const checkPopr = lookup.popr.size > 0;
  const checkEnvs = lookup.planetEnvs.size > 0;
  const checkLive = lookup.liveCogcByPlanet.size > 0;
  const checkDetails = lookup.details.size > 0;
  const corpHqUpper = ctx.corporateHqPlanetId?.trim().toUpperCase();

  const visitedUpper = new Set<string>();
  const topMatched = new TopKScoredTracker(cap);
  const topAny = new TopKScoredTracker(cap);
  const mustKeep: ScoredPlanet[] = [];
  let anyCogcMatched = false;

  const visit = (
    planet: SearchPlanet,
    meta: CachedPlanetMeta,
    preCxJumps?: number | undefined,
    hasPreCxJumps = false,
  ) => {
    const upperId = meta.upperId;
    if (visitedUpper.has(upperId)) {
      return;
    }
    visitedUpper.add(upperId);
    if (upperUsed !== undefined && upperUsed.has(upperId)) {
      return;
    }
    const existingSite = existingSiteIds.size > 0 && existingSiteIds.has(upperId);
    if (excludeExistingSites && existingSite) {
      return;
    }
    const owned = ownedIds.size > 0 && ownedIds.has(upperId);
    const plots = meta.plots;
    const cxJumps = hasPreCxJumps ? preCxJumps : meta.cxJumps ? meta.cxJumps[anchorCx] : undefined;

    if (!existingSite) {
      if (plots < 1 && !owned) {
        return;
      }
      if (options.allowGasPlanets === false && !planet.surface) {
        return;
      }
      if (options.normalEnvOnly === true && !meta.isNormalEnv) {
        return;
      }
      if (hasMax && (cxJumps === undefined || cxJumps > maxCxJumps)) {
        return;
      }
      if (options.requireUnemployedWorkforce === true) {
        const wfCheck = checkPopr ? lookup.popr.get(upperId) : undefined;
        if (!wfCheck || (req.wf !== undefined && !hasWorkforceAvailable(req.wf, wfCheck))) {
          return;
        }
      }
    }

    const env = checkEnvs ? lookup.planetEnvs.get(upperId) : undefined;
    if (req.hasFarming && !isFertilePlanet(planet, env)) {
      return;
    }
    let avgF = 0;
    if (extLen > 0) {
      const det = checkDetails ? lookup.details.get(upperId) : undefined;
      for (let rIdx = 0; rIdx < extLen; rIdx++) {
        const r = req.extracts[rIdx];
        const rt = req.extractTypes?.[r];
        const f =
          !env && !det
            ? rt
              ? meta.resourceFactorByTyped.get(`${r}:${rt}`)
              : meta.resourceFactorByTicker.get(r)
            : estimateResourceFactor(planet, r, det, env, rt);
        if (f === undefined || f <= 0) {
          return;
        }
        avgF += f;
      }
      avgF /= extLen;
    }

    const liveCogc = checkLive ? lookup.liveCogcByPlanet.get(upperId) : undefined;
    const activeCogc = fastActiveCogcIndustries(planet, meta, env, liveCogc, lookup.now);
    const cogcMatched = matchesActiveCogcReq(activeCogc, req);
    if (enforceCogc && !existingSite && !cogcMatched) {
      return;
    }
    if (cogcMatched) {
      anyCogcMatched = true;
    }

    const cogcActive = cogcMatched && activeCogc.length > 0;
    const hasGas =
      hasGasReq ||
      (req.inferGas === true &&
        extLen > 0 &&
        req.extracts.some(r =>
          planet.resources.some(pr => pr.ticker === r && pr.type === 'GASEOUS'),
        ));
    const det = checkDetails ? lookup.details.get(upperId) : undefined;
    const wf = checkPopr ? lookup.popr.get(upperId) : undefined;
    const facBonus = det
      ? (det.facilities.hasLocalMarket ? 6 : 0) + (det.facilities.hasWarehouse ? 4 : 0)
      : meta.facilityBonus;
    const score =
      100 +
      (cogcMatched ? (cogcActive ? 60 : 45) : -80) +
      (extLen > 0 ? avgF * 60 : 0) +
      (req.hasFarming && isFertilePlanet(planet, env)
        ? (env?.fertility ?? planet.fertility) * 50
        : 0) -
      (cxJumps !== undefined ? cxJumps * 8.5 : 80) -
      (hasGas ? meta.envPenaltyGas : meta.envPenaltyRocky) +
      facBonus +
      (corpHqUpper !== undefined && upperId === corpHqUpper ? 15 : 0) +
      Math.min(10, plots * 0.5) -
      (plots < 1 && !existingSite ? 30 : 0) +
      (wf && req.wf ? (hasWorkforceAvailable(req.wf, wf) ? 8 : -10) : 0);

    const scored: ScoredPlanet = {
      planet,
      score,
      scoreBonus: 0,
      cxJumps,
      chainAvgJumps: undefined,
      terminalJumps: undefined,
      cogcMatched,
      cogcActive,
      isExistingSite: existingSite,
    };

    if (owned || existingSite) {
      mustKeep.push(scored);
    }
    if (enforceCogc || wantPreferCogc) {
      if (cogcMatched) {
        topMatched.push(scored);
      } else if (!enforceCogc) {
        topAny.push(scored);
      }
    } else {
      topAny.push(scored);
    }
  };

  const poprSlack = checkPopr && req.wf !== undefined ? 8 : 0;
  const overlayDetails = extLen > 0 || lookup.details.size <= 256;
  const detailSlack = checkDetails && !overlayDetails ? 10 : 0;
  const gasSlack = hasGasReq || req.inferGas === true ? 8 : 0;

  const canBreak = (maxPossible: number, hasSlack: boolean): boolean => {
    const eps = hasSlack ? -1e-9 : 1e-9;
    if (enforceCogc || wantPreferCogc) {
      return topMatched.full && maxPossible <= topMatched.minScore + eps;
    }
    return topAny.full && maxPossible <= topAny.minScore + eps;
  };

  const scanSortedList = (
    list: readonly IndexedCxPlanet[],
    allowEarlyBreak: boolean,
    slack: number,
  ) => {
    const hasSlack = slack > 0;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (allowEarlyBreak && canBreak(160 + entry.sortKey + slack, hasSlack)) {
        break;
      }
      visit(entry.planet, entry.meta, entry.cxJumps, true);
    }
  };

  const overlayByUpper = (upperId: string) => {
    if (visitedUpper.has(upperId)) {
      return;
    }
    const planet = pool.planetById.get(upperId);
    if (!planet) {
      return;
    }
    const meta = pool.metaById.get(planet.id);
    if (meta) {
      visit(planet, meta);
    }
  };

  const runDynamicOverlays = () => {
    if (checkLive) {
      for (const upperId of lookup.liveCogcByPlanet.keys()) {
        overlayByUpper(upperId);
      }
    }
    if (checkEnvs) {
      for (const upperId of lookup.planetEnvs.keys()) {
        overlayByUpper(upperId);
      }
    }
    if (checkDetails && overlayDetails) {
      for (const upperId of lookup.details.keys()) {
        overlayByUpper(upperId);
      }
    }
    for (const upperId of ownedIds) {
      overlayByUpper(upperId);
    }
    if (!excludeExistingSites) {
      for (const upperId of existingSiteIds) {
        overlayByUpper(upperId);
      }
    }
    if (corpHqUpper) {
      overlayByUpper(corpHqUpper);
    }
  };

  if (extLen > 0) {
    // Pick the rarest required extractable resource to scan its pre-sorted per-CX list.
    let rarestTicker = req.extracts[0];
    let rarestType = req.extractTypes?.[rarestTicker];
    let rarestLen =
      (rarestType
        ? pool.byTypedResource.get(`${rarestTicker}:${rarestType}`)
        : pool.byResource.get(rarestTicker)
      )?.length ?? 0;
    for (let i = 1; i < extLen; i++) {
      const t = req.extracts[i];
      const rt = req.extractTypes?.[t];
      const len =
        (rt ? pool.byTypedResource.get(`${t}:${rt}`) : pool.byResource.get(t))?.length ?? 0;
      if (len < rarestLen) {
        rarestTicker = t;
        rarestType = rt;
        rarestLen = len;
      }
    }
    if (rarestLen > 0) {
      const list = getPoolResourceByCx(pool, rarestTicker, anchorCx, rarestType);
      const slack = poprSlack + detailSlack + (rarestType === 'GASEOUS' ? 0 : gasSlack);
      scanSortedList(list, extLen === 1 && !req.hasFarming, slack);
    }
    runDynamicOverlays();
  } else if (req.hasFarming) {
    const list = getPoolFertileByCx(pool, anchorCx);
    scanSortedList(list, true, poprSlack + detailSlack);
    runDynamicOverlays();
  } else if (hasCogc && (enforceCogc || wantPreferCogc)) {
    const slack = poprSlack + detailSlack + gasSlack;
    if (req.cogcBonusCodes !== undefined) {
      for (const code of req.cogcBonusCodes) {
        const prog = cogcCodeToProgramType(code);
        if (prog) {
          scanSortedList(getPoolCogcByCx(pool, prog, anchorCx), true, slack);
        }
      }
    } else {
      const prog = cogcCodeToProgramType(req.cogcIndustry);
      if (prog) {
        scanSortedList(getPoolCogcByCx(pool, prog, anchorCx), true, slack);
      }
    }
    runDynamicOverlays();
    // If preferCogc (non-strict) found zero CoGC-matched planets, fall back to all buildable planets.
    if (wantPreferCogc && !anyCogcMatched) {
      scanSortedList(getPoolAllBuildableByCx(pool, anchorCx), true, slack);
    }
  } else {
    const slack = poprSlack + detailSlack + gasSlack;
    scanSortedList(getPoolAllBuildableByCx(pool, anchorCx), true, slack);
    runDynamicOverlays();
  }

  const hasCogcMatch = preferCogc && hasCogc && anyCogcMatched;
  const primaryItems = enforceCogc || hasCogcMatch ? topMatched.items : topAny.items;
  const preferMatched = preferCogc && hasCogcMatch;

  if (mustKeep.length === 0) {
    return primaryItems.sort((a, b) => {
      if (preferMatched && a.cogcMatched !== b.cogcMatched) {
        return a.cogcMatched ? -1 : 1;
      }
      return b.score - a.score;
    });
  }

  const combined = new Map<string, ScoredPlanet>();
  for (let i = 0; i < mustKeep.length; i++) {
    const item = mustKeep[i];
    if (!hasCogcMatch || item.cogcMatched || item.isExistingSite) {
      combined.set(item.planet.id, item);
    }
  }
  for (let i = 0; i < primaryItems.length; i++) {
    combined.set(primaryItems[i].planet.id, primaryItems[i]);
  }
  return [...combined.values()].sort((a, b) => {
    if (preferMatched && a.cogcMatched !== b.cogcMatched) {
      return a.cogcMatched ? -1 : 1;
    }
    return b.score - a.score;
  });
}

export function collectHardLists(
  pool: IndexedPlanetPool,
  req: Pick<PlanetSiteRequirement, 'extracts' | 'extractTypes' | 'hasFarming'>,
): SearchPlanet[][] | undefined {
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

export function cogcCandidatePlanets(
  pool: IndexedPlanetPool,
  programType: string,
  lookup: NormalizedPlanetLookup,
): SearchPlanet[] {
  const candidates = new Map<string, SearchPlanet>();
  for (const planet of pool.byProgram.get(programType) ?? []) {
    const upperId = planet.id.toUpperCase();
    if (lookup.liveCogcByPlanet.has(upperId) || lookup.planetEnvs.has(upperId)) {
      continue;
    }
    if (
      pool.metaById.has(planet.id) &&
      isCogcMatched(planet, programType, undefined, undefined, lookup.now)
    ) {
      candidates.set(planet.id, planet);
    }
  }
  for (const [upperId, env] of lookup.planetEnvs) {
    if (lookup.liveCogcByPlanet.has(upperId)) {
      continue;
    }
    const planet = pool.planetById.get(upperId);
    if (
      planet &&
      pool.metaById.has(planet.id) &&
      isCogcMatched(planet, programType, env, undefined, lookup.now)
    ) {
      candidates.set(planet.id, planet);
    }
  }
  for (const [upperId, live] of lookup.liveCogcByPlanet) {
    const planet = pool.planetById.get(upperId);
    if (
      planet &&
      pool.metaById.has(planet.id) &&
      isCogcMatched(planet, programType, lookup.planetEnvs.get(upperId), live, lookup.now)
    ) {
      candidates.set(planet.id, planet);
    }
  }
  return [...candidates.values()];
}

export function cogcCandidatePlanetsForReq(
  pool: IndexedPlanetPool,
  req: Pick<PlanetSiteRequirement, 'cogcIndustry' | 'cogcBonusCodes'>,
  lookup: NormalizedPlanetLookup,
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
      for (const planet of cogcCandidatePlanets(pool, programType, lookup)) {
        const upperId = planet.id.toUpperCase();
        if (
          isReqCogcMatched(
            planet,
            req,
            lookup.planetEnvs.get(upperId),
            lookup.liveCogcByPlanet.get(upperId),
            lookup.now,
          )
        ) {
          candidates.set(planet.id, planet);
        }
      }
    }
    return [...candidates.values()];
  }
  const programType = cogcCodeToProgramType(req.cogcIndustry);
  return programType !== undefined ? cogcCandidatePlanets(pool, programType, lookup) : undefined;
}

const normalizeUsedSet = (used?: ReadonlySet<string>): ReadonlySet<string> | undefined => {
  if (!used || used.size === 0) {
    return undefined;
  }
  const upper = new Set<string>();
  for (const id of used) {
    upper.add(id.toUpperCase());
  }
  return upper;
};

export function selectPlanetSubset(
  pool: IndexedPlanetPool,
  req: PlanetSiteRequirement,
  ctx: PlanetEvalContext,
  usedIds?: ReadonlySet<string>,
  cxs?: readonly ExchangeCode[],
  strictCogc = false,
): SearchPlanet[] {
  const hard = collectHardLists(pool, req);
  if (!hard) {
    return [];
  }
  const upperUsed = normalizeUsedSet(usedIds);
  if (pool.retrofitMode) {
    const list = hard.length > 0 ? hard[0] : pool.allBuildable;
    return upperUsed ? list.filter(p => !upperUsed.has(p.id.toUpperCase())) : list;
  }

  const filterBase: PlanetEligibilityFilter = {
    lookup: ctx.lookup,
    cxs,
    maxCxJumps:
      cxs !== undefined &&
      ctx.options.maxCxJumps !== undefined &&
      Number.isFinite(ctx.options.maxCxJumps)
        ? ctx.options.maxCxJumps
        : undefined,
    normalEnvOnly: ctx.options.normalEnvOnly,
    allowGasPlanets: ctx.options.allowGasPlanets,
    requireUnemployedWorkforce: ctx.options.requireUnemployedWorkforce,
    requireCogcMatch: strictCogc,
    ownedIds: pool.ownedIds,
    existingSiteIds: pool.retrofitIds,
    usedIds: upperUsed,
    now: ctx.lookup.now,
  };

  const addSpecial = (list: SearchPlanet[]): SearchPlanet[] => {
    if (pool.ownedIds.size === 0 && pool.retrofitIds.size === 0) {
      return list;
    }
    const seen = new Set(list.map(p => p.id.toUpperCase()));
    const extra: SearchPlanet[] = [];
    for (const id of [...pool.retrofitIds, ...pool.ownedIds]) {
      const upper = id.toUpperCase();
      if (seen.has(upper)) {
        continue;
      }
      const planet = pool.planetById.get(upper);
      if (
        planet &&
        pool.metaById.has(planet.id) &&
        isPlanetEligible(planet, pool.metaById.get(planet.id), req, filterBase)
      ) {
        seen.add(upper);
        extra.push(planet);
      }
    }
    return extra.length > 0 ? [...list, ...extra] : list;
  };

  const hasCogc = reqHasCogc(req);
  const progList = hasCogc ? cogcCandidatePlanetsForReq(pool, req, ctx.lookup) : undefined;
  if (hasCogc && progList && progList.length > 0) {
    const narrow = hard.length > 0 && hard[0].length < progList.length ? hard[0] : progList;
    const exactFilter: PlanetEligibilityFilter = { ...filterBase, requireCogcMatch: true };
    const exact = narrow.filter(
      planet =>
        pool.metaById.has(planet.id) &&
        isPlanetEligible(planet, pool.metaById.get(planet.id), req, exactFilter),
    );
    if (exact.length > 0) {
      return addSpecial(exact);
    }
  }
  if (strictCogc && hasCogc) {
    return [];
  }
  const fallback = hard.length > 0 ? hard[0] : pool.allBuildable;
  return addSpecial(
    upperUsed ? fallback.filter(p => !upperUsed.has(p.id.toUpperCase())) : fallback,
  );
}

export interface PreScoredShortlistEntry {
  planet: SearchPlanet;
  baseScore: number;
  cxJumpsMap: Jumps | undefined;
  cogcMatched: boolean;
  cogcActive: boolean;
  isExistingSite: boolean;
  owned: boolean;
}

export interface PreScoredShortlist {
  entries: PreScoredShortlistEntry[];
  preferMatched: boolean;
}

/**
 * Precomputes all CX-independent eligibility and score components once for a planet subset
 * so multi-CX UNIVERSE recommendations only subtract `cxJumps * 8.5` per anchor CX.
 */
export function preScorePlanetsForCxShortlist(
  req: PlanetSiteRequirement,
  planets: readonly SearchPlanet[],
  ctx: PlanetEvalContext,
  opts: {
    used?: ReadonlySet<string>;
    preferCogc?: boolean;
    requireCogcMatch?: boolean;
  } = {},
): PreScoredShortlist {
  const { pool, lookup, options } = ctx;
  const { used, preferCogc = true, requireCogcMatch = false } = opts;
  const retrofitMode = pool
    ? pool.retrofitMode
    : resolvePoolExistingConfig(options).strictExistingOnly;
  const existingSiteIds = pool ? pool.retrofitIds : resolvePoolExistingConfig(options).existingIds;
  const ownedIds = pool
    ? pool.ownedIds
    : new Set((options.ownedPlanetIds ?? []).map(id => id.toUpperCase()));
  const upperUsed = normalizeUsedSet(used);
  const extLen = req.extracts.length;
  const hasGasReq =
    req.hasGasExtraction === true ||
    (req.extractTypes !== undefined && req.extracts.some(r => req.extractTypes![r] === 'GASEOUS'));
  const enforceCogc = requireCogcMatch && !retrofitMode && reqHasCogc(req);
  const checkPopr = lookup.popr.size > 0;
  const checkEnvs = lookup.planetEnvs.size > 0;
  const checkLive = lookup.liveCogcByPlanet.size > 0;
  const checkDetails = lookup.details.size > 0;
  const corpHqId = ctx.corporateHqPlanetId;

  const evaluated: PreScoredShortlistEntry[] = [];
  let anyCogcMatched = false;

  for (let i = 0; i < planets.length; i++) {
    const planet = planets[i];
    const pid = planet.id;
    const meta = pool?.metaById.get(pid);
    const upperId = meta ? meta.upperId : pid.toUpperCase();
    if (upperUsed !== undefined && upperUsed.has(upperId)) {
      continue;
    }
    const existingSite = existingSiteIds.size > 0 && existingSiteIds.has(upperId);
    const owned = ownedIds.size > 0 && ownedIds.has(upperId);
    const plots = meta ? meta.plots : freePlots(planet);

    if (!existingSite) {
      if (plots < 1 && !owned) {
        continue;
      }
      if (options.allowGasPlanets === false && !planet.surface) {
        continue;
      }
      if (
        options.normalEnvOnly === true &&
        !(meta ? meta.isNormalEnv : isNormalPlanetEnv(planet))
      ) {
        continue;
      }
      if (options.requireUnemployedWorkforce === true) {
        const wfCheck = checkPopr ? lookup.popr.get(upperId) : undefined;
        if (!wfCheck || (req.wf !== undefined && !hasWorkforceAvailable(req.wf, wfCheck))) {
          continue;
        }
      }
    }

    const env = checkEnvs ? lookup.planetEnvs.get(upperId) : undefined;
    if (req.hasFarming && !isFertilePlanet(planet, env)) {
      continue;
    }
    let avgF = 0;
    let missingRes = false;
    for (let rIdx = 0; rIdx < extLen; rIdx++) {
      const r = req.extracts[rIdx];
      const f = fastResourceFactor(planet, meta, r, lookup, req.extractTypes?.[r]);
      if (f === undefined || f <= 0) {
        missingRes = true;
        break;
      }
      avgF += f;
    }
    if (missingRes) {
      continue;
    }
    if (extLen > 0) {
      avgF /= extLen;
    }

    const liveCogc = checkLive ? lookup.liveCogcByPlanet.get(upperId) : undefined;
    const activeCogc = fastActiveCogcIndustries(planet, meta, env, liveCogc, lookup.now);
    const cogcMatched = matchesActiveCogcReq(activeCogc, req);
    if (enforceCogc && !existingSite && !cogcMatched) {
      continue;
    }
    if (cogcMatched) {
      anyCogcMatched = true;
    }

    const cogcActive = cogcMatched && activeCogc.length > 0;
    const hasGas =
      hasGasReq ||
      (req.inferGas === true &&
        extLen > 0 &&
        req.extracts.some(r =>
          planet.resources.some(pr => pr.ticker === r && pr.type === 'GASEOUS'),
        ));
    const det = checkDetails ? lookup.details.get(upperId) : undefined;
    const wf = checkPopr ? lookup.popr.get(upperId) : undefined;
    const baseScore =
      100 +
      (cogcMatched ? (cogcActive ? 60 : 45) : -80) +
      (extLen > 0 ? avgF * 60 : 0) +
      (req.hasFarming && isFertilePlanet(planet, env)
        ? (env?.fertility ?? planet.fertility) * 50
        : 0) -
      (meta ? (hasGas ? meta.envPenaltyGas : meta.envPenaltyRocky) : envPenalty(planet, hasGas)) +
      ((det?.facilities.hasLocalMarket ?? planet.hasLocalMarket) ? 6 : 0) +
      ((det?.facilities.hasWarehouse ?? planet.hasWarehouse) ? 4 : 0) +
      (corpHqId && isCorporateHqPlanet(pid, corpHqId) ? 15 : 0) +
      Math.min(10, plots * 0.5) -
      (plots < 1 && !existingSite ? 30 : 0) +
      (wf && req.wf ? (hasWorkforceAvailable(req.wf, wf) ? 8 : -10) : 0);

    evaluated.push({
      planet,
      baseScore,
      cxJumpsMap: meta ? meta.cxJumps : jumpsFor(pid),
      cogcMatched,
      cogcActive,
      isExistingSite: existingSite,
      owned,
    });
  }

  const hasCogcMatch = !retrofitMode && preferCogc && reqHasCogc(req) && anyCogcMatched;
  const entries = hasCogcMatch
    ? evaluated.filter(e => e.cogcMatched || e.isExistingSite)
    : evaluated;
  return { entries, preferMatched: !retrofitMode && preferCogc && hasCogcMatch };
}

export function rankPreScoredShortlistForCx(
  pre: PreScoredShortlist,
  anchorCx: ExchangeCode,
  limit: number,
): ScoredPlanet[] {
  const { entries, preferMatched } = pre;
  if (entries.length === 0) {
    return [];
  }
  const cap = Math.max(1, limit);
  const scored: ScoredPlanet[] = new Array(entries.length);
  let hasMustKeep = false;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const cxJumps = e.cxJumpsMap ? e.cxJumpsMap[anchorCx] : undefined;
    if (e.owned || e.isExistingSite) {
      hasMustKeep = true;
    }
    scored[i] = {
      planet: e.planet,
      score: e.baseScore - (cxJumps !== undefined ? cxJumps * 8.5 : 80),
      scoreBonus: 0,
      cxJumps,
      chainAvgJumps: undefined,
      terminalJumps: undefined,
      cogcMatched: e.cogcMatched,
      cogcActive: e.cogcActive,
      isExistingSite: e.isExistingSite,
    };
  }
  if (!hasMustKeep && !preferMatched && scored.length > cap) {
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, cap);
  }
  const ranked = [...scored].sort((a, b) => b.score - a.score);
  const topK = ranked.slice(0, cap);
  if (!hasMustKeep) {
    if (!preferMatched) {
      return topK;
    }
    return topK.sort((a, b) => {
      if (a.cogcMatched !== b.cogcMatched) {
        return a.cogcMatched ? -1 : 1;
      }
      return b.score - a.score;
    });
  }
  const combined = new Map<string, ScoredPlanet>();
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].owned || entries[i].isExistingSite) {
      combined.set(scored[i].planet.id, scored[i]);
    }
  }
  for (const item of topK) {
    combined.set(item.planet.id, item);
  }
  return [...combined.values()].sort((a, b) => {
    if (preferMatched && a.cogcMatched !== b.cogcMatched) {
      return a.cogcMatched ? -1 : 1;
    }
    return b.score - a.score;
  });
}

export function scoreTopPlanets(
  req: PlanetSiteRequirement,
  planets: readonly SearchPlanet[],
  ctx: PlanetEvalContext,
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
): ScoredPlanet[] {
  const { pool, lookup, options } = ctx;
  const {
    limit = 1,
    used,
    neighbors = [],
    terminalDistanceMap,
    preferCogc = true,
    requireCogcMatch = false,
    scoreBonuses,
  } = opts;
  const retrofitMode = pool
    ? pool.retrofitMode
    : resolvePoolExistingConfig(options).strictExistingOnly;
  const existingSiteIds = pool ? pool.retrofitIds : resolvePoolExistingConfig(options).existingIds;
  const ownedIds = pool
    ? pool.ownedIds
    : new Set((options.ownedPlanetIds ?? []).map(id => id.toUpperCase()));
  const upperUsed = normalizeUsedSet(used);
  const hasMax = options.maxCxJumps !== undefined && Number.isFinite(options.maxCxJumps);
  const extLen = req.extracts.length;
  const hasGasReq =
    req.hasGasExtraction === true ||
    (req.extractTypes !== undefined && req.extracts.some(r => req.extractTypes![r] === 'GASEOUS'));
  const cap = Math.max(1, limit);
  const evaluated: { item: ScoredPlanet; owned: boolean }[] = [];
  const enforceCogc = requireCogcMatch && !retrofitMode && reqHasCogc(req);

  const filter: PlanetEligibilityFilter = {
    lookup,
    cxs,
    maxCxJumps: hasMax ? options.maxCxJumps : undefined,
    normalEnvOnly: options.normalEnvOnly,
    allowGasPlanets: options.allowGasPlanets,
    requireUnemployedWorkforce: options.requireUnemployedWorkforce,
    requireCogcMatch: false,
    ownedIds,
    existingSiteIds,
    usedIds: upperUsed,
    now: lookup.now,
  };

  for (const planet of planets) {
    const pid = planet.id;
    const meta = pool?.metaById.get(pid);
    const upperId = meta ? meta.upperId : pid.toUpperCase();
    if (!isPlanetEligible(planet, meta, req, filter)) {
      continue;
    }

    const plots = meta ? meta.plots : freePlots(planet);
    const owned = ownedIds.has(upperId);
    const existingSite = existingSiteIds.has(upperId);
    const env = lookup.planetEnvs.get(upperId);
    const liveCogc = lookup.liveCogcByPlanet.get(upperId);
    const activeCogc = fastActiveCogcIndustries(planet, meta, env, liveCogc, lookup.now);
    const cogcMatched = matchesActiveCogcReq(activeCogc, req);
    if (enforceCogc && !existingSite && !cogcMatched) {
      continue;
    }
    const wf = lookup.popr.get(upperId);
    const cxJumps = minCxJump(meta ? meta.cxJumps : jumpsFor(pid), cxs);

    let avgF = 0;
    for (const r of req.extracts) {
      avgF += fastResourceFactor(planet, meta, r, lookup, req.extractTypes?.[r]) ?? 0;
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
    const det = lookup.details.get(upperId);
    const scoreBonus = scoreBonuses?.[pid] ?? scoreBonuses?.[upperId] ?? 0;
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
      (wf && req.wf ? (hasWorkforceAvailable(req.wf, wf) ? 8 : -10) : 0);

    evaluated.push({
      item: {
        planet,
        score,
        scoreBonus,
        cxJumps,
        chainAvgJumps,
        terminalJumps,
        cogcMatched,
        cogcActive,
        isExistingSite: existingSite,
      },
      owned,
    });
  }

  const hasCogcMatch =
    !retrofitMode &&
    preferCogc &&
    reqHasCogc(req) &&
    evaluated.some(({ item }) => item.cogcMatched);
  const candidates = hasCogcMatch
    ? evaluated.filter(({ item }) => item.cogcMatched || item.isExistingSite)
    : evaluated;
  const ranked = candidates.map(({ item }) => item).sort((a, b) => b.score - a.score);
  const topK = ranked.slice(0, cap);
  const mustKeep = candidates
    .filter(({ owned, item }) => owned || item.isExistingSite)
    .map(({ item }) => item);
  const combined = new Map<string, ScoredPlanet>();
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

export function toPlanetCandidate(
  item: ScoredPlanet,
  req: PlanetSiteRequirement,
  ctx: PlanetEvalContext,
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
  const upperId = planet.id.toUpperCase();
  const meta = ctx.pool?.metaById.get(planet.id);
  const detail = ctx.lookup.details.get(upperId);
  const env = ctx.lookup.planetEnvs.get(upperId);
  const liveCogc = ctx.lookup.liveCogcByPlanet.get(upperId);
  const rawActiveCogc = getPlanetActiveCogcIndustries(planet, env, liveCogc, ctx.lookup.now);
  const matchedActiveCogc =
    !isExistingSite && !isManualSelection && cogcMatched && reqHasCogc(req)
      ? rawActiveCogc.filter(c =>
          req.cogcBonusCodes !== undefined ? req.cogcBonusCodes.has(c) : c === req.cogcIndustry,
        )
      : rawActiveCogc;
  const activeCogc = matchedActiveCogc.length > 0 ? matchedActiveCogc : rawActiveCogc;
  const resourceFactors: Record<string, number> = {};
  const missingResources: string[] = [];
  for (const ticker of req.extracts) {
    const factor = estimateResourceFactor(planet, ticker, detail, env, req.extractTypes?.[ticker]);
    if (factor !== undefined) {
      resourceFactors[ticker] = factor;
    } else {
      missingResources.push(ticker);
    }
  }
  const wf = ctx.lookup.popr.get(upperId);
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
      wf && req.wf && !hasWorkforceAvailable(req.wf, wf) ? '失业人口不足' : '',
    ].filter(Boolean),
    score,
  };
}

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
  now?: number;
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
  const now = params.now ?? Date.now();
  const req = buildBaseSiteReq(base, retrofitMode);
  const anchorCx: ExchangeCode = anchorExchange === 'UNIVERSE' ? 'IC1' : anchorExchange;
  const cxs = cxListFor(anchorExchange);
  const cxJumps = minCxJump(jumpsFor(planet.id), cxs);
  const activeCogc = getPlanetActiveCogcIndustries(planet, planetEnv, liveCogcPrograms, now);
  const cogcMatched = isReqCogcMatched(planet, req, planetEnv, liveCogcPrograms, now);
  const lookup = createNormalizedPlanetLookup({
    details: detail ? { [planet.id]: detail } : undefined,
    planetEnvs: planetEnv ? { [planet.id]: planetEnv } : undefined,
    liveCogcByPlanet:
      liveCogcPrograms !== undefined ? { [planet.id]: liveCogcPrograms } : undefined,
    popr: popr ? { [planet.id]: popr } : undefined,
    now,
  });
  const ctx: PlanetEvalContext = {
    lookup,
    options: {
      anchorExchange,
      normalEnvOnly: false,
      allowGasPlanets: true,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    },
    corporateHqPlanetId,
  };
  return toPlanetCandidate(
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
  now?: number;
}): ChainPlanetCandidate | undefined {
  const { planets, details, popr, options, manualPlanetId } = params;
  if (planets.length === 0) {
    return undefined;
  }
  const lookup = createNormalizedPlanetLookup({ details, popr, now: params.now });
  const req: PlanetSiteRequirement = {
    extracts: [],
    hasFarming: true,
    cogcIndustry: 'AGRICULTURE',
    wf: ZERO_WF,
  };
  const found = manualPlanetId ? planets.find(p => p.id === manualPlanetId) : undefined;
  if (found && isFertilePlanet(found)) {
    const cx: ExchangeCode = options.anchorExchange === 'UNIVERSE' ? 'IC1' : options.anchorExchange;
    const ctx: PlanetEvalContext = { lookup, options: { ...options, ...RELAXED } };
    const top = scoreTopPlanets(req, [found], ctx, [cx]);
    return top.length > 0 ? toPlanetCandidate(top[0], req, ctx, cx) : undefined;
  }
  const ownedIds = new Set((options.ownedPlanetIds ?? []).map(id => id.toUpperCase()));
  const fertile = planets.filter(
    p => (freePlots(p) >= 1 || ownedIds.has(p.id.toUpperCase())) && isFertilePlanet(p),
  );
  const ctx: PlanetEvalContext = { lookup, options };
  let best: { item: ScoredPlanet; cx: ExchangeCode } | undefined;
  for (const cx of cxListFor(options.anchorExchange)) {
    const top = scoreTopPlanets(req, fertile, ctx, [cx]);
    if (top.length > 0 && (!best || top[0].score > best.item.score)) {
      best = { item: top[0], cx };
    }
  }
  return best ? toPlanetCandidate(best.item, req, ctx, best.cx) : undefined;
}

export interface EvaluateBasePrecomputed {
  targets?: ReadonlySet<string>;
  bonusCodes?: ReadonlySet<string>;
  envDeltaCache?: Map<number, { totalEnvDelta: number; dailyRepairsDelta: number }>;
  /** Memoized evaluation templates for non-extraction bases without planet production fees. */
  evalTemplateCache?: Map<string, ChainBaseRealEvaluation>;
}

/**
 * Evaluates a planned base on a real candidate planet with real environmental construction/repair
 * deltas, unified multi-CoGC matching (consistent with `recommendChainPlanetsUnified`), Corp HQ,
 * real fertility/extraction factors, local production fees, market absorption caps, and storage.
 */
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
  now?: number;
  precomputed?: EvaluateBasePrecomputed;
  planetMeta?: CachedPlanetMeta;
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
    precomputed,
    planetMeta,
  } = params;
  const now = params.now ?? Date.now();
  const effectiveAddedPermits =
    addedPermits !== undefined && Number.isFinite(addedPermits)
      ? Math.max(0, Math.floor(addedPermits))
      : resolveConfigAddedPermits(config);
  const activeCogcRo = fastActiveCogcIndustries(
    planet,
    planetMeta,
    planetEnv,
    liveCogcPrograms,
    now,
  );
  const activeCogc = activeCogcRo.length > 0 ? [...activeCogcRo] : [];
  const realFertility =
    includeRealFertility && base.hasFarming
      ? calcFertilityFactor('FRM', planetEnv?.fertility ?? planet.fertility)
      : 1;
  const corporateHqActive = resolveSiteCorporateHq(config, { planetId: planet.id });
  const hasProdFees =
    planetEnv?.productionFees !== undefined && planetEnv.productionFees.length > 0;
  const env: PlanetEnv = planetEnv ?? planetToSyntheticEnv(planet);
  const envMask = planetEnvBitmask(env);

  // Fast template memoization: for bases with 0 or 1 extracted resource and no planet
  // production fees, every financial/storage/output field of `evaluateBaseOnPlanet` depends
  // solely on `(envMask, activeCogc, corporateHqActive, realFertility, singleExtFactor)`.
  let templateKey: string | undefined;
  let preSingleExt:
    | {
        ticker: string;
        rt: ExtractableResourceType | undefined;
        factor: number | undefined;
        hasExact: boolean;
      }
    | undefined;
  if (
    precomputed?.evalTemplateCache !== undefined &&
    base.extractsResources.length <= 1 &&
    !hasProdFees
  ) {
    let extKeyPart = '';
    let canUseTemplate = true;
    if (base.extractsResources.length === 1) {
      const ticker = base.extractsResources[0];
      const rt = base.extractResourceTypes?.[ticker];
      if (rt === undefined) {
        canUseTemplate = false;
      } else {
        let factor: number | undefined;
        let hasExact = false;
        if (planetEnv) {
          for (let ri = 0; ri < planetEnv.resources.length; ri++) {
            const r = planetEnv.resources[ri];
            if (r.ticker === ticker && r.type === rt) {
              if (Number.isFinite(r.factor) && r.factor > 0) {
                factor = r.factor;
                hasExact = true;
              }
              break;
            }
          }
        } else if (!detail && planetMeta) {
          factor = planetMeta.resourceFactorByTyped.get(`${ticker}:${rt}`);
        } else {
          const exact = detail?.factors[ticker];
          let idxHit: SearchPlanet['resources'][number] | undefined;
          for (let ri = 0; ri < planet.resources.length; ri++) {
            const r = planet.resources[ri];
            if (r.ticker === ticker && r.type === rt && (r.maxDaily > 0 || r.daily > 0)) {
              idxHit = r;
              break;
            }
          }
          if (idxHit) {
            if (exact !== undefined) {
              hasExact = true;
              factor = Number.isFinite(exact) && exact > 0 ? exact : undefined;
            } else {
              factor = indexFactor(idxHit.type, idxHit.daily, idxHit.maxDaily);
            }
          }
        }
        preSingleExt = { ticker, rt, factor, hasExact };
        extKeyPart = factor !== undefined ? `|${factor}` : '|_';
      }
    }
    if (canUseTemplate) {
      const cogcPart =
        activeCogc.length === 0
          ? ''
          : activeCogc.length === 1
            ? activeCogc[0]
            : activeCogc.join(',');
      templateKey = `${envMask}|${corporateHqActive ? 1 : 0}|${realFertility}|${cogcPart}${extKeyPart}`;
      const cachedEval = precomputed.evalTemplateCache.get(templateKey);
      if (cachedEval) {
        return {
          ...cachedEval,
          planetId: planet.id,
          activeCogc,
          usedRealFactors: preSingleExt ? preSingleExt.hasExact : cachedEval.usedRealFactors,
        };
      }
    }
  }

  let totalEnvDelta = 0;
  let dailyRepairsDelta = 0;
  if (envMask !== 0) {
    const cachedDelta = precomputed?.envDeltaCache?.get(envMask);
    if (cachedDelta) {
      totalEnvDelta = cachedDelta.totalEnvDelta;
      dailyRepairsDelta = cachedDelta.dailyRepairsDelta;
    } else {
      const delta = calcBaseEnvCostDelta(base, env, buildingByTicker, economics);
      totalEnvDelta = delta.totalEnvDelta;
      dailyRepairsDelta = delta.dailyRepairsDelta;
      precomputed?.envDeltaCache?.set(envMask, { totalEnvDelta, dailyRepairsDelta });
    }
  }
  const realBuildCost = base.buildCost + totalEnvDelta;
  const realDailyRepairs = base.dailyRepairs + dailyRepairsDelta;
  const cogcMatched = doesPlanetMatchBaseCogc(base, activeCogc, precomputed?.bonusCodes);
  const plannedCorpHq = base.hasCorporateHq === true;
  const corpHqScale = corporateHqActive === plannedCorpHq ? 1 : corporateHqActive ? 1.1 : 1 / 1.1;

  const resourceFactors: Record<string, number> = {};
  let usedRealFactors = base.extractsResources.length > 0;
  const feeLines: ProductionFeeLine[] | undefined = hasProdFees ? [] : undefined;
  const realNet = new Map<string, number>();
  const outs = new Map<string, number>();
  const ins = new Map<string, number>();
  const internalDemand = new Map<string, number>();
  const lineOutputs: Record<string, number> = {};
  for (const ticker in base.workforceConsumption) {
    const amt = base.workforceConsumption[ticker];
    if (amt > 0) {
      addNum(realNet, ticker, -amt);
    }
  }

  for (let gi = 0; gi < base.production.length; gi++) {
    const group = base.production[gi];
    const isFarm = group.building.Ticker === 'FRM' || group.building.Ticker === 'ORC';
    const assumed = calcBuildingCogcFactor(group.building, base.cogcIndustry);
    let actual = 1;
    for (let ci = 0; ci < activeCogc.length; ci++) {
      const f = calcBuildingCogcFactor(group.building, activeCogc[ci]);
      if (f > actual) {
        actual = f;
      }
    }
    const cogcScale = actual / assumed;
    const nonFertEff =
      isFarm && group.fertilityFactor <= 0 && realFertility > 0
        ? calcChainEfficiencyBreakdown(
            group.building.Expertise ?? 'GENERAL',
            '',
            base.experts,
            group.building,
            undefined,
            config.companyHq,
            corporateHqActive,
            config.buildingCondition ?? 1,
            effectiveAddedPermits,
          ).total * actual
        : 0;
    const fallbackShare = group.lines.length > 0 ? 1 / group.lines.length : 0;

    for (let li = 0; li < group.lines.length; li++) {
      const line = group.lines[li];
      if (line.requiredDailyOutput > 1e-8) {
        addNum(internalDemand, line.option.outputTicker, line.requiredDailyOutput);
      }
      if (line.option.isExtraction && line.option.extractionResourceType !== undefined) {
        const { outputTicker: ticker, extractionResourceType: rt } = line.option;
        let factor: number | undefined;
        let hasExact = false;
        if (planetEnv) {
          for (let ri = 0; ri < planetEnv.resources.length; ri++) {
            const r = planetEnv.resources[ri];
            if (r.ticker === ticker && r.type === rt) {
              if (Number.isFinite(r.factor) && r.factor > 0) {
                factor = r.factor;
                hasExact = true;
              }
              break;
            }
          }
        } else if (!detail && planetMeta) {
          factor = planetMeta.resourceFactorByTyped.get(`${ticker}:${rt}`);
        } else {
          const exact = detail?.factors[ticker];
          let idxHit: SearchPlanet['resources'][number] | undefined;
          for (let ri = 0; ri < planet.resources.length; ri++) {
            const r = planet.resources[ri];
            if (r.ticker === ticker && r.type === rt && (r.maxDaily > 0 || r.daily > 0)) {
              idxHit = r;
              break;
            }
          }
          if (idxHit) {
            if (exact !== undefined) {
              hasExact = true;
              factor = Number.isFinite(exact) && exact > 0 ? exact : undefined;
            } else {
              factor = indexFactor(idxHit.type, idxHit.daily, idxHit.maxDaily);
            }
          }
        }
        if (!hasExact) {
          usedRealFactors = false;
        }
        if (factor === undefined) {
          resourceFactors[ticker] = 0;
          lineOutputs[line.option.id] = 0;
          continue;
        }
        resourceFactors[ticker] = factor;
        const realRecipe = buildExtractionRecipe(ticker, rt, factor);
        const batches =
          ((DAY_MS * group.efficiency * cogcScale * corpHqScale) / realRecipe.DurationMs) *
          group.count *
          line.orderShare;
        lineOutputs[line.option.id] = batches * realRecipe.Outputs[0].Amount;
        addRecipeFlows(realRecipe, batches, outs, ins, realNet);
        if (feeLines) {
          feeLines.push({ building: group.building, recipe: realRecipe, batches });
        }
      } else {
        const targetFert = isFarm && includeRealFertility ? realFertility : 1;
        const share = line.orderShare > 1e-8 ? line.orderShare : fallbackShare;
        const batches =
          isFarm &&
          group.fertilityFactor <= 0 &&
          targetFert > 0 &&
          line.option.recipe.DurationMs > 0
            ? ((DAY_MS * nonFertEff * targetFert) / line.option.recipe.DurationMs) *
              group.count *
              share
            : line.dailyBatches *
              (targetFert / (isFarm && group.fertilityFactor > 0 ? group.fertilityFactor : 1)) *
              cogcScale *
              corpHqScale;
        lineOutputs[line.option.id] = batches * line.option.netOutput;
        addRecipeFlows(line.option.recipe, batches, outs, ins, realNet);
        if (feeLines) {
          feeLines.push({ building: group.building, recipe: line.option.recipe, batches });
        }
      }
    }
  }

  subtractIntraDemand(internalDemand, ins);

  const feeMap =
    feeLines && planetEnv?.productionFees
      ? getPlanProductionFees(feeLines, planetEnv.productionFees)
      : undefined;
  const productionFees = feeMap
    ? [...feeMap]
        .filter(([, amount]) => amount > 1e-6)
        .map(([currency, dailyAmount]) => ({ currency, dailyAmount }))
        .sort((a, b) => b.dailyAmount - a.dailyAmount)
    : [];
  const targets = precomputed?.targets ?? getConfigTargetTickers(config);
  const fin = calcFinancials({
    outputs: outs,
    inputs: ins,
    workforceConsumption: base.workforceConsumption,
    externalDemand: internalDemand,
    targets,
    dailyRepairs: realDailyRepairs,
    buildCost: realBuildCost,
    economics,
    maxSurplusMarketShare: config.maxSurplusMarketShare,
    unabsorbableEps: 1e-6,
  });
  const dailyProfit = fin.finDailyProfit;

  const result: ChainBaseRealEvaluation = {
    planetId: planet.id,
    revenue: fin.grossRevenue,
    materialCost: fin.materialCost,
    workforceCost: fin.workforceCost,
    dailyProfit,
    effectiveDailyProfit: fin.effectiveDailyProfit,
    unabsorbableSurplusValue: fin.unabsorbableSurplusValue,
    margin: fin.grossRevenue !== 0 ? dailyProfit / fin.grossRevenue : 0,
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
    paybackDays: fin.finPaybackDays,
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
  if (templateKey !== undefined) {
    precomputed?.evalTemplateCache?.set(templateKey, result);
  }
  return result;
}
