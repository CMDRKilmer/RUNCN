import { McpBridgeError } from '@src/infrastructure/mcp/bridge';
import { userData } from '@src/store/user-data';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { cxStore, type TickerPriceInfo } from '@src/infrastructure/fio/cx';
import {
  DEFAULT_MAX_PREMIUM_PERCENT,
  evaluatePurchasePricing,
  type PurchasePricingSummary,
} from './fleet-pricing';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import { planetsStore } from '@src/infrastructure/prun-api/data/planets';
import { stationsStore } from '@src/infrastructure/prun-api/data/stations';
import { tilesStore } from '@src/infrastructure/prun-api/data/tiles';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
  getLocationLineFromAddress,
  isSameAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { getResupplyDays } from '@src/core/burn';
import { getBaseGroups } from '@src/core/base-groups';
import { resolveBaseAliasOrNaturalId } from '@src/core/base-aliases';
import {
  getShipsAtCX,
  type BraAdvance,
  type DispatchBaseConfig,
  type DispatchShip,
} from '@src/features/XIT/FLEET/utils';
import { planChainRoute } from '@src/features/XIT/FLEET/chain-planner';
import { fitTargetDays, getSuppliesCap } from '@src/features/XIT/FLEET/supplies-cap';
import type {
  ChainCapacity,
  ChainPlan,
  ChainPlannerBase,
} from '@src/features/XIT/FLEET/chain-types';
import type { NativeRouteRecord } from '@src/features/XIT/FLEET/native-route-registry';
import { nativeRouteRecords } from '@src/features/XIT/FLEET/native-route-registry';
import { gameRouteDefinitions } from '@src/features/XIT/FLEET/native-route-live';
import type { RouteData } from '@src/features/XIT/FLEET/native-route-socket';

const FLEET_TILE_COMMANDS = new Set(['FLEET', 'BS', 'STO', 'INV', 'STORAGE', 'BSN', 'BASEALIAS']);

export function sameIdIgnoreCase(a: string | undefined, b: string | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.trim().length > 0 &&
    a.trim().toUpperCase() === b.trim().toUpperCase()
  );
}

export function createDefaultBaseConfig(naturalId: string): DispatchBaseConfig {
  return {
    resupply: true,
    repair: false,
    days: getResupplyDays(naturalId) ?? 10,
    repAdvance: 'now',
    consumablesOnly: true,
    includeConsumables: true,
    cxBuy: true,
  };
}

export function normalizePlanBaseConfig(config: DispatchBaseConfig): DispatchBaseConfig {
  return {
    ...config,
    consumablesOnly: config.consumablesOnly ?? true,
    includeConsumables: config.includeConsumables ?? true,
    cxBuy: config.cxBuy ?? true,
  };
}

export function isValidBraAdvance(value: unknown): value is BraAdvance {
  return value === 'now' || value === '24' || value === '48';
}

function isFleetTileContent(content: string | null | undefined): boolean {
  if (content === null || content === undefined) {
    return false;
  }
  const parts = content.trim().toUpperCase().split(/\s+/);
  if (parts.length < 2 || parts[0] !== 'XIT') {
    return false;
  }
  return FLEET_TILE_COMMANDS.has(parts[1] ?? '');
}

export function getFleetTileStates(options?: {
  createMissing?: boolean;
}): { tileId: string; state: UserData.TileState }[] {
  const createMissing = options?.createMissing ?? false;
  const result: { tileId: string; state: UserData.TileState }[] = [];
  const seen = new Set<string>();

  for (const tile of tilesStore.all.value ?? []) {
    if (!isFleetTileContent(tile.content)) {
      continue;
    }
    let state = userData.tileState[tile.id];
    if (state === undefined) {
      if (!createMissing) {
        continue;
      }
      state = reactive({});
      userData.tileState[tile.id] = state;
    }
    seen.add(tile.id);
    result.push({ tileId: tile.id, state });
  }

  for (const [tileId, state] of Object.entries(userData.tileState)) {
    if (seen.has(tileId) || state === undefined) {
      continue;
    }
    if (
      state.baseConfigs !== undefined ||
      state.chainGroup !== undefined ||
      state.chainShipIds !== undefined
    ) {
      seen.add(tileId);
      result.push({ tileId, state });
    }
  }

  return result;
}

