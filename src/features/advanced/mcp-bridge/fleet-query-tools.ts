import { McpBridgeError, type McpToolDefinition } from '@src/infrastructure/mcp/bridge';
import { userData } from '@src/store/user-data';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { flightsStore } from '@src/infrastructure/prun-api/data/flights';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { getBaseGroups } from '@src/core/base-groups';
import { shipsAtBaseMap } from '@src/core/base-ship-map';
import { shipFuelRemainingFor } from '@src/features/XIT/FTC/ship-fuel';
import {
  chainShipFirstRefill,
  chainShipFuelCaps,
  estimateChainFlightTimes,
  type ChainFlightEstimate,
} from '@src/features/XIT/FLEET/chain-flight-time';
import { computeLoopPlan } from '@src/features/XIT/FLEET/use-chain-loop-planning';
import {
  fuelPerRound,
  loopRecurringBill,
  loopStockingBill,
  loopStockingRounds,
} from '@src/features/XIT/FLEET/native-route-loop';
import { legLoadWeight } from '@src/features/XIT/FLEET/native-route-plan';
import { billShortfall, readOriginStock } from '@src/features/XIT/FLEET/native-route-purchase';
import { nativeRouteRecords } from '@src/features/XIT/FLEET/native-route-registry';
import { gameRouteDefinitions, liveNativeRoutes } from '@src/features/XIT/FLEET/native-route-live';
import { socketGetRoutes } from '@src/features/XIT/FLEET/native-route-socket';
import type { ChainCapacity } from '@src/features/XIT/FLEET/chain-types';
import { gameNow } from '@src/infrastructure/fio/orbit';
import { roundNumber } from '@src/utils/round-number';
import {
  optBoolean,
  optNumber,
  optString,
  optStringArray,
  reqString,
  sanitizeJson,
} from './helpers';
import {
  buildShipCapacity,
  fitSingleShipChainRoute,
  getFleetTileStates,
  getShipCargoStore,
  readPersistedChainSupplyDays,
  requireShip,
  resolveChainBases,
  resolveOrigin,
  resolveShipExchangeCode,
} from './fleet-shared';
import { buildRouteList, matchesRouteQuery, summarizeRouteRecord } from './route-summary';

function buildGroupedBasesSnapshot() {
  const byGroup: Record<string, { siteId: string; naturalId: string; planetName: string }[]> = {};
  for (const site of sitesStore.all.value ?? []) {
    const groups = getBaseGroups(site.siteId);
    if (groups === undefined || groups.length === 0) {
      continue;
    }
    const naturalId = getEntityNaturalIdFromAddress(site.address) ?? site.siteId;
    const planetName = getEntityNameFromAddress(site.address) ?? naturalId;
    for (const group of groups) {
      if (byGroup[group] === undefined) {
        byGroup[group] = [];
      }
      byGroup[group].push({ siteId: site.siteId, naturalId, planetName });
    }
  }
  return byGroup;
}

