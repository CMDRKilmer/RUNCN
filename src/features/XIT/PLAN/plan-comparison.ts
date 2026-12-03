import { cxStore } from '@src/infrastructure/fio/cx';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { fioBuildingsStore } from './fio-buildings';
import { HABITATION_FALLBACK, wfTiers, type WfTier } from './plan-housing';
import { buildingCount, collectPlanMaterials } from './plan-materials';
import { getPlanetRecipes, type PlanetEnvironment } from './plan-planet';
import {
  BUILDING_DEGRADATION_DAYS,
  getPlanProductionFees,
  getPlanWorkforceCounts,
  hasFeeCurrencyMismatch,
  isProductionBuildingInfo,
  migrateBuilding,
  planBatchRuns,
  planEfficiency,
  planWorkforceConsumption,
  sumProductionFeesForMarket,
  type PlanCompanyHq,
  type ProductionFeeLine,
} from './plan-production';
import type { PlannedBuilding } from './tile-state';
import { workforceNeedsStore } from './workforce-needs';

export interface ComparePlanOptions {
  marketCurrency?: string;
  companyHq?: PlanCompanyHq;
  addedPermits?: number;
}

export function comparePlanAtMarket(
  plan: UserData.BasePlan,
  env: PlanetEnvironment | undefined,
  market: string,
  currencyOrOptions?: string | ComparePlanOptions,
) {
  const options: ComparePlanOptions =
    typeof currencyOrOptions === 'string'
      ? { marketCurrency: currencyOrOptions }
      : (currencyOrOptions ?? {});
  const marketCurrency = options.marketCurrency ?? exchangesStore.getByCode(market)?.currency.code;
  const buildings = fioBuildingsStore.buildings;
  if (buildings === undefined) {
    return undefined;
  }

  let area = 0;
  let incomplete = false;
  const net = new Map<string, number>();
  const productionBuildings: PlannedBuilding[] = [];
  const feeLines: ProductionFeeLine[] = [];
  const needed: Record<WfTier, number> = {
    Pioneers: 0,
    Settlers: 0,
    Technicians: 0,
    Engineers: 0,
    Scientists: 0,
  };
  const provided: Record<WfTier, number> = {
    Pioneers: 0,
    Settlers: 0,
    Technicians: 0,
    Engineers: 0,
    Scientists: 0,
  };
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
    if (isProductionBuildingInfo(building)) {
      productionBuildings.push(saved);
      for (const tier of wfTiers) {
        needed[tier] += building[tier] * count;
      }
    } else if (building.Ticker in HABITATION_FALLBACK || wfTiers.some(t => building[t] > 0)) {
      for (const tier of wfTiers) {
        const cap =
          building[tier] > 0 ? building[tier] : (HABITATION_FALLBACK[building.Ticker]?.[tier] ?? 0);
        provided[tier] += cap * count;
      }
    }

    const shift = planBatchRuns(
      saved.recipes,
      recipes,
      count,
      planEfficiency(building.Expertise, plan.experts ?? {}, plan.cogcIndustry ?? '', {
        buildingTicker: building.Ticker,
        fertility: env?.fertility,
        companyHq: options.companyHq,
        addedPermits: options.addedPermits ?? plan.permits,
        corporateHq: plan.corporateHq,
      }),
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
      feeLines.push({ building, recipe, batches });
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

  const workforce = getPlanWorkforceCounts(needed, provided);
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
  const maintenanceValue = constructionReady
    ? value(collectPlanMaterials({ buildings: productionBuildings }, env))
    : undefined;
  const maintenance =
    maintenanceValue !== undefined ? maintenanceValue / BUILDING_DEGRADATION_DAYS : undefined;
  const feeRules = plan.planet ? env?.productionFees : [];
  const productionFees = productionReady ? getPlanProductionFees(feeLines, feeRules) : undefined;
  const allowAnyCurrency = market === 'UNIVERSE';
  const feeCurrencyMismatch = hasFeeCurrencyMismatch(
    productionFees,
    marketCurrency,
    allowAnyCurrency,
  );
  const feeTotal = sumProductionFeesForMarket(productionFees, marketCurrency, allowAnyCurrency);
  const operatingValue = productionReady ? value(net) : undefined;
  const profit =
    operatingValue !== undefined && maintenance !== undefined && feeTotal !== undefined
      ? operatingValue - maintenance - feeTotal
      : undefined;

  return {
    area,
    incomplete,
    cost: constructionReady ? value(collectPlanMaterials(plan, env)) : undefined,
    maintenance,
    productionFees,
    feeTotal,
    feeCurrencyMismatch,
    profit,
    purchases: productionReady
      ? new Map(
          [...net].flatMap(([ticker, amount]) =>
            amount < -1e-8 ? [[ticker, -amount] as const] : [],
          ),
        )
      : undefined,
  };
}