export function readPersistedBaseConfig(naturalId: string): DispatchBaseConfig | undefined {
  for (const { state } of getFleetTileStates()) {
    const configs = state.baseConfigs as Record<string, DispatchBaseConfig> | undefined;
    if (configs !== undefined && configs[naturalId] !== undefined) {
      return configs[naturalId];
    }
  }
  return undefined;
}

export function readPersistedChainSupplyDays(): number | undefined {
  for (const { state } of getFleetTileStates()) {
    const val = state.chainSupplyDays;
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      return val;
    }
  }
  return undefined;
}

export function readPersistedAllowPartialCargo(): boolean {
  for (const { state } of getFleetTileStates()) {
    if (typeof state.chainAllowPartialCargo === 'boolean') {
      return state.chainAllowPartialCargo;
    }
  }
  return false;
}

export interface FitChainRouteResult {
  bases: ChainPlannerBase[];
  plan: ChainPlan | undefined;
  fittedDays: number | undefined;
}

/**
 * Mirrors XIT FLEET's single-ship fitChainRoute: binary-searches the maximum
 * supply days (up to min(maxSupplyDays, base storageCap)) that fits the ship's
 * free cargo capacity without overCapacity or unmet chain demand.
 */
export function fitSingleShipChainRoute(input: {
  originNaturalId: string;
  capacity: ChainCapacity;
  bases: ChainPlannerBase[];
  manualBaseOrder?: boolean;
  originStock?: Record<string, number>;
  exchangeCode?: string;
  arrivalHoursByNaturalId?: Map<string, number>;
  maxSupplyDays?: number;
}): FitChainRouteResult {
  const { bases, maxSupplyDays, ...route } = input;
  const planAt = (days?: number) => {
    const fittedBases = bases.map(base =>
      days !== undefined && base.config.resupply
        ? { ...base, config: { ...base.config, days } }
        : base,
    );
    return { bases: fittedBases, plan: planChainRoute({ ...route, bases: fittedBases }) };
  };
  const resupplyBases = bases.filter(base => base.config.resupply);
  if (resupplyBases.length === 0) {
    return { ...planAt(), fittedDays: undefined };
  }
  const storageCap = Math.max(...resupplyBases.map(base => getSuppliesCap(base.site)));
  const cap =
    maxSupplyDays !== undefined && Number.isFinite(maxSupplyDays)
      ? Math.max(0, Math.min(maxSupplyDays, storageCap))
      : storageCap;
  const days = fitTargetDays(cap, target => {
    const candidate = planAt(target);
    return (
      candidate.plan !== undefined &&
      !candidate.plan.overCapacity &&
      candidate.plan.hasUnmetChainDemand !== true
    );
  });
  return { ...planAt(days), fittedDays: days };
}

export function resolveSite(query: string): PrunApi.Site | undefined {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const byId = sitesStore.getById(trimmed);
  if (byId !== undefined) {
    return byId;
  }
  const aliasResolved = resolveBaseAliasOrNaturalId(trimmed);
  if (aliasResolved !== undefined) {
    const byAlias = sitesStore.getByPlanetNaturalId(aliasResolved);
    if (byAlias !== undefined) {
      return byAlias;
    }
  }
  const direct = sitesStore.getByPlanetNaturalIdOrName(trimmed);
  if (direct !== undefined) {
    return direct;
  }
  const needle = trimmed.toLowerCase();
  for (const site of sitesStore.all.value ?? []) {
    const naturalId = getEntityNaturalIdFromAddress(site.address);
    const name = getEntityNameFromAddress(site.address);
    if (
      (naturalId !== undefined && naturalId.toLowerCase() === needle) ||
      (name !== undefined && name.toLowerCase() === needle)
    ) {
      return site;
    }
  }
  return undefined;
}