function summarizeShip(ship: PrunApi.Ship, includeDetails: boolean) {
  const cargo = getShipCargoStore(ship);
  const fuel = shipFuelRemainingFor(ship);
  const addr = ship.address ?? undefined;
  const flight =
    ship.flightId !== null && ship.flightId.length > 0
      ? flightsStore.getById(ship.flightId)
      : undefined;

  const cargoItems: { ticker: string; amount: number; weight?: number; volume?: number }[] = [];
  if (cargo !== undefined) {
    for (const item of cargo.items) {
      if (item.quantity) {
        cargoItems.push({
          ticker: item.quantity.material.ticker,
          amount: item.quantity.amount,
          ...(includeDetails ? { weight: item.weight, volume: item.volume } : {}),
        });
      }
    }
  }

  return {
    id: ship.id,
    registration: ship.registration,
    name: ship.name,
    ...(includeDetails ? { blueprintNaturalId: ship.blueprintNaturalId } : {}),
    condition: roundNumber(ship.condition, 3),
    status: ship.status,
    assignedRoute: ship.assignedRoute ?? null,
    location: {
      naturalId: getEntityNaturalIdFromAddress(addr) ?? null,
      name: getEntityNameFromAddress(addr) ?? null,
    },
    exchangeCode: resolveShipExchangeCode(ship),
    cargo: {
      storeId: cargo?.id ?? null,
      weightLoad: roundNumber(cargo?.weightLoad ?? 0, 2),
      weightCapacity: cargo?.weightCapacity ?? 0,
      freeWeight:
        cargo !== undefined
          ? roundNumber(Math.max(0, cargo.weightCapacity - cargo.weightLoad), 2)
          : 0,
      volumeLoad: roundNumber(cargo?.volumeLoad ?? 0, 2),
      volumeCapacity: cargo?.volumeCapacity ?? 0,
      freeVolume:
        cargo !== undefined
          ? roundNumber(Math.max(0, cargo.volumeCapacity - cargo.volumeLoad), 2)
          : 0,
      items: cargoItems,
    },
    fuel: {
      stlRemaining: fuel.stlRemaining,
      stlCapacity: fuel.stlCap,
      ftlRemaining: fuel.ftlRemaining,
      ftlCapacity: fuel.ftlCap,
    },
    flight:
      flight !== undefined
        ? {
            id: flight.id,
            originNaturalId: getEntityNaturalIdFromAddress(flight.origin) ?? null,
            originName: getEntityNameFromAddress(flight.origin) ?? null,
            destinationNaturalId: getEntityNaturalIdFromAddress(flight.destination) ?? null,
            destinationName: getEntityNameFromAddress(flight.destination) ?? null,
            departure: flight.departure.timestamp,
            arrival: flight.arrival.timestamp,
            currentSegmentIndex: flight.currentSegmentIndex,
            segmentCount: flight.segments.length,
            aborted: flight.aborted,
          }
        : null,
  };
}

function summarizeWarehouse(warehouse: PrunApi.Warehouse) {
  const store = storagesStore.getById(warehouse.storeId);
  const naturalId = getEntityNaturalIdFromAddress(warehouse.address) ?? null;
  const name = getEntityNameFromAddress(warehouse.address) ?? null;
  const items: Record<string, number> = {};
  if (store !== undefined) {
    for (const item of store.items) {
      if (item.quantity) {
        const ticker = item.quantity.material.ticker;
        items[ticker] = (items[ticker] ?? 0) + item.quantity.amount;
      }
    }
  }
  return {
    warehouseId: warehouse.warehouseId,
    storeId: warehouse.storeId,
    naturalId,
    name,
    exchangeCode:
      naturalId !== null ? (exchangesStore.getByNaturalId(naturalId)?.code ?? null) : null,
    weightLoad: roundNumber(store?.weightLoad ?? 0, 2),
    weightCapacity: store?.weightCapacity ?? warehouse.weightCapacity,
    volumeLoad: roundNumber(store?.volumeLoad ?? 0, 2),
    volumeCapacity: store?.volumeCapacity ?? warehouse.volumeCapacity,
    itemCount: Object.keys(items).length,
    items,
  };
}

function matchesShipQuery(ship: PrunApi.Ship, query: string): boolean {
  const needle = query.toLowerCase();
  return (
    ship.id.toLowerCase() === needle ||
    ship.registration.toLowerCase().includes(needle) ||
    ship.name.toLowerCase().includes(needle)
  );
}

