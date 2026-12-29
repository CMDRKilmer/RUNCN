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
import { targetBuildingsOfBase } from '../domain/evaluator';
import {
  CORE_MODULE_AREA_FALLBACK,
  MAX_BASE_AREA,
  type ChainBaseSiteSpec,
  type ChainConfig,
  type ChainDiagnostic,
  type ChainEconomics,
  type ChainExistingSite,
  type ChainPlanetCandidate,
  type ChainPlanetConstraints,
  type ChainPlannedBase,
  type PlanetRecommendationOptions,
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
  planetToSyntheticEnv,
  poolMatchesOptions,
  preScorePlanetsForCxShortlist,
  rankPreScoredShortlistForCx,
  reqHasCogc,
  scoreTopPlanets,
  selectPlanetSubset,
  toPlanetCandidate,
  type IndexedPlanetPool,
  type NormalizedPlanetLookup,
  type PlanetEvalContext,
  type PlanetPoolOptions,
  type PlanetSiteRequirement,
  type PreScoredShortlist,
} from './planet-pool';

const EPS = 1e-6;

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
  marketCurrency?: string;
  allowAnyFeeCurrency?: boolean;
  manualSelections?: Readonly<Record<string, string>>;
  corporateHqPlanetId?: string;
  topN?: number;
  siteScoreWeights?: Partial<SiteScoreWeights>;
  now?: number;
}

export interface UnifiedPlanetRecommendationResult {
  anchorCx: ExchangeCode;
  candidatesByBase: Map<string, UnifiedPlanetCandidate[]>;
  selectedByBase: Map<string, UnifiedPlanetCandidate | undefined>;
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

/**
 * Maximum-cardinality, maximum-total-weight bipartite matching via Successive Shortest Path
 * (SPFA Min-Cost Max-Flow). Maximizes `(matchedCount, sum(edgeWeight))` globally without conflicts.
 */
export function solveBipartiteMaxWeightMatching(
  leftCount: number,
  rightCount: number,
  edgeWeight: (leftIdx: number, rightIdx: number) => number | undefined,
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
    for (let j = 0; j < rightCount; j++) {
      const w = edgeWeight(i, j);
      if (w !== undefined && Number.isFinite(w)) {
        // Round to 1e-4 precision to eliminate tiny floating-point residual cycles.
        const quantized = Math.round(w * 1e4) / 1e4;
        addEdge(i, leftCount + j, 1, -quantized);
      }
    }
  }

