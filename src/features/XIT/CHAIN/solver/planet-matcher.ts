import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import { envMaterials, type PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import { calcRequiredPermits } from '@src/features/XIT/PLAN/plan-production';
import {
  freePlots,
  type PlanetDetail,
  type SearchPlanet,
  type Workforce,
} from '@src/features/XIT/PSEARCH/psearch-index';
import {
  getSystemDistanceMap,
  jumpsFor,
  systemOfPlanet,
  type ExchangeCode,
} from '@src/features/XIT/PSEARCH/psearch-jumps';
import { isCompetingBaseKey, isProbeBaseKey } from '../domain/base-key';
import { STANDARD_ROCKY_ENV } from '../domain/economics';
import { calcBuildingCogcFactor, collectBaseCogcBonusCodes } from '../domain/efficiency';
import { getConfigTargetTickers, targetBuildingsOfBase } from '../domain/evaluator';
import {
  CORE_MODULE_AREA_FALLBACK,
  MAX_BASE_AREA,
  type ChainBaseRealEvaluation,
  type ChainBaseSiteSpec,
  type ChainConfig,
  type ChainDiagnostic,
  type ChainEconomics,
  type ChainExistingSite,
  type ChainPlanetCandidate,
  type ChainPlanetConstraints,
  type ChainPlannedBase,
  type PlanetRecommendationOptions,
  type TargetBuildingCount,
} from '../domain/types';
import { scoreSiteCandidate, type SiteScoreBreakdown, type SiteScoreWeights } from './objective';
import {
  buildBaseSiteReq,
  buildIndexedPlanetPool,
  buildSiteSpec,
  cogcCandidatePlanets,
  createNormalizedPlanetLookup,
  cxListFor,
  doesPlanetMatchBaseCogc,
  evaluateBaseOnPlanet,
  fastResourceFactor,
  getPlanetActiveCogcIndustries,
  isCogcMatched,
  isFertilePlanet,
  isPlanetEligible,
  lookupLiveCogc,
  lookupPlanetDetail,
  lookupPlanetEnv,
  lookupPlanetPopr,
  minCxJump,
  planetEnvBitmask,
  planetToSyntheticEnv,
  poolMatchesOptions,
  reqHasCogc,
  selectTopKPlanetsForCx,
  toPlanetCandidate,
  type EvaluateBasePrecomputed,
  type IndexedPlanetPool,
  type NormalizedPlanetLookup,
  type PlanetEvalContext,
  type PlanetPoolOptions,
  type PlanetSiteRequirement,
  type ScoredPlanet,
} from './planet-pool';

const EPS = 1e-6;
const ENV_MATS_CACHE = new Map<number, Readonly<Record<string, number>>>();

function cachedEnvMaterials(areaCost: number, env: PlanetEnv): Readonly<Record<string, number>> {
  if (Number.isInteger(areaCost) && areaCost >= 0 && areaCost < 4096) {
    const key = (planetEnvBitmask(env) << 12) | areaCost;
    const hit = ENV_MATS_CACHE.get(key);
    if (hit) {
      return hit;
    }
    const mats = envMaterials(areaCost, env);
    ENV_MATS_CACHE.set(key, mats);
    return mats;
  }
  return envMaterials(areaCost, env);
}

interface PrecomputedExistingSite {
  byTicker: ReadonlyMap<string, ChainExistingSite['buildings'][number]>;
  sortedNonCoreByTicker: ReadonlyMap<
    string,
    readonly ChainExistingSite['buildings'][number]['platforms'][number][]
  >;
}

function precomputeExistingSite(site: ChainExistingSite): PrecomputedExistingSite {
  const byTicker = new Map<string, ChainExistingSite['buildings'][number]>();
  const sortedNonCoreByTicker = new Map<
    string,
    readonly ChainExistingSite['buildings'][number]['platforms'][number][]
  >();
  for (let i = 0; i < site.buildings.length; i++) {
    const b = site.buildings[i];
    byTicker.set(b.ticker, b);
    if (b.ticker !== 'CM' && b.moduleType !== 'CORE' && b.platforms.length > 0) {
      const nonCore = b.platforms.filter(p => p.moduleType !== 'CORE');
      if (nonCore.length > 1) {
        nonCore.sort((a, b2) =>
          Math.abs(a.condition - b2.condition) > 1e-9
            ? a.condition - b2.condition
            : a.id.localeCompare(b2.id),
        );
      }
      sortedNonCoreByTicker.set(b.ticker, nonCore);
    }
  }
  return { byTicker, sortedNonCoreByTicker };
}

export interface UnifiedPlanetCandidate extends ChainPlanetCandidate {
  /** Market-adjusted daily profit (net of local production fees) on this site. */
  estimatedDailyProfit?: number;
  /** Net CapEx required on this site (retrofit net purchase cost for existing sites; full build cost for new planets). */
  estimatedNetCapex?: number;
  /** CapEx saved compared to reference full new-build cost (>= 0). */
  capexSavings?: number;
  /** Unified economic competition score from `scoreSiteCandidate`. */
  economicScore?: number;
  /** Effective area limit evaluated for this site (`site.area` or `500m²`). */
  areaLimit?: number;
  /** True when `base.area` exceeds this existing site's `areaLimit`. */
  exceedsExistingArea?: boolean;
}

export interface CreatePlanetConstraintsParams {
  planets: readonly SearchPlanet[];
  pool?: IndexedPlanetPool;
  details?: Readonly<Record<string, PlanetDetail>>;
  planetEnvs?: Readonly<Record<string, PlanetEnvironment>>;
  liveCogcByPlanet?: Readonly<Record<string, readonly string[]>>;
  popr?: Readonly<Record<string, Workforce>>;
  manualSelections?: Readonly<Record<string, string>>;
  existingSites?: readonly ChainExistingSite[];
  retrofitSites?: readonly ChainExistingSite[];
  allowNewBases?: boolean;
  options: PlanetRecommendationOptions;
  pinnedSites?: ReadonlyMap<string, ChainBaseSiteSpec>;
  corporateHqPlanetId?: string;
  now?: number;
}

export interface RecommendChainPlanetsUnifiedParams {
  bases: readonly ChainPlannedBase[];
  planets: readonly SearchPlanet[];
  pool?: IndexedPlanetPool;
  details?: Readonly<Record<string, PlanetDetail>>;
  planetEnvs?: Readonly<Record<string, PlanetEnvironment>>;
  liveCogcByPlanet?: Readonly<Record<string, readonly string[]>>;
  popr?: Readonly<Record<string, Workforce>>;
  options: PlanetRecommendationOptions;
  /** Selected existing sites participating in planning (empty = Pure New). */
  existingSites?: readonly ChainExistingSite[];
  /** Legacy alias for `existingSites`. */
  retrofitSites?: readonly ChainExistingSite[];
  /** Allow automatic new planets in addition to existing sites (default true; false = Pure Retrofit). */
  allowNewBases?: boolean;
  /** Allow existing sites to expand up to 500m² (default false = pack within `site.area`). */
  allowExpandExisting?: boolean;
  /** Economic and building context for exact unified profit + CapEx competition. */
  economics?: ChainEconomics;
  buildingByTicker?: ReadonlyMap<string, FioBuilding>;
  config?: ChainConfig;
  addedPermits?: number;
  marketCurrency?: string;
  allowAnyFeeCurrency?: boolean;
  manualSelections?: Readonly<Record<string, string>>;
  /**
   * Soft preference hints (e.g. Pass-1 auto-matched planets during Pass-2 sync).
   * Included in candidate shortlists with a tiny tie-break bonus, but NEVER marked
   * `isManualSelection: true` and NEVER exempt from MCMF re-matching or hybrid eviction.
   */
  preferredSelections?: Readonly<Record<string, string>>;
  corporateHqPlanetId?: string;
  topN?: number;
  siteScoreWeights?: Partial<SiteScoreWeights>;
  now?: number;
}

export interface UnifiedPlanetRecommendationResult {
  anchorCx: ExchangeCode;
  candidatesByBase: Map<string, UnifiedPlanetCandidate[]>;
  selectedByBase: Map<string, UnifiedPlanetCandidate | undefined>;
  /** Precomputed real-planet evaluations for each assigned base's selected planet (empty in heuristic-only mode). */
  landedEvalByBase: Map<string, ChainBaseRealEvaluation>;
  avgCxJumps: number | undefined;
  warnings: string[];
  diagnostics: ChainDiagnostic[];
  unmatchedBaseKeys: string[];
  unusedSiteIds: string[];
}

interface SiteEconomicSnapshot {
  planet: SearchPlanet;
  existingSite?: ChainExistingSite;
  isExistingSite: boolean;
  areaLimit: number;
  areaScale: number;
  exceedsExistingArea: boolean;
  estimatedDailyProfit: number;
  dailyProductionFee: number;
  estimatedNetCapex: number;
  referenceNewBuildCost: number;
  cogcMatched: boolean;
  cogcActive: boolean;
  activeCogc: string[];
  hasLocalMarket: boolean;
  hasWarehouse: boolean;
  freePlots: number;
  realEval?: ChainBaseRealEvaluation;
}

const pushMap = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) {
    list.push(value);
  } else {
    map.set(key, [value]);
  }
};

function mergePoolOptions(params: {
  options: PlanetRecommendationOptions;
  existingSites?: readonly ChainExistingSite[];
  retrofitSites?: readonly ChainExistingSite[];
  allowNewBases?: boolean;
}): {
  poolOptions: PlanetPoolOptions;
  existingSitesById: Map<string, ChainExistingSite>;
  selectedExistingIds: string[];
  strictExistingOnly: boolean;
} {
  const sites = params.existingSites ?? params.retrofitSites ?? [];
  const existingSitesById = new Map<string, ChainExistingSite>();
  const idSet = new Set<string>();
  for (const site of sites) {
    const upper = site.planetId.toUpperCase();
    existingSitesById.set(upper, site);
    idSet.add(upper);
  }
  for (const id of params.options.retrofitPlanetIds ?? []) {
    if (id) {
      idSet.add(id.toUpperCase());
    }
  }
  const selectedExistingIds = [...idSet];
  const strictExistingOnly =
    params.allowNewBases === false ||
    (params.allowNewBases === undefined && params.options.retrofitPlanetIds !== undefined);
  const poolOptions: PlanetPoolOptions = {
    ...params.options,
    existingSiteIds: selectedExistingIds,
    allowNewBases: !strictExistingOnly,
  };
  return { poolOptions, existingSitesById, selectedExistingIds, strictExistingOnly };
}

interface SparseBipartiteEdge {
  rightIdx: number;
  weight: number;
}

