import config from '@src/infrastructure/shell/config';
import { mcpBridge, type McpToolDefinition } from '@src/infrastructure/mcp/bridge';
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { flightsStore } from '@src/infrastructure/prun-api/data/flights';
import { productionStore } from '@src/infrastructure/prun-api/data/production';
import { workforcesStore } from '@src/infrastructure/prun-api/data/workforces';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { planetsStore } from '@src/infrastructure/prun-api/data/planets';
import { contractsStore } from '@src/infrastructure/prun-api/data/contracts';
import { contractDraftsStore } from '@src/infrastructure/prun-api/data/contract-drafts';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
  getLocationLineFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { type BurnValues, getMinDaysLeft, getPlanetBurn, getResupplyDays } from '@src/core/burn';
import { getBaseStorageAnalysis, getStorageAlarmLevel } from '@src/core/storage-analysis';
import { getBaseProducts } from '@src/core/base-products';
import { getBaseGroups } from '@src/core/base-groups';
import { getBaseAlias } from '@src/core/base-aliases';
import { userData } from '@src/store/user-data';
import { roundNumber } from '@src/utils/round-number';
import { matchesAddressQuery, optBoolean, optString, sanitizeJson } from './helpers';

function storeSummary(store: { fetched: Ref<boolean>; all: Ref<unknown[] | undefined> }) {
  return {
    fetched: store.fetched.value,
    count: store.all.value?.length ?? 0,
  };
}

function materialAmounts(materials: PrunApi.MaterialAmount[]) {
  return materials.map(x => ({ ticker: x.material.ticker, amount: x.amount }));
}

function summarizeBuildings(site: PrunApi.Site, detailed: boolean, includeReclaimable: boolean) {
  if (detailed) {
    return site.platforms.map(platform => ({
      id: platform.id,
      ticker: platform.module.reactorTicker,
      name: platform.module.reactorName,
      type: platform.module.type,
      condition: roundNumber(platform.condition, 3),
      area: platform.area,
      ...(includeReclaimable
        ? { reclaimableMaterials: materialAmounts(platform.reclaimableMaterials) }
        : {}),
    }));
  }

  const groups = new Map<
    string,
    {
      ticker: string;
      count: number;
      area: number;
      minCondition: number;
      maxCondition: number;
      reclaimable: Map<string, number>;
    }
  >();
  for (const platform of site.platforms) {
    const ticker = platform.module.reactorTicker;
    let group = groups.get(ticker);
    if (group === undefined) {
      group = {
        ticker,
        count: 0,
        area: 0,
        minCondition: 1,
        maxCondition: 0,
        reclaimable: new Map(),
      };
      groups.set(ticker, group);
    }
    group.count++;
    group.area += platform.area;
    group.minCondition = Math.min(group.minCondition, platform.condition);
    group.maxCondition = Math.max(group.maxCondition, platform.condition);
    if (includeReclaimable) {
      for (const item of platform.reclaimableMaterials) {
        const material = item.material.ticker;
        group.reclaimable.set(material, (group.reclaimable.get(material) ?? 0) + item.amount);
      }
    }
  }

  return Array.from(groups.values(), group => ({
    ticker: group.ticker,
    count: group.count,
    area: group.area,
    minCondition: roundNumber(group.minCondition, 3),
    maxCondition: roundNumber(group.maxCondition, 3),
    ...(includeReclaimable
      ? {
          reclaimableMaterials: Array.from(group.reclaimable, ([ticker, amount]) => ({
            ticker,
            amount,
          })),
        }
      : {}),
  }));
}

function summarizeBaseStorage(site: PrunApi.Site, includeDetails: boolean) {
  const store = storagesStore.getByAddressableId(site.siteId)?.find(x => x.type === 'STORE');
  const analysis = getBaseStorageAnalysis(site);
  const alarm = getStorageAlarmLevel(site);

  const items: { ticker: string; amount: number; weight?: number; volume?: number }[] = [];
  if (store !== undefined) {
    for (const item of store.items) {
      if (item.quantity) {
        items.push({
          ticker: item.quantity.material.ticker,
          amount: item.quantity.amount,
          ...(includeDetails ? { weight: item.weight, volume: item.volume } : {}),
        });
      }
    }
  }

  return {
    storeId: store?.id ?? null,
    weightLoad: roundNumber(store?.weightLoad ?? 0, 2),
    weightCapacity: store?.weightCapacity ?? 0,
    volumeLoad: roundNumber(store?.volumeLoad ?? 0, 2),
    volumeCapacity: store?.volumeCapacity ?? 0,
    itemCount: items.length,
    items,
    analysis:
      analysis !== undefined
        ? includeDetails
          ? sanitizeJson(analysis)
          : {
              fillPercentWeight: roundNumber(analysis.fillPercentWeight, 3),
              fillPercentVolume: roundNumber(analysis.fillPercentVolume, 3),
              needFillRatio: roundNumber(analysis.needFillRatio, 3),
              daysUntilFull: roundNumber(analysis.daysUntilFull, 1),
              suppliesCapDays: roundNumber(analysis.suppliesCapDays, 1),
              bindingLimit: analysis.bindingLimit ?? null,
            }
        : null,
    alarm: alarm !== undefined ? sanitizeJson(alarm) : null,
  };
}

