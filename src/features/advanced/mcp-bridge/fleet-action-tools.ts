import { McpBridgeError, type McpToolDefinition } from '@src/infrastructure/mcp/bridge';
import { userData } from '@src/store/user-data';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { getBaseGroups, setBaseGroups } from '@src/core/base-groups';
import { getBaseProducts, setBaseProducts } from '@src/core/base-products';
import { getBaseAlias, setBaseAlias } from '@src/core/base-aliases';
import { queueTriggerRun } from '@src/features/XIT/ACT/trigger-queue';
import {
  chainShipFirstRefill,
  chainShipFuelCaps,
  estimateChainFlightTimes,
} from '@src/features/XIT/FLEET/chain-flight-time';
import { computeLoopPlan } from '@src/features/XIT/FLEET/use-chain-loop-planning';
import {
  fuelPerRound,
  loopRecurringBill,
  loopStockingBill,
  roundBill,
} from '@src/features/XIT/FLEET/native-route-loop';
import {
  buildNativeWaypoints,
  DEFAULT_WAYPOINT_FUEL_PERCENT,
  legLoadWeight,
  withOriginRefuels,
  type NativeRouteLegPercent,
  type NativeWaypoint,
} from '@src/features/XIT/FLEET/native-route-plan';
import { computeNativeRouteFuel } from '@src/features/XIT/FLEET/native-route-fuel';
import {
  checkNativeRoute,
  hasPendingRouteRequest,
  planNativeRouteCargoUpdate,
  socketAssignRoute,
  socketDeleteRoute,
  socketGetRoutes,
  socketRenameRoute,
  socketSetRouteRepeats,
  updateNativeRouteCargo,
  writeNativeRouteBySocket,
  type RouteData,
  type RouteWritePlan,
} from '@src/features/XIT/FLEET/native-route-socket';
import {
  nativeRouteRecords,
  recordNativeRoute,
  removeNativeRoute,
  type NativeRouteRecord,
  type NativeRouteWaypointRecord,
} from '@src/features/XIT/FLEET/native-route-registry';
import {
  gameRouteDefinitions,
  gameRunningRoutes,
  liveNativeRoutes,
} from '@src/features/XIT/FLEET/native-route-live';
import {
  gameRouteRecord,
  recordsToRemoveAfterDelete,
  withoutRouteDefinition,
} from '@src/features/XIT/FLEET/native-route-game';
import {
  billShortfall,
  cxShortfallPackage,
  nativeRouteOriginBill,
  readOriginStock,
} from '@src/features/XIT/FLEET/native-route-purchase';
import { stagedDispatch } from '@src/features/XIT/FLEET/staged';
import type { DispatchBaseConfig } from '@src/features/XIT/FLEET/utils';
import type { ChainPlan } from '@src/features/XIT/FLEET/chain-types';
import { gameNow } from '@src/infrastructure/fio/orbit';
import {
  optBoolean,
  optNumber,
  optPositiveNumberMap,
  optRecord,
  optString,
  optStringArray,
  reqString,
  sanitizeJson,
} from './helpers';
import { DEFAULT_MAX_PREMIUM_PERCENT } from './fleet-pricing';
import {
  buildDispatchShip,
  buildShipCapacity,
  createDefaultBaseConfig,
  evaluatePurchasePricingFromStores,
  findCachedRouteDefinition,
  findLocalRouteRecord,
  fitSingleShipChainRoute,
  getFleetTileStates,
  getShipCargoStore,
  isRouteUnassigned,
  isShipCargoEmpty,
  isValidBraAdvance,
  readPersistedAllowPartialCargo,
  readPersistedChainSupplyDays,
  requireShip,
  resolveChainBases,
  resolveOrigin,
  resolveSite,
  sameIdIgnoreCase,
} from './fleet-shared';

interface ComputedRouteDraft {
  plan: ChainPlan;
  fittedSupplyDays?: number;
  waypoints: NativeWaypoint[];
  legs: NativeRouteLegPercent[];
  warnings: string[];
  cycleHours?: number;
  fuelPerRound?: { stl: number; ftl: number };
  loopOriginReturn?: Record<string, number>;
}

