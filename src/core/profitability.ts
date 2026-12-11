import { productionStore } from '@src/infrastructure/prun-api/data/production';
import { workforcesStore } from '@src/infrastructure/prun-api/data/workforces';
import { getPrice, sumMaterialAmountPrice } from '@src/infrastructure/fio/cx';
import { sumBy } from '@src/utils/sum-by';
import { mergeMaterialAmounts } from '@src/core/sort-materials';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import {
  calcBuildingCondition,
  calcBuildingMarketValue,
  getBuildingBuildMaterials,
  isRepairableBuilding,
} from '@src/core/buildings';
import { getBuildingLastRepair } from '@src/infrastructure/prun-api/data/sites';
import { getRecurringOrders } from '@src/core/orders';
import { timestampEachMinute } from '@src/utils/dayjs';
import { diffDays } from '@src/utils/time-diff';

export interface ProfitabilityEntry {
  siteId: string;
  naturalId: string;
  name: string;
  cost: number;
  workforceCost: number;
  materialCost: number;
  repairs: number;
  revenue: number;
  profit: number;
  margin: number;
}

export interface MaterialFlowDetail {
  ticker: string;
  dailyAmount: number;
  unitPrice: number;
  dailyValue: number;
  share: number;
}

export interface NetMaterialFlowDetail {
  ticker: string;
  outputAmount: number;
  inputAmount: number;
  workforceAmount: number;
  netAmount: number;
  unitPrice: number;
  netValue: number;
}

export interface RecipeProfitDetail {
  id: string;
  orderCount: number;
  outputs: MaterialFlowDetail[];
  inputs: MaterialFlowDetail[];
  revenue: number;
  materialCost: number;
  /** 配方贡献 = 收入 − 原料成本（建筑维修按产线整体扣除，不分摊到配方）。 */
  contribution: number;
}

export interface ProductionLineProfitDetail {
  id: string;
  ticker: string;
  capacity: number;
  efficiency: number;
  condition: number;
  efficiencyFactors: PrunApi.EfficiencyFactor[];
  idle: boolean;
  haltedCount: number;
  revenue: number;
  materialCost: number;
  repairs: number;
  /** 产线贡献毛利 = 收入 − 原料成本 − 该类建筑日维修折旧（不分摊全基地共用劳动力）。 */
  contribution: number;
  recipes: RecipeProfitDetail[];
}

export interface WorkforceNeedDetail {
  ticker: string;
  essential: boolean;
  satisfaction: number;
  dailyAmount: number;
  unitPrice: number;
  dailyCost: number;
  share: number;
}

export interface WorkforceTierDetail {
  level: string;
  population: number;
  capacity: number;
  required: number;
  satisfaction: number;
  dailyCost: number;
  needs: WorkforceNeedDetail[];
}

export interface BuildingRepairGroupDetail {
  ticker: string;
  count: number;
  activeCount: number;
  avgCondition: number;
  minCondition: number;
  unitMarketValue: number;
  totalMarketValue: number;
  dailyRepair: number;
  currentRepairCost: number;
}

export interface CurrencyFeeDetail {
  currency: string;
  dailyAmount: number;
}

export interface SiteProfitabilityDetail extends ProfitabilityEntry {
  totalArea: number;
  usedArea: number;
  investedPermits: number;
  maximumPermits: number;
  profitPerArea: number | undefined;
  buildingsMarketValue: number;
  buildingsNetValue: number;
  paybackDays: number | undefined;
  lines: ProductionLineProfitDetail[];
  outputs: MaterialFlowDetail[];
  productionInputs: MaterialFlowDetail[];
  netMaterials: NetMaterialFlowDetail[];
  workforces: WorkforceTierDetail[];
  workforceNeeds: WorkforceNeedDetail[];
  repairGroups: BuildingRepairGroupDetail[];
  productionFees: CurrencyFeeDetail[];
  unpricedTickers: string[];
}

const MS_IN_DAY = 86400000;
const ONE_DAY_DEGRADATION = 1 / 180;

function toMaterialFlows(
  amounts: PrunApi.MaterialAmount[],
  totalValue: number,
): MaterialFlowDetail[] | undefined {
  const merged = mergeMaterialAmounts(amounts);
  const result: MaterialFlowDetail[] = [];
  for (const item of merged) {
    const unitPrice = getPrice(item.material.ticker);
    if (unitPrice === undefined) {
      return undefined;
    }
    const dailyValue = item.amount * unitPrice;
    result.push({
      ticker: item.material.ticker,
      dailyAmount: item.amount,
      unitPrice,
      dailyValue,
      share: totalValue > 0 ? dailyValue / totalValue : 0,
    });
  }
  result.sort((a, b) => b.dailyValue - a.dailyValue);
  return result;
}