function summarizeProductionOrders(orders: PrunApi.ProductionOrder[], aggregate: boolean) {
  if (!aggregate) {
    return orders.map(order => ({
      id: order.id,
      recurring: order.recurring,
      started: order.started?.timestamp ?? null,
      completion: order.completion?.timestamp ?? null,
      durationMs: order.duration?.millis ?? null,
      completed: order.completed,
      halted: order.halted,
      inputs: materialAmounts(order.inputs),
      outputs: materialAmounts(order.outputs),
    }));
  }

  const groups = new Map<
    string,
    {
      inputs: { ticker: string; amount: number }[];
      outputs: { ticker: string; amount: number }[];
      durationMs: number | null;
      recurring: boolean;
      halted: boolean;
      count: number;
      active: number;
      nextCompletion: number | null;
    }
  >();
  for (const order of orders) {
    const inputs = materialAmounts(order.inputs);
    const outputs = materialAmounts(order.outputs);
    const durationMs = order.duration?.millis ?? null;
    const key = JSON.stringify([order.recurring, order.halted, durationMs, inputs, outputs]);
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        inputs,
        outputs,
        durationMs,
        recurring: order.recurring,
        halted: order.halted,
        count: 0,
        active: 0,
        nextCompletion: null,
      };
      groups.set(key, group);
    }
    group.count++;
    if (order.started?.timestamp !== undefined && !order.halted) {
      group.active++;
      const completion = order.completion?.timestamp ?? null;
      if (
        completion !== null &&
        (group.nextCompletion === null || completion < group.nextCompletion)
      ) {
        group.nextCompletion = completion;
      }
    }
  }
  return Array.from(groups.values());
}

function summarizeProduction(siteId: string, aggregateOrders: boolean) {
  const lines = productionStore.getBySiteId(siteId) ?? [];
  return lines.map(line => ({
    id: line.id,
    type: line.type,
    capacity: line.capacity,
    slots: line.slots,
    efficiency: roundNumber(line.efficiency, 3),
    condition: roundNumber(line.condition, 3),
    orders: summarizeProductionOrders(line.orders, aggregateOrders),
  }));
}

function summarizeWorkforce(siteId: string, includeDetails: boolean) {
  const entry = workforcesStore.getById(siteId);
  if (entry === undefined) {
    return null;
  }
  if (includeDetails) {
    return entry.workforces.map(wf => ({
      level: wf.level,
      population: wf.population,
      reserve: wf.reserve,
      capacity: wf.capacity,
      required: wf.required,
      satisfaction: roundNumber(wf.satisfaction, 3),
      needs: wf.needs.map(need => ({
        category: need.category,
        essential: need.essential,
        ticker: need.material.ticker,
        satisfaction: roundNumber(need.satisfaction, 3),
        unitsPerInterval: roundNumber(need.unitsPerInterval, 3),
        remainingAllocation: roundNumber(need.remainingAllocation ?? 0, 3),
      })),
    }));
  }
  return entry.workforces
    .filter(wf => wf.population > 0 || wf.required > 0 || wf.reserve > 0)
    .map(wf => ({
      level: wf.level,
      population: wf.population,
      reserve: wf.reserve,
      capacity: wf.capacity,
      required: wf.required,
      satisfaction: roundNumber(wf.satisfaction, 3),
      needs: wf.needs
        .filter(need => need.unitsPerInterval > 0)
        .map(need => ({
          ticker: need.material.ticker,
          essential: need.essential,
          unitsPerInterval: roundNumber(need.unitsPerInterval, 3),
          // 已满足（satisfaction === 1）的需求不重复输出。
          ...(need.satisfaction < 1 ? { satisfaction: roundNumber(need.satisfaction, 3) } : {}),
        })),
    }));
}

function summarizeBurnMaterials(burn: BurnValues) {
  const result: Record<string, unknown> = {};
  for (const [ticker, mat] of Object.entries(burn)) {
    result[ticker] = {
      dailyAmount: roundNumber(mat.dailyAmount, 2),
      inventory: mat.inventory,
      daysLeft: roundNumber(mat.daysLeft, 1),
      input: roundNumber(mat.input, 2),
      output: roundNumber(mat.output, 2),
      workforce: roundNumber(mat.workforce, 2),
      remainingAllocation: roundNumber(mat.remainingAllocation ?? 0, 3),
      type: mat.type,
    };
  }
  return result;
}

