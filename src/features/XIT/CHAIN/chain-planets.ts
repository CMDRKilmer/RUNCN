import { envMaterials, type PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import {
  BUILDING_DEGRADATION_DAYS,
  calcFertilityFactor,
  getPlanProductionFees,
  sumProductionFeesForMarket,
  type ProductionFeeLine,
} from '@src/features/XIT/PLAN/plan-production';
import { getPlanetRecipes, type PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import type { PlannedBuilding } from '@src/features/XIT/PLAN/tile-state';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import {
  freePlots,
  type PlanetDetail,
  type SearchPlanet,
  type Workforce,
} from '@src/features/XIT/PSEARCH/psearch-index';
import {
  CX_SYSTEMS,
  jumpsFor,
  jumpsToSystem,
  systemOfPlanet,
  type ExchangeCode,
} from '@src/features/XIT/PSEARCH/psearch-jumps';
import { calcRecipeBatchMargin, STANDARD_ROCKY_ENV } from './chain-packer';
import { buildExtractionRecipe } from './chain-recipes';
import { computeBaseStorage } from './chain-storage';
import type {
  ChainBaseRealEvaluation,
  ChainConfig,
  ChainEconomics,
  ChainPlanetCandidate,
  ChainPlannedBase,
  PlanetRecommendationOptions,
} from './chain-types';

const DAY_MS = 86_400_000;
const BASE_DAILY_BY_TYPE: Record<string, number> = {
  MINERAL: 70,
  LIQUID: 70,
  GASEOUS: 60,
};
const CX_CODES = Object.keys(CX_SYSTEMS) as ExchangeCode[];

export function planetToSyntheticEnv(planet: SearchPlanet): PlanetEnv {
  return {
    surface: planet.surface,
    gravity: planet.gravity === 'LOW' ? 0.1 : planet.gravity === 'HIGH' ? 3.0 : 1.0,
    pressure: planet.pressure === 'LOW' ? 0.1 : planet.pressure === 'HIGH' ? 3.0 : 1.0,
    temperature: planet.temperature === 'LOW' ? -50 : planet.temperature === 'HIGH' ? 100 : 20,
  };
}

export function getPlanetEnvTags(planet: SearchPlanet): string[] {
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
  return tags.length === 0 ? ['三正常'] : tags;
}

export function isNormalPlanetEnv(planet: SearchPlanet): boolean {
  return (
    planet.surface &&
    planet.gravity === 'NORMAL' &&
    planet.pressure === 'NORMAL' &&
    planet.temperature === 'NORMAL'
  );
}

function estimateResourceFactor(
  planet: SearchPlanet,
  ticker: string,
  detail?: PlanetDetail,
): number | undefined {
  const exact = detail?.factors[ticker];
  if (exact !== undefined && Number.isFinite(exact) && exact > 0) {
    return exact;
  }
  const hit = planet.resources.find(r => r.ticker === ticker && r.maxDaily > 0);
  if (hit === undefined) {
    return undefined;
  }
  const baseDaily = BASE_DAILY_BY_TYPE[hit.type] ?? 70;
  // 索引里的 daily 是 100% 基础日产（或近似满编日产），兜底按 maxDaily 估算相对丰度
  const rawDaily = hit.daily > 0 ? hit.daily : hit.maxDaily;
  return Math.max(0.01, Math.min(1.5, rawDaily / baseDaily));
}

function planetHasResource(planet: SearchPlanet, ticker: string): boolean {
  return planet.resources.some(r => r.ticker === ticker && r.maxDaily > 0);
}

function hasEnoughUnemployed(base: ChainPlannedBase, wf: Workforce): boolean {
  return (
    wf.pioneer >= base.requiredWorkforce.Pioneers &&
    wf.settler >= base.requiredWorkforce.Settlers &&
    wf.technician >= base.requiredWorkforce.Technicians &&
    wf.engineer >= base.requiredWorkforce.Engineers &&
    wf.scientist >= base.requiredWorkforce.Scientists
  );
}

function envPenaltyScore(planet: SearchPlanet): number {
  let penalty = 0;
  if (!planet.surface) {
    penalty += 45;
  }
  // 低压（SEA × 面积）与低温（INS × 10 × 面积）按面积放大的建材成本远高于固定件
  if (planet.pressure === 'LOW') {
    penalty += 22;
  } else if (planet.pressure === 'HIGH') {
    penalty += 8;
  }
  if (planet.temperature === 'LOW') {
    penalty += 22;
  } else if (planet.temperature === 'HIGH') {
    penalty += 8;
  }
  if (planet.gravity === 'LOW') {
    penalty += 8;
  } else if (planet.gravity === 'HIGH') {
    penalty += 8;
  }
  return penalty;
}

/**
 * 构建基地间的直接上下游连接表（用于产业链集群选址：相连基地优先同星系/短跳数）。
 */
function buildBaseConnections(bases: readonly ChainPlannedBase[]): Map<string, Set<string>> {
  const producersByTicker = new Map<string, string[]>();
  for (const base of bases) {
    for (const ticker of base.producedTickers) {
      const list = producersByTicker.get(ticker) ?? [];
      list.push(base.key);
      producersByTicker.set(ticker, list);
    }
  }
  const links = new Map<string, Set<string>>();
  for (const base of bases) {
    links.set(base.key, new Set());
  }
  for (const base of bases) {
    for (const group of base.production) {
      for (const line of group.lines) {
        for (const inp of line.option.recipe.Inputs) {
          if (!inp.CommodityTicker || inp.Amount <= 0) {
            continue;
          }
          for (const supplierKey of producersByTicker.get(inp.CommodityTicker) ?? []) {
            if (supplierKey === base.key) {
              continue;
            }
            links.get(base.key)!.add(supplierKey);
            links.get(supplierKey)!.add(base.key);
          }
        }
      }
    }
  }
  return links;
}

function scoreCandidatesForBase(params: {
  base: ChainPlannedBase;
  planets: readonly SearchPlanet[];
  details: Readonly<Record<string, PlanetDetail>>;
  popr: Readonly<Record<string, Workforce>>;
  anchorCx: ExchangeCode;
  options: PlanetRecommendationOptions;
  usedPlanetIds: ReadonlySet<string>;
  neighborPlanetIds: readonly string[];
  limit: number;
}): ChainPlanetCandidate[] {
  const {
    base,
    planets,
    details,
    popr,
    anchorCx,
    options,
    usedPlanetIds,
    neighborPlanetIds,
    limit,
  } = params;
  const requiredProgram =
    base.cogcIndustry !== '' && base.cogcIndustry !== 'GENERAL'
      ? `ADVERTISING_${base.cogcIndustry}`
      : undefined;
  const neighborSystems = neighborPlanetIds.map(id => systemOfPlanet(id));

  // 先做宽松硬过滤（保留降级余地，避免稀有混合矿星返回空列表）
  const basePool: SearchPlanet[] = [];
  for (const planet of planets) {
    if (usedPlanetIds.has(planet.id)) {
      continue;
    }
    if (freePlots(planet) < 1) {
      continue;
    }
    if (!options.allowGasPlanets && !planet.surface) {
      continue;
    }
    if (options.normalEnvOnly && !isNormalPlanetEnv(planet)) {
      continue;
    }
    if (base.hasFarming && planet.fertility < 0) {
      continue;
    }
    if (options.requireUnemployedWorkforce) {
      const wf = popr[planet.id];
      if (wf === undefined || !hasEnoughUnemployed(base, wf)) {
        continue;
      }
    }
    if (options.maxCxJumps !== undefined && Number.isFinite(options.maxCxJumps)) {
      const cxJump = jumpsFor(planet.id)?.[anchorCx];
      if (cxJump === undefined || cxJump > options.maxCxJumps) {
        continue;
      }
    }
    basePool.push(planet);
  }

  // 对有开采需求的基地：优先全覆盖所需矿藏，其次至少覆盖部分矿藏
  let filteredPool = basePool;
  if (base.extractsResources.length > 0) {
    const fullMatch = basePool.filter(p =>
      base.extractsResources.every(ticker => planetHasResource(p, ticker)),
    );
    if (fullMatch.length > 0) {
      filteredPool = fullMatch;
    } else {
      const partialMatch = basePool.filter(p =>
        base.extractsResources.some(ticker => planetHasResource(p, ticker)),
      );
      if (partialMatch.length > 0) {
        filteredPool = partialMatch;
      }
    }
  }

  // 若有严格匹配 CoGC 且未罢工的星球，优先只在匹配池里选；否则降级到全池并标警告
  if (requiredProgram !== undefined) {
    const cogcPool = filteredPool.filter(
      p => p.cogcStatus !== 'ON_STRIKE' && p.cogcPrograms.includes(requiredProgram),
    );
    if (cogcPool.length > 0) {
      filteredPool = cogcPool;
    }
  }

  const scored: ChainPlanetCandidate[] = [];
  for (const planet of filteredPool) {
    const detail = details[planet.id];
    const facilities = detail?.facilities ?? {
      hasLocalMarket: planet.hasLocalMarket,
      hasCogc: planet.hasCogc,
      hasWarehouse: planet.hasWarehouse,
      hasAdm: planet.hasAdm,
      hasShipyard: planet.hasShipyard,
    };
    const plots = freePlots(planet);
    const cogcMatched =
      requiredProgram === undefined ||
      (planet.cogcStatus !== 'ON_STRIKE' && planet.cogcPrograms.includes(requiredProgram));
    const cogcActive = cogcMatched && planet.cogcStatus === 'ACTIVE';
    const cxJumps = jumpsFor(planet.id)?.[anchorCx];

    let chainAvgJumps: number | undefined;
    if (neighborSystems.length > 0) {
      let sum = 0;
      let count = 0;
      for (const sys of neighborSystems) {
        const d = jumpsToSystem(planet.id, sys);
        if (d !== undefined) {
          sum += d;
          count++;
        }
      }
      if (count > 0) {
        chainAvgJumps = sum / count;
      }
    }

    const resourceFactors: Record<string, number> = {};
    const missingResources: string[] = [];
    let avgResourceFactor = 0;
    for (const ticker of base.extractsResources) {
      const factor = estimateResourceFactor(planet, ticker, detail);
      if (factor !== undefined) {
        resourceFactors[ticker] = factor;
        avgResourceFactor += factor;
      } else {
        missingResources.push(ticker);
      }
    }
    if (base.extractsResources.length > 0) {
      avgResourceFactor /= base.extractsResources.length;
    }

    const warnings: string[] = [];
    if (!cogcMatched) {
      warnings.push('无匹配 CoGC');
    } else if (planet.cogcStatus === 'ON_STRIKE') {
      warnings.push('CoGC 罢工');
    }
    if (missingResources.length > 0) {
      warnings.push(`缺少矿藏：${missingResources.join('/')}`);
    }
    const wf = popr[planet.id];
    if (wf !== undefined && !hasEnoughUnemployed(base, wf)) {
      warnings.push('失业人口不足');
    }

    // 综合打分（分项清晰透明）
    let score = 100;
    if (cogcMatched) {
      score += cogcActive ? 60 : 45;
    } else {
      score -= 80;
    }
    score -= missingResources.length * 90;
    if (base.extractsResources.length > 0) {
      score += avgResourceFactor * 60;
    }
    if (base.hasFarming && planet.fertility >= 0) {
      score += planet.fertility * 50;
    }
    if (cxJumps !== undefined) {
      score -= cxJumps * 6.5;
    } else {
      score -= 50;
    }
    if (chainAvgJumps !== undefined) {
      score -= chainAvgJumps * 5.0;
      if (chainAvgJumps === 0) {
        score += 12; // 同星系集群奖励
      }
    }
    score -= envPenaltyScore(planet);
    if (facilities.hasLocalMarket) {
      score += 6;
    }
    if (facilities.hasWarehouse) {
      score += 4;
    }
    score += Math.min(10, plots * 0.5);
    if (wf !== undefined) {
      score += hasEnoughUnemployed(base, wf) ? 8 : -10;
    }

    const fertilityPercent =
      planet.fertility >= 0 ? Math.round((1 + (planet.fertility * 10) / 33) * 100) : undefined;

    scored.push({
      planet,
      detail,
      cxCode: anchorCx,
      cxJumps,
      chainAvgJumps,
      freePlots: plots,
      cogcMatched,
      cogcActive,
      envTags: getPlanetEnvTags(planet),
      isNormalEnv: isNormalPlanetEnv(planet),
      fertilityPercent,
      resourceFactors,
      missingResources,
      warnings,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/**
 * 为农业基地预选最优推荐星球（与 recommendChainPlanets 使用完全一致的筛选与评分口径），
 * 以便主规划引擎直接按推荐星球的真实肥力计算 FRM / ORC 产出、利润与仓储周期。
 */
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

  const syntheticBase: ChainPlannedBase = {
    key: 'probe:AGRICULTURE',
    index: 0,
    label: '农业',
    industry: 'AGRICULTURE',
    industries: ['AGRICULTURE'],
    isHybridMining: false,
    cogcIndustry: 'AGRICULTURE',
    experts: {},
    area: 500,
    maxArea: 500,
    production: [],
    housing: [],
    stoCount: 0,
    stoArea: 0,
    requiredWorkforce: { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
    providedWorkforce: { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
    billedWorkforce: {},
    revenue: 0,
    materialCost: 0,
    workforceCost: 0,
    dailyRepairs: 0,
    dailyProfit: 0,
    buildCost: 0,
    paybackDays: undefined,
    netFlows: new Map(),
    storage: {
      capacityWeight: 2500,
      capacityVolume: 2500,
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
    },
    extractsResources: [],
    hasFarming: true,
    producedTickers: [],
  };

  if (manualPlanetId !== undefined && manualPlanetId !== '') {
    const found = planets.find(p => p.id === manualPlanetId);
    if (found !== undefined && found.fertility >= 0) {
      const anchorCx: ExchangeCode =
        options.anchorExchange === 'UNIVERSE' ? 'IC1' : options.anchorExchange;
      return scoreCandidatesForBase({
        base: syntheticBase,
        planets: [found],
        details,
        popr,
        anchorCx,
        options: {
          ...options,
          maxCxJumps: undefined,
          normalEnvOnly: false,
          allowGasPlanets: true,
          requireUnemployedWorkforce: false,
        },
        usedPlanetIds: new Set(),
        neighborPlanetIds: [],
        limit: 1,
      })[0];
    }
  }

  // 预过滤出可建且有肥力的星球（从 4576 颗直降到约 200 颗）
  const fertilePlanets = planets.filter(
    p =>
      freePlots(p) >= 1 &&
      p.fertility >= 0 &&
      (options.allowGasPlanets || p.surface) &&
      (!options.normalEnvOnly || isNormalPlanetEnv(p)),
  );
  if (fertilePlanets.length === 0) {
    return undefined;
  }

  const cxCandidates: ExchangeCode[] =
    options.anchorExchange === 'UNIVERSE' ? CX_CODES : [options.anchorExchange];
  let best: ChainPlanetCandidate | undefined;
  for (const anchorCx of cxCandidates) {
    const top = scoreCandidatesForBase({
      base: syntheticBase,
      planets: fertilePlanets,
      details,
      popr,
      anchorCx,
      options,
      usedPlanetIds: new Set(),
      neighborPlanetIds: [],
      limit: 1,
    })[0];
    if (top !== undefined && (best === undefined || top.score > best.score)) {
      best = top;
    }
  }
  return best;
}

interface IndexedPlanetPool {
  allBuildable: SearchPlanet[];
  byProgram: Map<string, SearchPlanet[]>;
  byResource: Map<string, SearchPlanet[]>;
  fertile: SearchPlanet[];
}

function buildIndexedPlanetPool(
  planets: readonly SearchPlanet[],
  options: PlanetRecommendationOptions,
): IndexedPlanetPool {
  const allBuildable: SearchPlanet[] = [];
  const byProgram = new Map<string, SearchPlanet[]>();
  const byResource = new Map<string, SearchPlanet[]>();
  const fertile: SearchPlanet[] = [];

  for (const p of planets) {
    if (freePlots(p) < 1) {
      continue;
    }
    if (!options.allowGasPlanets && !p.surface) {
      continue;
    }
    if (options.normalEnvOnly && !isNormalPlanetEnv(p)) {
      continue;
    }
    allBuildable.push(p);
    if (p.fertility >= 0) {
      fertile.push(p);
    }
    if (p.cogcStatus !== 'ON_STRIKE') {
      for (const prog of p.cogcPrograms) {
        let list = byProgram.get(prog);
        if (list === undefined) {
          list = [];
          byProgram.set(prog, list);
        }
        list.push(p);
      }
    }
    for (const res of p.resources) {
      if (res.maxDaily <= 0) {
        continue;
      }
      let list = byResource.get(res.ticker);
      if (list === undefined) {
        list = [];
        byResource.set(res.ticker, list);
      }
      list.push(p);
    }
  }

  return { allBuildable, byProgram, byResource, fertile };
}

function pickSearchSubset(
  pool: IndexedPlanetPool,
  base: ChainPlannedBase,
  usedPlanetIds: ReadonlySet<string>,
): SearchPlanet[] {
  const reqProg =
    base.cogcIndustry !== '' && base.cogcIndustry !== 'GENERAL'
      ? `ADVERTISING_${base.cogcIndustry}`
      : undefined;

  // 若存在精确匹配（矿藏 + CoGC + 肥力）的窄候选集，直接从最小索引表交集取数（从 4576 颗降到几十颗）
  const narrowLists: SearchPlanet[][] = [];
  for (const res of base.extractsResources) {
    const list = pool.byResource.get(res);
    if (list !== undefined) {
      narrowLists.push(list);
    }
  }
  if (reqProg !== undefined) {
    const progList = pool.byProgram.get(reqProg);
    if (progList !== undefined) {
      narrowLists.push(progList);
    }
  }
  if (base.hasFarming) {
    narrowLists.push(pool.fertile);
  }

  if (narrowLists.length > 0) {
    narrowLists.sort((a, b) => a.length - b.length);
    const smallest = narrowLists[0];
    const exact = smallest.filter(p => {
      if (usedPlanetIds.has(p.id)) {
        return false;
      }
      if (base.hasFarming && p.fertility < 0) {
        return false;
      }
      if (
        base.extractsResources.length > 0 &&
        !base.extractsResources.every(t => planetHasResource(p, t))
      ) {
        return false;
      }
      if (
        reqProg !== undefined &&
        (p.cogcStatus === 'ON_STRIKE' || !p.cogcPrograms.includes(reqProg))
      ) {
        return false;
      }
      return true;
    });
    if (exact.length > 0) {
      return exact;
    }
  }

  // 若精确交集为空：对矿藏基地优先从含至少一种目标矿藏的星球中找，否则回退全部可建星
  if (base.extractsResources.length > 0) {
    const unionMap = new Map<string, SearchPlanet>();
    for (const res of base.extractsResources) {
      for (const p of pool.byResource.get(res) ?? []) {
        if (!usedPlanetIds.has(p.id)) {
          unionMap.set(p.id, p);
        }
      }
    }
    if (unionMap.size > 0) {
      return [...unionMap.values()];
    }
  }
  return base.hasFarming ? pool.fertile : pool.allBuildable;
}

/**
 * 为整条产业链的全部基地自动推荐最优星球组合：
 * 1) 先建 CoGC / 矿藏 / 肥力倒排索引，避免对 4576 颗星球反复全表扫描；
 * 2) 按动态 MRV 顺序选址，避免撞星与兜底基地抢星；
 * 3) 若交易所设为 UNIVERSE，自动对比 4 大交易所星域选综合得分最高者。
 */
export function recommendChainPlanets(params: {
  bases: readonly ChainPlannedBase[];
  planets: readonly SearchPlanet[];
  details: Readonly<Record<string, PlanetDetail>>;
  popr: Readonly<Record<string, Workforce>>;
  options: PlanetRecommendationOptions;
  manualSelections?: Readonly<Record<string, string>>;
  topN?: number;
}): {
  anchorCx: ExchangeCode;
  candidatesByBase: Map<string, ChainPlanetCandidate[]>;
  selectedByBase: Map<string, ChainPlanetCandidate | undefined>;
  avgCxJumps: number | undefined;
} {
  const { bases, planets, details, popr, options, manualSelections = {}, topN = 5 } = params;

  if (bases.length === 0 || planets.length === 0) {
    return {
      anchorCx: options.anchorExchange === 'UNIVERSE' ? 'IC1' : options.anchorExchange,
      candidatesByBase: new Map(),
      selectedByBase: new Map(),
      avgCxJumps: undefined,
    };
  }

  const links = buildBaseConnections(bases);
  const pool = buildIndexedPlanetPool(planets, options);

  // 预计算每个基地的精确匹配星球 ID 列表（仅计算一次，MRV 查剩余数量降为 O(|exact|)）
  const exactIdsByBase = new Map<string, string[]>();
  for (const base of bases) {
    const reqProg =
      base.cogcIndustry !== '' && base.cogcIndustry !== 'GENERAL'
        ? `ADVERTISING_${base.cogcIndustry}`
        : undefined;
    const subset = pickSearchSubset(pool, base, new Set());
    const exactIds: string[] = [];
    for (const p of subset) {
      if (base.hasFarming && p.fertility < 0) {
        continue;
      }
      if (
        base.extractsResources.length > 0 &&
        !base.extractsResources.every(t => planetHasResource(p, t))
      ) {
        continue;
      }
      if (
        reqProg !== undefined &&
        (p.cogcStatus === 'ON_STRIKE' || !p.cogcPrograms.includes(reqProg))
      ) {
        continue;
      }
      exactIds.push(p.id);
    }
    exactIdsByBase.set(base.key, exactIds);
  }

  const remainingExactMatches = (base: ChainPlannedBase, blocked: ReadonlySet<string>): number => {
    const ids = exactIdsByBase.get(base.key);
    if (ids === undefined || ids.length === 0) {
      return 0;
    }
    let count = 0;
    for (const id of ids) {
      if (!blocked.has(id)) {
        count++;
      }
    }
    return count;
  };

  const cxCandidates: ExchangeCode[] =
    options.anchorExchange === 'UNIVERSE' ? CX_CODES : [options.anchorExchange];

  let bestResult:
    | {
        anchorCx: ExchangeCode;
        candidatesByBase: Map<string, ChainPlanetCandidate[]>;
        selectedByBase: Map<string, ChainPlanetCandidate | undefined>;
        totalScore: number;
      }
    | undefined;

  const planetById = new Map<string, SearchPlanet>();
  for (const p of planets) {
    planetById.set(p.id, p);
  }

  for (const anchorCx of cxCandidates) {
    const usedPlanetIds = new Set<string>();
    const assignedPlanetId = new Map<string, string>();
    const candidatesByBase = new Map<string, ChainPlanetCandidate[]>();
    const selectedByBase = new Map<string, ChainPlanetCandidate | undefined>();
    let totalScore = 0;

    // 先登记用户手动选定的星球，避免其他基地撞星
    for (const [baseKey, pid] of Object.entries(manualSelections)) {
      if (pid && planetById.has(pid)) {
        assignedPlanetId.set(baseKey, pid);
        usedPlanetIds.add(pid);
      }
    }

    const remainingBases = [...bases];
    while (remainingBases.length > 0) {
      let bestIdx = 0;
      let bestRank = Number.MAX_SAFE_INTEGER;
      for (let i = 0; i < remainingBases.length; i++) {
        const b = remainingBases[i];
        const manualPidB = manualSelections[b.key];
        const blk = new Set(usedPlanetIds);
        if (manualPidB) {
          blk.delete(manualPidB);
        }
        const exact = remainingExactMatches(b, blk);
        const rank = manualPidB ? -1 : exact === 0 ? Number.MAX_SAFE_INTEGER : exact;
        if (rank < bestRank) {
          bestRank = rank;
          bestIdx = i;
        }
      }
      const base = remainingBases.splice(bestIdx, 1)[0];
      const manualPid = manualSelections[base.key];
      // 评估当前基地时，排除其他基地已占用的星球（但不排除自己手动选的）
      const blocked = new Set(usedPlanetIds);
      if (manualPid) {
        blocked.delete(manualPid);
      }

      const neighborPlanetIds: string[] = [];
      for (const nKey of links.get(base.key) ?? []) {
        const pid = assignedPlanetId.get(nKey);
        if (pid !== undefined) {
          neighborPlanetIds.push(pid);
        }
      }

      const subset = pickSearchSubset(pool, base, blocked);
      const list = scoreCandidatesForBase({
        base,
        planets: subset,
        details,
        popr,
        anchorCx,
        options,
        usedPlanetIds: blocked,
        neighborPlanetIds,
        limit: topN,
      });

      // 若用户手动选了某个星球但不在 Top N 中，单独评一次并置顶
      let picked: ChainPlanetCandidate | undefined;
      if (manualPid) {
        picked = list.find(x => x.planet.id === manualPid);
        if (picked === undefined) {
          const manualPlanet = planetById.get(manualPid);
          if (manualPlanet !== undefined) {
            const single = scoreCandidatesForBase({
              base,
              planets: [manualPlanet],
              details,
              popr,
              anchorCx,
              options: {
                ...options,
                maxCxJumps: undefined,
                normalEnvOnly: false,
                allowGasPlanets: true,
                requireUnemployedWorkforce: false,
              },
              usedPlanetIds: new Set(),
              neighborPlanetIds,
              limit: 1,
            })[0];
            if (single !== undefined) {
              picked = single;
              list.unshift(single);
            }
          }
        }
      }
      if (picked === undefined) {
        picked = list[0];
      }

      candidatesByBase.set(base.key, list);
      selectedByBase.set(base.key, picked);
      if (picked !== undefined) {
        assignedPlanetId.set(base.key, picked.planet.id);
        usedPlanetIds.add(picked.planet.id);
        totalScore += picked.score;
      } else {
        totalScore -= 500;
      }
    }

    if (bestResult === undefined || totalScore > bestResult.totalScore) {
      bestResult = { anchorCx, candidatesByBase, selectedByBase, totalScore };
    }
  }

  const final = bestResult!;
  let jumpSum = 0;
  let jumpCount = 0;
  for (const cand of final.selectedByBase.values()) {
    if (cand?.cxJumps !== undefined) {
      jumpSum += cand.cxJumps;
      jumpCount++;
    }
  }

  return {
    anchorCx: final.anchorCx,
    candidatesByBase: final.candidatesByBase,
    selectedByBase: final.selectedByBase,
    avgCxJumps: jumpCount > 0 ? jumpSum / jumpCount : undefined,
  };
}

/**
 * 阶段 2 真实星球回算：
 * 把推荐星球的真实环境建材（MCG/AEF/SEA/INS/MGC/BL/HSE/TSH）、真实矿藏丰度（以及可选真实肥力）
 * 映射到当前基地，实时给出落地后的真实日净利润、真实建造成本、回本天数与仓储周期。
 */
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
    marketCurrency,
    allowAnyFeeCurrency = false,
    buildingByTicker,
    economics,
    config,
    includeRealFertility,
  } = params;
  const env: PlanetEnv = planetEnv ?? planetToSyntheticEnv(planet);

  // 计算相对标准岩质星（已含 MCG = 4 × Area）的增量环境建材成本，避免重复扣 MCG
  const envDeltaCostOfArea = (areaCost: number): number => {
    const realMats = envMaterials(areaCost, env);
    const stdMats = envMaterials(areaCost, STANDARD_ROCKY_ENV);
    const tickers = new Set([...Object.keys(realMats), ...Object.keys(stdMats)]);
    let delta = 0;
    for (const ticker of tickers) {
      const diff = (realMats[ticker] ?? 0) - (stdMats[ticker] ?? 0);
      if (diff !== 0) {
        delta += (economics.getBuyPrice(ticker) ?? 0) * diff;
      }
    }
    return delta;
  };

  // 1. 计算真实建造成本与生产建筑真实日维修折旧
  let totalEnvDelta = 0;
  let prodEnvDelta = 0;

  const coreB = buildingByTicker.get('CM');
  if (coreB !== undefined) {
    totalEnvDelta += envDeltaCostOfArea(coreB.AreaCost);
  }
  const stoB = buildingByTicker.get('STO');
  if (stoB !== undefined && base.stoCount > 0) {
    totalEnvDelta += envDeltaCostOfArea(stoB.AreaCost) * base.stoCount;
  }
  for (const h of base.housing) {
    const hb = buildingByTicker.get(h.ticker);
    if (hb !== undefined) {
      totalEnvDelta += envDeltaCostOfArea(hb.AreaCost) * h.count;
    }
  }
  for (const g of base.production) {
    const added = envDeltaCostOfArea(g.building.AreaCost) * g.count;
    totalEnvDelta += added;
    prodEnvDelta += added;
  }

  const realBuildCost = base.buildCost + totalEnvDelta;
  const realDailyRepairs = base.dailyRepairs + prodEnvDelta / BUILDING_DEGRADATION_DAYS;

  // 检查推荐星是否真正具备该基地预设的 CoGC 加成（无匹配或罢工时扣除 1.25 虚高）
  const reqProg =
    base.cogcIndustry !== '' && base.cogcIndustry !== 'GENERAL'
      ? `ADVERTISING_${base.cogcIndustry}`
      : undefined;
  const cogcMatched =
    reqProg === undefined ||
    (planet.cogcStatus !== 'ON_STRIKE' && planet.cogcPrograms.includes(reqProg));

  // 2. 重算开采真实丰度、CoGC 匹配与可选真实肥力对产出/收入/原料成本/生产税/仓储周期的影响
  const realFertility =
    includeRealFertility && base.hasFarming
      ? calcFertilityFactor('FRM', planetEnv?.fertility ?? planet.fertility)
      : 1;

  const resourceFactors: Record<string, number> = {};
  let usedRealFactors = true;
  if (base.extractsResources.length === 0) {
    usedRealFactors = false;
  }

  let realRevenue = 0;
  let realMaterialCost = 0;
  const feeLines: ProductionFeeLine[] = [];
  const realNetFlows = new Map<string, number>();
  const addFlow = (ticker: string, amount: number) => {
    if (!ticker || Math.abs(amount) < 1e-8) {
      return;
    }
    realNetFlows.set(ticker, (realNetFlows.get(ticker) ?? 0) + amount);
  };

  // 先补回原有的劳动力消耗流量
  const recipeNetOriginal = new Map<string, number>();
  for (const g of base.production) {
    for (const line of g.lines) {
      for (const out of line.option.recipe.Outputs) {
        if (out.CommodityTicker && out.Amount > 0) {
          recipeNetOriginal.set(
            out.CommodityTicker,
            (recipeNetOriginal.get(out.CommodityTicker) ?? 0) + out.Amount * line.dailyBatches,
          );
        }
      }
      for (const inp of line.option.recipe.Inputs) {
        if (inp.CommodityTicker && inp.Amount > 0) {
          recipeNetOriginal.set(
            inp.CommodityTicker,
            (recipeNetOriginal.get(inp.CommodityTicker) ?? 0) - inp.Amount * line.dailyBatches,
          );
        }
      }
    }
  }
  for (const [ticker, net] of base.netFlows) {
    const wfPart = net - (recipeNetOriginal.get(ticker) ?? 0);
    if (Math.abs(wfPart) > 1e-8) {
      addFlow(ticker, wfPart);
    }
  }

  for (const g of base.production) {
    const isFarm = g.building.Ticker === 'FRM' || g.building.Ticker === 'ORC';
    const assumedCogc =
      g.building.Expertise !== null &&
      g.building.Expertise !== '' &&
      g.building.Expertise === base.cogcIndustry;
    const cogcScale = assumedCogc && !cogcMatched ? 1 / 1.25 : 1;

    for (const line of g.lines) {
      if (line.option.isExtraction && line.option.extractionResourceType !== undefined) {
        const ticker = line.option.outputTicker;
        const envFactor = planetEnv?.resources.find(r => r.ticker === ticker)?.factor;
        const exactFactor = envFactor ?? detail?.factors[ticker];
        const factor =
          exactFactor !== undefined ? exactFactor : estimateResourceFactor(planet, ticker, detail);
        if (exactFactor === undefined) {
          usedRealFactors = false;
        }
        if (factor === undefined) {
          resourceFactors[ticker] = 0;
          continue;
        }
        resourceFactors[ticker] = factor;
        const realRecipe = buildExtractionRecipe(
          ticker,
          line.option.extractionResourceType,
          factor,
        );
        const realBatches =
          ((DAY_MS * g.efficiency * cogcScale) / realRecipe.DurationMs) *
          (g.count * line.orderShare);
        const amount = realRecipe.Outputs[0].Amount * realBatches;
        const price = economics.getSellPrice(ticker) ?? 0;
        realRevenue += price * amount;
        addFlow(ticker, amount);
        feeLines.push({ building: g.building, recipe: realRecipe, batches: realBatches });
      } else {
        const plannedFertility = isFarm && g.fertilityFactor > 0 ? g.fertilityFactor : 1;
        const targetFertility = isFarm ? (includeRealFertility ? realFertility : 1) : 1;
        const scale = (targetFertility / plannedFertility) * cogcScale;
        const batches = line.dailyBatches * scale;
        const batchEcon = calcRecipeBatchMargin(line.option, economics);
        realRevenue += batchEcon.revenue * batches;
        realMaterialCost += batchEcon.materialCost * batches;
        for (const out of line.option.recipe.Outputs) {
          if (out.CommodityTicker && out.Amount > 0) {
            addFlow(out.CommodityTicker, out.Amount * batches);
          }
        }
        for (const inp of line.option.recipe.Inputs) {
          if (inp.CommodityTicker && inp.Amount > 0) {
            addFlow(inp.CommodityTicker, -inp.Amount * batches);
          }
        }
        feeLines.push({ building: g.building, recipe: line.option.recipe, batches });
      }
    }
  }

  // 扣除星球真实生产税（与 XIT BPLAN 同口径）
  const feeMap =
    planetEnv?.productionFees !== undefined
      ? getPlanProductionFees(feeLines, planetEnv.productionFees)
      : undefined;
  const dailyProductionFee =
    sumProductionFeesForMarket(feeMap, marketCurrency, allowAnyFeeCurrency) ?? 0;

  const realDailyProfit =
    realRevenue - realMaterialCost - base.workforceCost - realDailyRepairs - dailyProductionFee;
  const realStorage = computeBaseStorage(
    realNetFlows,
    base.stoCount,
    { weight: config.baseStorageWeight, volume: config.baseStorageVolume },
    economics.getMaterialMass,
    config.minStorageDays,
  );

  return {
    planetId: planet.id,
    dailyProfit: realDailyProfit,
    profitDelta: realDailyProfit - base.dailyProfit,
    dailyProductionFee,
    buildCost: realBuildCost,
    buildCostDelta: realBuildCost - base.buildCost,
    paybackDays:
      realDailyProfit > 0 && realBuildCost > 0 ? realBuildCost / realDailyProfit : undefined,
    storage: realStorage,
    resourceFactors,
    usedRealFactors,
    fertilityFactor: realFertility,
    cogcMatched,
  };
}

/**
 * 将规划出的单座基地转换为标准的 UserData.BasePlan，可直接打开 XIT BPLAN 或保存至 XIT JH。
 */
export function buildBasePlanForExport(params: {
  base: ChainPlannedBase;
  planName: string;
  exchange: string;
  planetId?: string;
  planetEnv?: PlanetEnvironment;
  corporateHq?: boolean;
}): UserData.BasePlan {
  const { base, planName, exchange, planetId = '', planetEnv, corporateHq = false } = params;
  const buildings: PlannedBuilding[] = [{ ticker: 'CM', count: 1, recipes: [] }];

  for (const g of base.production) {
    const effectiveRecipes = getPlanetRecipes(g.building, planetEnv);
    const recipes: { recipeIdx: number; count: number }[] = [];

    if (g.lines.length === 1) {
      const line = g.lines[0];
      let idx = line.option.recipeIdx;
      if (line.option.isExtraction) {
        idx = effectiveRecipes.findIndex(r =>
          r.Outputs.some(o => o.CommodityTicker === line.option.outputTicker),
        );
      }
      recipes.push({ recipeIdx: idx, count: g.count });
    } else if (g.lines.length > 1) {
      // XIT BPLAN 按 r.count 比例分配每日批次（batches_i ∝ r_i.count），按 dailyBatches 整数化配比
      const minBatch = Math.min(...g.lines.map(l => l.dailyBatches).filter(x => x > 1e-6));
      const scale = minBatch > 0 ? 1 / minBatch : 1;
      for (const line of g.lines) {
        let idx = line.option.recipeIdx;
        if (line.option.isExtraction) {
          idx = effectiveRecipes.findIndex(r =>
            r.Outputs.some(o => o.CommodityTicker === line.option.outputTicker),
          );
        }
        const ratioCount = Math.max(1, Math.min(20, Math.round(line.dailyBatches * scale)));
        recipes.push({ recipeIdx: idx, count: ratioCount });
      }
    }

    buildings.push({
      ticker: g.building.Ticker,
      count: g.count,
      recipes,
    });
  }

  for (const h of base.housing) {
    buildings.push({ ticker: h.ticker, count: h.count, recipes: [] });
  }
  if (base.stoCount > 0) {
    buildings.push({ ticker: 'STO', count: base.stoCount, recipes: [] });
  }

  return {
    id: crypto.randomUUID(),
    name: planName,
    savedAt: Date.now(),
    planet: planetId,
    permits: 1,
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
