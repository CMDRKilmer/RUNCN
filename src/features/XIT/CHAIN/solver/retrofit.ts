import { COGC_PROGRAM_LABELS } from '@src/core/cogc-programs';
import { EXPERTISE_LABELS } from '@src/core/experts';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { envMaterials, type PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import { getActiveCogcProgram, type PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import { calcRequiredPermits } from '@src/features/XIT/PLAN/plan-production';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import { calcRetrofitNetMaterialCost } from '../domain/economics';
import { cogcProgramTypeToCode, collectBaseCogcBonusCodes } from '../domain/efficiency';
import { targetBuildingsOfBase } from '../domain/evaluator';
import type {
  ChainBaseRetrofitPlan,
  ChainExistingSite,
  ChainPlannedBase,
  ChainRetrofitBuildingDiff,
  ChainRetrofitPlatform,
  ExtractableResourceType,
  TargetBuildingCount,
} from '../domain/types';

export { calcRetrofitNetMaterialCost, targetBuildingsOfBase, type TargetBuildingCount };

interface MaterialBag {
  [ticker: string]: number;
}

const addMat = (bag: MaterialBag, ticker: string, amount: number) => {
  if (!ticker || Math.abs(amount) < 1e-9) {
    return;
  }
  bag[ticker] = (bag[ticker] ?? 0) + amount;
};

const cleanBag = (bag: MaterialBag): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const [ticker, amount] of Object.entries(bag)) {
    const v = Math.round(amount * 1e6) / 1e6;
    if (Math.abs(v) >= 1e-6) {
      out[ticker] = v;
    }
  }
  return out;
};

// Transition-local pure planet helpers (Wave 3 wires ./planet-pool directly) to keep solver/
// free of upward/legacy imports from ../chain-planets.
const planetToSyntheticEnv = (p: SearchPlanet): PlanetEnv => ({
  surface: p.surface,
  gravity: p.gravity === 'LOW' ? 0.1 : p.gravity === 'HIGH' ? 3 : 1,
  pressure: p.pressure === 'LOW' ? 0.1 : p.pressure === 'HIGH' ? 3 : 1,
  temperature: p.temperature === 'LOW' ? -50 : p.temperature === 'HIGH' ? 100 : 20,
});

function getPlanetActiveCogcIndustries(
  p: SearchPlanet | undefined,
  env?: PlanetEnvironment,
  livePrograms?: readonly string[],
): string[] {
  const now = Date.now();
  let programTypes: string[];
  if (livePrograms !== undefined) {
    programTypes = [...new Set(livePrograms.filter(Boolean))];
  } else if (env !== undefined) {
    if (env.cogcPrograms === undefined) {
      programTypes = [];
    } else {
      const active = getActiveCogcProgram(env, now);
      programTypes = active ? [active] : [];
    }
  } else if (!p || p.cogcStatus !== 'ACTIVE') {
    programTypes = [];
  } else if (p.cogcProgramWindows !== undefined) {
    programTypes = [
      ...new Set(
        p.cogcProgramWindows
          .filter(w => w.startEpochMs <= now && now < w.endEpochMs)
          .map(w => w.programType)
          .filter(Boolean),
      ),
    ];
  } else {
    programTypes = [...new Set(p.cogcPrograms)];
  }
  return programTypes.map(cogcProgramTypeToCode).filter((c): c is string => Boolean(c));
}

