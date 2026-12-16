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
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
  getLocationLineFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { getMinDaysLeft, getPlanetBurn, getResupplyDays } from '@src/core/burn';
import { getBaseStorageAnalysis, getStorageAlarmLevel } from '@src/core/storage-analysis';
import { getBaseProducts } from '@src/core/base-products';
import { getBaseGroups } from '@src/core/base-groups';
import { getBaseAlias } from '@src/core/base-aliases';
import { matchesAddressQuery, optBoolean, optString, sanitizeJson } from './helpers';

function storeSummary(store: { fetched: Ref<boolean>; all: Ref<unknown[] | undefined> }) {
  return {
    fetched: store.fetched.value,
    count: store.all.value?.length ?? 0,
  };
}

function summarizeBaseStorage(site: PrunApi.Site) {
  const store = storagesStore.getByAddressableId(site.siteId)?.find(x => x.type === 'STORE');
  const analysis = getBaseStorageAnalysis(site);
  const alarm = getStorageAlarmLevel(site);

  const items: { ticker: string; amount: number; weight: number; volume: number }[] = [];
  if (store !== undefined) {
    for (const item of store.items) {
      if (item.quantity) {
        items.push({
          ticker: item.quantity.material.ticker,
          amount: item.quantity.amount,
          weight: item.weight,
          volume: item.volume,
        });
      }
    }
  }

  return {
    storeId: store?.id ?? null,
    weightLoad: store?.weightLoad ?? 0,
    weightCapacity: store?.weightCapacity ?? 0,
    volumeLoad: store?.volumeLoad ?? 0,
    volumeCapacity: store?.volumeCapacity ?? 0,
    itemCount: items.length,
    items,
    analysis: analysis !== undefined ? sanitizeJson(analysis) : null,
    alarm: alarm !== undefined ? sanitizeJson(alarm) : null,
  };
}

function summarizeProduction(siteId: string) {
  const lines = productionStore.getBySiteId(siteId) ?? [];
  return lines.map(line => ({
    id: line.id,
    type: line.type,
    capacity: line.capacity,
    slots: line.slots,
    efficiency: line.efficiency,
    condition: line.condition,
    orders: line.orders.map(order => ({
      id: order.id,
      recurring: order.recurring,
      started: order.started?.timestamp ?? null,
      completion: order.completion?.timestamp ?? null,
      durationMs: order.duration?.millis ?? null,
      completed: order.completed,
      halted: order.halted,
      inputs: order.inputs.map(x => ({ ticker: x.material.ticker, amount: x.amount })),
      outputs: order.outputs.map(x => ({ ticker: x.material.ticker, amount: x.amount })),
    })),
  }));
}

function summarizeWorkforce(siteId: string) {
  const entry = workforcesStore.getById(siteId);
  if (entry === undefined) {
    return null;
  }
  return entry.workforces.map(wf => ({
    level: wf.level,
    population: wf.population,
    reserve: wf.reserve,
    capacity: wf.capacity,
    required: wf.required,
    satisfaction: wf.satisfaction,
    needs: wf.needs.map(need => ({
      category: need.category,
      essential: need.essential,
      ticker: need.material.ticker,
      satisfaction: need.satisfaction,
      unitsPerInterval: need.unitsPerInterval,
      remainingAllocation: need.remainingAllocation ?? 0,
    })),
  }));
}

function summarizeBurn(site: PrunApi.Site, planetNaturalId: string | undefined) {
  const planetBurn = getPlanetBurn(site);
  const configuredProducts = getBaseProducts(site.siteId) ?? [];
  const resupplyDays = getResupplyDays(planetNaturalId);
  if (planetBurn === undefined) {
    return {
      loaded: false,
      resupplyDays,
      configuredProducts,
      minDaysLeft: null,
      materials: {},
    };
  }
  const minDays = getMinDaysLeft(planetBurn.burn);
  return {
    loaded: true,
    resupplyDays,
    configuredProducts,
    minDaysLeft: minDays >= 1000 ? null : minDays,
    materials: sanitizeJson(planetBurn.burn),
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
        const includeProduction = optBoolean(params, 'includeProduction') ?? true;
        const includeWorkforce = optBoolean(params, 'includeWorkforce') ?? true;
        const includeBurn = optBoolean(params, 'includeBurn') ?? true;
        const includeStorage = optBoolean(params, 'includeStorage') ?? true;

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
            buildingCount: site.platforms.length,
            buildings: site.platforms.map(platform => ({
              id: platform.id,
              ticker: platform.module.reactorTicker,
              name: platform.module.reactorName,
              type: platform.module.type,
              condition: platform.condition,
              area: platform.area,
              reclaimableMaterials: platform.reclaimableMaterials.map(x => ({
                ticker: x.material.ticker,
                amount: x.amount,
              })),
            })),
          };

          if (includeWorkforce) {
            entry.workforce = summarizeWorkforce(site.siteId);
          }
          if (includeProduction) {
            entry.production = summarizeProduction(site.siteId);
          }
          if (includeStorage) {
            entry.storage = summarizeBaseStorage(site);
          }
          if (includeBurn) {
            entry.burn = summarizeBurn(site, planetNaturalId);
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