function solveBipartiteMaxWeightMatchingSparse(
  leftCount: number,
  rightCount: number,
  edgesByLeft: readonly (readonly SparseBipartiteEdge[])[],
): Map<number, number> {
  const result = new Map<number, number>();
  if (leftCount <= 0 || rightCount <= 0) {
    return result;
  }
  const S = leftCount + rightCount;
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

  for (let i = 0; i < leftCount; i++) {
    addEdge(S, i, 1, 0);
  }
  for (let j = 0; j < rightCount; j++) {
    addEdge(leftCount + j, T, 1, 0);
  }
  for (let i = 0; i < leftCount; i++) {
    const edges = edgesByLeft[i];
    for (let k = 0; k < edges.length; k++) {
      const { rightIdx, weight } = edges[k];
      if (Number.isFinite(weight)) {
        const quantized = Math.round(weight * 1e4) / 1e4;
        addEdge(i, leftCount + rightIdx, 1, -quantized);
      }
    }
  }

  const maxFlow = Math.min(leftCount, rightCount);
  const dist = new Float64Array(N);
  const prevNode = new Int32Array(N);
  const prevEdge = new Int32Array(N);
  const inQ = new Uint8Array(N);
  const visits = new Int32Array(N);

  for (let iter = 0; iter < maxFlow; iter++) {
    dist.fill(Infinity);
    prevNode.fill(-1);
    prevEdge.fill(-1);
    inQ.fill(0);
    visits.fill(0);
    dist[S] = 0;
    const queue: number[] = [S];
    inQ[S] = 1;

    for (let head = 0; head < queue.length; head++) {
      const u = queue[head];
      inQ[u] = 0;
      const uEdges = adj[u];
      for (let ei = 0; ei < uEdges.length; ei++) {
        const edge = uEdges[ei];
        if (edge.cap > 0 && dist[u] + edge.cost < dist[edge.to] - 1e-6) {
          dist[edge.to] = dist[u] + edge.cost;
          prevNode[edge.to] = u;
          prevEdge[edge.to] = ei;
          if (inQ[edge.to] === 0 && visits[edge.to] < N) {
            inQ[edge.to] = 1;
            visits[edge.to]++;
            queue.push(edge.to);
          }
        }
      }
    }

    if (prevNode[T] === -1) {
      break;
    }
    for (let v = T; v !== S; v = prevNode[v]) {
      const u = prevNode[v];
      const edge = adj[u][prevEdge[v]];
      edge.cap -= 1;
      adj[v][edge.rev].cap += 1;
    }
  }

  for (let i = 0; i < leftCount; i++) {
    const uEdges = adj[i];
    for (let ei = 0; ei < uEdges.length; ei++) {
      const edge = uEdges[ei];
      if (edge.to >= leftCount && edge.to < leftCount + rightCount && edge.cap === 0) {
        result.set(i, edge.to - leftCount);
        break;
      }
    }
  }
  return result;
}

/**
 * Maximum-cardinality, maximum-total-weight bipartite matching via Successive Shortest Path
 * (SPFA Min-Cost Max-Flow). Maximizes `(matchedCount, sum(edgeWeight))` globally without conflicts.
 */
export function solveBipartiteMaxWeightMatching(
  leftCount: number,
  rightCount: number,
  edgeWeight: (leftIdx: number, rightIdx: number) => number | undefined,
): Map<number, number> {
  if (leftCount <= 0 || rightCount <= 0) {
    return new Map();
  }
  const edgesByLeft: SparseBipartiteEdge[][] = Array.from({ length: leftCount }, () => []);
  for (let i = 0; i < leftCount; i++) {
    for (let j = 0; j < rightCount; j++) {
      const w = edgeWeight(i, j);
      if (w !== undefined && Number.isFinite(w)) {
        edgesByLeft[i].push({ rightIdx: j, weight: w });
      }
    }
  }
  return solveBipartiteMaxWeightMatchingSparse(leftCount, rightCount, edgesByLeft);
}

/**
 * Estimates net positive material purchase CapEx for deploying `base` on a planet:
 * - For existing sites (`existing !== undefined`): matches existing buildings, demolishes
 *   worst-condition excess platforms first, subtracts reclaimable materials from build + env
 *   materials, and sums positive net purchase costs.
 * - For new planets (`existing === undefined`): full build + env material cost (reclaim = 0).
 */
export function estimateSiteNetCapex(params: {
  base: ChainPlannedBase;
  env: PlanetEnv;
  existing?: ChainExistingSite;
  buildingByTicker: ReadonlyMap<string, FioBuilding>;
  economics: Pick<ChainEconomics, 'getBuyPrice'>;
  areaScale?: number;
  precomputedTargets?: readonly TargetBuildingCount[];
  precomputedTargetMap?: ReadonlyMap<string, number>;
  precomputedExisting?: PrecomputedExistingSite;
}): number {
  const {
    base,
    env,
    existing,
    buildingByTicker,
    economics,
    areaScale = 1,
    precomputedTargets,
    precomputedTargetMap,
    precomputedExisting,
  } = params;
  let targetByTicker: ReadonlyMap<string, number>;
  if (areaScale >= 1 - EPS && precomputedTargetMap !== undefined) {
    targetByTicker = precomputedTargetMap;
  } else {
    const rawTargets = precomputedTargets ?? targetBuildingsOfBase(base);
    const built = new Map<string, number>();
    for (let i = 0; i < rawTargets.length; i++) {
      const item = rawTargets[i];
      if (item.ticker === 'CM') {
        built.set('CM', item.count);
      } else if (areaScale >= 1 - EPS) {
        built.set(item.ticker, item.count);
      } else if (areaScale > EPS) {
        built.set(item.ticker, Math.max(1, Math.floor(item.count * areaScale)));
      }
    }
    targetByTicker = built;
  }

  let existingByTicker: ReadonlyMap<string, ChainExistingSite['buildings'][number]>;
  if (precomputedExisting !== undefined) {
    existingByTicker = precomputedExisting.byTicker;
  } else {
    const built = new Map<string, ChainExistingSite['buildings'][number]>();
    const existingBuildings = existing?.buildings;
    if (existingBuildings) {
      for (let i = 0; i < existingBuildings.length; i++) {
        const b = existingBuildings[i];
        built.set(b.ticker, b);
      }
    }
    existingByTicker = built;
  }
  const netBag = new Map<string, number>();
  const addMat = (ticker: string, amount: number) => {
    if (ticker && Math.abs(amount) >= 1e-9) {
      netBag.set(ticker, (netBag.get(ticker) ?? 0) + amount);
    }
  };

  const processTicker = (
    ticker: string,
    targetCount: number,
    existingBuilding: ChainExistingSite['buildings'][number] | undefined,
  ) => {
    const existingPlatforms = existingBuilding?.platforms;
    const existingCount = existingPlatforms ? existingPlatforms.length : 0;
    const isCore = ticker === 'CM' || existingBuilding?.moduleType === 'CORE';
    const keepCount =
      isCore && existingCount > 0 ? existingCount : Math.min(existingCount, targetCount);
    const demolishCount = isCore && existingCount > 0 ? 0 : existingCount - keepCount;
    const buildCount = Math.max(0, targetCount - existingCount);

    if (demolishCount > 0 && existingPlatforms) {
      let candidates = precomputedExisting?.sortedNonCoreByTicker.get(ticker);
      if (!candidates) {
        const filtered = existingPlatforms.filter(p => p.moduleType !== 'CORE');
        filtered.sort((a, b) =>
          Math.abs(a.condition - b.condition) > 1e-9
            ? a.condition - b.condition
            : a.id.localeCompare(b.id),
        );
        candidates = filtered;
      }
      const limit = Math.min(demolishCount, candidates.length);
      for (let i = 0; i < limit; i++) {
        const reclaim = candidates[i].reclaimableMaterials;
        for (const mat in reclaim) {
          addMat(mat, -reclaim[mat]);
        }
      }
    }

    if (buildCount > 0) {
      const building = buildingByTicker.get(ticker);
      if (building) {
        const costs = building.BuildingCosts;
        for (let i = 0; i < costs.length; i++) {
          const cost = costs[i];
          if (cost.CommodityTicker && cost.Amount > 0) {
            addMat(cost.CommodityTicker, cost.Amount * buildCount);
          }
        }
        const eMats = cachedEnvMaterials(building.AreaCost, env);
        for (const mat in eMats) {
          addMat(mat, eMats[mat] * buildCount);
        }
      }
    }
  };

  for (const [ticker, targetCount] of targetByTicker) {
    processTicker(ticker, targetCount, existingByTicker.get(ticker));
  }
  for (const [ticker, existingBuilding] of existingByTicker) {
    if (!targetByTicker.has(ticker)) {
      processTicker(ticker, 0, existingBuilding);
    }
  }

  let total = 0;
  for (const [ticker, amount] of netBag) {
    if (amount > EPS) {
      total += amount * (economics.getBuyPrice(ticker) ?? 0);
    }
  }
  return total;
}

function computeKeepRatio(
  base: ChainPlannedBase,
  existing: ChainExistingSite,
  precomputedTargets?: readonly TargetBuildingCount[],
): number {
  const target = precomputedTargets ?? targetBuildingsOfBase(base);
  const existingCounts = new Map(existing.buildings.map(b => [b.ticker, b.count]));
  let total = 0;
  let kept = 0;
  for (let i = 0; i < target.length; i++) {
    const item = target[i];
    total += item.count;
    kept += Math.min(item.count, existingCounts.get(item.ticker) ?? 0);
  }
  return total > 0 ? kept / total : 0;
}

function computeExistingAreaScaling(
  base: ChainPlannedBase,
  existing: ChainExistingSite | undefined,
  allowExpandExisting: boolean,
  buildingByTicker?: ReadonlyMap<string, FioBuilding>,
): { areaLimit: number; areaScale: number; exceedsExistingArea: boolean } {
  if (!existing) {
    return { areaLimit: MAX_BASE_AREA, areaScale: 1, exceedsExistingArea: false };
  }
  const areaLimit = allowExpandExisting ? Math.max(MAX_BASE_AREA, existing.area) : existing.area;
  const baseArea = base.area !== undefined && Number.isFinite(base.area) ? base.area : 0;
  if (baseArea <= areaLimit + EPS) {
    return { areaLimit, areaScale: 1, exceedsExistingArea: false };
  }
  const cmArea = buildingByTicker?.get('CM')?.AreaCost ?? CORE_MODULE_AREA_FALLBACK;
  const availArea = Math.max(0, areaLimit - cmArea);
  const usedNonCm = Math.max(1, baseArea - cmArea);
  const minProdArea = base.production
    .filter(g => g.count > 0 && g.lines.some(l => l.dailyBatches > EPS))
    .reduce((sum, g) => sum + g.building.AreaCost, 0);
  const areaScale =
    availArea >= minProdArea - EPS ? Math.max(0, Math.min(1, availArea / usedNonCm)) : 0;
  return { areaLimit, areaScale, exceedsExistingArea: true };
}

