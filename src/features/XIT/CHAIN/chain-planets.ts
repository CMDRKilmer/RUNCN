import { envMaterials, type PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import {
  BUILDING_DEGRADATION_DAYS,
  calcFertilityFactor,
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
  addRecipeFlows,
  calcBuildingCogcFactor,
  calcProductionCashflow,
  calcUnabsorbableSurplusValue,
  cogcCodeToProgramType,
  cogcProgramTypeToCode,
  collectBuildingWorkforceCogcs,
  computeGroupRecipeRatios,
  isCorporateHqPlanet,
  resolveDualIndustryPlanetCogc,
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
  popr?: Readonly<Record<string, Workforce>>;
  manualSelections?: Readonly<Record<string, string>>;
}
interface EvalCtx {
  pool?: IndexedPlanetPool;
  details: Readonly<Partial<Record<string, PlanetDetail>>>;
  planetEnvs?: Readonly<Partial<Record<string, PlanetEnvironment>>>;
  popr: Readonly<Partial<Record<string, Workforce>>>;
  options: PlanetRecommendationOptions;
  corporateHqPlanetId?: string;
}
interface SiteReq {
  extracts: readonly string[];
  extractTypes?: Readonly<Record<string, ExtractableResourceType>>;
  hasFarming: boolean;
  cogcIndustry?: string;
  hasGasExtraction?: boolean;
  inferGas?: boolean;
  wf?: ChainPlannedBase['requiredWorkforce'];
}
interface Scored {
  planet: SearchPlanet;
  score: number;
  cxJumps: number | undefined;
  chainAvgJumps: number | undefined;
  terminalJumps?: number;
  cogcMatched: boolean;
  cogcActive: boolean;
}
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
  ownedIds: ReadonlySet<string>;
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
  const e = ctx.planetEnvs?.[p.id];
  const d = ctx.details[p.id];
  return !e && !d && m
    ? rt
      ? m.resourceFactorByTyped.get(`${t}:${rt}`)
      : m.resourceFactorByTicker.get(t)
    : estimateResourceFactor(p, t, d, e, rt);
};

export function getPlanetActiveCogcIndustries(p: SearchPlanet, env?: PlanetEnvironment): string[] {
  if (env?.cogcPrograms !== undefined) {
    const code = cogcProgramTypeToCode(getActiveCogcProgram(env, Date.now()));
    return code ? [code] : [];
  }
  return p.cogcStatus === 'ON_STRIKE'
    ? []
    : [
        ...new Set(
          p.cogcPrograms.map(cogcProgramTypeToCode).filter((c): c is string => Boolean(c)),
        ),
      ];
}

const isCogcMatched = (p: SearchPlanet, reqProg: string | undefined, env?: PlanetEnvironment) =>
  reqProg === undefined
    ? true
    : env?.cogcPrograms !== undefined
      ? getActiveCogcProgram(env, Date.now()) === reqProg
      : p.cogcStatus !== 'ON_STRIKE' && p.cogcPrograms.includes(reqProg);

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
    (!req.hasFarming || isFertilePlanet(p, ctx.planetEnvs?.[p.id])) &&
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
    cogcIndustries: getPlanetActiveCogcIndustries(planet, env),
    hasCorporateHq: isCorporateHqPlanet(planet.id, corporateHqPlanetId) || undefined,
  };
}