/** 将游戏站点数据归一化为不可变的现有基地快照。 */
export function normalizeExistingSite(
  site: PrunApi.Site,
  planet?: SearchPlanet,
  env?: PlanetEnvironment,
  liveCogcPrograms?: readonly string[],
): ChainExistingSite | undefined {
  const planetId = getEntityNaturalIdFromAddress(site.address)?.toUpperCase();
  if (!planetId) {
    return undefined;
  }
  const byTicker = new Map<
    string,
    { ticker: string; moduleType: string; platforms: ChainRetrofitPlatform[] }
  >();
  const usedArea = site.platforms.reduce((sum, platform) => sum + platform.area, 0);
  for (const platform of site.platforms) {
    const moduleType = platform.module.type;
    const ticker = moduleType === 'CORE' ? 'CM' : platform.module.reactorTicker;
    if (!ticker) {
      continue;
    }
    const reclaimable: MaterialBag = {};
    for (const m of platform.reclaimableMaterials) {
      const t = m.material?.ticker;
      if (t) {
        addMat(reclaimable, t, m.amount);
      }
    }
    const entry = byTicker.get(ticker) ?? { ticker, moduleType, platforms: [] };
    entry.platforms.push({
      id: platform.id,
      ticker,
      moduleType,
      area: platform.area,
      condition: platform.condition,
      reclaimableMaterials: cleanBag(reclaimable),
    });
    byTicker.set(ticker, entry);
  }
  const buildings = [...byTicker.values()]
    .map(entry => {
      const count = entry.platforms.length;
      const area = entry.platforms.reduce((s, p) => s + p.area, 0);
      const avgCondition =
        count > 0 ? entry.platforms.reduce((s, p) => s + p.condition, 0) / count : 0;
      const platforms = [...entry.platforms].sort((a, b) => a.id.localeCompare(b.id));
      return {
        ticker: entry.ticker,
        moduleType: entry.moduleType,
        count,
        area,
        avgCondition,
        platforms,
      };
    })
    .sort((a, b) => a.ticker.localeCompare(b.ticker));
  const fertility = env?.fertility ?? planet?.fertility;
  const resourceTickers = new Set<string>();
  const resourceTypesMap = new Map<string, Set<ExtractableResourceType>>();
  const addRes = (ticker: string, type?: string) => {
    resourceTickers.add(ticker);
    if (type === 'MINERAL' || type === 'LIQUID' || type === 'GASEOUS') {
      const set = resourceTypesMap.get(ticker) ?? new Set<ExtractableResourceType>();
      set.add(type);
      resourceTypesMap.set(ticker, set);
    }
  };
  if (env) {
    for (const r of env.resources) {
      addRes(r.ticker, r.type);
    }
  } else {
    for (const r of planet?.resources ?? []) {
      if (r.maxDaily > 0 || r.daily > 0) {
        addRes(r.ticker, r.type);
      }
    }
  }
  const resourceTypes =
    resourceTypesMap.size > 0
      ? Object.fromEntries([...resourceTypesMap].map(([t, s]) => [t, [...s]]))
      : undefined;
  return {
    siteId: site.siteId,
    planetId,
    planetName: getEntityNameFromAddress(site.address) ?? planet?.name,
    area: site.area,
    usedArea,
    investedPermits: site.investedPermits,
    maximumPermits: site.maximumPermits,
    buildings,
    cogcIndustries: getPlanetActiveCogcIndustries(planet, env, liveCogcPrograms),
    fertility: Number.isFinite(fertility) ? fertility : undefined,
    resources: [...resourceTickers].sort(),
    resourceTypes,
  };
}