export function resolveShip(query: string): PrunApi.Ship | undefined {
  const trimmed = query.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  const byId = shipsStore.getById(trimmed);
  if (byId !== undefined) {
    return byId;
  }
  const byReg = shipsStore.getByRegistration(trimmed);
  if (byReg !== undefined) {
    return byReg;
  }
  const byName = shipsStore.getByName(trimmed);
  if (byName !== undefined) {
    return byName;
  }
  const needle = trimmed.toLowerCase();
  for (const ship of shipsStore.all.value ?? []) {
    if (
      ship.registration.toLowerCase() === needle ||
      ship.name.toLowerCase() === needle ||
      ship.id.toLowerCase() === needle
    ) {
      return ship;
    }
  }
  return undefined;
}

export function requireShip(query: string): PrunApi.Ship {
  const ship = resolveShip(query);
  if (ship === undefined) {
    throw new McpBridgeError('NOT_FOUND', `未找到飞船：${query}`);
  }
  return ship;
}

export function resolveOrigin(
  originInput: string,
  exchangeCodeInput?: string,
): { originNaturalId: string; exchangeCode: string | undefined } {
  const trimmed = originInput.trim();
  if (trimmed.length === 0) {
    throw new McpBridgeError('INVALID_PARAMS', '出发地 origin 不能为空');
  }

  const upper = trimmed.toUpperCase();
  let originNaturalId: string | undefined;
  let inferredExchange: string | undefined;

  const exByCode = exchangesStore.getByCode(upper) ?? exchangesStore.getByCode(trimmed);
  if (exByCode !== undefined) {
    originNaturalId = getEntityNaturalIdFromAddress(exByCode.address);
    inferredExchange = exByCode.code;
  }

  if (originNaturalId === undefined) {
    const exByNat =
      exchangesStore.getByNaturalId(upper) ??
      exchangesStore.getByNaturalId(trimmed) ??
      exchangesStore.all.value?.find(
        x =>
          sameIdIgnoreCase(getEntityNaturalIdFromAddress(x.address), trimmed) ||
          sameIdIgnoreCase(x.code, trimmed) ||
          sameIdIgnoreCase(x.name, trimmed),
      );
    if (exByNat !== undefined) {
      originNaturalId = getEntityNaturalIdFromAddress(exByNat.address);
      inferredExchange = exByNat.code;
    }
  }

  if (originNaturalId === undefined) {
    const exByName = exchangesStore.getByName(trimmed);
    if (exByName !== undefined) {
      originNaturalId = getEntityNaturalIdFromAddress(exByName.address);
      inferredExchange = exByName.code;
    }
  }

  if (originNaturalId === undefined) {
    const station =
      stationsStore.getByNaturalId(upper) ??
      stationsStore.getByNaturalId(trimmed) ??
      stationsStore.all.value?.find(
        x =>
          sameIdIgnoreCase(x.naturalId, trimmed) ||
          sameIdIgnoreCase(x.name, trimmed) ||
          sameIdIgnoreCase(getEntityNaturalIdFromAddress(x.address), trimmed),
      );
    if (station !== undefined) {
      originNaturalId = getEntityNaturalIdFromAddress(station.address);
      inferredExchange = exchangesStore.getByNaturalId(originNaturalId)?.code;
    }
  }

  if (originNaturalId === undefined) {
    const warehouse =
      warehousesStore.getByEntityNaturalIdOrName(trimmed) ??
      warehousesStore.getByEntityNaturalIdOrName(upper) ??
      warehousesStore.all.value?.find(
        x =>
          sameIdIgnoreCase(getEntityNaturalIdFromAddress(x.address), trimmed) ||
          sameIdIgnoreCase(getEntityNameFromAddress(x.address), trimmed),
      );
    if (warehouse !== undefined) {
      originNaturalId = getEntityNaturalIdFromAddress(warehouse.address);
      inferredExchange = exchangesStore.getByNaturalId(originNaturalId)?.code;
    }
  }

  if (originNaturalId === undefined) {
    const site = resolveSite(trimmed);
    if (site !== undefined) {
      originNaturalId = getEntityNaturalIdFromAddress(site.address);
    }
  }

  if (originNaturalId === undefined) {
    const planet =
      planetsStore.find(trimmed) ??
      planetsStore.all.value?.find(
        x => sameIdIgnoreCase(x.naturalId, trimmed) || sameIdIgnoreCase(x.name, trimmed),
      );
    if (planet !== undefined) {
      originNaturalId = planet.naturalId;
    }
  }

  const finalOrigin = originNaturalId ?? trimmed;
  let finalExchange = exchangeCodeInput?.trim().toUpperCase();
  if (finalExchange === undefined || finalExchange.length === 0) {
    finalExchange =
      inferredExchange ??
      exchangesStore.getByNaturalId(finalOrigin)?.code ??
      exchangesStore.getByNaturalId(finalOrigin.toUpperCase())?.code;
  }

  return {
    originNaturalId: finalOrigin,
    exchangeCode: finalExchange,
  };
}