function evaluateSiteSnapshot(params: {
  base: ChainPlannedBase;
  planet: SearchPlanet;
  existing?: ChainExistingSite;
  isExistingSite: boolean;
  allowExpandExisting: boolean;
  lookup: NormalizedPlanetLookup;
  pool: IndexedPlanetPool;
  economics?: ChainEconomics;
  buildingByTicker?: ReadonlyMap<string, FioBuilding>;
  config?: ChainConfig;
  addedPermits?: number;
  marketCurrency?: string;
  allowAnyFeeCurrency?: boolean;
  includeRealFertility: boolean;
  precomputed?: EvaluateBasePrecomputed;
  precomputedTargets?: readonly TargetBuildingCount[];
  precomputedTargetMap?: ReadonlyMap<string, number>;
  precomputedExisting?: PrecomputedExistingSite;
}): SiteEconomicSnapshot {
  const {
    base,
    planet,
    existing,
    isExistingSite,
    allowExpandExisting,
    lookup,
    pool,
    economics,
    buildingByTicker,
    config,
    addedPermits,
    marketCurrency,
    allowAnyFeeCurrency,
    includeRealFertility,
    precomputed,
    precomputedTargets,
    precomputedTargetMap,
    precomputedExisting,
  } = params;
  const meta = pool.metaById.get(planet.id);
  const upperId = meta ? meta.upperId : planet.id.toUpperCase();
  const detail = lookup.details.size > 0 ? lookup.details.get(upperId) : undefined;
  const planetEnv = lookup.planetEnvs.size > 0 ? lookup.planetEnvs.get(upperId) : undefined;
  const liveCogc =
    lookup.liveCogcByPlanet.size > 0 ? lookup.liveCogcByPlanet.get(upperId) : undefined;
  const plots = meta ? meta.plots : freePlots(planet);
  const hasLocalMarket = detail?.facilities.hasLocalMarket ?? planet.hasLocalMarket;
  const hasWarehouse = detail?.facilities.hasWarehouse ?? planet.hasWarehouse;

  const { areaLimit, areaScale, exceedsExistingArea } = computeExistingAreaScaling(
    base,
    existing,
    allowExpandExisting,
    buildingByTicker,
  );
  const referenceNewBuildCost =
    base.buildCost !== undefined && Number.isFinite(base.buildCost) && base.buildCost > 0
      ? base.buildCost
      : 0;

  if (economics && config && buildingByTicker) {
    const ev = evaluateBaseOnPlanet({
      base,
      planet,
      detail,
      planetEnv,
      liveCogcPrograms: liveCogc,
      marketCurrency,
      allowAnyFeeCurrency,
      buildingByTicker,
      economics,
      config,
      addedPermits,
      includeRealFertility,
      now: lookup.now,
      precomputed,
      planetMeta: meta,
    });
    const activeCogc = ev.activeCogc ?? [];
    const cogcMatched = ev.cogcMatched;
    const cogcActive = cogcMatched && activeCogc.length > 0;
    const env: PlanetEnv = planetEnv ?? planetToSyntheticEnv(planet);
    const scaledProfit =
      areaScale >= 1 - EPS
        ? ev.effectiveDailyProfit
        : areaScale <= EPS
          ? Math.min(0, ev.effectiveDailyProfit)
          : ev.effectiveDailyProfit > 0
            ? ev.effectiveDailyProfit * areaScale
            : ev.effectiveDailyProfit;
    const scaledFee =
      areaScale >= 1 - EPS ? ev.dailyProductionFee : ev.dailyProductionFee * areaScale;
    const effectiveReferenceBuildCost =
      existing && areaScale < 1 - EPS
        ? areaScale <= EPS
          ? 0
          : estimateSiteNetCapex({
              base,
              env: STANDARD_ROCKY_ENV,
              existing: undefined,
              buildingByTicker,
              economics,
              areaScale,
              precomputedTargets,
            })
        : referenceNewBuildCost;
    const estimatedNetCapex = existing
      ? areaScale <= EPS
        ? 0
        : estimateSiteNetCapex({
            base,
            env,
            existing,
            buildingByTicker,
            economics,
            areaScale,
            precomputedTargets,
            precomputedTargetMap,
            precomputedExisting,
          })
      : Math.max(0, ev.buildCost);

    return {
      planet,
      existingSite: existing,
      isExistingSite,
      areaLimit,
      areaScale,
      exceedsExistingArea,
      estimatedDailyProfit: scaledProfit,
      dailyProductionFee: scaledFee,
      estimatedNetCapex,
      referenceNewBuildCost: effectiveReferenceBuildCost,
      cogcMatched,
      cogcActive,
      activeCogc,
      hasLocalMarket,
      hasWarehouse,
      freePlots: plots,
      realEval: ev,
    };
  }

  const activeCogc = getPlanetActiveCogcIndustries(planet, planetEnv, liveCogc, lookup.now);
  const cogcMatched = doesPlanetMatchBaseCogc(base, activeCogc, precomputed?.bonusCodes);
  const cogcActive = cogcMatched && activeCogc.length > 0;

  // Heuristic fallback when economics / buildingByTicker / config are omitted:
  // approximate real-site profit from CoGC ratio, extraction factor ratio, fertility, and areaScale.
  let profitScale = areaScale;
  if (areaScale > EPS) {
    if (base.production.length > 0) {
      let weightedRatio = 0;
      let totalWeight = 0;
      for (const g of base.production) {
        if (g.count <= 0) {
          continue;
        }
        const assumed = calcBuildingCogcFactor(g.building, base.cogcIndustry);
        let actual = 1;
        for (let ci = 0; ci < activeCogc.length; ci++) {
          const f = calcBuildingCogcFactor(g.building, activeCogc[ci]);
          if (f > actual) {
            actual = f;
          }
        }
        const w = g.building.AreaCost * g.count;
        weightedRatio += (actual / assumed) * w;
        totalWeight += w;
      }
      if (totalWeight > 0) {
        profitScale *= weightedRatio / totalWeight;
      }
    } else if (base.cogcIndustry && base.cogcIndustry !== 'GENERAL') {
      profitScale *= cogcMatched ? 1 : 1 / 1.25;
    }
  }
  if (base.extractsResources.length > 0 && areaScale > EPS) {
    let sumRatio = 0;
    let cnt = 0;
    for (const res of base.extractsResources) {
      const f = fastResourceFactor(planet, meta, res, lookup, base.extractResourceTypes?.[res]);
      const planned = base.plannedResourceFactors?.[res] ?? 0.5;
      if (f !== undefined && planned > EPS) {
        sumRatio += f / planned;
        cnt++;
      }
    }
    if (cnt > 0) {
      profitScale *= sumRatio / cnt;
    }
  }
  const hasDefinedProfit = base.dailyProfit !== undefined && Number.isFinite(base.dailyProfit);
  const refProfit = hasDefinedProfit && base.dailyProfit > 0 ? base.dailyProfit : 100_000;
  const estimatedDailyProfit =
    hasDefinedProfit && base.dailyProfit <= 0 ? base.dailyProfit : refProfit * profitScale;
  const fallbackBuildCost = referenceNewBuildCost > 0 ? referenceNewBuildCost : 2_000_000;
  const effectiveReferenceBuildCost =
    existing && areaScale < 1 - EPS ? fallbackBuildCost * areaScale : fallbackBuildCost;
  const keepRatio =
    existing && areaScale > EPS ? computeKeepRatio(base, existing, precomputedTargets) : 0;
  const estimatedNetCapex = existing
    ? Math.max(0, effectiveReferenceBuildCost * (1 - keepRatio))
    : fallbackBuildCost;

  return {
    planet,
    existingSite: existing,
    isExistingSite,
    areaLimit,
    areaScale,
    exceedsExistingArea,
    estimatedDailyProfit,
    dailyProductionFee: 0,
    estimatedNetCapex,
    referenceNewBuildCost: effectiveReferenceBuildCost,
    cogcMatched,
    cogcActive,
    activeCogc,
    hasLocalMarket,
    hasWarehouse,
    freePlots: plots,
  };
}

function buildSupplyGraph(bases: readonly ChainPlannedBase[]) {
  const producers = new Map<string, string[]>();
  const links = new Map(bases.map(b => [b.key, new Set<string>()]));
  const suppliers = new Map(bases.map(b => [b.key, new Set<string>()]));
  const consumers = new Map(bases.map(b => [b.key, new Set<string>()]));
  for (const base of bases) {
    for (const ticker of base.producedTickers) {
      pushMap(producers, ticker, base.key);
    }
  }
  for (const base of bases) {
    for (const group of base.production) {
      for (const line of group.lines) {
        for (const inp of line.option.recipe?.Inputs ?? []) {
          if (!inp.CommodityTicker || inp.Amount <= 0) {
            continue;
          }
          for (const sup of producers.get(inp.CommodityTicker) ?? []) {
            if (sup !== base.key) {
              links.get(base.key)!.add(sup);
              links.get(sup)!.add(base.key);
              suppliers.get(base.key)!.add(sup);
              consumers.get(sup)!.add(base.key);
            }
          }
        }
      }
    }
  }
  const terminalKeys = new Set(bases.filter(b => b.isTerminal === true).map(b => b.key));
  if (terminalKeys.size === 0) {
    const consumed = new Set<string>();
    for (const set of suppliers.values()) {
      for (const sup of set) {
        consumed.add(sup);
      }
    }
    for (const base of bases) {
      if (!consumed.has(base.key)) {
        terminalKeys.add(base.key);
      }
    }
  }
  return { links, suppliers, consumers, terminalKeys };
}

function buildTerminalDistanceMap(
  assignedByBase: ReadonlyMap<string, string>,
  terminalKeys: ReadonlySet<string>,
): Map<string, number> | undefined {
  let distMap: Map<string, number> | undefined;
  for (const key of terminalKeys) {
    const pid = assignedByBase.get(key);
    if (!pid) {
      continue;
    }
    const dm = getSystemDistanceMap(systemOfPlanet(pid));
    if (!dm) {
      continue;
    }
    distMap ??= new Map<string, number>();
    for (const [sys, dist] of dm) {
      const prev = distMap.get(sys);
      if (prev === undefined || dist < prev) {
        distMap.set(sys, dist);
      }
    }
  }
  return distMap;
}

function collectNeighborDistMaps(
  baseKey: string,
  assignedByBase: ReadonlyMap<string, string>,
  links: ReadonlyMap<string, ReadonlySet<string>>,
  pool: IndexedPlanetPool,
): ReadonlyMap<string, number>[] {
  const out: ReadonlyMap<string, number>[] = [];
  const neighbors = links.get(baseKey);
  if (!neighbors || neighbors.size === 0 || assignedByBase.size === 0) {
    return out;
  }
  for (const neighborKey of neighbors) {
    const neighborPid = assignedByBase.get(neighborKey);
    if (!neighborPid) {
      continue;
    }
    const sys = pool.metaById.get(neighborPid)?.system ?? systemOfPlanet(neighborPid);
    const dm = getSystemDistanceMap(sys);
    if (dm) {
      out.push(dm);
    }
  }
  return out;
}