function summarizeBurn(
  site: PrunApi.Site,
  planetNaturalId: string | undefined,
  includeMaterials: boolean,
) {
  const planetBurn = getPlanetBurn(site);
  const configuredProducts = getBaseProducts(site.siteId) ?? [];
  const resupplyDays = getResupplyDays(planetNaturalId);
  if (planetBurn === undefined) {
    return {
      loaded: false,
      resupplyDays,
      configuredProducts,
      minDaysLeft: null,
      lowMaterials: [],
      ...(includeMaterials ? { materials: {} } : {}),
    };
  }
  const minDays = getMinDaysLeft(planetBurn.burn);
  const yellow = userData.settings.burn.yellow;
  const lowMaterials = Object.entries(planetBurn.burn)
    .filter(([, mat]) => mat.dailyAmount < 0 && mat.daysLeft <= yellow)
    .sort(([, a], [, b]) => a.daysLeft - b.daysLeft)
    .map(([ticker, mat]) => ({
      ticker,
      dailyAmount: roundNumber(mat.dailyAmount, 2),
      inventory: mat.inventory,
      daysLeft: roundNumber(mat.daysLeft, 1),
    }));

  return {
    loaded: true,
    resupplyDays,
    configuredProducts,
    minDaysLeft: minDays >= 1000 ? null : roundNumber(minDays, 1),
    lowMaterials,
    ...(includeMaterials ? { materials: summarizeBurnMaterials(planetBurn.burn) } : {}),
  };
}

export function createBaseTools(): McpToolDefinition[] {
  return [
    {
      name: 'prun_status',
      requiresWrite: false,
      handler: (_params, ctx) => {
        const company = companyStore.value;
        return {
          version: config.version,
          allowWrite: ctx.allowWrite,
          company:
            company !== undefined
              ? { id: company.id, code: company.code, name: company.name }
              : null,
          toolCount: mcpBridge.listRegisteredTools().length,
          stores: {
            sites: storeSummary(sitesStore),
            storages: storeSummary(storagesStore),
            ships: storeSummary(shipsStore),
            flights: storeSummary(flightsStore),
            production: storeSummary(productionStore),
            workforces: storeSummary(workforcesStore),
            warehouses: storeSummary(warehousesStore),
            materials: storeSummary(materialsStore),
            planets: storeSummary(planetsStore),
            contracts: storeSummary(contractsStore),
            contractDrafts: storeSummary(contractDraftsStore),
          },
        };
      },
    },
    {
      name: 'prun_get_bases',
      requiresWrite: false,
      handler: params => {
        const siteId = optString(params, 'siteId');
        const planet = optString(params, 'planet');
        const includeBuildings = optBoolean(params, 'includeBuildings') ?? true;
        const includeReclaimable = optBoolean(params, 'includeReclaimable') ?? false;
        const detailedBuildings = optBoolean(params, 'detailedBuildings') ?? false;
        const includeWorkforce = optBoolean(params, 'includeWorkforce') ?? true;
        const includeWorkforceDetails = optBoolean(params, 'includeWorkforceDetails') ?? false;
        const includeProduction = optBoolean(params, 'includeProduction') ?? true;
        const aggregateOrders = optBoolean(params, 'aggregateOrders') ?? true;
        const includeBurn = optBoolean(params, 'includeBurn') ?? true;
        const includeBurnMaterials = optBoolean(params, 'includeBurnMaterials') ?? false;
        const includeStorage = optBoolean(params, 'includeStorage') ?? true;
        const includeStorageDetails = optBoolean(params, 'includeStorageDetails') ?? false;

        const sites = sitesStore.all.value ?? [];
        const bases: Record<string, unknown>[] = [];
        for (const site of sites) {
          if (siteId !== undefined && site.siteId !== siteId) {
            continue;
          }
          if (planet !== undefined) {
            const alias = getBaseAlias(site.siteId);
            const aliasMatch =
              alias !== undefined && alias.toLowerCase().includes(planet.toLowerCase());
            if (!aliasMatch && !matchesAddressQuery(site.address, planet)) {
              continue;
            }
          }

          const location = getLocationLineFromAddress(site.address);
          const planetNaturalId = getEntityNaturalIdFromAddress(site.address);
          const planetName = getEntityNameFromAddress(site.address);

          const entry: Record<string, unknown> = {
            siteId: site.siteId,
            planetId: location?.entity.id ?? null,
            planetNaturalId: planetNaturalId ?? null,
            planetName: planetName ?? null,
            alias: getBaseAlias(site.siteId) ?? null,
            groups: getBaseGroups(site.siteId) ?? [],
            area: site.area,
            investedPermits: site.investedPermits,
            maximumPermits: site.maximumPermits,
          };

          if (includeBuildings) {
            entry.buildings = summarizeBuildings(site, detailedBuildings, includeReclaimable);
          }
          if (includeWorkforce) {
            entry.workforce = summarizeWorkforce(site.siteId, includeWorkforceDetails);
          }
          if (includeProduction) {
            entry.production = summarizeProduction(site.siteId, aggregateOrders);
          }
          if (includeStorage) {
            entry.storage = summarizeBaseStorage(site, includeStorageDetails);
          }
          if (includeBurn) {
            entry.burn = summarizeBurn(site, planetNaturalId, includeBurnMaterials);
          }

          bases.push(entry);
        }

        return {
          count: bases.length,
          bases,
        };
      },
    },
  ];
}
