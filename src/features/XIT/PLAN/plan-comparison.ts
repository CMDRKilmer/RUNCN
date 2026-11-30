import { cxStore } from '@src/infrastructure/fio/cx';
import { fioBuildingsStore } from './fio-buildings';
import { buildingCount, collectPlanMaterials } from './plan-materials';
import { getPlanetRecipes, type PlanetEnvironment } from './plan-planet';
import {
  migrateBuilding,
  planBatchRuns,
  planEfficiency,
  planWorkforceConsumption,
} from './plan-production';
import type { PlannedBuilding } from './tile-state';
import { workforceNeedsStore } from './workforce-needs';

export function comparePlanAtMarket(
  plan: UserData.BasePlan,
  env: PlanetEnvironment | undefined,
  market: string,
) {
  const buildings = fioBuildingsStore.buildings;
  if (buildings === undefined) {
    return undefined;
  }

  let area = 0;
  let incomplete = false;
  const net = new Map<string, number>();
  const workforce = { PIONEER: 0, SETTLER: 0, TECHNICIAN: 0, ENGINEER: 0, SCIENTIST: 0 };
  for (const raw of plan.buildings) {
    const saved = migrateBuilding(raw as PlannedBuilding);
    const building = buildings.find(x => x.Ticker === saved.ticker);
    if (!building) {
      incomplete = true;
      continue;
    }
    const count = buildingCount(saved);
    area += building.AreaCost * count;
    const recipes = getPlanetRecipes(building, env);
    if (building.Recipes.length > 0 || recipes.length > 0) {
      workforce.PIONEER += building.Pioneers * count;
      workforce.SETTLER += building.Settlers * count;
      workforce.TECHNICIAN += building.Technicians * count;
      workforce.ENGINEER += building.Engineers * count;
      workforce.SCIENTIST += building.Scientists * count;
    }

    const shift = planBatchRuns(
      saved.recipes,
      recipes,
      count,
      planEfficiency(building.Expertise, plan.experts ?? {}, plan.cogcIndustry ?? ''),
    );
    for (const entry of saved.recipes) {
      if (entry.recipeIdx < 0 || entry.count <= 0) {
        continue;
      }
      const recipe = recipes.at(entry.recipeIdx);
      if (!shift || !recipe) {
        incomplete = true;
        continue;
      }
      const batches = entry.count * shift.batchRuns;
      for (const item of recipe.Inputs) {
        if (item.CommodityTicker) {
          net.set(
            item.CommodityTicker,
            (net.get(item.CommodityTicker) ?? 0) - item.Amount * batches,
          );
        }
      }
      for (const item of recipe.Outputs) {
        if (item.CommodityTicker) {
          net.set(
            item.CommodityTicker,
            (net.get(item.CommodityTicker) ?? 0) + item.Amount * batches,
          );
        }
      }
    }
  }

  const workforceReady =
    workforceNeedsStore.fetched || Object.values(workforce).every(x => x === 0);
  for (const [ticker, amount] of Object.entries(
    planWorkforceConsumption(workforceNeedsStore.needs, workforce),
  )) {
    net.set(ticker, (net.get(ticker) ?? 0) - amount);
  }

  const prices = cxStore.fetched ? cxStore.prices.get(market) : undefined;
  function value(materials: ReadonlyMap<string, number>) {
    let total = 0;
    for (const [ticker, amount] of materials) {
      if (Math.abs(amount) < 1e-8) {
        continue;
      }
      const price = prices?.get(ticker)?.VWAP30D;
      if (price === undefined || price === null || !Number.isFinite(price) || price <= 0) {
        return undefined;
      }
      total += price * amount;
    }
    return total;
  }

  const productionReady = !incomplete && workforceReady && (!plan.planet || env !== undefined);
  const constructionReady = !incomplete && (!plan.planet || env !== undefined);
  return {
    area,
    incomplete,
    cost: constructionReady ? value(collectPlanMaterials(plan, env)) : undefined,
    profit: productionReady ? value(net) : undefined,
    purchases: productionReady
      ? new Map(
          [...net].flatMap(([ticker, amount]) =>
            amount < -1e-8 ? [[ticker, -amount] as const] : [],
          ),
        )
      : undefined,
  };
}