function computeProximityJumps(
  planetId: string,
  baseKey: string,
  assignedByBase: ReadonlyMap<string, string>,
  links: ReadonlyMap<string, ReadonlySet<string>>,
  terminalDistanceMap: ReadonlyMap<string, number> | undefined,
  terminalKeys: ReadonlySet<string>,
  pool: IndexedPlanetPool,
  precomputedNeighborDms?: readonly ReadonlyMap<string, number>[],
): {
  chainAvgJumps: number | undefined;
  terminalJumps: number | undefined;
  hasTerminalAnchor: boolean;
} {
  const sys = pool.metaById.get(planetId)?.system ?? systemOfPlanet(planetId);
  let sum = 0;
  let cnt = 0;
  if (precomputedNeighborDms !== undefined) {
    for (let i = 0; i < precomputedNeighborDms.length; i++) {
      const d = precomputedNeighborDms[i].get(sys);
      if (d !== undefined) {
        sum += d;
        cnt++;
      }
    }
  } else {
    for (const neighborKey of links.get(baseKey) ?? []) {
      const neighborPid = assignedByBase.get(neighborKey);
      if (!neighborPid) {
        continue;
      }
      const nSys = pool.metaById.get(neighborPid)?.system ?? systemOfPlanet(neighborPid);
      const dm = getSystemDistanceMap(nSys);
      const d = dm?.get(sys);
      if (d !== undefined) {
        sum += d;
        cnt++;
      }
    }
  }
  const chainAvgJumps = cnt > 0 ? sum / cnt : undefined;

  const isTerminal = terminalKeys.has(baseKey);
  const hasTerminalAnchor = !isTerminal && terminalDistanceMap !== undefined;
  const terminalJumps = hasTerminalAnchor ? terminalDistanceMap.get(sys) : undefined;
  return { chainAvgJumps, terminalJumps, hasTerminalAnchor };
}

function scoreSnapshot(params: {
  snapshot: SiteEconomicSnapshot;
  baseKey: string;
  anchorCx: ExchangeCode;
  assignedByBase: ReadonlyMap<string, string>;
  links: ReadonlyMap<string, ReadonlySet<string>>;
  terminalDistanceMap: ReadonlyMap<string, number> | undefined;
  terminalKeys: ReadonlySet<string>;
  pool: IndexedPlanetPool;
  siteScoreWeights?: Partial<SiteScoreWeights>;
  neighborDistMaps?: readonly ReadonlyMap<string, number>[];
}): {
  breakdown: SiteScoreBreakdown;
  cxJumps: number | undefined;
  chainAvgJumps: number | undefined;
  terminalJumps: number | undefined;
} {
  const {
    snapshot,
    baseKey,
    anchorCx,
    assignedByBase,
    links,
    terminalDistanceMap,
    terminalKeys,
    pool,
    siteScoreWeights,
    neighborDistMaps,
  } = params;
  const pid = snapshot.planet.id;
  const cxJumps = minCxJump(pool.metaById.get(pid)?.cxJumps ?? jumpsFor(pid), [anchorCx]);
  const { chainAvgJumps, terminalJumps, hasTerminalAnchor } = computeProximityJumps(
    pid,
    baseKey,
    assignedByBase,
    links,
    terminalDistanceMap,
    terminalKeys,
    pool,
    neighborDistMaps,
  );
  const breakdown = scoreSiteCandidate(
    {
      effectiveDailyProfit: snapshot.estimatedDailyProfit,
      dailyProductionFee: snapshot.dailyProductionFee,
      referenceNewBuildCost: snapshot.referenceNewBuildCost,
      candidateNetBuildCost: snapshot.estimatedNetCapex,
      cxJumps,
      chainAvgJumps,
      terminalJumps,
      hasTerminalAnchor,
      isExistingSite: snapshot.isExistingSite,
      freePlots: snapshot.freePlots,
      hasLocalMarket: snapshot.hasLocalMarket,
      hasWarehouse: snapshot.hasWarehouse,
    },
    siteScoreWeights,
  );
  return { breakdown, cxJumps, chainAvgJumps, terminalJumps };
}

function buildUnifiedCandidate(params: {
  snapshot: SiteEconomicSnapshot;
  req: PlanetSiteRequirement;
  evalCtx: PlanetEvalContext;
  anchorCx: ExchangeCode;
  breakdown: SiteScoreBreakdown;
  cxJumps: number | undefined;
  chainAvgJumps: number | undefined;
  terminalJumps: number | undefined;
  isManualSelection?: boolean;
}): UnifiedPlanetCandidate {
  const {
    snapshot,
    req,
    evalCtx,
    anchorCx,
    breakdown,
    cxJumps,
    chainAvgJumps,
    terminalJumps,
    isManualSelection = false,
  } = params;
  const baseCand = toPlanetCandidate(
    {
      planet: snapshot.planet,
      score: breakdown.score,
      scoreBonus: breakdown.capexTiebreakBonus,
      cxJumps,
      chainAvgJumps,
      terminalJumps,
      cogcMatched: snapshot.cogcMatched,
      cogcActive: snapshot.cogcActive,
      isExistingSite: snapshot.isExistingSite,
    },
    req,
    evalCtx,
    anchorCx,
    isManualSelection,
  );
  const warnings = [...baseCand.warnings];
  if (snapshot.exceedsExistingArea) {
    warnings.push(`面积上限 ${snapshot.areaLimit}m² 小于目标占地`);
  }
  return {
    ...baseCand,
    warnings,
    cogcMatched: snapshot.cogcMatched,
    cogcActive: snapshot.cogcActive,
    estimatedDailyProfit: breakdown.netDailyProfit,
    estimatedNetCapex: snapshot.estimatedNetCapex,
    capexSavings: breakdown.capexSavings,
    economicScore: breakdown.score,
    areaLimit: snapshot.areaLimit,
    exceedsExistingArea: snapshot.exceedsExistingArea || undefined,
  };
}

/**
 * Unified planet constraints adapter for planner-phase site lookups.
 * Uses pre-normalized O(1) lookups and `domain/base-key.ts` (`isProbeBaseKey`, `isCompetingBaseKey`).
 */