export function buildIndexedPlanetPool(
  planets: readonly SearchPlanet[],
  options: PlanetRecommendationOptions,
): IndexedPlanetPool {
  const ownedIds = new Set((options.ownedPlanetIds ?? []).map(id => id.toUpperCase()));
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
    planetById.set(p.id, p);
    const upperId = p.id.toUpperCase();
    if (!planetById.has(upperId)) {
      planetById.set(upperId, p);
    }
    const plots = freePlots(p);
    const isNormalEnv = isNormalPlanetEnv(p);
    const cxJumps = jumpsFor(p.id);
    const owned = ownedIds.has(p.id.toUpperCase());
    if (
      (plots < 1 && !owned) ||
      (!options.allowGasPlanets && !p.surface) ||
      (options.normalEnvOnly && !isNormalEnv) ||
      (hasMax && (!cxJumps || !cxs.some(cx => cxJumps[cx] <= options.maxCxJumps!)))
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
    if (p.cogcStatus !== 'ON_STRIKE') {
      for (const prog of p.cogcPrograms) {
        pushMap(byProgram, prog, p);
      }
    }
  }
  return {
    ownedIds,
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
) {
  const hard = collectHardLists(pool, req);
  if (!hard) {
    return [];
  }
  const reqProg = cogcCodeToProgramType(req.cogcIndustry);
  const addOwned = (list: SearchPlanet[]) => {
    if (pool.ownedIds.size === 0) {
      return list;
    }
    const seen = new Set(list.map(p => p.id));
    const extra: SearchPlanet[] = [];
    for (const id of pool.ownedIds) {
      if (seen.has(id) || usedIds?.has(id)) {
        continue;
      }
      const planet = pool.planetById.get(id) ?? pool.planetById.get(id.toUpperCase());
      if (
        planet &&
        matchesReq(planet, req, ctx) &&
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
  const progList = reqProg !== undefined ? pool.byProgram.get(reqProg) : undefined;
  if (reqProg !== undefined && progList && progList.length > 0) {
    const narrow = hard.length > 0 && hard[0].length < progList.length ? hard[0] : progList;
    const hasMax =
      cxs !== undefined &&
      ctx.options.maxCxJumps !== undefined &&
      Number.isFinite(ctx.options.maxCxJumps);
    const exact = narrow.filter(p => {
      const wf = ctx.popr[p.id];
      const d = hasMax ? minCxJump(pool.metaById.get(p.id)?.cxJumps ?? jumpsFor(p.id), cxs) : 0;
      return (
        !usedIds?.has(p.id) &&
        isCogcMatched(p, reqProg, ctx.planetEnvs?.[p.id]) &&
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
  } = {},
): Scored[] {
  const { pool, details, planetEnvs, popr, options } = ctx;
  const { limit = 1, used, neighbors = [], terminalDistanceMap, preferCogc = true } = opts;
  const reqProg = cogcCodeToProgramType(req.cogcIndustry);
  const hasMax = options.maxCxJumps !== undefined && Number.isFinite(options.maxCxJumps);
  const extLen = req.extracts.length;
  const hasGasReq =
    req.hasGasExtraction === true ||
    (req.extractTypes !== undefined && req.extracts.some(r => req.extractTypes![r] === 'GASEOUS'));
  const cap = Math.max(1, limit);
  const topK: Scored[] = [];
  const mustKeep: Scored[] = [];
  const ownedFallback = pool
    ? undefined
    : new Set((options.ownedPlanetIds ?? []).map(id => id.toUpperCase()));
  let onlyCogc = false;

  for (const planet of planets) {
    const pid = planet.id;
    if (used?.has(pid)) {
      continue;
    }
    const meta = pool?.metaById.get(pid);
    const plots = meta ? meta.plots : freePlots(planet);
    const owned = pool
      ? pool.ownedIds.has(pid.toUpperCase())
      : ownedFallback!.has(pid.toUpperCase());
    const env = planetEnvs?.[pid];
    const wf = popr[pid];
    const cxJumps = minCxJump(meta ? meta.cxJumps : jumpsFor(pid), cxs);
    const cogcMatched = isCogcMatched(planet, reqProg, env);
    if (
      (onlyCogc && !cogcMatched && !owned) ||
      (plots < 1 && !owned) ||
      (!options.allowGasPlanets && !planet.surface) ||
      (options.normalEnvOnly && !(meta ? meta.isNormalEnv : isNormalPlanetEnv(planet))) ||
      (req.hasFarming && !isFertilePlanet(planet, env)) ||
      (options.requireUnemployedWorkforce &&
        (!wf || (req.wf !== undefined && !hasWf(req.wf, wf)))) ||
      (hasMax && (cxJumps === undefined || cxJumps > options.maxCxJumps!))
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
    if (preferCogc && reqProg !== undefined && cogcMatched && !onlyCogc) {
      onlyCogc = true;
      topK.length = 0;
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
    const cogcActive =
      cogcMatched && (env?.cogcPrograms !== undefined || planet.cogcStatus === 'ACTIVE');
    const hasGas =
      hasGasReq ||
      (req.inferGas === true &&
        extLen > 0 &&
        req.extracts.some(r =>
          planet.resources.some(pr => pr.ticker === r && pr.type === 'GASEOUS'),
        ));
    const det = details[pid];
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
      (plots < 1 ? 30 : 0) +
      (wf && req.wf ? (hasWf(req.wf, wf) ? 8 : -10) : 0);

    const item: Scored = {
      planet,
      score,
      cxJumps,
      chainAvgJumps,
      terminalJumps,
      cogcMatched,
      cogcActive,
    };
    if (topK.length < cap || score > topK[topK.length - 1].score) {
      topK.push(item);
      topK.sort((a, b) => b.score - a.score);
      if (topK.length > cap) {
        topK.pop();
      }
    }
    if (owned) {
      mustKeep.push(item);
    }
  }
  const combined = new Map<string, Scored>();
  for (const item of mustKeep) {
    combined.set(item.planet.id, item);
  }
  for (const item of topK) {
    combined.set(item.planet.id, item);
  }
  const preferMatched = preferCogc && onlyCogc;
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
): ChainPlanetCandidate {
  const { planet, score, cxJumps, chainAvgJumps, terminalJumps, cogcMatched, cogcActive } = item;
  const meta = ctx.pool?.metaById.get(planet.id);
  const detail = ctx.details[planet.id];
  const env = ctx.planetEnvs?.[planet.id];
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
    envTags: meta ? meta.envTags : getPlanetEnvTags(planet),
    isNormalEnv: meta ? meta.isNormalEnv : isNormalPlanetEnv(planet),
    fertilityPercent: isFertilePlanet(planet, env)
      ? Math.round(calcFertilityFactor('FRM', env?.fertility ?? planet.fertility) * 100)
      : undefined,
    resourceFactors,
    missingResources,
    warnings: [
      plots < 1 ? '无空位（已有基地）' : '',
      !cogcMatched ? '无匹配 CoGC' : planet.cogcStatus === 'ON_STRIKE' ? 'CoGC 罢工' : '',
      missingResources.length > 0 ? `缺少矿藏：${missingResources.join('/')}` : '',
      wf && req.wf && !hasWf(req.wf, wf) ? '失业人口不足' : '',
    ].filter(Boolean),
    score,
  };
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

export function createPlanetConstraints(
  params: PoolParams & {
    options: PlanetRecommendationOptions;
    pinnedSites?: ReadonlyMap<string, ChainBaseSiteSpec>;
    corporateHqPlanetId?: string;
  },
): ChainPlanetConstraints {
  const { planets, options, pinnedSites, corporateHqPlanetId } = params;
  const details: Readonly<Partial<Record<string, PlanetDetail>>> = params.details ?? {};
  const planetEnvs: Readonly<Partial<Record<string, PlanetEnvironment>>> = params.planetEnvs ?? {};
  const popr: Readonly<Partial<Record<string, Workforce>>> = params.popr ?? {};
  const manual: Readonly<Partial<Record<string, string>>> = params.manualSelections ?? {};
  const pool = params.pool ?? buildIndexedPlanetPool(planets, options);
  const ctx: EvalCtx = { pool, details, planetEnvs, popr, options, corporateHqPlanetId };
  const cxs = cxListFor(options.anchorExchange);
  const cache = new Map<string, ChainBaseSiteSpec | null>();
  const hasPopr = (list?: readonly SearchPlanet[]) =>
    Boolean(
      list &&
      list.length > 0 &&
      (!options.requireUnemployedWorkforce || list.some(p => popr[p.id] !== undefined)),
    );

  return {
    hasResource: (t, rt) =>
      hasPopr(rt ? pool.byTypedResource.get(`${t}:${rt}`) : pool.byResource.get(t)),
    hasFertilePlanet: () => hasPopr(pool.fertile),
    hasCogcProgram: prog => (pool.byProgram.get(prog)?.length ?? 0) > 0,
    resolveSite({ extractsResources, resourceTypes, hasFarming, cogcIndustry, baseKey }) {
      if (baseKey !== undefined) {
        const pin = pinnedSites?.get(baseKey);
        if (
          pin &&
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
        const mp = mPid ? pool.planetById.get(mPid) : undefined;
        const ms = mp
          ? buildSiteSpec(
              mp,
              extractsResources,
              hasFarming,
              resourceTypes,
              details[mp.id],
              planetEnvs[mp.id],
              corporateHqPlanetId,
            )
          : undefined;
        if (ms) {
          return ms;
        }
      }
      if (extractsResources.length === 0 && !hasFarming) {
        return undefined;
      }
      const sorted = [...extractsResources].sort();
      const key = `${sorted.map(r => `${r}:${resourceTypes?.[r] ?? ''}`).join(',')}|${hasFarming ? 1 : 0}|${cogcIndustry ?? ''}`;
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
      const top = scoreTop(req, selectSubset(pool, req, ctx, undefined, cxs), ctx, cxs);
      const spec =
        top.length > 0
          ? buildSiteSpec(
              top[0].planet,
              sorted,
              hasFarming,
              resourceTypes,
              details[top[0].planet.id],
              planetEnvs[top[0].planet.id],
              corporateHqPlanetId,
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
  const planetEnvs: Readonly<Partial<Record<string, PlanetEnvironment>>> = params.planetEnvs ?? {};
  const manual = params.manualSelections ?? {};
  if (bases.length === 0 || planets.length === 0) {
    return {
      anchorCx: (options.anchorExchange === 'UNIVERSE'
        ? 'IC1'
        : options.anchorExchange) as ExchangeCode,
      candidatesByBase: new Map<string, ChainPlanetCandidate[]>(),
      selectedByBase: new Map<string, ChainPlanetCandidate | undefined>(),
      avgCxJumps: undefined,
    };
  }
  const pool = params.pool ?? buildIndexedPlanetPool(planets, options);
  const ctx: EvalCtx = { pool, details, planetEnvs, popr, options, corporateHqPlanetId };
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
        for (const inp of l.option.recipe.Inputs) {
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

  const metaByBase = new Map(
    bases.map(b => {
      const req: SiteReq = {
        extracts: b.extractsResources,
        extractTypes: b.extractResourceTypes,
        hasFarming: b.hasFarming,
        cogcIndustry: b.cogcIndustry,
        hasGasExtraction: b.production.some(g => g.building.Ticker === 'COL'),
        wf: b.requiredWorkforce,
      };
      const reqProg = cogcCodeToProgramType(b.cogcIndustry);
      const hl = collectHardLists(pool, req);
      const hardCount = !hl ? 0 : hl.length > 0 ? hl[0].length : pool.allBuildable.length;
      const exactIds = selectSubset(pool, req, ctx)
        .filter(p => matchesReq(p, req, ctx) && isCogcMatched(p, reqProg, planetEnvs[p.id]))
        .map(p => p.id);
      return [b.key, { req, exactIds, hardCount }] as const;
    }),
  );

  let best:
    | {
        anchorCx: ExchangeCode;
        candidatesByBase: Map<string, ChainPlanetCandidate[]>;
        selectedByBase: Map<string, ChainPlanetCandidate | undefined>;
        totalScore: number;
      }
    | undefined;
  for (const anchorCx of cxListFor(options.anchorExchange)) {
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
    for (const [k, pid] of Object.entries(manual)) {
      const m = pid && !used.has(pid) ? metaByBase.get(k) : undefined;
      const p = m ? pool.planetById.get(pid) : undefined;
      if (m && p && matchesReq(p, m.req, ctx)) {
        assigned.set(k, pid);
        used.add(pid);
        if (terminalKeys.has(k)) {
          addTerminalDistance(pid);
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
        const exact = assigned.has(k) ? -1 : m.exactIds.filter(id => !used.has(id)).length;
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
        blocked.delete(manPid);
      }
      const neighbors = [...(links.get(base.key) ?? [])]
        .map(nKey => assigned.get(nKey))
        .map(pid => (pid ? getSystemDistanceMap(systemOfPlanet(pid)) : undefined))
        .filter((dm): dm is ReadonlyMap<string, number> => dm !== undefined);
      const list = scoreTop(
        req,
        selectSubset(pool, req, ctx, blocked, [anchorCx]),
        ctx,
        [anchorCx],
        {
          limit: topN,
          used: blocked,
          neighbors,
          terminalDistanceMap,
        },
      ).map(item => toCandidate(item, req, ctx, anchorCx));
      let picked = manPid ? list.find(x => x.planet.id === manPid) : undefined;
      if (manPid && !picked) {
        const mp = pool.planetById.get(manPid);
        if (mp && matchesReq(mp, req, ctx)) {
          const rCtx: EvalCtx = { ...ctx, pool: undefined, options: { ...options, ...RELAXED } };
          const s = scoreTop(req, [mp], rCtx, [anchorCx], { neighbors, terminalDistanceMap });
          if (s.length > 0) {
            picked = toCandidate(s[0], req, rCtx, anchorCx);
            list.unshift(picked);
          }
        }
      }
      const corpHqPid = corporateHqPlanetId?.trim().toUpperCase();
      if (
        corpHqPid &&
        !blocked.has(corpHqPid) &&
        !list.some(x => x.planet.id.toUpperCase() === corpHqPid)
      ) {
        const cp =
          pool.planetById.get(corpHqPid) ?? planets.find(p => p.id.toUpperCase() === corpHqPid);
        if (cp && matchesReq(cp, req, ctx)) {
          const rCtx: EvalCtx = { ...ctx, pool: undefined, options: { ...options, ...RELAXED } };
          const s = scoreTop(req, [cp], rCtx, [anchorCx], { neighbors, terminalDistanceMap });
          if (s.length > 0) {
            list.push(toCandidate(s[0], req, rCtx, anchorCx));
          }
        }
      }
      picked ??= list.length > 0 ? list[0] : undefined;
      candidatesByBase.set(base.key, list);
      selectedByBase.set(base.key, picked);
      if (picked) {
        assigned.set(base.key, picked.planet.id);
        used.add(picked.planet.id);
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
  return {
    anchorCx: best!.anchorCx,
    candidatesByBase: best!.candidatesByBase,
    selectedByBase: best!.selectedByBase,
    avgCxJumps: jumps.length > 0 ? jumps.reduce((a, b) => a + b, 0) / jumps.length : undefined,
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
  const popr = params.popr ?? {};
  const manual = params.manualSelections ?? {};
  const sharedPool = params.pool ?? buildIndexedPlanetPool(planets, planetOptions);
  const hasManual =
    (config.baseEdits !== undefined && Object.keys(config.baseEdits).length > 0) ||
    Object.keys(config.stoOverrides).length > 0 ||
    Object.values(manual).some(Boolean);
  const common = { planets, pool: sharedPool, details, planetEnvs, popr };
  const runPlan = (
    pinned?: ReadonlyMap<string, ChainBaseSiteSpec>,
    routeId?: string,
    pinOnly?: string,
  ) =>
    planIndustrialChain({
      catalog,
      workforceNeeds,
      extractableResources,
      economics,
      config,
      planetConstraints: createPlanetConstraints({
        ...common,
        options: planetOptions,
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
      options: planetOptions,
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
  let needsSync = false;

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
      planetEnvs[picked.planet.id],
      config.corporateHqPlanetId,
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
    const cogcDiff =
      (b.isHybridMining || inds.size > 1) &&
      resolveDualIndustryPlanetCogc(
        b.cogcIndustry,
        spec,
        inds,
        collectBuildingWorkforceCogcs(b.production.filter(g => g.count > 0).map(g => g.building)),
      ) !== b.cogcIndustry;
    const corpHqDiff = Boolean(spec.hasCorporateHq) !== Boolean(b.hasCorporateHq);
    if (fertDiff || resDiff || cogcDiff || corpHqDiff) {
      needsSync = true;
    }
  }

  if (needsSync && pinned.size > 0) {
    const routeId = selectedRouteId ?? plan.selectedRouteId;
    const synced = runPlan(pinned, routeId, routeId);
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
      if (pid && merged[k] === undefined && !claimed.has(pid)) {
        merged[k] = pid;
        claimed.add(pid);
      }
    }
    recommendation = runRec(plan.bases, merged);
  }
  return { plan, recommendation };
}

export function evaluateBaseOnPlanet(params: {
  base: ChainPlannedBase;
  planet: SearchPlanet;
  detail?: PlanetDetail;
  planetEnv?: PlanetEnvironment;
  marketCurrency?: string;
  allowAnyFeeCurrency?: boolean;
  buildingByTicker: ReadonlyMap<string, FioBuilding>;
  economics: ChainEconomics;
  config: ChainConfig;
  includeRealFertility: boolean;
}): ChainBaseRealEvaluation {
  const {
    base,
    planet,
    detail,
    planetEnv,
    buildingByTicker,
    economics,
    config,
    marketCurrency,
    allowAnyFeeCurrency = false,
    includeRealFertility,
  } = params;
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
  const cogcMatched = isCogcMatched(planet, cogcCodeToProgramType(base.cogcIndustry), planetEnv);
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
    const cogcScale = assumed > 1 && !cogcMatched ? 1 / assumed : 1;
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
        const batches =
          isFarm && g.fertilityFactor <= 0 && targetFert > 0 && line.option.recipe.DurationMs > 0
            ? ((DAY_MS * g.efficiency * targetFert * cogcScale * corpHqScale) /
                line.option.recipe.DurationMs) *
              g.count *
              line.orderShare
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
  ) =>
    opt.isExtraction
      ? rs.findIndex(r => r.Outputs.some(o => o.CommodityTicker === opt.outputTicker))
      : opt.recipeIdx;
  const buildings: PlannedBuilding[] = [
    { ticker: 'CM', count: 1, recipes: [] },
    ...base.production
      .filter(g => g.count > 0)
      .map(g => {
        const rs = getPlanetRecipes(g.building, planetEnv);
        const active = g.lines.length > 1 ? g.lines.filter(l => l.dailyBatches > 1e-6) : g.lines;
        const ratios =
          g.lines.length > 1
            ? computeGroupRecipeRatios(active, DEFAULT_CHAIN_QUEUE_SLOTS)
            : [g.count];
        return {
          ticker: g.building.Ticker,
          count: g.count,
          recipes: active.map((l, i) => ({
            recipeIdx: idxOf(l.option, rs),
            count: ratios[i] ?? 1,
          })),
        };
      }),
    ...base.housing.map(h => ({ ticker: h.ticker, count: h.count, recipes: [] })),
    ...(base.stoCount > 0 ? [{ ticker: 'STO', count: base.stoCount, recipes: [] }] : []),
  ];
  return {
    id: crypto.randomUUID(),
    name: planName,
    savedAt: Date.now(),
    planet: planetId,
    permits: Math.max(1, Math.ceil(base.area / 500)),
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