export function createFleetQueryTools(): McpToolDefinition[] {
  return [
    {
      name: 'prun_fleet_get_state',
      requiresWrite: false,
      handler: async (params, ctx) => {
        const refreshRoutes = optBoolean(params, 'refreshRoutes') ?? false;
        const shipFilter = optString(params, 'ship');
        const routeIdFilter = optString(params, 'routeId');
        const includeDefinitions = optBoolean(params, 'includeDefinitions') ?? false;
        const includeFleetTiles = optBoolean(params, 'includeFleetTiles') ?? false;
        const includeRegistered = optBoolean(params, 'includeRegistered') ?? false;
        const includeEncodedWaypoints = optBoolean(params, 'includeEncodedWaypoints') ?? false;
        const includeShipDetails = optBoolean(params, 'includeShipDetails') ?? false;

        if (refreshRoutes && !ctx.allowWrite) {
          throw new McpBridgeError(
            'WRITE_DISABLED',
            '刷新服务端原生航线需要向游戏服务器发送请求，请在 XIT SET -> MCP 中开启写权限后重试，或使用 refreshRoutes=false 读取本地缓存',
          );
        }

        let refreshed = false;
        let refreshError: string | undefined;
        if (refreshRoutes) {
          try {
            const fetched = await socketGetRoutes();
            gameRouteDefinitions.value = fetched;
            refreshed = true;
          } catch (err) {
            refreshError = err instanceof Error ? err.message : String(err);
          }
        }

        const allShips = shipsStore.all.value ?? [];
        const filteredShips =
          shipFilter !== undefined
            ? allShips.filter(x => matchesShipQuery(x, shipFilter))
            : allShips;

        const warehouses = (warehousesStore.all.value ?? []).map(x => summarizeWarehouse(x));

        const registeredRecords = Object.values(nativeRouteRecords.value).filter(
          x => routeIdFilter === undefined || matchesRouteQuery(x, routeIdFilter),
        );
        const routeOptions = { includeEncoded: includeEncodedWaypoints };
        const routeList = buildRouteList(
          registeredRecords,
          liveNativeRoutes.value,
          routeIdFilter,
          routeOptions,
        );
        const registeredSnapshots = includeRegistered
          ? registeredRecords.map(x => summarizeRouteRecord(x, routeOptions))
          : undefined;
        const definitions = (gameRouteDefinitions.value ?? []).filter(
          x => routeIdFilter === undefined || matchesRouteQuery(x, routeIdFilter),
        );

        const fleetTileConfigs = includeFleetTiles
          ? getFleetTileStates().map(({ tileId, state }) => ({
              tileId,
              chainGroup: state.chainGroup ?? null,
              chainShipIds: state.chainShipIds ?? [],
              chainLoopMode: state.chainLoopMode ?? false,
              chainAllowPartialCargo: state.chainAllowPartialCargo ?? false,
              chainSupplyDays: state.chainSupplyDays ?? null,
              baseConfigs: state.baseConfigs ?? {},
            }))
          : undefined;

        return sanitizeJson({
          config: {
            baseGroups: buildGroupedBasesSnapshot(),
            baseGroupsBySiteId: userData.baseGroups,
            baseProducts: userData.baseProducts,
            baseAliases: userData.baseAliases,
            shipsAtBase: shipsAtBaseMap.value,
            burnSettings: userData.settings.burn,
            nxFuelTargets: userData.settings.nx,
            ...(fleetTileConfigs !== undefined ? { fleetTiles: fleetTileConfigs } : {}),
          },
          ships: filteredShips.map(x => summarizeShip(x, includeShipDetails)),
          warehouses,
          routes: {
            refreshed,
            ...(refreshError !== undefined ? { refreshError } : {}),
            list: routeList,
            ...(registeredSnapshots !== undefined ? { registered: registeredSnapshots } : {}),
            ...(includeDefinitions ? { definitions } : {}),
          },
        });
      },
    },
    {
      name: 'prun_fleet_plan_chain',
      requiresWrite: false,
      handler: async params => {
        const originInput = reqString(params, 'origin');
        const planets = optStringArray(params, 'planets');
        const groupName = optString(params, 'groupName');
        const shipQuery = optString(params, 'ship');
        const shipCapacityWeight = optNumber(params, 'shipCapacityWeight');
        const shipCapacityVolume = optNumber(params, 'shipCapacityVolume');
        const exchangeCodeInput = optString(params, 'exchangeCode');
        const manualBaseOrder = optBoolean(params, 'manualBaseOrder') ?? false;
        const estimateFlightTime = optBoolean(params, 'estimateFlightTime') ?? true;
        const maxSupplyDaysRaw = optNumber(params, 'maxSupplyDays');
        if (maxSupplyDaysRaw !== undefined && maxSupplyDaysRaw < 0) {
          throw new McpBridgeError('INVALID_PARAMS', '参数 maxSupplyDays 必须是非负数字');
        }
        const maxSupplyDays = maxSupplyDaysRaw ?? readPersistedChainSupplyDays();

        const { originNaturalId, exchangeCode } = resolveOrigin(originInput, exchangeCodeInput);
        const bases = resolveChainBases(planets, groupName);

        let ship: PrunApi.Ship | undefined;
        let capacity: ChainCapacity;
        if (shipQuery !== undefined) {
          ship = requireShip(shipQuery);
          capacity = buildShipCapacity(ship, shipCapacityWeight, shipCapacityVolume);
        } else {
          if (
            shipCapacityWeight === undefined ||
            shipCapacityVolume === undefined ||
            shipCapacityWeight <= 0 ||
            shipCapacityVolume <= 0
          ) {
            throw new McpBridgeError(
              'INVALID_PARAMS',
              '未指定 ship 时，必须提供正数的 shipCapacityWeight 和 shipCapacityVolume',
            );
          }
          capacity = {
            weight: shipCapacityWeight,
            volume: shipCapacityVolume,
            freeWeight: shipCapacityWeight,
            freeVolume: shipCapacityVolume,
          };
        }

        const originStock = readOriginStock(originNaturalId);
        const fittedBase = fitSingleShipChainRoute({
          originNaturalId,
          capacity,
          bases,
          manualBaseOrder,
          originStock,
          exchangeCode,
          maxSupplyDays,
        });
        const basePlan = fittedBase.plan;
        if (basePlan === undefined) {
          throw new McpBridgeError(
            'PLAN_UNAVAILABLE',
            '缺少基地生产/消耗数据或舱容无效，无法规划环线',
          );
        }

        let finalPlan = basePlan;
        let fittedSupplyDays = fittedBase.fittedDays;
        let flightEstimate: ChainFlightEstimate | undefined;
        let arrivalHours: Record<string, number> | undefined;

        if (estimateFlightTime && ship !== undefined && basePlan.stops.length > 0) {
          const stops = basePlan.stops.map(x => ({
            naturalId: x.naturalId,
            planetName: x.planetName,
          }));
          const legCount = stops.length + 1;
          flightEstimate = await estimateChainFlightTimes({
            ship,
            origin: originNaturalId,
            stops,
            legPayloads: Array.from({ length: legCount }, (_, index) =>
              legLoadWeight(basePlan, index + 1, legCount),
            ),
          });
          if (flightEstimate.ok) {
            const arrivalMap = new Map<string, number>();
            const startAtMs = flightEstimate.legs[0]?.departAtMs ?? gameNow();
            for (let i = 0; i < basePlan.stops.length; i++) {
              const stop = basePlan.stops.at(i);
              const leg = flightEstimate.legs.at(i);
              if (stop === undefined || leg === undefined || !leg.ok) {
                continue;
              }
              const hours = (leg.arriveAtMs - startAtMs) / 3600000;
              if (hours > 0) {
                arrivalMap.set(stop.naturalId, hours);
              }
            }
            if (arrivalMap.size > 0) {
              arrivalHours = Object.fromEntries(arrivalMap);
              const adjusted = fitSingleShipChainRoute({
                originNaturalId,
                capacity,
                bases,
                manualBaseOrder,
                originStock,
                exchangeCode,
                arrivalHoursByNaturalId: arrivalMap,
                maxSupplyDays,
              });
              if (adjusted.plan !== undefined) {
                finalPlan = adjusted.plan;
                fittedSupplyDays = adjusted.fittedDays;
              }
            }
          }
        }

        const cxShortfall = billShortfall(finalPlan.cxBill, originStock);
        const purchaseShortfall = billShortfall(finalPlan.purchaseBill, originStock);
        const fuelEstimate =
          ship !== undefined && flightEstimate !== undefined
            ? fuelPerRound(flightEstimate.legs, chainShipFuelCaps(ship))
            : undefined;

        return sanitizeJson({
          origin: originNaturalId,
          exchangeCode: exchangeCode ?? null,
          ship:
            ship !== undefined
              ? { id: ship.id, registration: ship.registration, name: ship.name }
              : null,
          fittedSupplyDays: fittedSupplyDays ?? null,
          plan: finalPlan,
          originStock,
          readinessGaps: {
            cxBillShortfall: cxShortfall,
            purchaseBillShortfall: purchaseShortfall,
          },
          ...(arrivalHours !== undefined ? { arrivalHoursByNaturalId: arrivalHours } : {}),
          ...(flightEstimate !== undefined ? { flightEstimate } : {}),
          ...(fuelEstimate !== undefined ? { fuelEstimate } : {}),
        });
      },
    },
    {
      name: 'prun_fleet_plan_loop',
      requiresWrite: false,
      handler: async params => {
        const shipQuery = reqString(params, 'ship');
        const originInput = reqString(params, 'origin');
        const planets = optStringArray(params, 'planets');
        const groupName = optString(params, 'groupName');
        const manualBaseOrder = optBoolean(params, 'manualBaseOrder') ?? false;

        const ship = requireShip(shipQuery);
        const capacity = buildShipCapacity(ship);
        const { originNaturalId, exchangeCode } = resolveOrigin(originInput);
        const bases = resolveChainBases(planets, groupName);

        const result = await computeLoopPlan({
          ship,
          origin: originNaturalId,
          bases,
          manualBaseOrder,
          capacity,
        });

        const originStock = readOriginStock(originNaturalId);
        const converged = result.cycleHours !== undefined;
        const fuel =
          result.estimate !== undefined
            ? fuelPerRound(result.estimate.legs, chainShipFuelCaps(ship))
            : undefined;
        const firstRefill = fuel !== undefined ? chainShipFirstRefill(ship, fuel) : undefined;
        const returned = result.plan?.loopOriginReturn ?? {};
        const firstRoundBill =
          result.plan !== undefined && fuel !== undefined && firstRefill !== undefined
            ? loopStockingBill(result.plan.cxBill, returned, fuel, firstRefill, 1)
            : (result.plan?.cxBill ?? {});
        const steadyBill =
          result.plan !== undefined && fuel !== undefined
            ? loopRecurringBill(result.plan.cxBill, returned, fuel)
            : {};
        const shortfall = billShortfall(firstRoundBill, originStock);
        const sustainRounds =
          result.plan !== undefined && fuel !== undefined
            ? loopStockingRounds(firstRoundBill, steadyBill, originStock)
            : undefined;

        return sanitizeJson({
          ok: result.ok,
          converged,
          ...(result.reasons.length > 0 ? { blockedReason: result.reasons.join(' ') } : {}),
          reasons: result.reasons,
          origin: originNaturalId,
          exchangeCode: exchangeCode ?? null,
          ship: { id: ship.id, registration: ship.registration, name: ship.name },
          supplyDays: result.supplyDays ?? null,
          cycleHours: result.cycleHours ?? null,
          fuelPerRound: fuel ?? null,
          legs: result.estimate?.legs ?? [],
          firstRoundPlan:
            result.plan !== undefined
              ? {
                  bill: firstRoundBill,
                  firstRefill: firstRefill ?? null,
                  loopOriginReturn: returned,
                  sustainRounds: sustainRounds ?? null,
                }
              : null,
          steadyPlan:
            result.plan !== undefined
              ? {
                  plan: result.plan,
                  recurringBill: steadyBill,
                  fullLoadUsableDays: result.plan.fullLoadUsableDays ?? null,
                }
              : null,
          originBill: firstRoundBill,
          originStock,
          shortfall,
        });
      },
    },
  ];
}