export function createPlanetConstraints(
  params: CreatePlanetConstraintsParams,
): ChainPlanetConstraints {
  const { planets, pinnedSites, corporateHqPlanetId } = params;
  const { poolOptions, strictExistingOnly } = mergePoolOptions({
    options: params.options,
    existingSites: params.existingSites,
    retrofitSites: params.retrofitSites,
    allowNewBases: params.allowNewBases,
  });
  const lookup = createNormalizedPlanetLookup({
    details: params.details,
    planetEnvs: params.planetEnvs,
    liveCogcByPlanet: params.liveCogcByPlanet,
    popr: params.popr,
    now: params.now,
  });
  const manual = params.manualSelections ?? {};
  const pool =
    params.pool && poolMatchesOptions(params.pool, poolOptions)
      ? params.pool
      : buildIndexedPlanetPool(planets, poolOptions);
  const evalCtx: PlanetEvalContext = {
    pool,
    lookup,
    options: poolOptions,
    corporateHqPlanetId,
  };
  const cxs = cxListFor(poolOptions.anchorExchange);
  let allPlanetsByUpperCache: Map<string, SearchPlanet> | undefined;
  const getAnyPlanetByUpper = (upper: string): SearchPlanet | undefined => {
    const hit = pool.planetById.get(upper);
    if (hit || strictExistingOnly) {
      return hit;
    }
    if (!allPlanetsByUpperCache) {
      allPlanetsByUpperCache = new Map();
      for (let i = 0; i < planets.length; i++) {
        allPlanetsByUpperCache.set(planets[i].id.toUpperCase(), planets[i]);
      }
    }
    return allPlanetsByUpperCache.get(upper);
  };
  const cache = new Map<string, ChainBaseSiteSpec | null>();

  const hasPopr = (list?: readonly SearchPlanet[]) =>
    Boolean(
      list &&
      list.length > 0 &&
      (!poolOptions.requireUnemployedWorkforce ||
        strictExistingOnly ||
        list.some(p => lookupPlanetPopr(lookup, p.id) !== undefined)),
    );

  return {
    hasResource: (ticker, rt) =>
      hasPopr(rt ? pool.byTypedResource.get(`${ticker}:${rt}`) : pool.byResource.get(ticker)),
    hasFertilePlanet: () => hasPopr(pool.fertile),
    hasCogcProgram: prog =>
      cogcCandidatePlanets(pool, prog, lookup).some(p =>
        isCogcMatched(
          p,
          prog,
          lookupPlanetEnv(lookup, p.id),
          lookupLiveCogc(lookup, p.id),
          lookup.now,
        ),
      ),
    resolveSite({ extractsResources, resourceTypes, hasFarming, cogcIndustry, baseKey }) {
      if (baseKey !== undefined) {
        const pin = pinnedSites?.get(baseKey);
        if (
          pin &&
          (!strictExistingOnly || pool.retrofitIds.has(pin.planetId.toUpperCase())) &&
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
        const mp = mPid ? getAnyPlanetByUpper(mPid.toUpperCase()) : undefined;
        const ms = mp
          ? buildSiteSpec(
              mp,
              extractsResources,
              hasFarming,
              resourceTypes,
              lookupPlanetDetail(lookup, mp.id),
              lookupPlanetEnv(lookup, mp.id),
              corporateHqPlanetId,
              lookupLiveCogc(lookup, mp.id),
              lookup.now,
            )
          : undefined;
        if (ms) {
          return ms;
        }
      }

      const excluded = new Set<string>();
      if (pinnedSites && baseKey !== undefined && !isProbeBaseKey(baseKey)) {
        for (const [k, s] of pinnedSites) {
          if (k !== baseKey && !isCompetingBaseKey(k, baseKey)) {
            excluded.add(s.planetId.toUpperCase());
          }
        }
      }
      if (extractsResources.length === 0 && !hasFarming && !strictExistingOnly) {
        return undefined;
      }

      const sorted = [...extractsResources].sort();
      const excludedKey = excluded.size > 0 ? [...excluded].sort().join(',') : '';
      const key = `${sorted.map(r => `${r}:${resourceTypes?.[r] ?? ''}`).join(',')}|${hasFarming ? 1 : 0}|${cogcIndustry ?? ''}|${excludedKey}`;
      if (cache.has(key)) {
        return cache.get(key) ?? undefined;
      }

      const req: PlanetSiteRequirement = {
        extracts: sorted,
        extractTypes: resourceTypes,
        hasFarming,
        cogcIndustry,
        inferGas: true,
      };
      const usedSet = excluded.size > 0 ? excluded : undefined;
      let bestItem: ScoredPlanet | undefined;
      for (let ci = 0; ci < cxs.length; ci++) {
        const top = selectTopKPlanetsForCx(pool, req, evalCtx, cxs[ci], {
          limit: 1,
          used: usedSet,
          preferCogc: true,
          requireCogcMatch: false,
        });
        if (top.length > 0) {
          const cand = top[0];
          if (
            !bestItem ||
            (cand.cogcMatched !== bestItem.cogcMatched && !pool.retrofitMode
              ? cand.cogcMatched
              : cand.score > bestItem.score)
          ) {
            bestItem = cand;
          }
        }
      }
      const spec =
        bestItem !== undefined
          ? buildSiteSpec(
              bestItem.planet,
              sorted,
              hasFarming,
              resourceTypes,
              lookupPlanetDetail(lookup, bestItem.planet.id),
              lookupPlanetEnv(lookup, bestItem.planet.id),
              corporateHqPlanetId,
              lookupLiveCogc(lookup, bestItem.planet.id),
              lookup.now,
            )
          : undefined;
      cache.set(key, spec ?? null);
      return spec;
    },
  };
}

/**
 * Unified Site Assignment Engine covering all 3 modes via ONE SPFA Min-Cost Max-Flow +
 * economic competition architecture:
 * - Pure New (`existingSites` empty & `allowNewBases !== false`)
 * - Pure Retrofit (`allowNewBases === false`, strictly within selected existing sites)
 * - Hybrid Competition (`existingSites.length > 0 && allowNewBases !== false`):
 *   existing sites (`[改造]`) and top new planets (`[新建]`) compete directly on `scoreSiteCandidate`,
 *   with global conflict-free assignment solved via two-pass SPFA MCMF.
 */
export function recommendChainPlanetsUnified(
  params: RecommendChainPlanetsUnifiedParams,
): UnifiedPlanetRecommendationResult {
  const {
    bases,
    planets,
    economics,
    buildingByTicker,
    config,
    addedPermits,
    marketCurrency,
    allowAnyFeeCurrency = false,
    corporateHqPlanetId,
    topN = 5,
    siteScoreWeights,
  } = params;
  const allowExpandExisting = params.allowExpandExisting === true;
  const { poolOptions, existingSitesById, selectedExistingIds, strictExistingOnly } =
    mergePoolOptions({
      options: params.options,
      existingSites: params.existingSites,
      retrofitSites: params.retrofitSites,
      allowNewBases: params.allowNewBases,
    });
  const defaultAnchorCx: ExchangeCode =
    poolOptions.anchorExchange === 'UNIVERSE' ? 'IC1' : poolOptions.anchorExchange;
  const manual = params.manualSelections ?? {};
  const preferred = params.preferredSelections ?? {};

  if (bases.length === 0 || planets.length === 0) {
    const warnings: string[] = [];
    const diagnostics: ChainDiagnostic[] = [];
    if (strictExistingOnly && selectedExistingIds.length === 0) {
      warnings.push('纯改造模式需要至少选择 1 座现有基地，未自动改用新星球');
      if (bases.length > 0) {
        diagnostics.push({
          code: 'base_limit_exceeded',
          params: { baseCount: bases.length, siteCount: 0 },
        });
      }
    } else if (strictExistingOnly && planets.length === 0 && selectedExistingIds.length > 0) {
      warnings.push('星球索引为空，无法找到所选现有基地');
    }
    if (bases.length > 0) {
      diagnostics.push({ code: 'unmatched_bases', params: { count: bases.length } });
    }
    return {
      anchorCx: defaultAnchorCx,
      candidatesByBase: new Map(),
      selectedByBase: new Map(),
      landedEvalByBase: new Map(),
      avgCxJumps: undefined,
      warnings,
      diagnostics,
      unmatchedBaseKeys: bases.map(b => b.key),
      unusedSiteIds: selectedExistingIds,
    };
  }

  const lookup = createNormalizedPlanetLookup({
    details: params.details,
    planetEnvs: params.planetEnvs,
    liveCogcByPlanet: params.liveCogcByPlanet,
    popr: params.popr,
    now: params.now,
  });
  const pool =
    params.pool && poolMatchesOptions(params.pool, poolOptions)
      ? params.pool
      : buildIndexedPlanetPool(planets, poolOptions);
  const evalCtx: PlanetEvalContext = {
    pool,
    lookup,
    options: poolOptions,
    corporateHqPlanetId,
  };
  let allPlanetsByUpperCache: Map<string, SearchPlanet> | undefined;
  const getAnyPlanetByUpper = (upper: string): SearchPlanet | undefined => {
    const hit = pool.planetById.get(upper);
    if (hit || strictExistingOnly) {
      return hit;
    }
    if (!allPlanetsByUpperCache) {
      allPlanetsByUpperCache = new Map();
      for (let i = 0; i < planets.length; i++) {
        allPlanetsByUpperCache.set(planets[i].id.toUpperCase(), planets[i]);
      }
    }
    return allPlanetsByUpperCache.get(upper);
  };
  const { links, consumers, terminalKeys } = buildSupplyGraph(bases);

  const reqByBase = new Map<string, PlanetSiteRequirement>(
    bases.map(b => [b.key, buildBaseSiteReq(b, true)]),
  );
  const primaryReqByBase = new Map<string, PlanetSiteRequirement>(
    bases.map(b => [b.key, buildBaseSiteReq(b, false)]),
  );
  const configTargets = config ? getConfigTargetTickers(config) : undefined;
  const precomputedExistingById = new Map<string, PrecomputedExistingSite>();
  for (const [upperId, site] of existingSitesById) {
    precomputedExistingById.set(upperId, precomputeExistingSite(site));
  }
  const basePrecomputedByKey = new Map<
    string,
    {
      evalPre: EvaluateBasePrecomputed;
      targets?: readonly TargetBuildingCount[];
      targetMap?: ReadonlyMap<string, number>;
    }
  >();
  for (let i = 0; i < bases.length; i++) {
    const b = bases[i];
    const targets =
      existingSitesById.size > 0 && Array.isArray(b.housing) ? targetBuildingsOfBase(b) : undefined;
    let targetMap: Map<string, number> | undefined;
    if (targets) {
      targetMap = new Map();
      for (let ti = 0; ti < targets.length; ti++) {
        targetMap.set(targets[ti].ticker, targets[ti].count);
      }
    }
    basePrecomputedByKey.set(b.key, {
      evalPre: {
        targets: configTargets,
        bonusCodes: collectBaseCogcBonusCodes(b),
        envDeltaCache: new Map(),
        evalTemplateCache: new Map(),
      },
      targets,
      targetMap,
    });
  }

  // Hoisted cross-CX & cross-eviction memo cache per (baseKey, upperPlanetId):
  // `evaluateBaseOnPlanet` (fixed marketCurrency / allowAnyFeeCurrency) and `estimateSiteNetCapex`
  // do not depend on `anchorCx`, avoiding 5x-10x redundant evaluations in UNIVERSE + hybrid modes.
  const snapshotCache = new Map<string, SiteEconomicSnapshot>();
  const getSnapshot = (base: ChainPlannedBase, planet: SearchPlanet): SiteEconomicSnapshot => {
    const meta = pool.metaById.get(planet.id);
    const upperId = meta ? meta.upperId : planet.id.toUpperCase();
    const cacheKey = `${base.key}|${upperId}`;
    const hit = snapshotCache.get(cacheKey);
    if (hit) {
      return hit;
    }
    const existing = existingSitesById.get(upperId);
    const isExistingSite = existing !== undefined || pool.retrofitIds.has(upperId);
    const pre = basePrecomputedByKey.get(base.key);
    const snap = evaluateSiteSnapshot({
      base,
      planet,
      existing,
      isExistingSite,
      allowExpandExisting,
      lookup,
      pool,
      economics,
      buildingByTicker,
      config,
      addedPermits,
      marketCurrency,
      allowAnyFeeCurrency,
      includeRealFertility: poolOptions.includeRealFertility,
      precomputed: pre?.evalPre,
      precomputedTargets: pre?.targets,
      precomputedTargetMap: pre?.targetMap,
      precomputedExisting: existing ? precomputedExistingById.get(upperId) : undefined,
    });
    snapshotCache.set(cacheKey, snap);
    return snap;
  };

  const shortlistLimit = Math.max(topN * 2, bases.length + 3, 10);
  const corpHqUpper = corporateHqPlanetId?.trim().toUpperCase();
  const eligibleExistingPlanets: SearchPlanet[] = selectedExistingIds
    .map(id => pool.planetById.get(id))
    .filter((p): p is SearchPlanet => p !== undefined && pool.metaById.has(p.id));
  const hasPoprLookup = lookup.popr.size > 0;
  const excludeExistingInNewShortlist = !strictExistingOnly && pool.retrofitIds.size > 0;

  const manualAssigned = new Map<string, SearchPlanet>();
  const manualUsed = new Set<string>();
  for (const base of bases) {
    const rawPid = manual[base.key];
    if (!rawPid) {
      continue;
    }
    const upper = rawPid.trim().toUpperCase();
    if (!upper || manualUsed.has(upper)) {
      continue;
    }
    const planet = getAnyPlanetByUpper(upper);
    if (!planet) {
      continue;
    }
    if (strictExistingOnly && !pool.retrofitIds.has(planet.id.toUpperCase())) {
      continue;
    }
    manualAssigned.set(base.key, planet);
    manualUsed.add(planet.id.toUpperCase());
  }

  const freeBases = bases
    .filter(b => !manualAssigned.has(b.key))
    .sort((a, b) => Number(Boolean(b.isTerminal)) - Number(Boolean(a.isTerminal)));
  const preferredByBase = new Map<string, SearchPlanet>();
  for (const base of freeBases) {
    const rawPid = preferred[base.key];
    if (!rawPid) {
      continue;
    }
    const upper = rawPid.trim().toUpperCase();
    if (!upper || manualUsed.has(upper)) {
      continue;
    }
    const planet = pool.planetById.get(upper);
    if (!planet || !pool.metaById.has(planet.id)) {
      continue;
    }
    if (strictExistingOnly && !pool.retrofitIds.has(upper)) {
      continue;
    }
    preferredByBase.set(base.key, planet);
  }
  const manualOnlyMap = new Map<string, string>([...manualAssigned].map(([k, p]) => [k, p.id]));
  const hasSupplyLinks =
    freeBases.length > 0 &&
    bases.length > 1 &&
    [...links.values()].some(neighbors => neighbors.size > 0);
  const hasDistinctMultiCogcByBase = new Map<string, boolean>();
  for (let i = 0; i < bases.length; i++) {
    const b = bases[i];
    const req = reqByBase.get(b.key)!;
    const primary = primaryReqByBase.get(b.key)!;
    const distinct =
      req.cogcBonusCodes !== undefined &&
      (req.cogcBonusCodes.size > 1 ||
        !primary.cogcIndustry ||
        !req.cogcBonusCodes.has(primary.cogcIndustry));
    hasDistinctMultiCogcByBase.set(b.key, distinct);
  }

  let bestTrial:
    | {
        anchorCx: ExchangeCode;
        shortlistByBase: Map<string, Map<string, SearchPlanet>>;
        finalAssigned: Map<string, string>;
        finalTermDist: Map<string, number> | undefined;
        matchedCount: number;
        totalEconomicScore: number;
      }
    | undefined;

  const cxTrials = cxListFor(poolOptions.anchorExchange);
  const reqCacheKey = (prefix: string, r: PlanetSiteRequirement) => {
    const wfPart =
      hasPoprLookup && r.wf
        ? `|${r.wf.Pioneers},${r.wf.Settlers},${r.wf.Technicians},${r.wf.Engineers},${r.wf.Scientists}`
        : '';
    return `${prefix}|${r.cogcIndustry ?? ''}|${r.cogcBonusCodes ? [...r.cogcBonusCodes].sort().join(',') : ''}|${r.hasFarming ? '1' : '0'}|${r.hasGasExtraction ? '1' : '0'}|${r.extracts.join(',')}|${
      r.extractTypes
        ? Object.entries(r.extractTypes)
            .map(([k, v]) => `${k}:${v}`)
            .join(',')
        : ''
    }${wfPart}`;
  };

  // Pre-check multi-resource bases (extLen >= 2) ONCE across all CX trials so an impossible
  // resource combination (0 planets in the entire pool + env overrides) never rescans 6x3 times.
  const impossibleMultiResBases = new Set<string>();
  if (!strictExistingOnly && freeBases.length > 0) {
    for (let i = 0; i < freeBases.length; i++) {
      const base = freeBases[i];
      const req = reqByBase.get(base.key)!;
      if (req.extracts.length < 2) {
        continue;
      }
      let rarestList: SearchPlanet[] | undefined;
      for (let rIdx = 0; rIdx < req.extracts.length; rIdx++) {
        const ticker = req.extracts[rIdx];
        const rt = req.extractTypes?.[ticker];
        const list = rt ? pool.byTypedResource.get(`${ticker}:${rt}`) : pool.byResource.get(ticker);
        if (!list || list.length === 0) {
          rarestList = [];
          break;
        }
        if (!rarestList || list.length < rarestList.length) {
          rarestList = list;
        }
      }
      let anyMatch = false;
      if (rarestList && rarestList.length > 0) {
        for (let pi = 0; pi < rarestList.length; pi++) {
          const p = rarestList[pi];
          const meta = pool.metaById.get(p.id);
          if (!meta) {
            continue;
          }
          let ok = true;
          for (let rIdx = 0; rIdx < req.extracts.length; rIdx++) {
            const ticker = req.extracts[rIdx];
            if (
              fastResourceFactor(p, meta, ticker, lookup, req.extractTypes?.[ticker]) === undefined
            ) {
              ok = false;
              break;
            }
          }
          if (ok) {
            anyMatch = true;
            break;
          }
        }
      }
      if (!anyMatch && lookup.planetEnvs.size > 0) {
        for (const upperId of lookup.planetEnvs.keys()) {
          const p = pool.planetById.get(upperId);
          const meta = p ? pool.metaById.get(p.id) : undefined;
          if (!p || !meta) {
            continue;
          }
          let ok = true;
          for (let rIdx = 0; rIdx < req.extracts.length; rIdx++) {
            const ticker = req.extracts[rIdx];
            if (
              fastResourceFactor(p, meta, ticker, lookup, req.extractTypes?.[ticker]) === undefined
            ) {
              ok = false;
              break;
            }
          }
          if (ok) {
            anyMatch = true;
            break;
          }
        }
      }
      if (!anyMatch) {
        impossibleMultiResBases.add(base.key);
      }
    }
  }

  // Pre-filter eligible existing sites per free base ONCE across all CX trials.
  const physicalFilterBase = {
    lookup,
    existingSiteIds: pool.retrofitIds,
    ownedIds: pool.ownedIds,
    usedIds: manualUsed,
    now: lookup.now,
  };
  const eligibleExistingByBase = new Map<string, SearchPlanet[]>();
  if (eligibleExistingPlanets.length > 0 && freeBases.length > 0) {
    for (let i = 0; i < freeBases.length; i++) {
      const base = freeBases[i];
      const req = reqByBase.get(base.key)!;
      const list: SearchPlanet[] = [];
      for (let ei = 0; ei < eligibleExistingPlanets.length; ei++) {
        const planet = eligibleExistingPlanets[ei];
        if (
          isPlanetEligible(planet, pool.metaById.get(planet.id), req, {
            ...physicalFilterBase,
            checkPhysicalReq: true,
          })
        ) {
          list.push(planet);
        }
      }
      eligibleExistingByBase.set(base.key, list);
    }
  }

  for (const anchorCx of cxTrials) {
    // Fast path when all bases are already pinned (e.g. Pass 2 sync): skip shortlist, MCMF & guard!
    if (freeBases.length === 0) {
      const finalAssigned = manualOnlyMap;
      const finalTermDist = buildTerminalDistanceMap(finalAssigned, terminalKeys);
      let matchedCount = 0;
      let totalEconomicScore = 0;
      for (let i = 0; i < bases.length; i++) {
        const base = bases[i];
        const planet = manualAssigned.get(base.key);
        if (!planet) {
          continue;
        }
        const snap = getSnapshot(base, planet);
        const neighborDistMaps = collectNeighborDistMaps(base.key, finalAssigned, links, pool);
        const scored = scoreSnapshot({
          snapshot: snap,
          baseKey: base.key,
          anchorCx,
          assignedByBase: finalAssigned,
          links,
          terminalDistanceMap: finalTermDist,
          terminalKeys,
          pool,
          siteScoreWeights,
          neighborDistMaps,
        });
        matchedCount++;
        totalEconomicScore += scored.breakdown.score;
      }
      if (
        !bestTrial ||
        matchedCount > bestTrial.matchedCount ||
        (matchedCount === bestTrial.matchedCount &&
          totalEconomicScore > bestTrial.totalEconomicScore)
      ) {
        bestTrial = {
          anchorCx,
          shortlistByBase: new Map(),
          finalAssigned,
          finalTermDist,
          matchedCount,
          totalEconomicScore,
        };
      }
      continue;
    }

    // Build per-base candidate shortlists (all physically eligible existing sites + O(K) top new planets).
    const shortlistByBase = new Map<string, Map<string, SearchPlanet>>();
    const rightNodeByUpper = new Map<string, SearchPlanet>();
    const scoredShortlistCache = new Map<string, readonly ScoredPlanet[]>();

    for (let bi = 0; bi < freeBases.length; bi++) {
      const base = freeBases[bi];
      const req = reqByBase.get(base.key)!;
      const primaryReq = primaryReqByBase.get(base.key)!;
      const basePool = new Map<string, SearchPlanet>();

      // 1. Always include all physically eligible selected existing sites.
      const existingList = eligibleExistingByBase.get(base.key);
      if (existingList) {
        for (let ei = 0; ei < existingList.length; ei++) {
          const planet = existingList[ei];
          const upper = pool.metaById.get(planet.id)?.upperId ?? planet.id.toUpperCase();
          basePool.set(upper, planet);
        }
      }

      // 2. When new bases are allowed (Pure New or Hybrid), shortlist top new planets in O(K).
      if (!strictExistingOnly && !impossibleMultiResBases.has(base.key)) {
        const addNewCandidates = (scoredList: readonly ScoredPlanet[], cap: number) => {
          let added = 0;
          for (let i = 0; i < scoredList.length; i++) {
            const planet = scoredList[i].planet;
            const upper = pool.metaById.get(planet.id)?.upperId ?? planet.id.toUpperCase();
            if (basePool.has(upper) || manualUsed.has(upper)) {
              continue;
            }
            basePool.set(upper, planet);
            added++;
            if (added >= cap) {
              break;
            }
          }
        };
        const getCachedScored = (
          tag: string,
          r: PlanetSiteRequirement,
          preferCogc: boolean,
          requireCogcMatch: boolean,
        ): readonly ScoredPlanet[] => {
          const canCache = !poolOptions.requireUnemployedWorkforce;
          const ck = canCache ? reqCacheKey(tag, r) : '';
          if (canCache) {
            const hit = scoredShortlistCache.get(ck);
            if (hit) {
              return hit;
            }
          }
          const scored = selectTopKPlanetsForCx(pool, r, evalCtx, anchorCx, {
            limit: shortlistLimit,
            used: manualUsed,
            preferCogc,
            requireCogcMatch,
            excludeExistingSites: excludeExistingInNewShortlist,
          });
          if (canCache) {
            scoredShortlistCache.set(ck, scored);
          }
          return scored;
        };

        // 2a. Prioritize primary CoGC-matched planets (1.25x industry bonus).
        if (reqHasCogc(primaryReq)) {
          const primaryScored = getCachedScored('p', primaryReq, true, true);
          if (primaryScored.length > 0) {
            addNewCandidates(primaryScored, shortlistLimit);
          }
        }

        // 2b. Include secondary CoGC / workforce CoGC planets (e.g. hybrid bases or +10% education)
        // only when primary shortlist did not already fill the cap and additional bonus codes exist.
        if (
          hasDistinctMultiCogcByBase.get(base.key) &&
          basePool.size < shortlistLimit + eligibleExistingPlanets.length
        ) {
          const multiScored = getCachedScored('m', req, true, true);
          if (multiScored.length > 0) {
            addNewCandidates(multiScored, Math.max(topN, shortlistLimit - basePool.size));
          }
        }

        // 2c. For mining/farming bases (where high ore/fertility can beat CoGC) or bases without
        // a CoGC requirement, also shortlist top physically-eligible planets regardless of CoGC.
        const needGeneralShortlist = req.extracts.length > 0 || req.hasFarming || !reqHasCogc(req);
        if (needGeneralShortlist) {
          const generalReq: PlanetSiteRequirement = reqHasCogc(req)
            ? { ...req, cogcIndustry: '', cogcBonusCodes: undefined }
            : req;
          const allScored = getCachedScored('a', generalReq, false, false);
          if (allScored.length > 0) {
            addNewCandidates(
              allScored,
              req.extracts.length > 0 || req.hasFarming
                ? Math.max(topN * 2, 8)
                : Math.max(topN, shortlistLimit - basePool.size),
            );
          }
        }

        // 2d. Always include eligible Corporate HQ planet if present.
        if (corpHqUpper && !basePool.has(corpHqUpper) && !manualUsed.has(corpHqUpper)) {
          const cp = pool.planetById.get(corpHqUpper);
          if (
            cp &&
            pool.metaById.has(cp.id) &&
            isPlanetEligible(cp, pool.metaById.get(cp.id), req, {
              ...physicalFilterBase,
              cxs: [anchorCx],
              maxCxJumps: poolOptions.maxCxJumps,
              normalEnvOnly: poolOptions.normalEnvOnly,
              allowGasPlanets: poolOptions.allowGasPlanets,
              requireUnemployedWorkforce: poolOptions.requireUnemployedWorkforce,
              checkPhysicalReq: true,
            })
          ) {
            basePool.set(corpHqUpper, cp);
          }
        }

        // 2e. Include soft-preferred planet (e.g. Pass-1 auto match) if eligible so Pass 2
        // evaluates it alongside fresh candidates without forcing manual lock-in.
        const prefPlanet = preferredByBase.get(base.key);
        if (prefPlanet) {
          const prefUpper =
            pool.metaById.get(prefPlanet.id)?.upperId ?? prefPlanet.id.toUpperCase();
          if (
            !basePool.has(prefUpper) &&
            !manualUsed.has(prefUpper) &&
            isPlanetEligible(prefPlanet, pool.metaById.get(prefPlanet.id), req, {
              ...physicalFilterBase,
              cxs: [anchorCx],
              maxCxJumps: poolOptions.maxCxJumps,
              normalEnvOnly: poolOptions.normalEnvOnly,
              allowGasPlanets: poolOptions.allowGasPlanets,
              requireUnemployedWorkforce: poolOptions.requireUnemployedWorkforce,
              checkPhysicalReq: true,
            })
          ) {
            basePool.set(prefUpper, prefPlanet);
          }
        }
      }

      shortlistByBase.set(base.key, basePool);
      for (const [upper, planet] of basePool) {
        if (!rightNodeByUpper.has(upper)) {
          rightNodeByUpper.set(upper, planet);
        }
      }
    }

    const rightNodes = [...rightNodeByUpper.entries()];
    const rightIndexByUpper = new Map(rightNodes.map(([upper], idx) => [upper, idx]));

    interface PassAEdgeEntry {
      rightIdx: number;
      upper: string;
      isExistingSite: boolean;
      weight: number;
    }
    let cachedPassAEdges: PassAEdgeEntry[][] | undefined;

    // Helper: run sparse SPFA MCMF given a reference assignment map and adjacency graph for proximity.
    const runMcmf = (
      provisionalAssigned: ReadonlyMap<string, string>,
      proximityLinks: ReadonlyMap<string, ReadonlySet<string>>,
      preferProvisionalTieBreak: boolean,
      excludedAutoExistingIds?: ReadonlySet<string>,
      isPassA = false,
    ) => {
      let edgesByLeft: SparseBipartiteEdge[][];
      if (isPassA && cachedPassAEdges !== undefined) {
        edgesByLeft = cachedPassAEdges.map(list =>
          excludedAutoExistingIds && excludedAutoExistingIds.size > 0
            ? list.filter(e => !e.isExistingSite || !excludedAutoExistingIds.has(e.upper))
            : list,
        );
      } else {
        const termDist =
          provisionalAssigned.size > 0
            ? buildTerminalDistanceMap(provisionalAssigned, terminalKeys)
            : undefined;
        edgesByLeft = Array.from({ length: freeBases.length }, () => []);
        const passAStore: PassAEdgeEntry[][] | undefined = isPassA
          ? Array.from({ length: freeBases.length }, () => [])
          : undefined;

        for (let bi = 0; bi < freeBases.length; bi++) {
          const base = freeBases[bi];
          const baseShortlist = shortlistByBase.get(base.key);
          if (!baseShortlist || baseShortlist.size === 0) {
            continue;
          }
          const prevId = preferProvisionalTieBreak
            ? provisionalAssigned.get(base.key)
            : preferredByBase.get(base.key)?.id;
          const neighborDistMaps =
            provisionalAssigned.size > 0
              ? collectNeighborDistMaps(base.key, provisionalAssigned, proximityLinks, pool)
              : [];
          const leftEdges = edgesByLeft[bi];
          const passALeft = passAStore ? passAStore[bi] : undefined;
          for (const [upper, planet] of baseShortlist) {
            const snap = getSnapshot(base, planet);
            // In hybrid mode, do not auto-assign an existing site that cannot fit even 1 copy of
            // the required production buildings without expanding, or that was excluded by the
            // post-vs-pre retrofit average profit guard.
            if (!strictExistingOnly && snap.isExistingSite && snap.areaScale <= EPS) {
              continue;
            }
            if (
              !isPassA &&
              !strictExistingOnly &&
              snap.isExistingSite &&
              excludedAutoExistingIds?.has(upper)
            ) {
              continue;
            }
            const scored = scoreSnapshot({
              snapshot: snap,
              baseKey: base.key,
              anchorCx,
              assignedByBase: provisionalAssigned,
              links: proximityLinks,
              terminalDistanceMap: termDist,
              terminalKeys,
              pool,
              siteScoreWeights,
              neighborDistMaps,
            });
            const ri = rightIndexByUpper.get(upper)!;
            // Tiny stability tie-break in Pass B keeps Pass A assignments on exact score ties.
            const stabilityBonus = prevId === planet.id ? 1e-3 : 0;
            const weight = scored.breakdown.score + stabilityBonus;
            if (passALeft) {
              passALeft.push({
                rightIdx: ri,
                upper,
                isExistingSite: snap.isExistingSite,
                weight,
              });
            }
            if (!strictExistingOnly && snap.isExistingSite && excludedAutoExistingIds?.has(upper)) {
              continue;
            }
            leftEdges.push({ rightIdx: ri, weight });
          }
        }
        if (passAStore) {
          cachedPassAEdges = passAStore;
        }
      }

      const matching = solveBipartiteMaxWeightMatchingSparse(
        freeBases.length,
        rightNodes.length,
        edgesByLeft,
      );
      const nextAssigned = new Map<string, string>();
      for (const [key, planet] of manualAssigned) {
        nextAssigned.set(key, planet.id);
      }
      for (const [bi, ri] of matching) {
        nextAssigned.set(freeBases[bi].key, rightNodes[ri][1].id);
      }
      return nextAssigned;
    };

    const needsPassB = (passAAssigned: ReadonlyMap<string, string>): boolean => {
      if (!hasSupplyLinks) {
        return false;
      }
      const hasTermAnchor = [...terminalKeys].some(k => passAAssigned.has(k));
      for (let bi = 0; bi < freeBases.length; bi++) {
        const key = freeBases[bi].key;
        if (hasTermAnchor && !terminalKeys.has(key)) {
          return true;
        }
        const cons = consumers.get(key);
        if (cons) {
          for (const ck of cons) {
            if (passAAssigned.has(ck)) {
              return true;
            }
          }
        }
      }
      return false;
    };

    // Pass A: anchor-CX + manual-anchor global economic MCMF.
    const passAAssigned = runMcmf(manualOnlyMap, links, false, undefined, true);

    // Pass B: directional downstream proximity refinement (upstream bases cluster toward their
    // downstream consumers and terminal anchors without symmetric cross-swap oscillation).
    let finalAssigned = needsPassB(passAAssigned)
      ? runMcmf(passAAssigned, consumers, true)
      : passAAssigned;

    // Hybrid competition guard: auto-assigned retrofitted existing bases MUST average strictly
    // higher daily profit after retrofitting than their pre-retrofit baseline (`postAvg > preAvg`).
    // If not, iteratively exclude the worst-delta auto-assigned existing site and re-solve so
    // that base moves to a new candidate planet (never overriding explicit `manualSelections`).
    if (!strictExistingOnly && existingSitesById.size > 0) {
      const excludedAutoExisting = new Set<string>();
      for (let guardIter = 0; guardIter < existingSitesById.size; guardIter++) {
        const retrofittedPairs: {
          upper: string;
          postProfit: number;
          preProfit: number;
          hasBaseline: boolean;
          isManual: boolean;
        }[] = [];
        for (const base of bases) {
          const pickedId = finalAssigned.get(base.key);
          if (!pickedId) {
            continue;
          }
          const upper = pickedId.toUpperCase();
          const existing = existingSitesById.get(upper);
          if (!existing) {
            continue;
          }
          const planet =
            manualAssigned.get(base.key) ??
            shortlistByBase.get(base.key)?.get(upper) ??
            pool.planetById.get(upper) ??
            getAnyPlanetByUpper(upper);
          if (!planet) {
            continue;
          }
          const snap = getSnapshot(base, planet);
          const hasBaseline =
            existing.currentDailyProfit !== undefined &&
            Number.isFinite(existing.currentDailyProfit);
          retrofittedPairs.push({
            upper,
            postProfit: snap.estimatedDailyProfit,
            preProfit: hasBaseline ? existing.currentDailyProfit! : 0,
            hasBaseline,
            isManual: manualAssigned.has(base.key),
          });
        }
        if (retrofittedPairs.length === 0 || !retrofittedPairs.some(p => p.hasBaseline)) {
          break;
        }
        const postAvg =
          retrofittedPairs.reduce((sum, p) => sum + p.postProfit, 0) / retrofittedPairs.length;
        const preAvg =
          retrofittedPairs.reduce((sum, p) => sum + p.preProfit, 0) / retrofittedPairs.length;
        if (postAvg > preAvg + EPS) {
          break;
        }
        const autoPairs = retrofittedPairs.filter(p => !p.isManual);
        if (autoPairs.length === 0) {
          break;
        }
        autoPairs.sort((a, b) => {
          const da = a.postProfit - a.preProfit;
          const db = b.postProfit - b.preProfit;
          return Math.abs(da - db) > EPS ? da - db : a.upper.localeCompare(b.upper);
        });
        excludedAutoExisting.add(autoPairs[0].upper);
        const nextPassA = runMcmf(manualOnlyMap, links, false, excludedAutoExisting, true);
        finalAssigned = needsPassB(nextPassA)
          ? runMcmf(nextPassA, consumers, true, excludedAutoExisting)
          : nextPassA;
      }
    }

    const finalTermDist = buildTerminalDistanceMap(finalAssigned, terminalKeys);

    // Score only the final matched assignment for this anchor CX trial; full candidate DTOs
    // are materialized once for the winning anchor CX below.
    let matchedCount = 0;
    let totalEconomicScore = 0;
    for (const base of bases) {
      const pickedId = finalAssigned.get(base.key);
      if (!pickedId) {
        continue;
      }
      const upper = pickedId.toUpperCase();
      const planet =
        manualAssigned.get(base.key) ??
        shortlistByBase.get(base.key)?.get(upper) ??
        pool.planetById.get(upper) ??
        getAnyPlanetByUpper(upper);
      if (!planet) {
        continue;
      }
      const snap = getSnapshot(base, planet);
      const neighborDistMaps = collectNeighborDistMaps(base.key, finalAssigned, links, pool);
      const scored = scoreSnapshot({
        snapshot: snap,
        baseKey: base.key,
        anchorCx,
        assignedByBase: finalAssigned,
        links,
        terminalDistanceMap: finalTermDist,
        terminalKeys,
        pool,
        siteScoreWeights,
        neighborDistMaps,
      });
      matchedCount++;
      // Every matched base — including manually pinned bases — contributes its real economicScore
      // (never hardcoded 0), preventing score:0 discontinuities across UNIVERSE anchor CX trials.
      totalEconomicScore += scored.breakdown.score;
    }

    if (
      !bestTrial ||
      matchedCount > bestTrial.matchedCount ||
      (matchedCount === bestTrial.matchedCount && totalEconomicScore > bestTrial.totalEconomicScore)
    ) {
      bestTrial = {
        anchorCx,
        shortlistByBase,
        finalAssigned,
        finalTermDist,
        matchedCount,
        totalEconomicScore,
      };
    }
  }

  const winning = bestTrial!;
  const { anchorCx, shortlistByBase, finalAssigned, finalTermDist } = winning;

  // Materialize final sorted candidate lists and landed real evaluations once for the winning anchor CX.
  const candidatesByBase = new Map<string, UnifiedPlanetCandidate[]>();
  const selectedByBase = new Map<string, UnifiedPlanetCandidate | undefined>();
  const landedEvalByBase = new Map<string, ChainBaseRealEvaluation>();
  const allUsedUpper = new Set([...finalAssigned.values()].map(id => id.toUpperCase()));

  for (const base of bases) {
    const req = reqByBase.get(base.key)!;
    const pickedId = finalAssigned.get(base.key);
    const pickedUpper = pickedId?.toUpperCase();
    const manualPlanet = manualAssigned.get(base.key);
    const blockedOthers = new Set(allUsedUpper);
    if (pickedUpper) {
      blockedOthers.delete(pickedUpper);
    }

    // Collect all non-conflicting candidates for this base's UI dropdown (both [改造] and [新建]).
    const candPlanets = new Map<string, SearchPlanet>();
    for (const [upper, planet] of shortlistByBase.get(base.key) ?? []) {
      if (!blockedOthers.has(upper)) {
        candPlanets.set(upper, planet);
      }
    }
    if (manualPlanet) {
      candPlanets.set(manualPlanet.id.toUpperCase(), manualPlanet);
      for (const planet of eligibleExistingPlanets) {
        const upper = pool.metaById.get(planet.id)?.upperId ?? planet.id.toUpperCase();
        if (
          !blockedOthers.has(upper) &&
          isPlanetEligible(planet, pool.metaById.get(planet.id), req, {
            lookup,
            existingSiteIds: pool.retrofitIds,
            ownedIds: pool.ownedIds,
            usedIds: blockedOthers,
            checkPhysicalReq: true,
            now: lookup.now,
          })
        ) {
          candPlanets.set(upper, planet);
        }
      }
      if (!strictExistingOnly) {
        const requireCogcForAlt = reqHasCogc(req) && req.extracts.length === 0 && !req.hasFarming;
        const altScored = selectTopKPlanetsForCx(pool, req, evalCtx, anchorCx, {
          limit: topN,
          used: blockedOthers,
          preferCogc: true,
          requireCogcMatch: requireCogcForAlt,
          excludeExistingSites: excludeExistingInNewShortlist,
        });
        for (let i = 0; i < altScored.length; i++) {
          const p = altScored[i].planet;
          const upper = pool.metaById.get(p.id)?.upperId ?? p.id.toUpperCase();
          candPlanets.set(upper, p);
        }
      }
    }

    const neighborDistMaps = collectNeighborDistMaps(base.key, finalAssigned, links, pool);
    const rankedRaw: {
      upper: string;
      snap: SiteEconomicSnapshot;
      scored: ReturnType<typeof scoreSnapshot>;
      isManualSelection: boolean;
    }[] = [];
    for (const [upper, planet] of candPlanets) {
      const snap = getSnapshot(base, planet);
      if (pickedUpper !== undefined && upper === pickedUpper && snap.realEval) {
        landedEvalByBase.set(base.key, snap.realEval);
      }
      const scored = scoreSnapshot({
        snapshot: snap,
        baseKey: base.key,
        anchorCx,
        assignedByBase: finalAssigned,
        links,
        terminalDistanceMap: finalTermDist,
        terminalKeys,
        pool,
        siteScoreWeights,
        neighborDistMaps,
      });
      rankedRaw.push({
        upper,
        snap,
        scored,
        isManualSelection: manualPlanet !== undefined && upper === manualPlanet.id.toUpperCase(),
      });
    }

    rankedRaw.sort((a, b) => {
      if (a.isManualSelection !== b.isManualSelection) {
        return a.isManualSelection ? -1 : 1;
      }
      return b.scored.breakdown.score - a.scored.breakdown.score;
    });

    // Keep & materialize only: picked candidate + all eligible existing sites + topN new planets.
    const finalList: UnifiedPlanetCandidate[] = [];
    let newCount = 0;
    for (let i = 0; i < rankedRaw.length; i++) {
      const entry = rankedRaw[i];
      const isPicked = pickedUpper !== undefined && entry.upper === pickedUpper;
      if (isPicked || entry.snap.isExistingSite) {
        finalList.push(
          buildUnifiedCandidate({
            snapshot: entry.snap,
            req,
            evalCtx,
            anchorCx,
            breakdown: entry.scored.breakdown,
            cxJumps: entry.scored.cxJumps,
            chainAvgJumps: entry.scored.chainAvgJumps,
            terminalJumps: entry.scored.terminalJumps,
            isManualSelection: entry.isManualSelection,
          }),
        );
      } else if (newCount < topN) {
        finalList.push(
          buildUnifiedCandidate({
            snapshot: entry.snap,
            req,
            evalCtx,
            anchorCx,
            breakdown: entry.scored.breakdown,
            cxJumps: entry.scored.cxJumps,
            chainAvgJumps: entry.scored.chainAvgJumps,
            terminalJumps: entry.scored.terminalJumps,
            isManualSelection: entry.isManualSelection,
          }),
        );
        newCount++;
      }
    }
    const picked = pickedUpper
      ? finalList.find(c => c.planet.id.toUpperCase() === pickedUpper)
      : undefined;

    candidatesByBase.set(base.key, finalList);
    selectedByBase.set(base.key, picked);
  }

  const chosen = { anchorCx, candidatesByBase, selectedByBase };
  const jumps = [...chosen.selectedByBase.values()]
    .map(c => c?.cxJumps)
    .filter((d): d is number => d !== undefined);
  const usedIds = new Set(
    [...chosen.selectedByBase.values()]
      .filter((c): c is UnifiedPlanetCandidate => c !== undefined)
      .map(c => c.planet.id.toUpperCase()),
  );
  const unmatchedBaseKeys = bases.filter(b => !chosen.selectedByBase.get(b.key)).map(b => b.key);
  const siteDisplayId = (upperId: string) => pool.planetById.get(upperId)?.id ?? upperId;
  const unusedSiteIds = selectedExistingIds.filter(id => !usedIds.has(id)).map(siteDisplayId);

  const warnings: string[] = [];
  const diagnostics: ChainDiagnostic[] = [];

  if (strictExistingOnly) {
    if (selectedExistingIds.length === 0) {
      warnings.push('纯改造模式需要至少选择 1 座现有基地，未自动改用新星球');
      diagnostics.push({
        code: 'base_limit_exceeded',
        params: { baseCount: bases.length, siteCount: 0 },
      });
    } else {
      if (unusedSiteIds.length > 0) {
        warnings.push(`以下所选现有基地未匹配目标基地：${unusedSiteIds.join('、')}`);
      }
      const availableIds = new Set(pool.allBuildable.map(p => p.id.toUpperCase()));
      const missingIndexIds = selectedExistingIds
        .filter(id => !availableIds.has(id))
        .map(siteDisplayId);
      if (missingIndexIds.length > 0) {
        warnings.push(`所选现有基地未在星球索引中找到：${missingIndexIds.join('、')}`);
      }
      if (bases.length > selectedExistingIds.length) {
        warnings.push(
          `目标基地数（${bases.length}）超过所选现有基地数（${selectedExistingIds.length}），多出的 ${bases.length - selectedExistingIds.length} 座未落位（未自动改用未选星球）`,
        );
        diagnostics.push({
          code: 'base_limit_exceeded',
          params: { baseCount: bases.length, siteCount: selectedExistingIds.length },
        });
      }
    }
  }

  if (unmatchedBaseKeys.length > 0) {
    diagnostics.push({ code: 'unmatched_bases', params: { count: unmatchedBaseKeys.length } });
  }

  for (const base of bases) {
    const picked = chosen.selectedByBase.get(base.key);
    const req = reqByBase.get(base.key)!;
    if (!picked) {
      const missingRes: string[] = [];
      for (const res of req.extracts) {
        const rt = req.extractTypes?.[res];
        const has = pool.allBuildable.some(
          p => fastResourceFactor(p, pool.metaById.get(p.id), res, lookup, rt) !== undefined,
        );
        if (!has) {
          missingRes.push(res);
          diagnostics.push({
            code: 'missing_resource',
            params: { baseKey: base.key, resource: res },
          });
        }
      }
      const missingFertility =
        req.hasFarming &&
        !pool.allBuildable.some(p => isFertilePlanet(p, lookupPlanetEnv(lookup, p.id)));
      if (missingFertility) {
        diagnostics.push({ code: 'planet_infertile', params: { baseKey: base.key } });
      }
      diagnostics.push({
        code: 'no_matching_planet',
        params: { baseKey: base.key, baseLabel: base.label },
      });
      if (missingRes.length > 0 || missingFertility) {
        const parts = [
          ...(missingFertility ? ['可耕作肥力'] : []),
          ...(missingRes.length > 0 ? [`矿藏 ${missingRes.join('/')}`] : []),
        ];
        warnings.push(
          strictExistingOnly
            ? `目标基地「${base.label}」在所选现有基地中缺少${parts.join('、')}，无法落位（未自动改用未选星球）`
            : `目标基地「${base.label}」在可选星球中缺少${parts.join('、')}，无法落位`,
        );
      } else if (strictExistingOnly && pool.allBuildable.length > 0) {
        warnings.push(
          `目标基地「${base.label}」在所选现有基地中无空闲落点（每座现有基地仅匹配 1 座目标基地，未自动改用未选星球）`,
        );
      }
      continue;
    }

    const bonusCodes = collectBaseCogcBonusCodes(base);
    if (bonusCodes.size > 0 && !picked.cogcMatched) {
      if (picked.activeCogc.length === 0) {
        diagnostics.push({
          code: 'cogc_none',
          params: { baseKey: base.key, planetId: picked.planet.id },
        });
      } else {
        diagnostics.push({
          code: 'cogc_mismatch',
          params: {
            baseKey: base.key,
            planetId: picked.planet.id,
            activeCogc: picked.activeCogc.join('/'),
          },
        });
      }
      if (strictExistingOnly || picked.isExistingSite === true) {
        warnings.push(
          `目标基地「${base.label}」落在 ${picked.planet.id}，该星 CoGC（${picked.activeCogc.join('/') || '无'}）与产线不匹配，无 CoGC 加成`,
        );
      }
    }

    const existing = existingSitesById.get(picked.planet.id.toUpperCase());
    if (existing) {
      if (picked.exceedsExistingArea === true) {
        diagnostics.push({
          code: 'retrofit_area_exceeded',
          params: {
            baseKey: base.key,
            planetId: picked.planet.id,
            targetArea: base.area,
            existingArea: existing.area,
          },
        });
      }
      const requiredPermits = calcRequiredPermits(base.area);
      if (existing.maximumPermits > 0 && requiredPermits > existing.maximumPermits) {
        diagnostics.push({
          code: 'retrofit_permits_exceeded',
          params: {
            baseKey: base.key,
            planetId: picked.planet.id,
            requiredPermits,
            maximumPermits: existing.maximumPermits,
          },
        });
      }
    }
  }

  return {
    anchorCx: chosen.anchorCx,
    candidatesByBase: chosen.candidatesByBase,
    selectedByBase: chosen.selectedByBase,
    landedEvalByBase,
    avgCxJumps: jumps.length > 0 ? jumps.reduce((a, b) => a + b, 0) / jumps.length : undefined,
    warnings,
    diagnostics,
    unmatchedBaseKeys,
    unusedSiteIds,
  };
}
