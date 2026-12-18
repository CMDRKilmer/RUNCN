import type {
  NativeRouteRecord,
  NativeRouteWaypointRecord,
} from '@src/features/XIT/FLEET/native-route-registry';
import type { RouteStatus } from '@src/features/XIT/FLEET/native-route-rte';
import { roundNumber } from '@src/utils/round-number';

export function summarizeRouteWaypoint(waypoint: NativeRouteWaypointRecord) {
  return {
    location: waypoint.location,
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

// 去掉航点里的 encoded（游戏内部地址 blob，仅用于匹配航班）。
export function summarizeRouteRecord(record: NativeRouteRecord) {
  return {
    ...record,
    ...(record.cycleHours !== undefined ? { cycleHours: roundNumber(record.cycleHours, 2) } : {}),
    waypoints: record.waypoints.map(summarizeRouteWaypoint),
  };
}

export interface LiveRouteRow {
  record: NativeRouteRecord;
  shipId: string;
  running: boolean;
  status?: RouteStatus;
}

export type RouteSummaryEntry = ReturnType<typeof summarizeRouteRecord> & {
  registered: boolean;
  running: boolean;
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

// registered 与 live 里的同一航线只输出一条，用 registered/running 标记来源与运行状态。
export function buildRouteList(
  registered: readonly NativeRouteRecord[],
  live: readonly LiveRouteRow[],
  routeIdFilter?: string,
): RouteSummaryEntry[] {
  const filteredRegistered =
    routeIdFilter === undefined
      ? registered
      : registered.filter(x => matchesRouteQuery(x, routeIdFilter));
  const filteredLive =
    routeIdFilter === undefined
      ? live
      : live.filter(x => matchesRouteQuery(x.record, routeIdFilter));

  const entries: RouteSummaryEntry[] = filteredLive.map(x => ({
    ...summarizeRouteRecord(x.record),
    registered: filteredRegistered.some(y => sameRouteIdentity(y, x.record)),
    running: x.running,
    ...(x.status !== undefined ? { status: x.status } : {}),
  }));
  for (const record of filteredRegistered) {
    if (entries.some(x => sameRouteIdentity(x, record))) {
      continue;
    }
    entries.push({
      ...summarizeRouteRecord(record),
      registered: true,
      running: false,
    });
  }
  return entries;
}
