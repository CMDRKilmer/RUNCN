import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import { wfTiers } from '@src/features/XIT/PLAN/plan-housing';
import {
  calcRequiredPermits,
  planEfficiencyBreakdown,
  type PlanCompanyHq,
  type PlanEfficiencyBreakdown,
} from '@src/features/XIT/PLAN/plan-production';
import {
  BASE_EXPERT_LIMIT,
  INDUSTRY_EXPERT_LIMIT,
} from '@src/features/XIT/IND/industry-efficiency';
import type {
  ChainBaseSiteSpec,
  ChainConfig,
  ChainExistingSite,
  ChainPlanMode,
  ChainPlannedBase,
} from './types';

export const WORKFORCE_COGC_CODES = [
  'WORKFORCE_PIONEERS',
  'WORKFORCE_SETTLERS',
  'WORKFORCE_TECHNICIANS',
  'WORKFORCE_ENGINEERS',
  'WORKFORCE_SCIENTISTS',
] as const;

const safeInt = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

export const isWorkforceCogc = (code: string) => code.startsWith('WORKFORCE_');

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

const lookupRecordOrMap = <T>(
  source: ReadonlyMap<string, T> | Readonly<Record<string, T | undefined>> | undefined,
  key: string,
): T | undefined => {
  if (!source) {
    return undefined;
  }
  if (source instanceof Map) {
    return source.get(key);
  }
  return Object.prototype.hasOwnProperty.call(source, key)
    ? (source as Readonly<Record<string, T | undefined>>)[key]
    : undefined;
};

/**
 * 统一新增许可公式：
 * addedPermits = sum_b max(0, requiredPermits(b.area) - investedPermits(b))
 * 新基地 investedPermits = 0；不扩地的既有基地自然为 0；扩地基地自动计入增量。
 */
export function calcTotalAddedPermits(
  bases: readonly (Pick<ChainPlannedBase, 'area'> & { key?: string; planetId?: string })[],
  existingByPlanet?:
    | ReadonlyMap<string, Pick<ChainExistingSite, 'investedPermits'>>
    | Readonly<Record<string, Pick<ChainExistingSite, 'investedPermits'> | undefined>>,
  basePlanetMap?: ReadonlyMap<string, string> | Readonly<Record<string, string | undefined>>,
): number {
  let total = 0;
  for (const base of bases) {
    const required = calcRequiredPermits(base.area);
    const planetId =
      base.planetId ??
      (base.key !== undefined ? lookupRecordOrMap(basePlanetMap, base.key) : undefined);
    const site =
      planetId !== undefined
        ? (lookupRecordOrMap(existingByPlanet, planetId) ??
          lookupRecordOrMap(existingByPlanet, planetId.toUpperCase()))
        : undefined;
    const invested =
      site !== undefined && Number.isFinite(site.investedPermits)
        ? Math.max(0, Math.floor(site.investedPermits))
        : 0;
    total += Math.max(0, required - invested);
  }
  return total;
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