export function calculateSiteProfitabilityDetail(
  site: PrunApi.Site,
): SiteProfitabilityDetail | undefined {
  const production = productionStore.getBySiteId(site.siteId);
  const workforce = workforcesStore.getById(site.siteId);
  if (!workforce) {
    return undefined;
  }

  const unpriced = new Set<string>();
  function recordUnpriced(amounts: PrunApi.MaterialAmount[]) {
    for (const item of amounts) {
      if (item.amount > 0 && getPrice(item.material.ticker) === 0) {
        unpriced.add(item.material.ticker);
      }
    }
  }
  const workforceInputs: PrunApi.MaterialAmount[] = [];
  const productionInputs: PrunApi.MaterialAmount[] = [];
  const outputs: PrunApi.MaterialAmount[] = [];

  // 1. 劳动力消耗明细
  const workforces: WorkforceTierDetail[] = [];
  for (const tier of workforce.workforces) {
    const tierNeeds: WorkforceNeedDetail[] = [];
    let tierCost = 0;
    for (const need of tier.needs) {
      const ticker = need.material.ticker;
      const unitPrice = getPrice(ticker);
      if (unitPrice === undefined) {
        return undefined;
      }
      if (unitPrice === 0 && need.unitsPerInterval > 0) {
        unpriced.add(ticker);
      }
      const dailyCost = need.unitsPerInterval * unitPrice;
      tierCost += dailyCost;
      workforceInputs.push({
        material: need.material,
        amount: need.unitsPerInterval,
      });
      tierNeeds.push({
        ticker,
        essential: need.essential,
        satisfaction: need.satisfaction,
        dailyAmount: need.unitsPerInterval,
        unitPrice,
        dailyCost,
        share: 0,
      });
    }
    for (const need of tierNeeds) {
      need.share = tierCost > 0 ? need.dailyCost / tierCost : 0;
    }
    tierNeeds.sort((a, b) => b.dailyCost - a.dailyCost);
    if (tier.population > 0 || tier.capacity > 0 || tier.required > 0 || tierNeeds.length > 0) {
      workforces.push({
        level: tier.level,
        population: tier.population,
        capacity: tier.capacity,
        required: tier.required,
        satisfaction: tier.satisfaction,
        dailyCost: tierCost,
        needs: tierNeeds,
      });
    }
  }

  // 2. 建筑市价、净值与维修折旧（先算建筑，便于产线关联对应建筑日维修）
  const now = timestampEachMinute.value;
  const calculatedMarketValue = new Map<string, number>();
  let buildingsMarketValue = 0;
  let buildingsNetValue = 0;
  let repairs = 0;

  interface RepairBucket {
    ticker: string;
    count: number;
    activeCount: number;
    conditionSum: number;
    minCondition: number;
    unitMarketValue: number;
    dailyRepair: number;
    currentRepairCost: number;
  }
  const repairBuckets = new Map<string, RepairBucket>();

  for (const building of site.platforms) {
    const ticker = building.module.reactorTicker;
    let marketValue = calculatedMarketValue.get(ticker);
    if (marketValue === undefined) {
      marketValue = calcBuildingMarketValue(building, site);
      if (marketValue === undefined) {
        if (!isRepairableBuilding(building) || building.condition <= 0) {
          continue;
        }
        return undefined;
      }
      recordUnpriced(getBuildingBuildMaterials(building, site));
      calculatedMarketValue.set(ticker, marketValue);
    }

    buildingsMarketValue += marketValue;
    const age = diffDays(getBuildingLastRepair(building), now, true);
    buildingsNetValue += marketValue * calcBuildingCondition(age);

    if (!isRepairableBuilding(building)) {
      continue;
    }

    const dailyRepair = building.condition > 0 ? marketValue * ONE_DAY_DEGRADATION : 0;
    repairs += dailyRepair;
    recordUnpriced(building.repairMaterials);
    const currentRepairCost = sumMaterialAmountPrice(building.repairMaterials) ?? 0;

    let bucket = repairBuckets.get(ticker);
    if (!bucket) {
      bucket = {
        ticker,
        count: 0,
        activeCount: 0,
        conditionSum: 0,
        minCondition: building.condition,
        unitMarketValue: marketValue,
        dailyRepair: 0,
        currentRepairCost: 0,
      };
      repairBuckets.set(ticker, bucket);
    }
    bucket.count += 1;
    if (building.condition > 0) {
      bucket.activeCount += 1;
    }
    bucket.conditionSum += building.condition;
    bucket.minCondition = Math.min(bucket.minCondition, building.condition);
    bucket.dailyRepair += dailyRepair;
    bucket.currentRepairCost += currentRepairCost;
  }

  const repairGroups: BuildingRepairGroupDetail[] = [...repairBuckets.values()]
    .map(b => ({
      ticker: b.ticker,
      count: b.count,
      activeCount: b.activeCount,
      avgCondition: b.count > 0 ? b.conditionSum / b.count : 0,
      minCondition: b.minCondition,
      unitMarketValue: b.unitMarketValue,
      totalMarketValue: b.unitMarketValue * b.count,
      dailyRepair: b.dailyRepair,
      currentRepairCost: b.currentRepairCost,
    }))
    .sort((a, b) => b.dailyRepair - a.dailyRepair);

  // 3. 生产线与配方明细
  const lines: ProductionLineProfitDetail[] = [];
  const feeByCurrency = new Map<string, number>();

  if (production) {
    for (const line of production) {
      const platform = site.platforms.find(x => x.module.reactorName === line.type);
      const ticker = platform?.module.reactorTicker ?? line.type;
      const queuedOrders = getRecurringOrders(line);
      const totalDuration = sumBy(queuedOrders, x => x.duration?.millis ?? Infinity);
      const haltedCount = line.orders.filter(x => x.halted).length;

      interface RecipeBucket {
        id: string;
        orderCount: number;
        inputs: PrunApi.MaterialAmount[];
        outputs: PrunApi.MaterialAmount[];
      }
      const recipeBuckets = new Map<string, RecipeBucket>();
      let lineRevenue = 0;
      let lineMaterialCost = 0;

      for (let i = 0; i < queuedOrders.length; i++) {
        const order = queuedOrders[i];
        const recipeKey = order.recipeId || `order-${i}`;
        let bucket = recipeBuckets.get(recipeKey);
        if (!bucket) {
          bucket = { id: recipeKey, orderCount: 0, inputs: [], outputs: [] };
          recipeBuckets.set(recipeKey, bucket);
        }
        bucket.orderCount += 1;

        for (const mat of order.inputs) {
          const amount = (mat.amount * line.capacity * MS_IN_DAY) / totalDuration;
          productionInputs.push({ material: mat.material, amount });
          bucket.inputs.push({ material: mat.material, amount });
        }

        for (const mat of order.outputs) {
          const amount = (mat.amount * line.capacity * MS_IN_DAY) / totalDuration;
          outputs.push({ material: mat.material, amount });
          bucket.outputs.push({ material: mat.material, amount });
        }

        if (order.productionFee.amount > 0 && isFinite(totalDuration) && totalDuration > 0) {
          const dailyFee = (order.productionFee.amount * line.capacity * MS_IN_DAY) / totalDuration;
          const currency = order.productionFee.currency;
          feeByCurrency.set(currency, (feeByCurrency.get(currency) ?? 0) + dailyFee);
        }
      }

      const recipes: RecipeProfitDetail[] = [];
      for (const bucket of recipeBuckets.values()) {
        const recipeRev = sumMaterialAmountPrice(mergeMaterialAmounts(bucket.outputs));
        const recipeCost = sumMaterialAmountPrice(mergeMaterialAmounts(bucket.inputs));
        if (recipeRev === undefined || recipeCost === undefined) {
          return undefined;
        }
        const recipeOutputs = toMaterialFlows(bucket.outputs, recipeRev);
        const recipeInputs = toMaterialFlows(bucket.inputs, recipeCost);
        if (recipeOutputs === undefined || recipeInputs === undefined) {
          return undefined;
        }
        for (const item of [...recipeOutputs, ...recipeInputs]) {
          if (item.unitPrice === 0 && item.dailyAmount > 0) {
            unpriced.add(item.ticker);
          }
        }
        lineRevenue += recipeRev;
        lineMaterialCost += recipeCost;
        recipes.push({
          id: bucket.id,
          orderCount: bucket.orderCount,
          outputs: recipeOutputs,
          inputs: recipeInputs,
          revenue: recipeRev,
          materialCost: recipeCost,
          contribution: recipeRev - recipeCost,
        });
      }
      recipes.sort((a, b) => b.contribution - a.contribution);

      const lineRepairs = repairBuckets.get(ticker)?.dailyRepair ?? 0;
      lines.push({
        id: line.id,
        ticker,
        capacity: line.capacity,
        efficiency: line.efficiency,
        condition: line.condition,
        efficiencyFactors: line.efficiencyFactors,
        idle: queuedOrders.length === 0,
        haltedCount,
        revenue: lineRevenue,
        materialCost: lineMaterialCost,
        repairs: lineRepairs,
        contribution: lineRevenue - lineMaterialCost - lineRepairs,
        recipes,
      });
    }
  }
  lines.sort((a, b) => b.contribution - a.contribution);

  // 4. 汇总与物料流
  const workforceCost = sumMaterialAmountPrice(mergeMaterialAmounts(workforceInputs));
  const materialCost = sumMaterialAmountPrice(mergeMaterialAmounts(productionInputs));
  const revenue = sumMaterialAmountPrice(mergeMaterialAmounts(outputs));
  if (revenue === undefined || workforceCost === undefined || materialCost === undefined) {
    return undefined;
  }

  const outputFlows = toMaterialFlows(outputs, revenue);
  const inputFlows = toMaterialFlows(productionInputs, materialCost);
  if (outputFlows === undefined || inputFlows === undefined) {
    return undefined;
  }

  // 合并劳动力消耗品（跨工种合计）
  const wfNeedMap = new Map<
    string,
    {
      ticker: string;
      essential: boolean;
      satisfactionSum: number;
      dailyAmount: number;
      unitPrice: number;
      dailyCost: number;
    }
  >();
  for (const tier of workforces) {
    for (const need of tier.needs) {
      const existing = wfNeedMap.get(need.ticker);
      if (existing) {
        existing.essential = existing.essential || need.essential;
        existing.satisfactionSum += need.satisfaction * need.dailyAmount;
        existing.dailyAmount += need.dailyAmount;
        existing.dailyCost += need.dailyCost;
      } else {
        wfNeedMap.set(need.ticker, {
          ticker: need.ticker,
          essential: need.essential,
          satisfactionSum: need.satisfaction * need.dailyAmount,
          dailyAmount: need.dailyAmount,
          unitPrice: need.unitPrice,
          dailyCost: need.dailyCost,
        });
      }
    }
  }
  const workforceNeeds: WorkforceNeedDetail[] = [...wfNeedMap.values()]
    .map(x => ({
      ticker: x.ticker,
      essential: x.essential,
      satisfaction: x.dailyAmount > 0 ? x.satisfactionSum / x.dailyAmount : 0,
      dailyAmount: x.dailyAmount,
      unitPrice: x.unitPrice,
      dailyCost: x.dailyCost,
      share: workforceCost > 0 ? x.dailyCost / workforceCost : 0,
    }))
    .sort((a, b) => b.dailyCost - a.dailyCost);

  // 净物料流量（产出 − 生产原料 − 劳动力消耗）
  const netMap = new Map<string, NetMaterialFlowDetail>();
  function ensureNet(ticker: string, unitPrice: number) {
    let entry = netMap.get(ticker);
    if (!entry) {
      entry = {
        ticker,
        outputAmount: 0,
        inputAmount: 0,
        workforceAmount: 0,
        netAmount: 0,
        unitPrice,
        netValue: 0,
      };
      netMap.set(ticker, entry);
    }
    return entry;
  }
  for (const item of outputFlows) {
    ensureNet(item.ticker, item.unitPrice).outputAmount += item.dailyAmount;
  }
  for (const item of inputFlows) {
    ensureNet(item.ticker, item.unitPrice).inputAmount += item.dailyAmount;
  }
  for (const item of workforceNeeds) {
    ensureNet(item.ticker, item.unitPrice).workforceAmount += item.dailyAmount;
  }
  const netMaterials = [...netMap.values()]
    .map(x => {
      const netAmount = x.outputAmount - x.inputAmount - x.workforceAmount;
      return {
        ...x,
        netAmount,
        netValue: netAmount * x.unitPrice,
      };
    })
    .sort((a, b) => b.netValue - a.netValue);

  const productionFees: CurrencyFeeDetail[] = [...feeByCurrency.entries()]
    .map(([currency, dailyAmount]) => ({ currency, dailyAmount }))
    .sort((a, b) => b.dailyAmount - a.dailyAmount);

  const cost = workforceCost + materialCost;
  const profit = revenue - cost - repairs;
  const margin = revenue !== 0 ? profit / revenue : 0;
  const usedArea = sumBy(site.platforms, x => x.area);

  return {
    siteId: site.siteId,
    naturalId: getEntityNaturalIdFromAddress(site.address) ?? '',
    name: getEntityNameFromAddress(site.address)!,
    cost,
    workforceCost,
    materialCost,
    repairs,
    revenue,
    profit,
    margin,
    totalArea: site.area,
    usedArea,
    investedPermits: site.investedPermits,
    maximumPermits: site.maximumPermits,
    profitPerArea: usedArea > 0 ? profit / usedArea : undefined,
    buildingsMarketValue,
    buildingsNetValue,
    paybackDays: profit > 0 ? buildingsMarketValue / profit : undefined,
    lines,
    outputs: outputFlows,
    productionInputs: inputFlows,
    netMaterials,
    workforces,
    workforceNeeds,
    repairGroups,
    productionFees,
    unpricedTickers: [...unpriced].sort(),
  };
}

export function calculateSiteProfitability(site: PrunApi.Site): ProfitabilityEntry | undefined {
  return calculateSiteProfitabilityDetail(site);
}