async function computeRouteDraft(input: {
  ship: PrunApi.Ship;
  originNaturalId: string;
  exchangeCode: string | undefined;
  planets?: string[];
  groupName?: string;
  manualBaseOrder: boolean;
  loop: boolean;
  maxSupplyDays?: number;
  allowPartialCargo: boolean;
  signal: AbortSignal;
}): Promise<ComputedRouteDraft> {
  const {
    ship,
    originNaturalId,
    exchangeCode,
    planets,
    groupName,
    manualBaseOrder,
    loop,
    maxSupplyDays,
    allowPartialCargo,
    signal,
  } = input;
  const capacity = buildShipCapacity(ship);
  const bases = resolveChainBases(planets, groupName);
  const cargo = getShipCargoStore(ship);
  const emptyCargo = isShipCargoEmpty(cargo);

  if (loop) {
    const loopRes = await computeLoopPlan({
      ship,
      origin: originNaturalId,
      bases,
      manualBaseOrder,
      capacity,
    });
    if (!loopRes.ok || loopRes.plan === undefined || loopRes.estimate === undefined) {
      throw new McpBridgeError(
        'LOOP_PLAN_FAILED',
        loopRes.reasons.join(' ') || '循环航线规划失败',
        { reasons: loopRes.reasons },
      );
    }
    const draftWaypoints = buildNativeWaypoints(loopRes.plan, emptyCargo, true, allowPartialCargo);
    if (loopRes.estimate.legs.length !== draftWaypoints.length) {
      throw new McpBridgeError('LOOP_PLAN_FAILED', '循环估时航段数量与航点数量不匹配');
    }
    const estLegs: NativeRouteLegPercent[] = [];
    for (const leg of loopRes.estimate.legs) {
      if (leg.settings === undefined) {
        throw new McpBridgeError('LOOP_PLAN_FAILED', `${leg.from} → ${leg.to} 缺少循环飞行档位`);
      }
      estLegs.push(leg.settings);
    }
    const waypoints = withOriginRefuels(draftWaypoints, ['STL', 'FTL']);
    // 档位按目的地存储，循环航线归航段对应第 0 个航点。
    const lastLeg = estLegs.at(-1);
    if (lastLeg === undefined) {
      throw new McpBridgeError('LOOP_PLAN_FAILED', '循环航线缺少归航航段档位');
    }
    const legs: NativeRouteLegPercent[] = [lastLeg, ...estLegs.slice(0, -1)];
    const fuel = fuelPerRound(loopRes.estimate.legs, chainShipFuelCaps(ship));
    return {
      plan: loopRes.plan,
      fittedSupplyDays: loopRes.supplyDays,
      waypoints,
      legs,
      warnings: [...loopRes.plan.warnings],
      cycleHours: loopRes.estimate.totalHours,
      fuelPerRound: fuel,
      loopOriginReturn: loopRes.plan.loopOriginReturn ?? {},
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
    throw new McpBridgeError('PLAN_UNAVAILABLE', '缺少基地生产/消耗数据或舱容无效，无法规划环线');
  }

  let finalPlan = basePlan;
  let fittedSupplyDays = fittedBase.fittedDays;
  if (basePlan.stops.length > 0) {
    const stops = basePlan.stops.map(x => ({
      naturalId: x.naturalId,
      planetName: x.planetName,
    }));
    const legCount = stops.length + 1;
    const est = await estimateChainFlightTimes({
      ship,
      origin: originNaturalId,
      stops,
      legPayloads: Array.from({ length: legCount }, (_, index) =>
        legLoadWeight(basePlan, index + 1, legCount),
      ),
    });
    if (est.ok) {
      const arrivalMap = new Map<string, number>();
      const startAtMs = est.legs[0]?.departAtMs ?? gameNow();
      for (let i = 0; i < basePlan.stops.length; i++) {
        const stop = basePlan.stops.at(i);
        const leg = est.legs.at(i);
        if (stop === undefined || leg === undefined || !leg.ok) {
          continue;
        }
        const hours = (leg.arriveAtMs - startAtMs) / 3600000;
        if (hours > 0) {
          arrivalMap.set(stop.naturalId, hours);
        }
      }
      if (arrivalMap.size > 0) {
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

  const draftWaypoints = buildNativeWaypoints(finalPlan, emptyCargo, false, allowPartialCargo);
  const waypoints = withOriginRefuels(draftWaypoints, ['STL', 'FTL']);
  const dispatchShip = buildDispatchShip(ship, originNaturalId, exchangeCode);
  const fuelPlan = await computeNativeRouteFuel(
    { ship: dispatchShip, plan: finalPlan },
    waypoints,
    signal,
    () => undefined,
  );

  let totalHours = 0;
  let allLegsHaveHours = waypoints.length > 1;
  for (let i = 1; i < fuelPlan.legs.length; i++) {
    const h = fuelPlan.legs[i]?.hours;
    if (h !== undefined && Number.isFinite(h) && h > 0) {
      totalHours += h;
    } else {
      allLegsHaveHours = false;
    }
  }

  return {
    plan: finalPlan,
    fittedSupplyDays,
    waypoints,
    legs: fuelPlan.legs,
    warnings: [...finalPlan.warnings, ...fuelPlan.warnings],
    cycleHours: allLegsHaveHours ? totalHours : undefined,
  };
}

function buildWaypointRecords(
  waypoints: readonly NativeWaypoint[],
  legs: readonly NativeRouteLegPercent[],
): NativeRouteWaypointRecord[] {
  return waypoints.map((waypoint, index) => ({
    location: waypoint.location,
    fuelPercent: legs[index]?.fuelPercent ?? DEFAULT_WAYPOINT_FUEL_PERCENT,
    reactorPercent: legs[index]?.reactorPercent,
    useGateways: true,
    landing: true,
    flightHours: legs[index]?.hours,
    steps: waypoint.steps,
  }));
}

function validateShipAssignable(
  ship: PrunApi.Ship,
  routeId: string,
  naturalId: string,
): { alreadyAssigned: boolean } {
  if (typeof ship.flightId === 'string' && ship.flightId.trim().length > 0) {
    throw new McpBridgeError('SHIP_IN_FLIGHT', `飞船 ${ship.registration} 正在航行中，无法分配`);
  }
  const assigned = typeof ship.assignedRoute === 'string' ? ship.assignedRoute.trim() : '';
  if (assigned.length > 0) {
    if (assigned === routeId || sameIdIgnoreCase(assigned, naturalId)) {
      return { alreadyAssigned: true };
    }
    throw new McpBridgeError(
      'SHIP_ALREADY_ASSIGNED',
      `飞船 ${ship.registration} 已分配其他航线（${assigned}）`,
    );
  }
  return { alreadyAssigned: false };
}

async function resolveTargetRoute(routeQuery: string): Promise<{
  serverRouteId: string;
  naturalId: string;
  localRecord: NativeRouteRecord | undefined;
  serverRoute: RouteData | undefined;
}> {
  const localRecord = findLocalRouteRecord(routeQuery);
  let serverRoute = findCachedRouteDefinition(routeQuery);
  if (serverRoute === undefined && localRecord !== undefined) {
    serverRoute =
      findCachedRouteDefinition(localRecord.routeId) ??
      findCachedRouteDefinition(localRecord.naturalId);
  }
  if (serverRoute === undefined) {
    try {
      const fetched = await socketGetRoutes();
      gameRouteDefinitions.value = fetched;
      serverRoute = fetched.find(
        x =>
          x.id === routeQuery ||
          sameIdIgnoreCase(x.naturalId, routeQuery) ||
          (localRecord !== undefined &&
            (x.id === localRecord.routeId || sameIdIgnoreCase(x.naturalId, localRecord.naturalId))),
      );
    } catch {
      // Fall back to local record if socket query fails.
    }
  }
  if (serverRoute !== undefined) {
    return {
      serverRouteId: serverRoute.id,
      naturalId: serverRoute.naturalId,
      localRecord,
      serverRoute,
    };
  }
  if (localRecord !== undefined) {
    return {
      serverRouteId: localRecord.routeId,
      naturalId: localRecord.naturalId,
      localRecord,
      serverRoute: undefined,
    };
  }
  throw new McpBridgeError('NOT_FOUND', `未找到原生 RT 航线：${routeQuery}`);
}

function scaleBill(bill: Readonly<Record<string, number>>, rounds: number): Record<string, number> {
  const scaled: Record<string, number> = {};
  for (const [ticker, amount] of Object.entries(bill)) {
    const total = Math.ceil(amount * rounds);
    if (total > 0) {
      scaled[ticker] = total;
    }
  }
  return scaled;
}

interface RouteOriginStockCheck {
  origin: string;
  requiredBill: Record<string, number>;
  originStock: Record<string, number>;
  shortfall: Record<string, number>;
}

function computeRouteRequiredBill(
  record: NativeRouteRecord,
  ship: PrunApi.Ship | undefined,
  options: { isRunning: boolean; rounds: number },
): { bill: Record<string, number>; manualStock: Record<string, number> } {
  const cargo = nativeRouteOriginBill(record);
  const isLoop = record.loop === true || record.repeats === true;
  if (isLoop && record.fuelPerRound !== undefined) {
    const returned = record.loopOriginReturn ?? {};
    if (options.isRunning) {
      const recurring = loopRecurringBill(cargo, returned, record.fuelPerRound);
      return {
        bill: scaleBill(recurring, options.rounds),
        manualStock: {},
      };
    }
    const firstRefill =
      ship !== undefined ? chainShipFirstRefill(ship, record.fuelPerRound) : record.fuelPerRound;
    return {
      bill: loopStockingBill(cargo, returned, record.fuelPerRound, firstRefill, options.rounds),
      manualStock: { ...returned },
    };
  }
  if (isLoop && !options.isRunning && ship !== undefined) {
    const originSteps = record.waypoints[0]?.steps ?? [];
    const hasStlRefuel = originSteps.some(x => x.kind === 'refuel' && x.tank === 'STL');
    const hasFtlRefuel = originSteps.some(x => x.kind === 'refuel' && x.tank === 'FTL');
    if (hasStlRefuel || hasFtlRefuel) {
      const rawRefill = chainShipFirstRefill(ship, { stl: 0, ftl: 0 });
      const firstRefill = {
        stl: hasStlRefuel ? Math.ceil(rawRefill.stl) : 0,
        ftl: hasFtlRefuel ? Math.ceil(rawRefill.ftl) : 0,
      };
      const scaledCargo = options.rounds > 1 ? scaleBill(cargo, options.rounds) : cargo;
      return {
        bill: roundBill(scaledCargo, firstRefill),
        manualStock: {},
      };
    }
  }
  return {
    bill: options.rounds > 1 ? scaleBill(cargo, options.rounds) : cargo,
    manualStock: {},
  };
}

function checkRouteOriginStock(
  record: NativeRouteRecord | undefined,
  ship: PrunApi.Ship,
): RouteOriginStockCheck {
  const rawOrigin = record?.waypoints[0]?.location.trim() ?? '';
  if (record === undefined || rawOrigin.length === 0) {
    return {
      origin: '',
      requiredBill: {},
      originStock: {},
      shortfall: {},
    };
  }
  const { originNaturalId } = resolveOrigin(rawOrigin);
  const { bill: requiredBill } = computeRouteRequiredBill(record, ship, {
    isRunning: false,
    rounds: 1,
  });
  const originStock = readOriginStock(originNaturalId);
  const shortfall = billShortfall(requiredBill, originStock);
  return {
    origin: originNaturalId,
    requiredBill,
    originStock,
    shortfall,
  };
}

function buildPurchasePackage(
  originNaturalId: string,
  exchangeCode: string | undefined,
  bill: Readonly<Record<string, number>>,
  manualStock: Readonly<Record<string, number>>,
): UserData.ActionPackageData | undefined {
  const viaOrigin = cxShortfallPackage(originNaturalId, bill, manualStock);
  if (viaOrigin !== undefined) {
    return viaOrigin;
  }
  if (exchangeCode === undefined) {
    return undefined;
  }
  const stock = readOriginStock(originNaturalId);
  const materials = billShortfall(bill, stock);
  for (const [ticker, missing] of Object.entries(billShortfall(manualStock, stock))) {
    const remaining = (materials[ticker] ?? 0) - missing;
    if (remaining > 0) {
      materials[ticker] = remaining;
    } else {
      delete materials[ticker];
    }
  }
  if (Object.keys(materials).length === 0) {
    return undefined;
  }
  const name = `购买 ${exchangeCode}`;
  return {
    global: { name },
    groups: [{ type: 'Manual', name, materials }],
    actions: [{ type: 'CX Buy', name, group: name, exchange: exchangeCode, useCXInv: false }],
  };
}

export function createFleetActionTools(): McpToolDefinition[] {
  return [
    {
      name: 'prun_fleet_create_route',
      requiresWrite: true,
      handler: async params => {
        if (hasPendingRouteRequest()) {
          throw new McpBridgeError('ROUTE_BUSY', '原生 RT 正在处理其他请求，请稍后重试');
        }
        const shipQuery = reqString(params, 'ship');
        const originInput = reqString(params, 'origin');
        const planets = optStringArray(params, 'planets');
        const groupName = optString(params, 'groupName');
        const chainName = optString(params, 'chainName') ?? groupName ?? '';
        const exchangeCodeInput = optString(params, 'exchangeCode');
        const manualBaseOrder = optBoolean(params, 'manualBaseOrder') ?? false;
        const isLoop = optBoolean(params, 'loop') ?? false;
        const assignShip = optBoolean(params, 'assignShip') ?? false;
        const forceAssign = optBoolean(params, 'forceAssign') ?? false;
        const maxSupplyDaysRaw = optNumber(params, 'maxSupplyDays');
        if (maxSupplyDaysRaw !== undefined && maxSupplyDaysRaw < 0) {
          throw new McpBridgeError('INVALID_PARAMS', '参数 maxSupplyDays 必须是非负数字');
        }
        const maxSupplyDays = maxSupplyDaysRaw ?? readPersistedChainSupplyDays();
        const allowPartialCargo =
          optBoolean(params, 'allowPartialCargo') ?? readPersistedAllowPartialCargo();

        const ship = requireShip(shipQuery);
        if (assignShip) {
          // Pre-validate before writing the route so busy ships never leave orphan routes.
          validateShipAssignable(ship, '', '');
        }
        const { originNaturalId, exchangeCode } = resolveOrigin(originInput, exchangeCodeInput);

        const abort = new AbortController();
        const draft = await computeRouteDraft({
          ship,
          originNaturalId,
          exchangeCode,
          planets,
          groupName,
          manualBaseOrder,
          loop: isLoop,
          maxSupplyDays,
          allowPartialCargo,
          signal: abort.signal,
        });

        const checkedRoute = await checkNativeRoute(draft.waypoints, abort.signal);
        if (checkedRoute.issues.length > 0) {
          throw new McpBridgeError('ROUTE_CHECK_FAILED', checkedRoute.issues.join('\n'), {
            issues: checkedRoute.issues,
          });
        }

        const existingRouteIds =
          gameRouteDefinitions.value === undefined
            ? undefined
            : new Set(gameRouteDefinitions.value.map(x => x.id));

        let createdPartial: { id: string; naturalId: string } | undefined;
        let writeResult: Awaited<ReturnType<typeof writeNativeRouteBySocket>>;
        try {
          writeResult = await writeNativeRouteBySocket(
            {
              waypoints: draft.waypoints,
              legs: draft.legs,
              name: chainName,
              repeats: isLoop ? true : undefined,
              existingRouteIds,
              checkedRoute,
            },
            abort.signal,
            () => undefined,
            (id, naturalId) => {
              createdPartial = { id, naturalId };
            },
          );
          createdPartial = undefined;
        } catch (err) {
          if (createdPartial !== undefined) {
            await socketDeleteRoute(createdPartial.id).catch(() => undefined);
          }
          throw err;
        }

        const warnings = [...draft.warnings, ...writeResult.warnings];
        let repeats = writeResult.repeats === true;
        if (isLoop && !repeats) {
          try {
            const updated = await socketSetRouteRepeats(writeResult.routeId, true);
            repeats = updated.repeats === true;
            if (!repeats) {
              warnings.push('循环开关未生效（服务端 repeats 仍为关），请重试开启或手动开启。');
            }
          } catch (err) {
            warnings.push(
              `循环开关打开失败：${err instanceof Error ? err.message : String(err)}。`,
            );
          }
        }

        const waypointRecords = buildWaypointRecords(draft.waypoints, draft.legs);
        const finalName = chainName.length > 0 ? chainName : writeResult.naturalId;
        const createdRecord: NativeRouteRecord = {
          routeId: writeResult.routeId,
          naturalId: writeResult.naturalId,
          name: finalName,
          shipId: ship.id,
          shipLabel: ship.name || ship.registration,
          chainName,
          createdAt: Date.now(),
          loop: isLoop ? true : undefined,
          cycleHours: draft.cycleHours,
          repeats,
          fuelPerRound: draft.fuelPerRound,
          loopOriginReturn: isLoop ? (draft.loopOriginReturn ?? {}) : undefined,
          waypoints: waypointRecords,
        };
        recordNativeRoute(createdRecord);

        let assignedShip: string | null = null;
        let assignBlocked:
          | {
              code: 'INSUFFICIENT_ORIGIN_STOCK';
              message: string;
              origin: string;
              requiredBill: Record<string, number>;
              originStock: Record<string, number>;
              shortfall: Record<string, number>;
            }
          | {
              code: 'ASSIGN_FAILED';
              message: string;
            }
          | undefined;
        if (assignShip) {
          if (isLoop && !repeats) {
            warnings.push('循环尚未开启，已跳过自动分配飞船。');
          } else {
            let alreadyAssigned = false;
            let assignCheckFailed = false;
            try {
              ({ alreadyAssigned } = validateShipAssignable(
                ship,
                writeResult.routeId,
                writeResult.naturalId,
              ));
            } catch (err) {
              assignCheckFailed = true;
              const message = err instanceof Error ? err.message : String(err);
              assignBlocked = {
                code: 'ASSIGN_FAILED',
                message: `航线已创建（${writeResult.naturalId}），但分配飞船失败：${message}。请勿重复建线，请用 prun_fleet_manage_route(action="assign_ship") 重试分配。`,
              };
              warnings.push(assignBlocked.message);
            }
            if (!assignCheckFailed && alreadyAssigned) {
              assignedShip = ship.id;
            } else if (!assignCheckFailed) {
              const stockCheck = checkRouteOriginStock(createdRecord, ship);
              if (Object.keys(stockCheck.shortfall).length > 0 && !forceAssign) {
                assignBlocked = {
                  code: 'INSUFFICIENT_ORIGIN_STOCK',
                  message: '出发地库存不足，已跳过分配船只，请先购买补给后再分配',
                  origin: stockCheck.origin,
                  requiredBill: stockCheck.requiredBill,
                  originStock: stockCheck.originStock,
                  shortfall: stockCheck.shortfall,
                };
                warnings.push(
                  `出发地 ${stockCheck.origin} 库存不足（缺少 ${Object.keys(stockCheck.shortfall).join('、')}），已跳过分配飞船，请先购买补给后再分配。`,
                );
              } else {
                try {
                  await socketAssignRoute(ship.id, writeResult.routeId);
                  assignedShip = ship.id;
                } catch (err) {
                  const message = err instanceof Error ? err.message : String(err);
                  assignBlocked = {
                    code: 'ASSIGN_FAILED',
                    message: `航线已创建（${writeResult.naturalId}），但分配飞船失败：${message}。请勿重复建线，请用 prun_fleet_manage_route(action="assign_ship") 重试分配。`,
                  };
                  warnings.push(assignBlocked.message);
                }
              }
            }
          }
        }

        return sanitizeJson({
          routeId: writeResult.routeId,
          naturalId: writeResult.naturalId,
          name: finalName,
          loop: isLoop,
          repeats,
          fittedSupplyDays: draft.fittedSupplyDays ?? null,
          assignedShip,
          ...(assignBlocked !== undefined ? { assignBlocked } : {}),
          cycleHours: draft.cycleHours ?? null,
          fuelPerRound: draft.fuelPerRound ?? null,
          waypoints: waypointRecords,
          warnings,
        });
      },
    },
    {
      name: 'prun_fleet_manage_route',
      requiresWrite: true,
      handler: async params => {
        const routeQuery = reqString(params, 'routeId');
        const action = reqString(params, 'action');
        if (
          action !== 'rename' &&
          action !== 'set_repeats' &&
          action !== 'assign_ship' &&
          action !== 'delete' &&
          action !== 'update_cargo'
        ) {
          throw new McpBridgeError(
            'INVALID_PARAMS',
            `不支持的 action：${action}（支持 rename / set_repeats / assign_ship / delete / update_cargo）`,
          );
        }

        const target = await resolveTargetRoute(routeQuery);

        if (action === 'rename') {
          const name = reqString(params, 'name');
          const updated = await socketRenameRoute(target.serverRouteId, name);
          if (target.localRecord !== undefined) {
            recordNativeRoute({
              ...target.localRecord,
              routeId: updated.id,
              naturalId: updated.naturalId,
              name: updated.name ?? name,
            });
          }
          return sanitizeJson({
            ok: true,
            action,
            routeId: updated.id,
            naturalId: updated.naturalId,
            name: updated.name ?? name,
          });
        }

        if (action === 'set_repeats') {
          const repeats = optBoolean(params, 'repeats');
          if (repeats === undefined) {
            throw new McpBridgeError('INVALID_PARAMS', 'action="set_repeats" 缺少必需参数 repeats');
          }
          const updated = await socketSetRouteRepeats(target.serverRouteId, repeats);
          if (target.localRecord !== undefined) {
            recordNativeRoute({
              ...target.localRecord,
              routeId: updated.id,
              naturalId: updated.naturalId,
              repeats: updated.repeats === true,
            });
          }
          return sanitizeJson({
            ok: true,
            action,
            routeId: updated.id,
            naturalId: updated.naturalId,
            repeats: updated.repeats === true,
          });
        }

        if (action === 'assign_ship') {
          const shipQuery = optString(params, 'ship') ?? target.localRecord?.shipId;
          if (shipQuery === undefined || shipQuery.length === 0) {
            throw new McpBridgeError('INVALID_PARAMS', 'action="assign_ship" 缺少必需参数 ship');
          }
          const forceAssign = optBoolean(params, 'forceAssign') ?? false;
          const ship = requireShip(shipQuery);
          const { alreadyAssigned } = validateShipAssignable(
            ship,
            target.serverRouteId,
            target.naturalId,
          );
          if (!alreadyAssigned) {
            const liveEntry = liveNativeRoutes.value.find(
              x =>
                x.record.routeId === target.serverRouteId ||
                sameIdIgnoreCase(x.record.naturalId, target.naturalId),
            );
            const routeRecord =
              liveEntry?.record ??
              target.localRecord ??
              (target.serverRoute !== undefined
                ? gameRouteRecord(target.serverRoute, ship.id)
                : undefined);
            const stockCheck = checkRouteOriginStock(routeRecord, ship);
            if (Object.keys(stockCheck.shortfall).length > 0 && !forceAssign) {
              throw new McpBridgeError(
                'INSUFFICIENT_ORIGIN_STOCK',
                '出发地库存不足，请先购买补给后再分配船只',
                {
                  origin: stockCheck.origin,
                  requiredBill: stockCheck.requiredBill,
                  originStock: stockCheck.originStock,
                  shortfall: stockCheck.shortfall,
                },
              );
            }
            await socketAssignRoute(ship.id, target.serverRouteId);
          }
          if (target.localRecord !== undefined) {
            recordNativeRoute({
              ...target.localRecord,
              routeId: target.serverRouteId,
              shipId: ship.id,
              shipLabel: ship.name || ship.registration,
            });
          }
          return sanitizeJson({
            ok: true,
            action,
            routeId: target.serverRouteId,
            naturalId: target.naturalId,
            alreadyAssigned,
            ship: { id: ship.id, registration: ship.registration, name: ship.name },
          });
        }

        if (action === 'delete') {
          await socketDeleteRoute(target.serverRouteId);
          for (const id of recordsToRemoveAfterDelete(
            nativeRouteRecords.value,
            target.serverRouteId,
            target.naturalId,
          )) {
            removeNativeRoute(id);
          }
          gameRouteDefinitions.value = withoutRouteDefinition(
            gameRouteDefinitions.value ?? [],
            target.serverRouteId,
            target.naturalId,
          );
          const running = gameRunningRoutes.value;
          if (running !== undefined) {
            gameRunningRoutes.value = {
              ...running,
              entries: running.entries.filter(
                x =>
                  x.route.id !== target.serverRouteId &&
                  !sameIdIgnoreCase(x.route.naturalId, target.naturalId),
              ),
            };
          }
          return sanitizeJson({
            ok: true,
            action,
            routeId: target.serverRouteId,
            naturalId: target.naturalId,
          });
        }

        // Action === 'update_cargo'.
        if (hasPendingRouteRequest()) {
          throw new McpBridgeError('ROUTE_BUSY', '原生 RT 正在处理其他请求，请稍后重试');
        }
        const routes = await socketGetRoutes();
        gameRouteDefinitions.value = routes;
        const serverRoute = routes.find(
          x => x.id === target.serverRouteId || sameIdIgnoreCase(x.naturalId, target.naturalId),
        );
        if (serverRoute === undefined) {
          throw new McpBridgeError('NOT_FOUND', `服务端未找到航线：${routeQuery}`);
        }
        if (!isRouteUnassigned(serverRoute)) {
          throw new McpBridgeError('ROUTE_ASSIGNED', '只能对未分配船只的航线更新配货');
        }

        const local = target.localRecord;
        const decodedRecord = gameRouteRecord(serverRoute, local?.shipId);
        const shipQuery = optString(params, 'ship') ?? local?.shipId;
        if (shipQuery === undefined || shipQuery.length === 0) {
          throw new McpBridgeError('INVALID_PARAMS', 'update_cargo 缺少飞船参数 ship');
        }
        const ship = requireShip(shipQuery);

        const originInput =
          optString(params, 'origin') ??
          local?.waypoints[0]?.location ??
          decodedRecord.waypoints[0]?.location;
        if (originInput === undefined || originInput.trim().length === 0) {
          throw new McpBridgeError('INVALID_PARAMS', 'update_cargo 无法确定出发地 origin');
        }
        const { originNaturalId, exchangeCode } = resolveOrigin(
          originInput,
          optString(params, 'exchangeCode'),
        );

        let planets = optStringArray(params, 'planets');
        let groupName = optString(params, 'groupName');
        if (planets === undefined && groupName === undefined) {
          if (local !== undefined && local.chainName.trim().length > 0) {
            groupName = local.chainName.trim();
          } else {
            const inferred: string[] = [];
            for (const wp of (local ?? decodedRecord).waypoints) {
              if (sameIdIgnoreCase(wp.location, originNaturalId)) {
                continue;
              }
              if (resolveSite(wp.location) !== undefined && !inferred.includes(wp.location)) {
                inferred.push(wp.location);
              }
            }
            if (inferred.length > 0) {
              planets = inferred;
            }
          }
        }

        const isLoop =
          optBoolean(params, 'loop') ?? (local?.loop === true || serverRoute.repeats === true);
        const manualBaseOrder = optBoolean(params, 'manualBaseOrder') ?? false;
        const maxSupplyDaysRaw = optNumber(params, 'maxSupplyDays');
        if (maxSupplyDaysRaw !== undefined && maxSupplyDaysRaw < 0) {
          throw new McpBridgeError('INVALID_PARAMS', '参数 maxSupplyDays 必须是非负数字');
        }
        const maxSupplyDays = maxSupplyDaysRaw ?? readPersistedChainSupplyDays();
        const allowPartialCargo =
          optBoolean(params, 'allowPartialCargo') ?? readPersistedAllowPartialCargo();
        const abort = new AbortController();

        const draft = await computeRouteDraft({
          ship,
          originNaturalId,
          exchangeCode,
          planets,
          groupName,
          manualBaseOrder,
          loop: isLoop,
          maxSupplyDays,
          allowPartialCargo,
          signal: abort.signal,
        });
        const checkedRoute = await checkNativeRoute(draft.waypoints, abort.signal);
        if (checkedRoute.issues.length > 0) {
          throw new McpBridgeError('ROUTE_CHECK_FAILED', checkedRoute.issues.join('\n'), {
            issues: checkedRoute.issues,
          });
        }

        const writePlan: RouteWritePlan = {
          waypoints: draft.waypoints,
          legs: draft.legs,
          checkedRoute,
        };
        const changes = planNativeRouteCargoUpdate(serverRoute, writePlan);
        if (changes === undefined) {
          throw new McpBridgeError(
            'CARGO_UPDATE_INCOMPATIBLE',
            '航线的航点、步骤结构或燃料档位与当前规划不一致，无法原地更新配货',
          );
        }

        const updatedRoute = await updateNativeRouteCargo(
          serverRoute.id,
          writePlan,
          changes,
          isRouteUnassigned,
          () => {
            if (local !== undefined) {
              recordNativeRoute({
                ...local,
                cycleHours: undefined,
                fuelPerRound: undefined,
                loopOriginReturn: undefined,
                waypoints: local.waypoints.map(x => ({ ...x, flightHours: undefined })),
              });
            }
          },
        );

        const refreshedWaypoints = gameRouteRecord(updatedRoute, ship.id).waypoints.map(
          (wp, index) => ({
            ...wp,
            location: draft.waypoints[index]?.location ?? wp.location,
            flightHours: draft.legs[index]?.hours,
          }),
        );
        if (local !== undefined) {
          recordNativeRoute({
            ...local,
            routeId: updatedRoute.id,
            naturalId: updatedRoute.naturalId,
            repeats: updatedRoute.repeats,
            cycleHours: draft.cycleHours,
            fuelPerRound: draft.fuelPerRound,
            loopOriginReturn: isLoop ? draft.loopOriginReturn : undefined,
            waypoints: refreshedWaypoints,
          });
        }

        return sanitizeJson({
          ok: true,
          action,
          routeId: updatedRoute.id,
          naturalId: updatedRoute.naturalId,
          updatedSteps: changes.length,
          changes,
        });
      },
    },
    {
      name: 'prun_fleet_purchase',
      requiresWrite: false,
      handler: async (params, ctx) => {
        const mode = optString(params, 'mode') ?? 'plan';
        if (mode !== 'plan' && mode !== 'preview' && mode !== 'execute') {
          throw new McpBridgeError('INVALID_PARAMS', '参数 mode 必须是 plan / preview / execute');
        }
        if (mode === 'execute' && !ctx.allowWrite) {
          throw new McpBridgeError(
            'WRITE_DISABLED',
            'MCP 写操作未启用，无法执行自动采购；请在 XIT SET -> MCP 中手动开启或使用 mode="preview"',
          );
        }

        const routeIdParam = optString(params, 'routeId');
        const naturalIdParam = optString(params, 'naturalId');
        const routeLookup = routeIdParam ?? naturalIdParam;
        const roundsRaw = optNumber(params, 'rounds');
        if (roundsRaw !== undefined && (!Number.isInteger(roundsRaw) || roundsRaw < 1)) {
          throw new McpBridgeError('INVALID_PARAMS', '参数 rounds 必须是大于等于 1 的整数');
        }
        const rounds = roundsRaw ?? 1;
        const maxPremiumPercentRaw = optNumber(params, 'maxPremiumPercent');
        if (maxPremiumPercentRaw !== undefined && maxPremiumPercentRaw < 0) {
          throw new McpBridgeError('INVALID_PARAMS', '参数 maxPremiumPercent 必须大于等于 0');
        }
        const maxPremiumPercent = maxPremiumPercentRaw ?? DEFAULT_MAX_PREMIUM_PERCENT;
        const confirmHighPrice = optBoolean(params, 'confirmHighPrice') ?? false;
        const originParam = optString(params, 'origin');
        const exchangeCodeParam = optString(params, 'exchangeCode');
        const directBill = optPositiveNumberMap(params, 'bill');

        let resolvedOriginInput: string | undefined = originParam;
        let targetBill: Record<string, number>;
        let manualStock: Record<string, number> = {};
        const warnings: string[] = [];

        if (routeLookup !== undefined) {
          const liveEntry = liveNativeRoutes.value.find(
            x =>
              sameIdIgnoreCase(x.record.routeId, routeLookup) ||
              sameIdIgnoreCase(x.record.naturalId, routeLookup),
          );
          const localRecord = liveEntry?.record ?? findLocalRouteRecord(routeLookup);
          const def = findCachedRouteDefinition(routeLookup);
          const record =
            localRecord ?? (def !== undefined ? gameRouteRecord(def, undefined) : undefined);
          if (record === undefined) {
            throw new McpBridgeError('NOT_FOUND', `未找到原生 RT 航线：${routeLookup}`);
          }

          resolvedOriginInput = resolvedOriginInput ?? record.waypoints[0]?.location.trim();
          const ship = shipsStore.getById(record.shipId);
          const computed = computeRouteRequiredBill(record, ship, {
            isRunning: liveEntry?.running === true,
            rounds,
          });
          targetBill = computed.bill;
          manualStock = computed.manualStock;
        } else if (directBill !== undefined) {
          targetBill = rounds > 1 ? scaleBill(directBill, rounds) : directBill;
          resolvedOriginInput = resolvedOriginInput ?? exchangeCodeParam;
        } else {
          throw new McpBridgeError('INVALID_PARAMS', '必须提供 routeId / naturalId 或 bill');
        }

        if (resolvedOriginInput === undefined || resolvedOriginInput.trim().length === 0) {
          throw new McpBridgeError('INVALID_PARAMS', '无法确定出发地 origin 或 exchangeCode');
        }

        const { originNaturalId, exchangeCode } = resolveOrigin(
          resolvedOriginInput,
          exchangeCodeParam,
        );
        const originStock = readOriginStock(originNaturalId);
        const shortfall = billShortfall(targetBill, originStock);

        // Exclude SF/FF from CX Buy when the exchange has no selling orders.
        const purchasableBill = { ...targetBill };
        if (exchangeCode !== undefined) {
          for (const fuelTicker of ['SF', 'FF']) {
            if ((purchasableBill[fuelTicker] ?? 0) <= 0) {
              continue;
            }
            const book = cxobStore.getByTicker(`${fuelTicker}.${exchangeCode}`);
            if (book !== undefined && book.sellingOrders.length === 0) {
              delete purchasableBill[fuelTicker];
              warnings.push(`${fuelTicker} 在 ${exchangeCode} 没有卖单，请手动准备燃料。`);
            }
          }
        }

        const packageData = buildPurchasePackage(
          originNaturalId,
          exchangeCode,
          purchasableBill,
          manualStock,
        );
        const purchaseMaterials = packageData?.groups[0]?.materials ?? {};
        const purchaseExchange = packageData?.actions[0]?.exchange ?? exchangeCode;
        const pricing = evaluatePurchasePricingFromStores(
          purchaseMaterials,
          purchaseExchange,
          maxPremiumPercent,
        );

        const shallowTickers = pricing.items
          .filter(x => x.insufficientOrderBook)
          .map(x => x.ticker);
        if (shallowTickers.length > 0) {
          warnings.push(
            `交易所卖单深度不足，无法按当前盘口完全成交：${shallowTickers.join('、')}。`,
          );
        }

        const highPriceWarning = pricing.requiresPriceConfirmation
          ? `部分补给物料当前价格高于参考均价超过 ${pricing.highPriceThresholdPercent}%：${pricing.highPriceItems
              .map(x =>
                x.premiumPercent !== null
                  ? `${x.ticker} (+${x.premiumPercent.toFixed(1)}%)`
                  : x.ticker,
              )
              .join('、')}，请向用户汇报数量、单价、总价并确认后再继续购买或修改 RT。`
          : undefined;

        if (mode === 'plan') {
          if (highPriceWarning !== undefined) {
            warnings.push(highPriceWarning);
          }
          return sanitizeJson({
            mode,
            origin: originNaturalId,
            exchangeCode: exchangeCode ?? null,
            rounds,
            bill: targetBill,
            originStock,
            shortfall,
            manualStock,
            pricing,
            warnings,
            packageData: packageData ?? null,
          });
        }

        if (packageData === undefined) {
          return sanitizeJson({
            mode,
            staged: false,
            executed: false,
            reason: '出发地库存已满足或无有效交易所采购项',
            origin: originNaturalId,
            exchangeCode: exchangeCode ?? null,
            rounds,
            bill: targetBill,
            originStock,
            shortfall,
            manualStock,
            pricing,
            warnings,
            packageData: null,
          });
        }

        if (mode === 'preview') {
          if (highPriceWarning !== undefined) {
            warnings.push(highPriceWarning);
          }
          const previewUnknownItems = pricing.items.filter(x => x.premiumPercent === null);
          if (previewUnknownItems.length > 0) {
            warnings.push(
              `以下物料缺少当前卖价或参考均价，无法评估溢价：${previewUnknownItems.map(x => x.ticker).join('、')}。`,
            );
          }
          stagedDispatch.value = { pkg: packageData };
          await showBuffer('XIT FLEETACT');
          return sanitizeJson({
            mode,
            staged: true,
            buffer: 'XIT FLEETACT',
            origin: originNaturalId,
            exchangeCode: exchangeCode ?? null,
            rounds,
            bill: targetBill,
            originStock,
            shortfall,
            manualStock,
            pricing,
            warnings,
            packageData,
          });
        }

        // Mode === 'execute' (allowWrite already enforced above).
        const unknownPriceItems = pricing.items.filter(x => x.premiumPercent === null);
        if (
          (pricing.requiresPriceConfirmation || unknownPriceItems.length > 0) &&
          !confirmHighPrice
        ) {
          const isHigh = pricing.requiresPriceConfirmation;
          throw new McpBridgeError(
            isHigh ? 'PRICE_TOO_HIGH' : 'PRICE_UNKNOWN',
            isHigh
              ? '部分补给物料当前价格高于均价过多，请向用户汇报数量、单价、总价并确认后再继续购买或修改 RT'
              : '部分补给物料缺少当前卖价或参考均价，无法评估溢价幅度，请向用户确认后再继续购买或修改 RT',
            {
              currency: pricing.currency,
              highPriceThresholdPercent: pricing.highPriceThresholdPercent,
              totalEstimatedCost: pricing.totalEstimatedCost,
              highPriceItems: pricing.highPriceItems,
              unknownPriceItems,
              items: pricing.items,
            },
          );
        }
        stagedDispatch.value = { pkg: packageData };
        queueTriggerRun({
          triggerId: 'mcp-fleet-purchase',
          packageName: packageData.global.name,
        });
        await showBuffer('XIT FLEETACT');
        return sanitizeJson({
          mode,
          staged: true,
          executed: true,
          buffer: 'XIT FLEETACT',
          origin: originNaturalId,
          exchangeCode: exchangeCode ?? null,
          rounds,
          bill: targetBill,
          originStock,
          shortfall,
          manualStock,
          pricing,
          warnings,
          packageData,
        });
      },
    },
    {
      name: 'prun_fleet_update_config',
      requiresWrite: true,
      handler: params => {
        const action = reqString(params, 'action');
        if (
          action !== 'set_base_group' &&
          action !== 'delete_base_group' &&
          action !== 'set_base_config' &&
          action !== 'set_ship_config' &&
          action !== 'set_settings'
        ) {
          throw new McpBridgeError(
            'INVALID_PARAMS',
            `不支持的 action：${action}（支持 set_base_group / delete_base_group / set_base_config / set_ship_config / set_settings）`,
          );
        }

        if (action === 'set_base_group') {
          const name = reqString(params, 'name');
          const planets = optStringArray(params, 'planets');
          if (planets === undefined) {
            throw new McpBridgeError(
              'INVALID_PARAMS',
              'action="set_base_group" 缺少必需参数 planets',
            );
          }

          const targetSiteIds = new Set<string>();
          const resolvedPlanets: { siteId: string; naturalId: string }[] = [];
          for (const query of planets) {
            const site = resolveSite(query);
            if (site === undefined) {
              throw new McpBridgeError('NOT_FOUND', `未找到玩家基地：${query}`);
            }
            if (targetSiteIds.has(site.siteId)) {
              continue;
            }
            targetSiteIds.add(site.siteId);
            resolvedPlanets.push({
              siteId: site.siteId,
              naturalId: getEntityNaturalIdFromAddress(site.address) ?? site.siteId,
            });
          }

          const groupKey = name.toLowerCase();
          for (const site of sitesStore.all.value ?? []) {
            const current = getBaseGroups(site.siteId) ?? [];
            const hasGroup = current.some(x => x.toLowerCase() === groupKey);
            const shouldHave = targetSiteIds.has(site.siteId);
            if (shouldHave && !hasGroup) {
              setBaseGroups(site.siteId, [...current, name]);
            } else if (!shouldHave && hasGroup) {
              setBaseGroups(
                site.siteId,
                current.filter(x => x.toLowerCase() !== groupKey),
              );
            }
          }

          return sanitizeJson({
            ok: true,
            action,
            name,
            planets: resolvedPlanets,
          });
        }

        if (action === 'delete_base_group') {
          const name = reqString(params, 'name');
          const groupKey = name.toLowerCase();
          const removedFromSites: string[] = [];
          for (const siteId of Object.keys(userData.baseGroups)) {
            const current = getBaseGroups(siteId) ?? [];
            const filtered = current.filter(x => x.toLowerCase() !== groupKey);
            if (filtered.length !== current.length) {
              setBaseGroups(siteId, filtered);
              removedFromSites.push(siteId);
            }
          }
          return sanitizeJson({
            ok: true,
            action,
            name,
            removedFromSites,
          });
        }

        if (action === 'set_base_config') {
          const planet = reqString(params, 'planet');
          const cfg = optRecord(params, 'config');
          if (cfg === undefined) {
            throw new McpBridgeError(
              'INVALID_PARAMS',
              'action="set_base_config" 缺少必需参数 config',
            );
          }
          const site = resolveSite(planet);
          if (site === undefined) {
            throw new McpBridgeError('NOT_FOUND', `未找到玩家基地：${planet}`);
          }
          const naturalId = getEntityNaturalIdFromAddress(site.address) ?? site.siteId;
          const updatedFields: string[] = [];
          const ignoredTickers: string[] = [];

          // Phase 1: validate every field before persisting any change.
          let nextProducts: string[] | undefined;
          if (cfg.products !== undefined) {
            if (!Array.isArray(cfg.products) || !cfg.products.every(x => typeof x === 'string')) {
              throw new McpBridgeError('INVALID_PARAMS', 'config.products 必须是字符串数组');
            }
            const validProducts: string[] = [];
            const seenProducts = new Set<string>();
            for (const raw of cfg.products) {
              const ticker = raw.trim().toUpperCase();
              if (ticker.length === 0) {
                continue;
              }
              if (materialsStore.getByTicker(ticker) === undefined) {
                ignoredTickers.push(ticker);
                continue;
              }
              if (!seenProducts.has(ticker)) {
                seenProducts.add(ticker);
                validProducts.push(ticker);
              }
            }
            if (cfg.products.length > 0 && validProducts.length === 0) {
              throw new McpBridgeError(
                'INVALID_PARAMS',
                'config.products 不包含任何有效物料代码；如需清空产物配置请显式传入空数组 []',
                { ignoredTickers },
              );
            }
            nextProducts = validProducts;
            updatedFields.push('products');
          }

          let nextAlias: string | undefined;
          if (cfg.alias !== undefined) {
            if (cfg.alias !== null && typeof cfg.alias !== 'string') {
              throw new McpBridgeError('INVALID_PARAMS', 'config.alias 必须是字符串或 null');
            }
            nextAlias = cfg.alias === null ? '' : cfg.alias;
            updatedFields.push('alias');
          }

          let nextGroups: string[] | undefined;
          if (cfg.groups !== undefined) {
            if (!Array.isArray(cfg.groups) || !cfg.groups.every(x => typeof x === 'string')) {
              throw new McpBridgeError('INVALID_PARAMS', 'config.groups 必须是字符串数组');
            }
            nextGroups = cfg.groups;
            updatedFields.push('groups');
          }

          const daysVal = cfg.resupplyDays !== undefined ? cfg.resupplyDays : cfg.days;
          let hasDaysUpdate = false;
          let nextDays: number | null = null;
          if (daysVal !== undefined) {
            if (daysVal === null) {
              hasDaysUpdate = true;
              nextDays = null;
              updatedFields.push('resupplyDays');
            } else if (typeof daysVal === 'number' && Number.isFinite(daysVal) && daysVal >= 0) {
              hasDaysUpdate = true;
              nextDays = daysVal;
              updatedFields.push('resupplyDays');
            } else {
              throw new McpBridgeError(
                'INVALID_PARAMS',
                'config.resupplyDays/days 必须是非负数字或 null',
              );
            }
          }

          const dispatchPatch: Partial<DispatchBaseConfig> = {};
          let hasTileOnlyDispatchPatch = false;
          if (cfg.resupply !== undefined) {
            if (typeof cfg.resupply !== 'boolean') {
              throw new McpBridgeError('INVALID_PARAMS', 'config.resupply 必须是布尔值');
            }
            dispatchPatch.resupply = cfg.resupply;
            hasTileOnlyDispatchPatch = true;
            updatedFields.push('resupply');
          }
          if (cfg.repair !== undefined) {
            if (typeof cfg.repair !== 'boolean') {
              throw new McpBridgeError('INVALID_PARAMS', 'config.repair 必须是布尔值');
            }
            dispatchPatch.repair = cfg.repair;
            hasTileOnlyDispatchPatch = true;
            updatedFields.push('repair');
          }
          if (typeof nextDays === 'number') {
            dispatchPatch.days = nextDays;
          }
          if (cfg.repAdvance !== undefined) {
            if (!isValidBraAdvance(cfg.repAdvance)) {
              throw new McpBridgeError(
                'INVALID_PARAMS',
                'config.repAdvance 必须是 "now" / "24" / "48"',
              );
            }
            dispatchPatch.repAdvance = cfg.repAdvance;
            hasTileOnlyDispatchPatch = true;
            updatedFields.push('repAdvance');
          }
          if (cfg.consumablesOnly !== undefined) {
            if (typeof cfg.consumablesOnly !== 'boolean') {
              throw new McpBridgeError('INVALID_PARAMS', 'config.consumablesOnly 必须是布尔值');
            }
            dispatchPatch.consumablesOnly = cfg.consumablesOnly;
            hasTileOnlyDispatchPatch = true;
            updatedFields.push('consumablesOnly');
          }
          if (cfg.includeConsumables !== undefined) {
            if (typeof cfg.includeConsumables !== 'boolean') {
              throw new McpBridgeError('INVALID_PARAMS', 'config.includeConsumables 必须是布尔值');
            }
            dispatchPatch.includeConsumables = cfg.includeConsumables;
            hasTileOnlyDispatchPatch = true;
            updatedFields.push('includeConsumables');
          }
          if (cfg.cxBuy !== undefined) {
            if (typeof cfg.cxBuy !== 'boolean') {
              throw new McpBridgeError('INVALID_PARAMS', 'config.cxBuy 必须是布尔值');
            }
            dispatchPatch.cxBuy = cfg.cxBuy;
            hasTileOnlyDispatchPatch = true;
            updatedFields.push('cxBuy');
          }
          if (cfg.ship !== undefined) {
            if (cfg.ship !== null && typeof cfg.ship !== 'string') {
              throw new McpBridgeError('INVALID_PARAMS', 'config.ship 必须是字符串或 null');
            }
            dispatchPatch.ship =
              cfg.ship === null || cfg.ship.trim().length === 0
                ? undefined
                : requireShip(cfg.ship).registration;
            hasTileOnlyDispatchPatch = true;
            updatedFields.push('ship');
          }

          const hasDispatchPatch = Object.keys(dispatchPatch).length > 0;
          const resetTileDays = hasDaysUpdate && nextDays === null;
          const fleetTiles =
            hasDispatchPatch || resetTileDays
              ? getFleetTileStates({ createMissing: hasTileOnlyDispatchPatch })
              : [];
          if (hasTileOnlyDispatchPatch && fleetTiles.length === 0) {
            throw new McpBridgeError(
              'NO_FLEET_TILE',
              '当前没有已打开或已持久化的 XIT FLEET 面板状态，无法写入面板级基地配置，请先在游戏内打开 XIT FLEET 后重试',
            );
          }

          // Phase 2: apply all validated mutations atomically.
          if (nextProducts !== undefined) {
            setBaseProducts(site.siteId, nextProducts);
          }
          if (nextAlias !== undefined) {
            setBaseAlias(site.siteId, nextAlias);
          }
          if (nextGroups !== undefined) {
            setBaseGroups(site.siteId, nextGroups);
          }
          if (hasDaysUpdate) {
            if (nextDays === null) {
              delete userData.settings.burn.planetResupply[naturalId];
            } else {
              userData.settings.burn.planetResupply[naturalId] = nextDays;
            }
          }
          if (hasDispatchPatch || resetTileDays) {
            const tileDaysReset = resetTileDays
              ? { days: createDefaultBaseConfig(naturalId).days }
              : {};
            for (const { state } of fleetTiles) {
              const configs =
                (state.baseConfigs as Record<string, DispatchBaseConfig> | undefined) ?? {};
              if (!hasDispatchPatch && configs[naturalId] === undefined) {
                continue;
              }
              const existing = configs[naturalId] ?? createDefaultBaseConfig(naturalId);
              state.baseConfigs = {
                ...configs,
                [naturalId]: { ...existing, ...tileDaysReset, ...dispatchPatch },
              };
            }
          }

          return sanitizeJson({
            ok: true,
            action,
            siteId: site.siteId,
            naturalId,
            updatedFields,
            ...(ignoredTickers.length > 0 ? { ignoredTickers } : {}),
            base: {
              alias: getBaseAlias(site.siteId) ?? null,
              groups: getBaseGroups(site.siteId) ?? [],
              products: getBaseProducts(site.siteId) ?? [],
              planetResupply: userData.settings.burn.planetResupply[naturalId] ?? null,
            },
          });
        }

        if (action === 'set_ship_config') {
          const shipQuery = reqString(params, 'ship');
          const cfg = optRecord(params, 'config');
          if (cfg === undefined) {
            throw new McpBridgeError(
              'INVALID_PARAMS',
              'action="set_ship_config" 缺少必需参数 config',
            );
          }
          const ship = requireShip(shipQuery);
          const updatedFields: string[] = [];

          // Phase 1: validate every field before persisting any change.
          const clearFuelTarget = cfg.clearFuelTarget === true;
          const sfVal = cfg.sf !== undefined ? cfg.sf : cfg.stlTarget;
          const ffVal = cfg.ff !== undefined ? cfg.ff : cfg.ftlTarget;
          let hasFuelTargetUpdate = false;
          let nextFuelTarget: { sf: number; ff: number } | null = null;
          if (clearFuelTarget) {
            hasFuelTargetUpdate = true;
            nextFuelTarget = null;
            updatedFields.push('fuelTarget');
          } else if (sfVal !== undefined || ffVal !== undefined) {
            const existing = userData.settings.nx.targets[ship.registration] ?? { sf: 0, ff: 0 };
            let nextSf = existing.sf;
            let nextFf = existing.ff;
            if (sfVal !== undefined) {
              if (typeof sfVal !== 'number' || !Number.isFinite(sfVal) || sfVal < 0) {
                throw new McpBridgeError('INVALID_PARAMS', 'config.sf/stlTarget 必须是非负数字');
              }
              nextSf = Math.round(sfVal);
            }
            if (ffVal !== undefined) {
              if (typeof ffVal !== 'number' || !Number.isFinite(ffVal) || ffVal < 0) {
                throw new McpBridgeError('INVALID_PARAMS', 'config.ff/ftlTarget 必须是非负数字');
              }
              nextFf = Math.round(ffVal);
            }
            hasFuelTargetUpdate = true;
            nextFuelTarget = nextSf === 0 && nextFf === 0 ? null : { sf: nextSf, ff: nextFf };
            updatedFields.push('fuelTarget');
          }

          let nextSelectedInChain: boolean | undefined;
          if (cfg.selectedInChain !== undefined) {
            if (typeof cfg.selectedInChain !== 'boolean') {
              throw new McpBridgeError('INVALID_PARAMS', 'config.selectedInChain 必须是布尔值');
            }
            nextSelectedInChain = cfg.selectedInChain;
            updatedFields.push('selectedInChain');
          }

          let assignedNaturalIds: Set<string> | undefined;
          if (cfg.assignedPlanets !== undefined) {
            if (
              !Array.isArray(cfg.assignedPlanets) ||
              !cfg.assignedPlanets.every(x => typeof x === 'string')
            ) {
              throw new McpBridgeError('INVALID_PARAMS', 'config.assignedPlanets 必须是字符串数组');
            }
            assignedNaturalIds = new Set<string>();
            for (const query of cfg.assignedPlanets) {
              const site = resolveSite(query);
              if (site === undefined) {
                throw new McpBridgeError('NOT_FOUND', `未找到玩家基地：${query}`);
              }
              assignedNaturalIds.add(getEntityNaturalIdFromAddress(site.address) ?? site.siteId);
            }
            updatedFields.push('assignedPlanets');
          }

          const needsFleetTiles =
            nextSelectedInChain !== undefined || assignedNaturalIds !== undefined;
          const fleetTiles = needsFleetTiles ? getFleetTileStates({ createMissing: true }) : [];
          if (needsFleetTiles && fleetTiles.length === 0) {
            throw new McpBridgeError(
              'NO_FLEET_TILE',
              '当前没有已打开或已持久化的 XIT FLEET 面板状态，无法写入面板级飞船配置，请先在游戏内打开 XIT FLEET 后重试',
            );
          }

          // Phase 2: apply all validated mutations atomically.
          if (hasFuelTargetUpdate) {
            if (nextFuelTarget === null) {
              delete userData.settings.nx.targets[ship.registration];
            } else {
              userData.settings.nx.targets[ship.registration] = nextFuelTarget;
            }
          }

          if (nextSelectedInChain !== undefined) {
            for (const { state } of fleetTiles) {
              const current = Array.isArray(state.chainShipIds)
                ? (state.chainShipIds as string[])
                : [];
              if (nextSelectedInChain) {
                state.chainShipIds = [ship.id];
              } else {
                const activeId = current[0];
                state.chainShipIds =
                  activeId === undefined || activeId === ship.id ? [] : [activeId];
              }
            }
          }

          if (assignedNaturalIds !== undefined) {
            for (const { state } of fleetTiles) {
              const configs =
                (state.baseConfigs as Record<string, DispatchBaseConfig> | undefined) ?? {};
              const next: Record<string, DispatchBaseConfig> = { ...configs };
              for (const [natId, baseCfg] of Object.entries(next)) {
                if (baseCfg.ship === ship.registration && !assignedNaturalIds.has(natId)) {
                  next[natId] = { ...baseCfg, ship: undefined };
                }
              }
              for (const natId of assignedNaturalIds) {
                const existing = next[natId] ?? createDefaultBaseConfig(natId);
                next[natId] = { ...existing, ship: ship.registration };
              }
              state.baseConfigs = next;
            }
          }

          return sanitizeJson({
            ok: true,
            action,
            ship: { id: ship.id, registration: ship.registration, name: ship.name },
            updatedFields,
            fuelTarget: userData.settings.nx.targets[ship.registration] ?? null,
          });
        }

        // Action === 'set_settings'.
        const cfg = optRecord(params, 'config');
        if (cfg === undefined) {
          throw new McpBridgeError('INVALID_PARAMS', 'action="set_settings" 缺少必需参数 config');
        }
        const updatedFields: string[] = [];

        // Phase 1: validate every field before persisting any change.
        const resupply = cfg.resupply !== undefined ? cfg.resupply : cfg.defaultResupplyDays;
        let nextResupply: number | undefined;
        if (resupply !== undefined) {
          if (typeof resupply !== 'number' || !Number.isFinite(resupply) || resupply < 0) {
            throw new McpBridgeError(
              'INVALID_PARAMS',
              'config.resupply/defaultResupplyDays 必须是非负数字',
            );
          }
          nextResupply = resupply;
          updatedFields.push('burn.resupply');
        }

        const red = cfg.red !== undefined ? cfg.red : cfg.burnRedDays;
        let nextRed: number | undefined;
        if (red !== undefined) {
          if (typeof red !== 'number' || !Number.isFinite(red) || red < 0) {
            throw new McpBridgeError('INVALID_PARAMS', 'config.red/burnRedDays 必须是非负数字');
          }
          nextRed = red;
          updatedFields.push('burn.red');
        }

        const yellow = cfg.yellow !== undefined ? cfg.yellow : cfg.burnYellowDays;
        let nextYellow: number | undefined;
        if (yellow !== undefined) {
          if (typeof yellow !== 'number' || !Number.isFinite(yellow) || yellow < 0) {
            throw new McpBridgeError(
              'INVALID_PARAMS',
              'config.yellow/burnYellowDays 必须是非负数字',
            );
          }
          nextYellow = yellow;
          updatedFields.push('burn.yellow');
        }

        let nextNxEnabled: boolean | undefined;
        if (cfg.nxEnabled !== undefined) {
          if (typeof cfg.nxEnabled !== 'boolean') {
            throw new McpBridgeError('INVALID_PARAMS', 'config.nxEnabled 必须是布尔值');
          }
          nextNxEnabled = cfg.nxEnabled;
          updatedFields.push('nx.enabled');
        }

        const tilePatch: Record<string, unknown> = {};
        if (cfg.chainLoopMode !== undefined) {
          if (typeof cfg.chainLoopMode !== 'boolean') {
            throw new McpBridgeError('INVALID_PARAMS', 'config.chainLoopMode 必须是布尔值');
          }
          tilePatch.chainLoopMode = cfg.chainLoopMode;
          updatedFields.push('chainLoopMode');
        }
        if (cfg.chainAllowPartialCargo !== undefined) {
          if (typeof cfg.chainAllowPartialCargo !== 'boolean') {
            throw new McpBridgeError(
              'INVALID_PARAMS',
              'config.chainAllowPartialCargo 必须是布尔值',
            );
          }
          tilePatch.chainAllowPartialCargo = cfg.chainAllowPartialCargo;
          updatedFields.push('chainAllowPartialCargo');
        }
        if (cfg.chainSupplyDays !== undefined) {
          if (
            cfg.chainSupplyDays !== null &&
            (typeof cfg.chainSupplyDays !== 'number' ||
              !Number.isFinite(cfg.chainSupplyDays) ||
              cfg.chainSupplyDays < 0)
          ) {
            throw new McpBridgeError(
              'INVALID_PARAMS',
              'config.chainSupplyDays 必须是非负数字或 null',
            );
          }
          tilePatch.chainSupplyDays = cfg.chainSupplyDays;
          updatedFields.push('chainSupplyDays');
        }
        if (cfg.chainGroup !== undefined) {
          if (cfg.chainGroup !== null && typeof cfg.chainGroup !== 'string') {
            throw new McpBridgeError('INVALID_PARAMS', 'config.chainGroup 必须是字符串或 null');
          }
          tilePatch.chainGroup =
            cfg.chainGroup === null || cfg.chainGroup.trim().length === 0
              ? undefined
              : cfg.chainGroup.trim();
          updatedFields.push('chainGroup');
        }

        const hasTilePatch = Object.keys(tilePatch).length > 0;
        const fleetTiles = hasTilePatch ? getFleetTileStates({ createMissing: true }) : [];
        if (hasTilePatch && fleetTiles.length === 0) {
          throw new McpBridgeError(
            'NO_FLEET_TILE',
            '当前没有已打开或已持久化的 XIT FLEET 面板状态，无法写入面板级调度配置，请先在游戏内打开 XIT FLEET 后重试',
          );
        }

        // Phase 2: apply all validated mutations atomically.
        if (nextResupply !== undefined) {
          userData.settings.burn.resupply = nextResupply;
        }
        if (nextRed !== undefined) {
          userData.settings.burn.red = nextRed;
        }
        if (nextYellow !== undefined) {
          userData.settings.burn.yellow = nextYellow;
        }
        if (nextNxEnabled !== undefined) {
          userData.settings.nx.enabled = nextNxEnabled;
        }

        if (hasTilePatch) {
          for (const { state } of fleetTiles) {
            for (const [key, val] of Object.entries(tilePatch)) {
              if (val === undefined) {
                delete state[key];
              } else {
                state[key] = val;
              }
            }
          }
        }

        return sanitizeJson({
          ok: true,
          action,
          updatedFields,
          burn: userData.settings.burn,
          nx: userData.settings.nx,
        });
      },
    },
  ];
}