export function buildChainPlannerBase(site: PrunApi.Site): ChainPlannerBase {
  const naturalId = getEntityNaturalIdFromAddress(site.address) ?? site.siteId;
  const planetName = getEntityNameFromAddress(site.address) ?? naturalId;
  const persisted = readPersistedBaseConfig(naturalId);
  const baseConfig = persisted ?? createDefaultBaseConfig(naturalId);
  return {
    siteId: site.siteId,
    naturalId,
    planetName,
    site,
    config: normalizePlanBaseConfig(baseConfig),
  };
}

export function resolveChainBases(planets?: string[], groupName?: string): ChainPlannerBase[] {
  if ((planets === undefined || planets.length === 0) && groupName === undefined) {
    throw new McpBridgeError('INVALID_PARAMS', '必须提供 planets 或 groupName');
  }

  const bases: ChainPlannerBase[] = [];
  const seenSiteIds = new Set<string>();

  if (planets !== undefined && planets.length > 0) {
    for (const query of planets) {
      const site = resolveSite(query);
      if (site === undefined) {
        throw new McpBridgeError('NOT_FOUND', `未找到玩家基地：${query}`);
      }
      if (seenSiteIds.has(site.siteId)) {
        continue;
      }
      seenSiteIds.add(site.siteId);
      bases.push(buildChainPlannerBase(site));
    }
    return bases;
  }

  const groupKey = groupName!.trim().toLowerCase();
  for (const site of sitesStore.all.value ?? []) {
    const groups = getBaseGroups(site.siteId) ?? [];
    if (!groups.some(x => x.toLowerCase() === groupKey)) {
      continue;
    }
    if (seenSiteIds.has(site.siteId)) {
      continue;
    }
    seenSiteIds.add(site.siteId);
    bases.push(buildChainPlannerBase(site));
  }

  if (bases.length === 0) {
    throw new McpBridgeError('NOT_FOUND', `基地分组「${groupName}」未包含任何基地`);
  }

  return bases;
}

export function getShipCargoStore(ship: PrunApi.Ship): PrunApi.Store | undefined {
  return (
    storagesStore.getById(ship.idShipStore) ??
    storagesStore.getByAddressableId(ship.id)?.find(x => x.type === 'SHIP_STORE')
  );
}

export function isShipCargoEmpty(cargo: PrunApi.Store | undefined): boolean {
  return (
    cargo !== undefined &&
    cargo.items.length === 0 &&
    cargo.weightLoad === 0 &&
    cargo.volumeLoad === 0
  );
}

export function buildShipCapacity(
  ship: PrunApi.Ship,
  overrideWeight?: number,
  overrideVolume?: number,
): ChainCapacity {
  const cargo = getShipCargoStore(ship);
  const weight = overrideWeight ?? cargo?.weightCapacity ?? 0;
  const volume = overrideVolume ?? cargo?.volumeCapacity ?? 0;
  const weightLoad = overrideWeight !== undefined ? 0 : (cargo?.weightLoad ?? 0);
  const volumeLoad = overrideVolume !== undefined ? 0 : (cargo?.volumeLoad ?? 0);
  if (weight <= 0 && volume <= 0) {
    throw new McpBridgeError('INVALID_STATE', `飞船 ${ship.registration} 缺少货舱容量数据`);
  }
  return {
    weight,
    volume,
    freeWeight: Math.max(0, weight - weightLoad),
    freeVolume: Math.max(0, volume - volumeLoad),
  };
}