/** 计算目标基地相对现有基地的拆旧补新与建材净需求。 */
export function computeBaseRetrofitPlan(params: {
  base: ChainPlannedBase;
  existing?: ChainExistingSite;
  planet?: SearchPlanet;
  planetEnv?: PlanetEnvironment;
  liveCogcPrograms?: readonly string[];
  planetId?: string;
  buildingByTicker: ReadonlyMap<string, FioBuilding>;
}): ChainBaseRetrofitPlan {
  const { base, existing, planet, planetEnv, liveCogcPrograms, buildingByTicker } = params;
  const planetId = (params.planetId ?? existing?.planetId ?? planet?.id ?? '').toUpperCase();
  const env: PlanetEnv | undefined =
    planetEnv ?? (planet ? planetToSyntheticEnv(planet) : undefined);
  const targetBuildings = targetBuildingsOfBase(base);
  const targetByTicker = new Map(targetBuildings.map(x => [x.ticker, x.count]));
  const existingByTicker = new Map((existing?.buildings ?? []).map(x => [x.ticker, x]));
  const tickers = [...new Set([...targetByTicker.keys(), ...existingByTicker.keys()])].sort(
    (a, b) => a.localeCompare(b),
  );

  const diffs: ChainBaseRetrofitPlan['buildings'][number][] = [];
  const demolishedPlatformIds: string[] = [];
  const reclaimBag: MaterialBag = {};
  const buildBag: MaterialBag = {};
  const warnings: string[] = [];

  let totalBuiltCount = 0;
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
      // 同 ticker 部分拆除时保留状况更好的平台，优先拆掉状况最差的（结果确定）。
      const candidates = [...existingPlatforms]
        .filter(p => p.moduleType !== 'CORE')
        .sort((a, b) =>
          Math.abs(a.condition - b.condition) > 1e-9
            ? a.condition - b.condition
            : a.id.localeCompare(b.id),
        );
      for (const p of candidates.slice(0, Math.min(demolishCount, candidates.length))) {
        demolishedPlatformIds.push(p.id);
        for (const [mat, amount] of Object.entries(p.reclaimableMaterials)) {
          addMat(reclaimBag, mat, amount);
        }
      }
    }
    if (buildCount > 0) {
      totalBuiltCount += buildCount;
      const building = buildingByTicker.get(ticker);
      if (!building) {
        warnings.push(`缺少建筑 ${ticker} 数据，未计入建材需求`);
      } else {
        for (const cost of building.BuildingCosts) {
          if (cost.CommodityTicker) {
            addMat(buildBag, cost.CommodityTicker, cost.Amount * buildCount);
          }
        }
        for (const [mat, amount] of Object.entries(envMaterials(building.AreaCost, env))) {
          addMat(buildBag, mat, amount * buildCount);
        }
      }
    }
    diffs.push({
      ticker,
      existingCount,
      targetCount,
      keepCount,
      demolishCount,
      buildCount,
    });
  }
  if (totalBuiltCount > 0 && !env) {
    warnings.push('缺少星球环境参数，新建建材暂未计入环境建材');
  }

  const buildMaterials = cleanBag(buildBag);
  const reclaimMaterials = cleanBag(reclaimBag);
  const netBag: MaterialBag = {};
  for (const [mat, amount] of Object.entries(buildMaterials)) {
    addMat(netBag, mat, amount);
  }
  for (const [mat, amount] of Object.entries(reclaimMaterials)) {
    addMat(netBag, mat, -amount);
  }
  const netMaterials = cleanBag(netBag);

  const targetAreaFromBuildings = targetBuildings.reduce((sum, b) => {
    const building = buildingByTicker.get(b.ticker);
    return building ? sum + building.AreaCost * b.count : sum;
  }, 0);
  const allKnown = targetBuildings.every(b => buildingByTicker.has(b.ticker));
  const targetArea = allKnown ? targetAreaFromBuildings : base.area;
  const existingArea = existing?.area ?? 0;
  const existingPermits = existing?.investedPermits ?? 0;
  const targetPermits = calcRequiredPermits(targetArea);
  const addedPermits = existing ? Math.max(0, targetPermits - existingPermits) : targetPermits;

  if (existing) {
    if (targetArea > existingArea + 1e-6) {
      warnings.push(`目标占地 ${targetArea}m² 超过现有基地面积 ${existingArea}m²（需扩地）`);
    }
    if (existing.maximumPermits > 0 && existingPermits + addedPermits > existing.maximumPermits) {
      warnings.push(
        `所需许可 ${existingPermits + addedPermits} 超过本星上限 ${existing.maximumPermits}`,
      );
    }
    const siteResTypes = new Map<string, Set<ExtractableResourceType>>();
    const addSiteRes = (ticker: string, type?: string) => {
      const set = siteResTypes.get(ticker) ?? new Set<ExtractableResourceType>();
      if (type === 'MINERAL' || type === 'LIQUID' || type === 'GASEOUS') {
        set.add(type);
      }
      siteResTypes.set(ticker, set);
    };
    if (planetEnv !== undefined) {
      for (const r of planetEnv.resources) {
        addSiteRes(r.ticker, r.type);
      }
    } else if (planet !== undefined) {
      for (const r of planet.resources) {
        if (r.maxDaily > 0 || r.daily > 0) {
          addSiteRes(r.ticker, r.type);
        }
      }
    } else {
      for (const r of existing.resources) {
        const types = existing.resourceTypes?.[r];
        if (types && types.length > 0) {
          for (const t of types) {
            addSiteRes(r, t);
          }
        } else {
          addSiteRes(r);
        }
      }
    }
    for (const res of base.extractsResources) {
      const reqType = base.extractResourceTypes?.[res];
      const types = siteResTypes.get(res);
      if (!types) {
        warnings.push(`现有基地所在星球缺少矿藏 ${res}`);
      } else if (reqType && types.size > 0 && !types.has(reqType)) {
        warnings.push(`现有基地所在星球矿藏 ${res} 形态不匹配目标开采建筑`);
      }
    }
    const siteFertility = planetEnv?.fertility ?? planet?.fertility ?? existing.fertility;
    if (base.hasFarming && siteFertility !== undefined && siteFertility <= -1) {
      warnings.push('现有基地所在星球不可耕作');
    }
    const cogcNeeded = collectBaseCogcBonusCodes(base);
    const siteCogc =
      liveCogcPrograms !== undefined || planetEnv !== undefined || planet !== undefined
        ? getPlanetActiveCogcIndustries(planet, planetEnv, liveCogcPrograms)
        : existing.cogcIndustries;
    const hasCogcBonus = siteCogc.some(c => cogcNeeded.has(c));
    if (cogcNeeded.size > 0 && !hasCogcBonus) {
      const fmtCogc = (code: string) =>
        code.startsWith('WORKFORCE_')
          ? `教育 ${COGC_PROGRAM_LABELS[code] ?? code}`
          : (EXPERTISE_LABELS[code] ?? code);
      warnings.push(
        siteCogc.length > 0
          ? `本星 CoGC（${siteCogc.map(fmtCogc).join('/')}）与目标产线不匹配，无 CoGC 加成`
          : '本星无 CoGC，目标产线无 CoGC 加成',
      );
    }
  }

  return {
    planetId,
    isNewBase: !existing,
    existing,
    buildings: diffs,
    demolishedPlatformIds,
    materials: { build: buildMaterials, reclaim: reclaimMaterials, net: netMaterials },
    existingArea,
    existingUsedArea: existing?.usedArea ?? 0,
    targetArea,
    existingPermits,
    targetPermits,
    addedPermits,
    warnings,
  };
}

/** 汇总多座基地的建材需求 / 回收 / 净需求。 */
export function summarizeRetrofitPlans(
  plans: readonly Pick<ChainBaseRetrofitPlan, 'materials'>[],
): ChainBaseRetrofitPlan['materials'] {
  const build: MaterialBag = {};
  const reclaim: MaterialBag = {};
  const net: MaterialBag = {};
  for (const p of plans) {
    for (const [t, v] of Object.entries(p.materials.build)) {
      addMat(build, t, v);
    }
    for (const [t, v] of Object.entries(p.materials.reclaim)) {
      addMat(reclaim, t, v);
    }
    for (const [t, v] of Object.entries(p.materials.net)) {
      addMat(net, t, v);
    }
  }
  return { build: cleanBag(build), reclaim: cleanBag(reclaim), net: cleanBag(net) };
}

/** 仅返回需要拆除或补建的建筑差异行（隐藏完全未变动的建筑）。 */
export function getChangedRetrofitBuildings(
  plan: Pick<ChainBaseRetrofitPlan, 'buildings'>,
): ChainRetrofitBuildingDiff[] {
  return plan.buildings.filter(d => d.demolishCount > 0 || d.buildCount > 0);
}
