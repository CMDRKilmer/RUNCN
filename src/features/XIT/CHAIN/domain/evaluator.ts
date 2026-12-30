import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import { wfTiers, type WfTier } from '@src/features/XIT/PLAN/plan-housing';
import { envMaterials, type PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import { BUILDING_DEGRADATION_DAYS } from '@src/features/XIT/PLAN/plan-production';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import {
  calcPaybackDays,
  calcProductionCashflow,
  calcUnabsorbableSurplusValue,
  STANDARD_ROCKY_ENV,
} from './economics';
import { createEmptyWorkforce } from './housing';
import type {
  ChainConfig,
  ChainEconomics,
  ChainPlannedBase,
  ChainRecipeOption,
  ExtractableResourceType,
  TargetBuildingCount,
} from './types';

const EPS = 1e-8;

export const isFarmBuilding = (ticker: string): boolean => ticker === 'FRM' || ticker === 'ORC';

export function getConfigTargetTickers(
  config: Pick<ChainConfig, 'targetTicker' | 'targets'>,
): Set<string> {
  return new Set(
    config.targets && config.targets.length > 0
      ? config.targets.map(t => t.ticker.trim().toUpperCase())
      : [config.targetTicker.trim().toUpperCase()],
  );
}

export function subtractIntraDemand(
  externalDemand: Map<string, number>,
  inputs: ReadonlyMap<string, number>,
): void {
  for (const [ticker, amt] of externalDemand) {
    const rem = amt - (inputs.get(ticker) ?? 0);
    if (rem > EPS) {
      externalDemand.set(ticker, rem);
    } else {
      externalDemand.delete(ticker);
    }
  }
}

export interface SiteReqSummary {
  extractsResources: string[];
  resourceTypes: Record<string, ExtractableResourceType>;
  hasFarming: boolean;
}

export function summarizeSiteReq(
  tasks: readonly {
    option: Pick<
      ChainRecipeOption,
      'isExtraction' | 'outputTicker' | 'extractionResourceType' | 'building'
    >;
  }[],
): SiteReqSummary {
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
    hasFarming = hasFarming || isFarmBuilding(t.option.building.Ticker);
  }
  return { extractsResources: [...res], resourceTypes, hasFarming };
}

export function aggregateBuildingsAreaAndWorkforce(
  items: readonly { building: FioBuilding; count: number }[],
): { area: number; requiredWorkforce: Record<WfTier, number> } {
  let area = 0;
  const requiredWorkforce = createEmptyWorkforce();
  for (const item of items) {
    if (item.count <= 0) {
      continue;
    }
    area += item.building.AreaCost * item.count;
    for (const tier of wfTiers) {
      requiredWorkforce[tier] += item.building[tier] * item.count;
    }
  }
  return { area, requiredWorkforce };
}

export function calcWorkforceConsumption(
  billedWorkforce: Readonly<Record<string, number>>,
  workforceNeeds: readonly WorkforceNeed[],
  economics: Pick<ChainEconomics, 'getBuyPrice'>,
): { cost: number; consumption: Record<string, number> } {
  const consumption: Record<string, number> = {};
  for (const e of workforceNeeds) {
    const c = billedWorkforce[e.WorkforceType] ?? 0;
    if (c > 0) {
      for (const n of e.Needs) {
        if (n.Amount > 0) {
          consumption[n.MaterialTicker] =
            (consumption[n.MaterialTicker] ?? 0) + (n.Amount * c) / 100;
        }
      }
    }
  }
  const cost = Object.entries(consumption).reduce(
    (s, [t, a]) => s + (economics.getBuyPrice(t) ?? 0) * a,
    0,
  );
  return { cost, consumption };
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

export interface BaseEnvCostDelta {
  totalEnvDelta: number;
  productionEnvDelta: number;
  dailyRepairsDelta: number;
}

export function calcBaseEnvCostDelta(
  base: Pick<ChainPlannedBase, 'production' | 'housing' | 'stoCount'>,
  env: PlanetEnv,
  buildingByTicker: ReadonlyMap<string, FioBuilding>,
  economics: Pick<ChainEconomics, 'getBuyPrice'>,
  baseEnv: PlanetEnv = STANDARD_ROCKY_ENV,
): BaseEnvCostDelta {
  const envDelta = (area: number) => {
    const r = envMaterials(area, env);
    const s = envMaterials(area, baseEnv);
    return [...new Set([...Object.keys(r), ...Object.keys(s)])].reduce(
      (d, t) => d + (economics.getBuyPrice(t) ?? 0) * ((r[t] ?? 0) - (s[t] ?? 0)),
      0,
    );
  };
  const bDelta = (ticker: string, count: number) => {
    const b = count > 0 ? buildingByTicker.get(ticker) : undefined;
    return b ? envDelta(b.AreaCost) * count : 0;
  };
  const productionEnvDelta = base.production.reduce(
    (s, g) => s + envDelta(g.building.AreaCost) * g.count,
    0,
  );
  const totalEnvDelta =
    productionEnvDelta +
    bDelta('CM', 1) +
    bDelta('STO', base.stoCount) +
    base.housing.reduce((s, h) => s + bDelta(h.ticker, h.count), 0);
  return {
    totalEnvDelta,
    productionEnvDelta,
    dailyRepairsDelta: productionEnvDelta / BUILDING_DEGRADATION_DAYS,
  };
}

export interface BaseFinancialsResult {
  revenue: number;
  grossRevenue: number;
  materialCost: number;
  workforceCost: number;
  dailyProfit: number;
  finDailyProfit: number;
  effectiveDailyProfit: number;
  paybackDays: number | undefined;
  finPaybackDays: number | undefined;
  unabsorbableSurplusValue: number | undefined;
}

export function calcFinancials(params: {
  outputs: ReadonlyMap<string, number>;
  inputs: ReadonlyMap<string, number>;
  workforceConsumption: Readonly<Record<string, number>>;
  externalDemand: ReadonlyMap<string, number>;
  targets: ReadonlySet<string>;
  dailyRepairs: number;
  buildCost: number;
  economics: ChainEconomics;
  maxSurplusMarketShare?: number;
  unabsorbableEps?: number;
}): BaseFinancialsResult {
  const {
    outputs,
    inputs,
    workforceConsumption,
    externalDemand,
    targets,
    dailyRepairs,
    buildCost,
    economics,
    maxSurplusMarketShare,
    unabsorbableEps = EPS,
  } = params;
  const {
    revenue: grossRevenue,
    materialCost,
    workforceCost,
  } = calcProductionCashflow(outputs, inputs, workforceConsumption, economics);
  const unabs = calcUnabsorbableSurplusValue(
    outputs,
    inputs,
    externalDemand,
    targets,
    economics,
    maxSurplusMarketShare,
    workforceConsumption,
  );
  const revenue = Math.max(0, grossRevenue - unabs);
  const finDailyProfit = grossRevenue - materialCost - workforceCost - dailyRepairs;
  const dailyProfit = revenue - materialCost - workforceCost - dailyRepairs;
  return {
    revenue,
    grossRevenue,
    materialCost,
    workforceCost,
    dailyProfit,
    finDailyProfit,
    effectiveDailyProfit: finDailyProfit - unabs,
    paybackDays: calcPaybackDays(buildCost, dailyProfit),
    finPaybackDays: calcPaybackDays(buildCost, finDailyProfit),
    unabsorbableSurplusValue: unabs > unabsorbableEps ? unabs : undefined,
  };
}
