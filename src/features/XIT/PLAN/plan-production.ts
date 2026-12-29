import { EXPERT_BONUSES } from '@src/core/experts';
import type { FioBuilding, FioRecipe } from './fio-buildings';
import { tierToLevel, wfTiers, type WfTier } from './plan-housing';
import type { PlanetProductionFee } from './plan-planet';
import type { PlannedBuilding, PlannedRecipe } from './tile-state';
import type { WorkforceNeed } from './workforce-needs';

const DAY_MS = 86_400_000;
export const BUILDING_DEGRADATION_DAYS = 180;
/** 同一基地第 1 张许可给 500㎡，第 2/3 张每张追加 +250㎡（500 / 750 / 1000）。 */
export const BASE_FIRST_PERMIT_AREA = 500;
export const BASE_EXTRA_PERMIT_AREA = 250;
const RESOURCE_BUILDINGS = new Set(['EXT', 'RIG', 'COL']);
const FARM_BUILDINGS = new Set(['FRM', 'ORC']);

export function calcPermitsArea(permits: number): number {
  const safe = Number.isFinite(permits) ? Math.max(1, Math.floor(permits)) : 1;
  return BASE_FIRST_PERMIT_AREA + (safe - 1) * BASE_EXTRA_PERMIT_AREA;
}

export function calcRequiredPermits(area: number): number {
  if (!Number.isFinite(area) || area <= BASE_FIRST_PERMIT_AREA + 1e-6) {
    return 1;
  }
  return 1 + Math.ceil((area - BASE_FIRST_PERMIT_AREA - 1e-6) / BASE_EXTRA_PERMIT_AREA);
}

export const HQ_BONUSES: Record<string, Partial<Record<string, number>>> = {
  AI: { ELECTRONICS: 0.1 },
  CI: { MANUFACTURING: 0.1 },
  IC: { AGRICULTURE: 0.06, FOOD_INDUSTRIES: 0.04 },
  NC: { METALLURGY: 0.04, CONSTRUCTION: 0.06 },
  OUT: { CHEMISTRY: 0.04, FUEL_REFINING: 0.04, RESOURCE_EXTRACTION: 0.04 },
};

export interface PlanCompanyHq {
  faction: string | null;
  usedPermits: number;
  totalPermits: number;
}

export interface PlanEfficiencyOptions {
  building?: FioBuilding;
  buildingTicker?: string;
  fertility?: number;
  companyHq?: PlanCompanyHq;
  addedPermits?: number;
  corporateHq?: boolean;
}

export interface PlanEfficiencyBreakdown {
  total: number;
  fertility: number;
  companyHq: number;
  corporateHq: number;
  experts: number;
  cogc: number;
}

export function getAddedPermits(targetPermits: number, existingInvestedPermits?: number) {
  const permits = Math.max(1, targetPermits);
  if (existingInvestedPermits !== undefined) {
    return Math.max(0, permits - existingInvestedPermits);
  }
  return permits;
}

export function isProductionBuildingInfo(building: FioBuilding) {
  return building.Recipes.length > 0 || RESOURCE_BUILDINGS.has(building.Ticker);
}

export function isPlanetEnvDependentBuilding(ticker: string) {
  return RESOURCE_BUILDINGS.has(ticker) || FARM_BUILDINGS.has(ticker);
}

export function migrateBuilding(pb: PlannedBuilding): PlannedBuilding {
  if (pb.recipes !== undefined) {
    return pb;
  }
  return {
    ...pb,
    recipes:
      pb.recipeIdx !== undefined && pb.recipeIdx >= 0
        ? [{ recipeIdx: pb.recipeIdx, count: pb.count }]
        : [],
  };
}

export function calcFertilityFactor(
  buildingTicker: string | undefined,
  fertility: number | undefined,
) {
  if (buildingTicker === undefined || !FARM_BUILDINGS.has(buildingTicker)) {
    return 1;
  }
  if (fertility === undefined) {
    return 1;
  }
  if (fertility <= -1) {
    return 0;
  }
  return 1 + (fertility * 10) / 33;
}

export function planEfficiencyBreakdown(
  expertise: string | null | undefined,
  experts: Record<string, number>,
  cogcIndustry: string,
  options: PlanEfficiencyOptions = {},
): PlanEfficiencyBreakdown {
  const fertility = calcFertilityFactor(options.buildingTicker, options.fertility);
  const corporateHq = options.corporateHq === true ? 1.1 : 1;
  let cogc = 1;
  if (cogcIndustry.startsWith('WORKFORCE_')) {
    const b = options.building;
    if (
      b !== undefined &&
      wfTiers.some(t => b[t] > 0 && cogcIndustry === `WORKFORCE_${t.toUpperCase()}`)
    ) {
      cogc = 1.1;
    }
  } else if (expertise && cogcIndustry === expertise) {
    cogc = 1.25;
  }
  if (!expertise) {
    return {
      total: fertility * corporateHq * cogc,
      fertility,
      companyHq: 1,
      corporateHq,
      experts: 1,
      cogc,
    };
  }
  const expertCount = Math.min(5, Math.max(0, experts[expertise] ?? 0));
  const expertsFactor = 1 + EXPERT_BONUSES[expertCount];
  let companyHq = 1;
  const hq = options.companyHq;
  if (hq !== undefined) {
    const addedPermits = Math.max(0, options.addedPermits ?? 0);
    const usedPermits = hq.usedPermits + addedPermits;
    const totalPermits = Math.max(hq.totalPermits, usedPermits);
    if (totalPermits > 0) {
      const factionBonus = HQ_BONUSES[hq.faction ?? 'OUT']?.[expertise] ?? 0;
      companyHq = 1 + factionBonus * (3 - (2 * usedPermits) / totalPermits);
    }
  }
  return {
    total: fertility * companyHq * corporateHq * expertsFactor * cogc,
    fertility,
    companyHq,
    corporateHq,
    experts: expertsFactor,
    cogc,
  };
}

