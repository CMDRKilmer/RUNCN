import { EXPERT_BONUSES } from '@src/core/experts';
import type { FioRecipe } from './fio-buildings';
import type { PlannedBuilding, PlannedRecipe } from './tile-state';
import type { WorkforceNeed } from './workforce-needs';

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