export function buildDispatchShip(
  ship: PrunApi.Ship,
  originNaturalId: string,
  exchangeCode?: string,
): DispatchShip {
  const cxShips = getShipsAtCX() ?? [];
  const matched = cxShips.find(x => x.ship.id === ship.id);
  const warehouse = warehousesStore.getByEntityNaturalId(originNaturalId);
  const warehouseStore =
    warehouse !== undefined ? storagesStore.getById(warehouse.storeId) : matched?.warehouseStore;
  const resolvedCode =
    exchangeCode ??
    exchangesStore.getByNaturalId(originNaturalId)?.code ??
    matched?.exchangeCode ??
    '';

  return {
    ship,
    exchangeCode: resolvedCode,
    warehouseStore,
    cargoStore: getShipCargoStore(ship),
  };
}

export function resolveShipExchangeCode(ship: PrunApi.Ship): string | null {
  const shipAddress = ship.address ?? undefined;
  const location = getLocationLineFromAddress(shipAddress);
  if (location?.type !== 'STATION') {
    return null;
  }
  const exchanges = exchangesStore.all.value ?? [];
  const exchange = exchanges.find(
    x =>
      isSameAddress(shipAddress, x.address) ||
      getLocationLineFromAddress(x.address)?.entity.id === location.entity.id,
  );
  return exchange?.code ?? null;
}

export function findLocalRouteRecord(routeIdOrNaturalId: string): NativeRouteRecord | undefined {
  const key = routeIdOrNaturalId.trim();
  if (key.length === 0) {
    return undefined;
  }
  const direct = nativeRouteRecords.value[key];
  if (direct !== undefined) {
    return direct;
  }
  for (const record of Object.values(nativeRouteRecords.value)) {
    if (
      record.routeId === key ||
      sameIdIgnoreCase(record.naturalId, key) ||
      sameIdIgnoreCase(record.routeId, key)
    ) {
      return record;
    }
  }
  return undefined;
}

export function findCachedRouteDefinition(routeIdOrNaturalId: string): RouteData | undefined {
  const key = routeIdOrNaturalId.trim();
  if (key.length === 0) {
    return undefined;
  }
  for (const route of gameRouteDefinitions.value ?? []) {
    if (
      route.id === key ||
      sameIdIgnoreCase(route.naturalId, key) ||
      sameIdIgnoreCase(route.id, key)
    ) {
      return route;
    }
  }
  return undefined;
}

export function isRouteUnassigned(route: RouteData): boolean {
  const ships = shipsStore.all.value;
  if (ships === undefined) {
    return false;
  }
  return ships.every(
    ship =>
      !sameIdIgnoreCase(ship.assignedRoute ?? undefined, route.id) &&
      !sameIdIgnoreCase(ship.assignedRoute ?? undefined, route.naturalId),
  );
}

export function evaluatePurchasePricingFromStores(
  materials: Readonly<Record<string, number>>,
  exchangeCode: string | undefined,
  maxPremiumPercent = DEFAULT_MAX_PREMIUM_PERCENT,
): PurchasePricingSummary {
  const normalizedExchange =
    exchangeCode !== undefined && exchangeCode.trim().length > 0
      ? exchangeCode.trim().toUpperCase()
      : undefined;
  const currency =
    normalizedExchange !== undefined
      ? (exchangesStore.getByCode(normalizedExchange)?.currency.code ?? null)
      : null;

  return evaluatePurchasePricing({
    materials,
    exchangeCode: normalizedExchange,
    maxPremiumPercent,
    currency,
    getOrderBook: (ticker, exchange) => cxobStore.getByTicker(`${ticker}.${exchange}`),
    getFioPrice: (exchange, ticker) => {
      const prices = cxStore.prices as Map<string, Map<string, TickerPriceInfo>> | undefined;
      if (!cxStore.fetched || prices === undefined) {
        return undefined;
      }
      return prices.get(exchange)?.get(ticker);
    },
    getFallbackFioPrices: ticker => {
      const prices = cxStore.prices as Map<string, Map<string, TickerPriceInfo>> | undefined;
      if (!cxStore.fetched || prices === undefined) {
        return [];
      }
      const list: TickerPriceInfo[] = [];
      for (const [code, exchangePrices] of prices.entries()) {
        if (code === 'UNIVERSE' || code === normalizedExchange) {
          continue;
        }
        const info = exchangePrices.get(ticker);
        if (info !== undefined) {
          list.push(info);
        }
      }
      return list;
    },
  });
}