  const maxFlow = Math.min(leftCount, rightCount);
  for (let iter = 0; iter < maxFlow; iter++) {
    const dist = new Array<number>(N).fill(Infinity);
    const prevNode = new Array<number>(N).fill(-1);
    const prevEdge = new Array<number>(N).fill(-1);
    const inQ = new Array<boolean>(N).fill(false);
    const visits = new Array<number>(N).fill(0);
    dist[S] = 0;
    const queue: number[] = [S];
    inQ[S] = true;

    for (let head = 0; head < queue.length; head++) {
      const u = queue[head];
      inQ[u] = false;
      for (let ei = 0; ei < adj[u].length; ei++) {
        const edge = adj[u][ei];
        if (edge.cap > 0 && dist[u] + edge.cost < dist[edge.to] - 1e-6) {
          dist[edge.to] = dist[u] + edge.cost;
          prevNode[edge.to] = u;
          prevEdge[edge.to] = ei;
          if (!inQ[edge.to] && visits[edge.to] < N) {
            inQ[edge.to] = true;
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
    for (const edge of adj[i]) {
      if (edge.to >= leftCount && edge.to < leftCount + rightCount && edge.cap === 0) {
        result.set(i, edge.to - leftCount);
        break;
      }
    }
  }
  return result;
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
}): number {
  const { base, env, existing, buildingByTicker, economics, areaScale = 1 } = params;
  const rawTargets = targetBuildingsOfBase(base);
  const targetByTicker = new Map<string, number>();
  for (const item of rawTargets) {
    if (item.ticker === 'CM') {
      targetByTicker.set('CM', item.count);
    } else if (areaScale >= 1 - EPS) {
      targetByTicker.set(item.ticker, item.count);
    } else if (areaScale > EPS) {
      targetByTicker.set(item.ticker, Math.max(1, Math.floor(item.count * areaScale)));
    }
  }

  const existingByTicker = new Map((existing?.buildings ?? []).map(b => [b.ticker, b]));
  const tickers = new Set([...targetByTicker.keys(), ...existingByTicker.keys()]);
  const netBag = new Map<string, number>();
  const addMat = (ticker: string, amount: number) => {
    if (ticker && Math.abs(amount) >= 1e-9) {
      netBag.set(ticker, (netBag.get(ticker) ?? 0) + amount);
    }
  };

  for (const ticker of tickers) {
    const existingBuilding = existingByTicker.get(ticker);
    const existingPlatforms = existingBuilding?.platforms ?? [];
    const existingCount = existingPlatforms.length;
    const targetCount = targetByTicker.get(ticker) ?? 0;
    const isCore = ticker === 'CM' || existingBuilding?.moduleType === 'CORE';
    const keepCount =
      isCore && existingCount > 0 ? existingCount : Math.min(existingCount, targetCount);
    const demolishCount = isCore && existingCount > 0 ? 0 : existingCount - keepCount;
    const buildCount = Math.max(0, targetCount - existingCount);

    if (demolishCount > 0) {
      const candidates = [...existingPlatforms]
        .filter(p => p.moduleType !== 'CORE')
        .sort((a, b) =>
          Math.abs(a.condition - b.condition) > 1e-9
            ? a.condition - b.condition
            : a.id.localeCompare(b.id),
        );
      for (const platform of candidates.slice(0, Math.min(demolishCount, candidates.length))) {
        for (const [mat, amount] of Object.entries(platform.reclaimableMaterials)) {
          addMat(mat, -amount);
        }
      }
    }

    if (buildCount > 0) {
      const building = buildingByTicker.get(ticker);
      if (building) {
        for (const cost of building.BuildingCosts) {
          if (cost.CommodityTicker && cost.Amount > 0) {
            addMat(cost.CommodityTicker, cost.Amount * buildCount);
          }
        }
        for (const [mat, amount] of Object.entries(envMaterials(building.AreaCost, env))) {
          addMat(mat, amount * buildCount);
        }
      }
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

function computeKeepRatio(base: ChainPlannedBase, existing: ChainExistingSite): number {
  const target = targetBuildingsOfBase(base);
  const existingCounts = new Map(existing.buildings.map(b => [b.ticker, b.count]));
  let total = 0;
  let kept = 0;
  for (const item of target) {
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
  marketCurrency?: string;
  allowAnyFeeCurrency?: boolean;
  includeRealFertility: boolean;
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
    marketCurrency,
    allowAnyFeeCurrency,
    includeRealFertility,
  } = params;
  const upperId = planet.id.toUpperCase();
  const detail = lookupPlanetDetail(lookup, upperId);
  const planetEnv = lookupPlanetEnv(lookup, upperId);
  const liveCogc = lookupLiveCogc(lookup, upperId);
  const meta = pool.metaById.get(planet.id);
  const plots = meta ? meta.plots : freePlots(planet);
  const activeCogc = getPlanetActiveCogcIndustries(planet, planetEnv, liveCogc, lookup.now);
  const cogcMatched = doesPlanetMatchBaseCogc(base, activeCogc);
  const cogcActive = cogcMatched && activeCogc.length > 0;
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
      includeRealFertility,
      now: lookup.now,
    });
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
    };
  }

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
        const actual =
          activeCogc.length > 0
            ? Math.max(1, ...activeCogc.map(c => calcBuildingCogcFactor(g.building, c)))
            : 1;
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
  const keepRatio = existing && areaScale > EPS ? computeKeepRatio(base, existing) : 0;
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

function computeProximityJumps(
  planetId: string,
  baseKey: string,
  assignedByBase: ReadonlyMap<string, string>,
  links: ReadonlyMap<string, ReadonlySet<string>>,
  terminalDistanceMap: ReadonlyMap<string, number> | undefined,
  terminalKeys: ReadonlySet<string>,
  pool: IndexedPlanetPool,
): {
  chainAvgJumps: number | undefined;
  terminalJumps: number | undefined;
  hasTerminalAnchor: boolean;
} {
  const sys = pool.metaById.get(planetId)?.system ?? systemOfPlanet(planetId);
  const neighborDists: number[] = [];
  for (const neighborKey of links.get(baseKey) ?? []) {
    const neighborPid = assignedByBase.get(neighborKey);
    if (!neighborPid) {
      continue;
    }
    const dm = getSystemDistanceMap(systemOfPlanet(neighborPid));
    const d = dm?.get(sys);
    if (d !== undefined) {
      neighborDists.push(d);
    }
  }
  const chainAvgJumps =
    neighborDists.length > 0
      ? neighborDists.reduce((a, b) => a + b, 0) / neighborDists.length
      : undefined;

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
      const top = scoreTopPlanets(
        req,
        selectPlanetSubset(pool, req, evalCtx, excluded.size > 0 ? excluded : undefined, cxs),
        evalCtx,
        cxs,
        { used: excluded.size > 0 ? excluded : undefined },
      );
      const spec =
        top.length > 0
          ? buildSiteSpec(
              top[0].planet,
              sorted,
              hasFarming,
              resourceTypes,
              lookupPlanetDetail(lookup, top[0].planet.id),
              lookupPlanetEnv(lookup, top[0].planet.id),
              corporateHqPlanetId,
              lookupLiveCogc(lookup, top[0].planet.id),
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

  // Cache physical/financial snapshots per (baseKey, upperPlanetId) across anchor CX trials
  // since profit, production fees, and net CapEx do not depend on anchor CX!
  const snapshotCache = new Map<string, SiteEconomicSnapshot>();
  const getSnapshot = (base: ChainPlannedBase, planet: SearchPlanet): SiteEconomicSnapshot => {
    const upperId = planet.id.toUpperCase();
    const cacheKey = `${base.key}|${upperId}`;
    const hit = snapshotCache.get(cacheKey);
    if (hit) {
      return hit;
    }
    const existing = existingSitesById.get(upperId);
    const isExistingSite = existing !== undefined || pool.retrofitIds.has(upperId);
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
      marketCurrency,
      allowAnyFeeCurrency,
      includeRealFertility: poolOptions.includeRealFertility,
    });
    snapshotCache.set(cacheKey, snap);
    return snap;
  };

  const shortlistLimit = Math.max(topN * 2, bases.length + 3, 10);
  const corpHqUpper = corporateHqPlanetId?.trim().toUpperCase();
  const eligibleExistingPlanets: SearchPlanet[] = selectedExistingIds
    .map(id => pool.planetById.get(id))
    .filter((p): p is SearchPlanet => p !== undefined && pool.metaById.has(p.id));
  const sharedSubsetCache = new Map<string, readonly SearchPlanet[]>();
  const sharedPreScoredCache = new Map<string, PreScoredShortlist>();
  const canShareSubsetAcrossCx =
    poolOptions.maxCxJumps === undefined && !poolOptions.requireUnemployedWorkforce;
  const hasPoprLookup = lookup.popr.size > 0;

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
  const usePreScoredAcrossCx = canShareSubsetAcrossCx && cxTrials.length > 1;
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

  for (const anchorCx of cxTrials) {
    // Build per-base candidate shortlists (all physically eligible existing sites + top new planets).
    const shortlistByBase = new Map<string, Map<string, SearchPlanet>>();
    const rightNodeByUpper = new Map<string, SearchPlanet>();
    const scoredShortlistCache = new Map<string, readonly { planet: SearchPlanet }[]>();

    const physicalFilterBase = {
      lookup,
      existingSiteIds: pool.retrofitIds,
      ownedIds: pool.ownedIds,
      usedIds: manualUsed,
      now: lookup.now,
    };

    for (const base of bases) {
      if (manualAssigned.has(base.key)) {
        continue;
      }
      const req = reqByBase.get(base.key)!;
      const primaryReq = primaryReqByBase.get(base.key)!;
      const basePool = new Map<string, SearchPlanet>();

      // 1. Always include all physically eligible selected existing sites.
      for (const planet of eligibleExistingPlanets) {
        const upper = planet.id.toUpperCase();
        if (
          isPlanetEligible(planet, pool.metaById.get(planet.id), req, {
            ...physicalFilterBase,
            checkPhysicalReq: true,
          })
        ) {
          basePool.set(upper, planet);
        }
      }

      // 2. When new bases are allowed (Pure New or Hybrid), shortlist top new planets.
      if (!strictExistingOnly) {
        const onlyNew = (list: readonly SearchPlanet[]) =>
          pool.retrofitIds.size > 0
            ? list.filter(p => !pool.retrofitIds.has(p.id.toUpperCase()))
            : list;
        const addNewCandidates = (scoredList: readonly { planet: SearchPlanet }[], cap: number) => {
          let added = 0;
          for (const item of scoredList) {
            const upper = item.planet.id.toUpperCase();
            if (basePool.has(upper) || manualUsed.has(upper)) {
              continue;
            }
            basePool.set(upper, item.planet);
            added++;
            if (added >= cap) {
              break;
            }
          }
        };
        const getCachedScored = (
          tag: string,
          r: PlanetSiteRequirement,
          filterCogc: boolean,
          preferCogc: boolean,
          requireCogcMatch: boolean,
        ) => {
          const canCache = !poolOptions.requireUnemployedWorkforce;
          const ck = canCache ? reqCacheKey(tag, r) : '';
          if (canCache) {
            const hit = scoredShortlistCache.get(ck);
            if (hit) {
              return hit;
            }
          }
          if (canCache && usePreScoredAcrossCx) {
            let pre = sharedPreScoredCache.get(ck);
            if (!pre) {
              const subset = onlyNew(
                selectPlanetSubset(pool, r, evalCtx, manualUsed, [anchorCx], filterCogc),
              );
              pre = preScorePlanetsForCxShortlist(r, subset, evalCtx, {
                used: manualUsed,
                preferCogc,
                requireCogcMatch,
              });
              sharedPreScoredCache.set(ck, pre);
            }
            const scored = rankPreScoredShortlistForCx(pre, anchorCx, shortlistLimit);
            scoredShortlistCache.set(ck, scored);
            return scored;
          }
          let subset: readonly SearchPlanet[];
          if (canCache && canShareSubsetAcrossCx && manualUsed.size === 0) {
            const subHit = sharedSubsetCache.get(ck);
            if (subHit) {
              subset = subHit;
            } else {
              subset = onlyNew(
                selectPlanetSubset(pool, r, evalCtx, manualUsed, [anchorCx], filterCogc),
              );
              sharedSubsetCache.set(ck, subset);
            }
          } else {
            subset = onlyNew(
              selectPlanetSubset(pool, r, evalCtx, manualUsed, [anchorCx], filterCogc),
            );
          }
          const scored =
            subset.length > 0
              ? scoreTopPlanets(r, subset, evalCtx, [anchorCx], {
                  limit: shortlistLimit,
                  used: manualUsed,
                  preferCogc,
                  requireCogcMatch,
                })
              : [];
          if (canCache) {
            scoredShortlistCache.set(ck, scored);
          }
          return scored;
        };

        // 2a. Prioritize primary CoGC-matched planets (1.25x industry bonus).
        const primaryScored = getCachedScored('p', primaryReq, true, true, true);
        if (primaryScored.length > 0) {
          addNewCandidates(primaryScored, shortlistLimit);
        }

        // 2b. Include secondary CoGC / workforce CoGC planets (e.g. hybrid bases or +10% education)
        // only when primary shortlist did not already fill the cap.
        if (basePool.size < shortlistLimit + eligibleExistingPlanets.length) {
          const multiScored = getCachedScored('m', req, true, true, true);
          if (multiScored.length > 0) {
            addNewCandidates(multiScored, Math.max(topN, shortlistLimit - basePool.size));
          }
        }

        // 2c. For mining/farming bases (where high ore/fertility can beat CoGC) or bases without
        // a CoGC requirement, also shortlist top physically-eligible planets regardless of CoGC.
        const needGeneralShortlist = req.extracts.length > 0 || req.hasFarming || !reqHasCogc(req);
        if (needGeneralShortlist) {
          const allScored = getCachedScored('a', req, false, false, false);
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
      }

      shortlistByBase.set(base.key, basePool);
      for (const [upper, planet] of basePool) {
        if (!rightNodeByUpper.has(upper)) {
          rightNodeByUpper.set(upper, planet);
        }
      }
    }

    const freeBases = bases
      .filter(b => !manualAssigned.has(b.key))
      .sort((a, b) => Number(Boolean(b.isTerminal)) - Number(Boolean(a.isTerminal)));
    const rightNodes = [...rightNodeByUpper.entries()];
    const rightIndexByUpper = new Map(rightNodes.map(([upper], idx) => [upper, idx]));

    // Helper: run SPFA MCMF given a reference assignment map and adjacency graph for proximity.
    const runMcmf = (
      provisionalAssigned: ReadonlyMap<string, string>,
      proximityLinks: ReadonlyMap<string, ReadonlySet<string>>,
      preferProvisionalTieBreak: boolean,
      excludedAutoExistingIds?: ReadonlySet<string>,
    ) => {
      const termDist = buildTerminalDistanceMap(provisionalAssigned, terminalKeys);
      const edgeCache = new Map<string, number>();

      for (let bi = 0; bi < freeBases.length; bi++) {
        const base = freeBases[bi];
        const baseShortlist = shortlistByBase.get(base.key);
        if (!baseShortlist) {
          continue;
        }
        const prevId = preferProvisionalTieBreak ? provisionalAssigned.get(base.key) : undefined;
        for (const [upper, planet] of baseShortlist) {
          const snap = getSnapshot(base, planet);
          // In hybrid mode, do not auto-assign an existing site that cannot fit even 1 copy of
          // the required production buildings without expanding, or that was excluded by the
          // post-vs-pre retrofit average profit guard.
          if (
            !strictExistingOnly &&
            snap.isExistingSite &&
            (snap.areaScale <= EPS || excludedAutoExistingIds?.has(upper))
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
          });
          const ri = rightIndexByUpper.get(upper)!;
          // Tiny stability tie-break in Pass B keeps Pass A assignments on exact score ties.
          const stabilityBonus = prevId === planet.id ? 1e-3 : 0;
          edgeCache.set(`${bi}:${ri}`, scored.breakdown.score + stabilityBonus);
        }
      }

      const matching = solveBipartiteMaxWeightMatching(
        freeBases.length,
        rightNodes.length,
        (bi, ri) => edgeCache.get(`${bi}:${ri}`),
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

    // Pass A: anchor-CX + manual-anchor global economic MCMF.
    const manualOnlyMap = new Map<string, string>([...manualAssigned].map(([k, p]) => [k, p.id]));
    const passAAssigned = runMcmf(manualOnlyMap, links, false);

    // Pass B: directional downstream proximity refinement (upstream bases cluster toward their
    // downstream consumers and terminal anchors without symmetric cross-swap oscillation).
    const hasSupplyLinks =
      bases.length > 1 && [...links.values()].some(neighbors => neighbors.size > 0);
    let finalAssigned = hasSupplyLinks ? runMcmf(passAAssigned, consumers, true) : passAAssigned;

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
        const nextPassA = runMcmf(manualOnlyMap, links, false, excludedAutoExisting);
        finalAssigned = hasSupplyLinks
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

  // Materialize final sorted candidate lists once for the winning anchor CX.
  const candidatesByBase = new Map<string, UnifiedPlanetCandidate[]>();
  const selectedByBase = new Map<string, UnifiedPlanetCandidate | undefined>();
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
        const upper = planet.id.toUpperCase();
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
        const sub = selectPlanetSubset(
          pool,
          req,
          evalCtx,
          blockedOthers,
          [anchorCx],
          requireCogcForAlt,
        );
        for (const item of scoreTopPlanets(req, sub, evalCtx, [anchorCx], {
          limit: topN,
          used: blockedOthers,
          preferCogc: true,
          requireCogcMatch: requireCogcForAlt,
        })) {
          candPlanets.set(item.planet.id.toUpperCase(), item.planet);
        }
      }
    }

    const evaluatedCandidates: UnifiedPlanetCandidate[] = [];
    for (const [upper, planet] of candPlanets) {
      const snap = getSnapshot(base, planet);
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
      });
      evaluatedCandidates.push(
        buildUnifiedCandidate({
          snapshot: snap,
          req,
          evalCtx,
          anchorCx,
          breakdown: scored.breakdown,
          cxJumps: scored.cxJumps,
          chainAvgJumps: scored.chainAvgJumps,
          terminalJumps: scored.terminalJumps,
          isManualSelection: manualPlanet !== undefined && upper === manualPlanet.id.toUpperCase(),
        }),
      );
    }

    evaluatedCandidates.sort((a, b) => {
      if (a.isManualSelection !== b.isManualSelection) {
        return a.isManualSelection ? -1 : 1;
      }
      return (b.economicScore ?? b.score) - (a.economicScore ?? a.score);
    });

    // Keep: picked candidate + all eligible existing sites + topN new planets (sorted by economicScore).
    const finalList: UnifiedPlanetCandidate[] = [];
    let newCount = 0;
    for (const cand of evaluatedCandidates) {
      const upper = cand.planet.id.toUpperCase();
      const isPicked = pickedUpper !== undefined && upper === pickedUpper;
      if (isPicked || cand.isExistingSite === true) {
        finalList.push(cand);
      } else if (newCount < topN) {
        finalList.push(cand);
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
    avgCxJumps: jumps.length > 0 ? jumps.reduce((a, b) => a + b, 0) / jumps.length : undefined,
    warnings,
    diagnostics,
    unmatchedBaseKeys,
    unusedSiteIds,
  };
}
