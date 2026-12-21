import { computed } from 'vue';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { productionStore } from '@src/infrastructure/prun-api/data/production';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';

export interface PlatformProduction {
  id: string;
  reactorTicker: string;
  capacity: number;
  activeCapacity: number;
  effectiveActiveOrders: number;
  inactiveCapacity: number;
  condition: number;
  efficiency: number;
  efficiencyFactors: PrunApi.EfficiencyFactor[];
  orders: PrunApi.ProductionOrder[];
  queuedOrders: PrunApi.ProductionOrder[];
}

export interface PlanetProduction {
  storeId: string;
  planetName: string;
  naturalId: string;
  production: PlatformProduction[];
  site: PrunApi.Site;
  platforms: PrunApi.Platform[];
  lines: PrunApi.ProductionLine[];
}

// 循环订单会自动铺满这类工厂的生产序列；旧流程结束后会按原序列自动补回，
// 换单过程中 active 会暂时下降。全部订单 recurring 且没有 halted 时按满容量计；
// 原材料不足时订单会 halted，仍按实际活跃数显示。
export function isAutoCyclingProduction(line: PrunApi.ProductionLine) {
  return line.orders.length > 0 && line.orders.every(x => x.recurring && !x.halted);
}

function activeOrderCount(line: PrunApi.ProductionLine) {
  return line.orders.filter(x => x.started !== null && !x.halted).length;
}

export function getEffectiveActiveOrderCount(line: PrunApi.ProductionLine) {
  return isAutoCyclingProduction(line) ? line.capacity : activeOrderCount(line);
}

const productionMap = computed(() => {
  const allSites = sitesStore.all.value;
  if (!allSites) {
    return {};
  }

  const result: Record<string, PlanetProduction> = {};

  for (const site of allSites) {
    const id = site.siteId;
    const lines = productionStore.getBySiteId(id) ?? [];
    const storage = storagesStore.getByAddressableId(id);

    const production: PlatformProduction[] = lines.map(line => {
      const platform = site.platforms.find(x => x.module.reactorName === line.type);

      const activeOrders = line.orders.filter(x => x.started !== null && !x.halted);
      const queuedOrders = line.orders.filter(x => x.started === null || x.halted);

      return {
        id: line.id,
        reactorTicker: platform?.module.reactorTicker ?? line.type,
        capacity: line.capacity,
        activeCapacity: activeOrders.length,
        effectiveActiveOrders: getEffectiveActiveOrderCount(line),
        inactiveCapacity: Math.max(0, line.capacity - activeOrders.length),
        condition: line.condition,
        efficiency: line.efficiency,
        efficiencyFactors: line.efficiencyFactors,
        orders: activeOrders,
        queuedOrders,
      };
    });

    result[id] = {
      storeId: storage?.find(x => x.type === 'STORE')?.id ?? '',
      planetName: getEntityNameFromAddress(site.address) || '',
      naturalId: getEntityNaturalIdFromAddress(site.address) || '',
      site,
      platforms: site.platforms,
      lines,
      production,
    };
  }

  return result;
});

export function getPlanetProduction(siteOrId?: PrunApi.Site | string | null) {
  const siteId = typeof siteOrId === 'string' ? siteOrId : siteOrId?.siteId;

  if (!siteId) {
    return undefined;
  }
  return productionMap.value[siteId] ?? undefined;
}
