import { EXPERT_BONUSES } from '@src/core/experts';
import type { FioBuilding, FioRecipe } from './fio-buildings';
import { tierToLevel, wfTiers } from './plan-housing';
import type { PlanetProductionFee } from './plan-planet';
import type { PlannedBuilding, PlannedRecipe } from './tile-state';
import type { WorkforceNeed } from './workforce-needs';

const DAY_MS = 86_400_000;
export const BUILDING_DEGRADATION_DAYS = 180;
const RESOURCE_BUILDINGS = new Set(['EXT', 'RIG', 'COL']);

export function isProductionBuildingInfo(building: FioBuilding) {
  return building.Recipes.length > 0 || RESOURCE_BUILDINGS.has(building.Ticker);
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

export function planEfficiency(
  expertise: string | null | undefined,
  experts: Record<string, number>,
  cogcIndustry: string,
) {
  if (!expertise) {
    return 1;
  }
  const expertCount = Math.min(5, Math.max(0, experts[expertise] ?? 0));
  return (1 + EXPERT_BONUSES[expertCount]) * (1 + (cogcIndustry === expertise ? 0.25 : 0));
}

export function planBatchRuns(
  recipes: PlannedRecipe[],
  effectiveRecipes: FioRecipe[],
  buildingCount: number,
  efficiency: number,
) {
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
  for (const ticker of Object.keys(result)) {
    result[ticker] = Math.max(1, Math.ceil(result[ticker]));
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
) {
  if (fees === undefined) {
    return false;
  }
  for (const code of fees.keys()) {
    if (code !== currency) {
      return true;
    }
  }
  return false;
}