export function planEfficiency(
  expertise: string | null | undefined,
  experts: Record<string, number>,
  cogcIndustry: string,
  options?: PlanEfficiencyOptions,
) {
  return planEfficiencyBreakdown(expertise, experts, cogcIndustry, options).total;
}

export function planBatchRuns(
  recipes: PlannedRecipe[],
  effectiveRecipes: FioRecipe[],
  buildingCount: number,
  efficiency: number,
) {
  if (!Number.isFinite(efficiency) || efficiency <= 0) {
    return undefined;
  }
  let totalBatchTime = 0;
  for (const r of recipes) {
    if (r.recipeIdx >= 0 && r.recipeIdx < effectiveRecipes.length) {
      totalBatchTime += (effectiveRecipes[r.recipeIdx].DurationMs * r.count) / efficiency;
    }
  }
  return totalBatchTime === 0
    ? undefined
    : { batchRuns: (86400000 * buildingCount) / totalBatchTime, eff: efficiency };
}

// 按生产建筑实际需求人口计费（闲置住房空床位不消耗物资，与游戏内 BURN / SiteProfitDetail 一致）。
export function getPlanWorkforceCounts(needed: Record<WfTier, number>): Record<string, number> {
  return {
    PIONEER: Math.max(0, needed.Pioneers),
    SETTLER: Math.max(0, needed.Settlers),
    TECHNICIAN: Math.max(0, needed.Technicians),
    ENGINEER: Math.max(0, needed.Engineers),
    SCIENTIST: Math.max(0, needed.Scientists),
  };
}

export function planWorkforceConsumption(
  needs: WorkforceNeed[] | undefined,
  counts: Record<string, number>,
) {
  const result: Record<string, number> = {};
  for (const entry of needs ?? []) {
    const count = counts[entry.WorkforceType] ?? 0;
    if (count <= 0) {
      continue;
    }
    for (const need of entry.Needs) {
      const ticker = need.MaterialTicker;
      result[ticker] = (result[ticker] ?? 0) + (need.Amount * count) / 100;
    }
  }
  return result;
}

export interface ProductionFeeLine {
  building: FioBuilding;
  recipe: FioRecipe;
  batches: number;
}

export function getPlanProductionFees(
  lines: ProductionFeeLine[],
  rules: PlanetProductionFee[] | undefined,
) {
  const total = new Map<string, number>();
  for (const { building, recipe, batches } of lines) {
    const fees = getDailyProductionFees(building, recipe.DurationMs, batches, rules);
    if (fees === undefined) {
      return undefined;
    }
    for (const [currency, amount] of fees) {
      total.set(currency, (total.get(currency) ?? 0) + amount);
    }
  }
  return total;
}

export function getDailyProductionFees(
  building: FioBuilding,
  durationMs: number,
  dailyBatches: number,
  rules: PlanetProductionFee[] | undefined,
) {
  const fees = new Map<string, number>();
  const workers = wfTiers.reduce((total, tier) => total + building[tier], 0);
  if (building.Expertise === null || workers === 0 || rules?.length === 0) {
    return fees;
  }
  if (rules === undefined || rules.some(x => typeof x !== 'object' || x === null)) {
    return undefined;
  }

  const standardDays = (durationMs * dailyBatches) / DAY_MS;
  for (const tier of wfTiers) {
    if (building[tier] === 0) {
      continue;
    }
    const rule = rules.find(
      x => x.Category === building.Expertise && x.WorkforceLevel === tierToLevel[tier],
    );
    if (rule === undefined || !Number.isFinite(rule.FeeAmount) || rule.FeeAmount < 0) {
      return undefined;
    }
    if (rule.FeeAmount === 0) {
      continue;
    }
    if (!rule.FeeCurrency) {
      return undefined;
    }
    const fee = (building[tier] / workers) * rule.FeeAmount * standardDays;
    fees.set(rule.FeeCurrency, (fees.get(rule.FeeCurrency) ?? 0) + fee);
  }
  return fees;
}

export function hasFeeCurrencyMismatch(
  fees: ReadonlyMap<string, number> | undefined,
  currency: string | undefined,
  allowAnyCurrency = false,
) {
  if (fees === undefined || allowAnyCurrency) {
    return false;
  }
  for (const code of fees.keys()) {
    if (code !== currency) {
      return true;
    }
  }
  return false;
}

export function sumProductionFeesForMarket(
  fees: ReadonlyMap<string, number> | undefined,
  currency: string | undefined,
  allowAnyCurrency = false,
) {
  if (fees === undefined || hasFeeCurrencyMismatch(fees, currency, allowAnyCurrency)) {
    return undefined;
  }
  if (allowAnyCurrency) {
    let total = 0;
    for (const amount of fees.values()) {
      total += amount;
    }
    return total;
  }
  return currency !== undefined ? (fees.get(currency) ?? 0) : 0;
}
