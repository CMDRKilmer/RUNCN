import { companyStore } from '@src/infrastructure/prun-api/data/company';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { sleep } from '@src/utils/sleep';
import { getPlanetRecipes, loadPlanetEnvironment } from './plan-planet';
import { fioBuildingsStore, loadFioBuildings } from './fio-buildings';
import type { FioBuilding } from './fio-buildings';
import { buildingCount } from './plan-materials';
import { planetNaturalId } from './plan-naming';
import { getPlanAddedPermits } from './use-plan-hq';
import {
  getPlanWorkforceCounts,
  isPlanetEnvDependentBuilding,
  isProductionBuildingInfo,
  migrateBuilding,
  planBatchRuns,
  planEfficiencyBreakdown,
  planWorkforceConsumption,
  type PlanCompanyHq,
} from './plan-production';
import { wfTiers, type WfTier } from './plan-housing';
import { loadWorkforceNeeds, workforceNeedsStore } from './workforce-needs';
import type { PlannedBuilding } from './tile-state';

export interface PlanSupplyData {
  productionInputs: Record<string, number>;
  productionOutputs: Record<string, number>;
  workforceInputs: Record<string, number>;
  hasWorkforceNeed: boolean;
  workforceReady: boolean;
  planetEnvMissing: boolean;
}

export interface CalculatePlanSupplyDataOptions {
  refreshPlanetEnv?: boolean;
}

async function waitForFioBuildings() {
  if (fioBuildingsStore.buildings) {
    return true;
  }
  if (!fioBuildingsStore.loading) {
    void loadFioBuildings();
  }
  const deadline = Date.now() + 15_000;
  while (fioBuildingsStore.loading && Date.now() < deadline) {
    await sleep(50);
  }
  return fioBuildingsStore.buildings !== undefined;
}

async function waitForWorkforceNeeds() {
  if (workforceNeedsStore.fetched) {
    return;
  }
  if (!workforceNeedsStore.loading) {
    void loadWorkforceNeeds();
  }
  const deadline = Date.now() + 15_000;
  while (workforceNeedsStore.loading && Date.now() < deadline) {
    await sleep(50);
  }
}

async function loadCompanyHq(): Promise<PlanCompanyHq | undefined> {
  const current = companyStore.value?.headquarters;
  const hqId = getEntityNaturalIdFromAddress(current?.address);
  if (current === undefined || hqId === undefined) {
    return undefined;
  }
  const env = await loadPlanetEnvironment(hqId);
  if (
    env?.factionCode === undefined ||
    !Number.isFinite(current.basePermits) ||
    current.basePermits <= 0 ||
    !Number.isFinite(current.usedBasePermits) ||
    current.usedBasePermits < 0
  ) {
    return undefined;
  }
  return {
    faction: env.factionCode,
    usedPermits: current.usedBasePermits,
    totalPermits: current.basePermits,
  };
}

function findBuilding(buildings: FioBuilding[], ticker: string) {
  return buildings.find(x => x.Ticker === ticker);
}

export async function calculatePlanSupplyData(
  plan: UserData.BasePlan,
  options?: CalculatePlanSupplyDataOptions,
): Promise<PlanSupplyData | undefined> {
  const fioReady = await waitForFioBuildings();
  if (!fioReady) {
    return undefined;
  }
  await waitForWorkforceNeeds();

  const buildings = fioBuildingsStore.buildings;
  if (!buildings) {
    return undefined;
  }
  const planetId = planetNaturalId(plan.planet);
  const env = planetId
    ? await loadPlanetEnvironment(planetId, options?.refreshPlanetEnv)
    : undefined;
  const companyHq = await loadCompanyHq();
  const addedPermits = getPlanAddedPermits(planetId, plan.permits);
  const productionInputs: Record<string, number> = {};
  const productionOutputs: Record<string, number> = {};
  let needsPlanetEnv = false;
  const needed: Record<WfTier, number> = {
    Pioneers: 0,
    Settlers: 0,
    Technicians: 0,
    Engineers: 0,
    Scientists: 0,
  };

  for (const raw of plan.buildings as PlannedBuilding[]) {
    const saved = migrateBuilding(raw);
    const building = findBuilding(buildings, saved.ticker);
    if (!building || !isProductionBuildingInfo(building)) {
      continue;
    }
    const count = buildingCount(saved);
    if (count <= 0) {
      continue;
    }
    if (isPlanetEnvDependentBuilding(building.Ticker)) {
      needsPlanetEnv = true;
    }
    for (const tier of wfTiers) {
      needed[tier] += building[tier] * count;
    }

    const recipes = getPlanetRecipes(building, env);
    const efficiency = planEfficiencyBreakdown(
      building.Expertise,
      plan.experts ?? {},
      plan.cogcIndustry ?? '',
      {
        building,
        buildingTicker: building.Ticker,
        fertility: env?.fertility,
        companyHq,
        addedPermits,
        corporateHq: plan.corporateHq,
      },
    ).total;
    const batch = planBatchRuns(saved.recipes, recipes, count, efficiency);
    if (!batch) {
      continue;
    }

    for (const entry of saved.recipes) {
      if (entry.recipeIdx < 0) {
        continue;
      }
      const recipe = recipes.at(entry.recipeIdx);
      if (!recipe) {
        continue;
      }
      const batches = entry.count * batch.batchRuns;
      for (const input of recipe.Inputs) {
        if (input.CommodityTicker) {
          productionInputs[input.CommodityTicker] =
            (productionInputs[input.CommodityTicker] ?? 0) + input.Amount * batches;
        }
      }
      for (const output of recipe.Outputs) {
        if (output.CommodityTicker) {
          productionOutputs[output.CommodityTicker] =
            (productionOutputs[output.CommodityTicker] ?? 0) + output.Amount * batches;
        }
      }
    }
  }

  const billable = getPlanWorkforceCounts(needed);
  return {
    productionInputs,
    productionOutputs,
    workforceInputs: planWorkforceConsumption(workforceNeedsStore.needs, billable),
    hasWorkforceNeed: Object.values(billable).some(x => x > 0),
    workforceReady: workforceNeedsStore.fetched,
    planetEnvMissing: planetId !== '' && needsPlanetEnv && env === undefined,
  };
}
