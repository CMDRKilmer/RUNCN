import type {
  NativeRouteRecord,
  NativeRouteWaypointRecord,
} from '@src/features/XIT/FLEET/native-route-registry';
import type { RouteStatus } from '@src/features/XIT/FLEET/native-route-rte';
import { roundNumber } from '@src/utils/round-number';

export interface RouteSummaryOptions {
  includeEncoded?: boolean;
}

export function summarizeRouteWaypoint(
  waypoint: NativeRouteWaypointRecord,
  options?: RouteSummaryOptions,
) {
  return {
    location: waypoint.location,
    ...(options?.includeEncoded === true && waypoint.encoded !== undefined
      ? { encoded: waypoint.encoded }
      : {}),
    fuelPercent: waypoint.fuelPercent,
    ...(waypoint.reactorPercent !== undefined ? { reactorPercent: waypoint.reactorPercent } : {}),
    ...(waypoint.useGateways !== undefined ? { useGateways: waypoint.useGateways } : {}),
    ...(waypoint.landing !== undefined ? { landing: waypoint.landing } : {}),
    ...(waypoint.flightHours !== undefined
      ? { flightHours: roundNumber(waypoint.flightHours, 2) }
      : {}),
    steps: waypoint.steps,
  };
}

// 默认去掉航点里的 encoded（游戏内部地址 blob，仅用于匹配航班）；includeEncoded 时保留。
export function summarizeRouteRecord(record: NativeRouteRecord, options?: RouteSummaryOptions) {
  return {
    ...record,
    ...(record.cycleHours !== undefined ? { cycleHours: roundNumber(record.cycleHours, 2) } : {}),
    waypoints: record.waypoints.map(x => summarizeRouteWaypoint(x, options)),
  };
}

export interface LiveRouteRow {
  record: NativeRouteRecord;
  shipId: string;
  running: boolean;
  status?: RouteStatus;
}

export type RouteSummaryEntry = ReturnType<typeof summarizeRouteRecord> & {
  // 'live' 表示当前执行/游戏定义状态（可与本地规划快照合并），'registered' 表示仅本地规划快照存在。
  source: 'live' | 'registered';
  registered: boolean;
  running: boolean;
  // 匹配到的本地规划快照里的船 ID；不代表当前执行船（shipId 才是）。
  registeredShipId?: string;
  status?: RouteStatus;
};

function sameId(value: string | undefined, query: string) {
  return (
    value !== undefined &&
    value.trim().length > 0 &&
    query.trim().length > 0 &&
    value.trim().toUpperCase() === query.trim().toUpperCase()
  );
}

export function matchesRouteQuery(
  record: { routeId?: string; id?: string; naturalId?: string },
  query: string,
) {
  return (
    sameId(record.routeId, query) || sameId(record.id, query) || sameId(record.naturalId, query)
  );
}

function sameRouteIdentity(
  a: { routeId: string; naturalId: string },
  b: { routeId: string; naturalId: string },
) {
  return sameId(a.routeId, b.routeId) || sameId(a.naturalId, b.naturalId);
}

function sameShipKey(a: string, b: string) {
  return a.trim().toUpperCase() === b.trim().toUpperCase();
}

// registered 与 live 里的同一航线（且同一艘船）只输出一条：以 live 行代表当前执行/定义状态，
// 用 source/registered 标记来源，registeredShipId 保留原规划快照里的船以便比对。
export function buildRouteList(
  registered: readonly NativeRouteRecord[],
  live: readonly LiveRouteRow[],
  routeIdFilter?: string,
  options?: RouteSummaryOptions,
): RouteSummaryEntry[] {
  const filteredRegistered =
    routeIdFilter === undefined
      ? registered
      : registered.filter(x => matchesRouteQuery(x, routeIdFilter));
  const filteredLive =
    routeIdFilter === undefined
      ? live
      : live.filter(x => matchesRouteQuery(x.record, routeIdFilter));

  const entries: RouteSummaryEntry[] = filteredLive.map(x => {
    const matched =
      filteredRegistered.find(
        y => sameRouteIdentity(y, x.record) && sameShipKey(y.shipId, x.shipId),
      ) ?? filteredRegistered.find(y => sameRouteIdentity(y, x.record));
    return {
      ...summarizeRouteRecord(x.record, options),
      shipId: x.shipId,
      source: 'live',
      registered: matched !== undefined,
      running: x.running,
      ...(matched !== undefined ? { registeredShipId: matched.shipId } : {}),
      ...(x.status !== undefined ? { status: x.status } : {}),
    };
  });
  for (const record of filteredRegistered) {
    // 同航线可能被多艘船执行/规划：只有同航线且同一艘船已有条目时才跳过。
    if (entries.some(x => sameRouteIdentity(x, record) && sameShipKey(x.shipId, record.shipId))) {
      continue;
    }
    entries.push({
      ...summarizeRouteRecord(record, options),
      source: 'registered',
      registered: true,
      running: false,
    });
  }
  return entries;
}
