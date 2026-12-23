import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { encodeAddress } from '@src/infrastructure/prun-api/data/flight-test-collector';
import { flightsStore } from '@src/infrastructure/prun-api/data/flights';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { stationsStore } from '@src/infrastructure/prun-api/data/stations';
import { getStarNaturalId, starsStore } from '@src/infrastructure/prun-api/data/stars';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import type { NativeRouteRecord, NativeRouteWaypointRecord } from './native-route-registry';
import {
  DEFAULT_WAYPOINT_FUEL_PERCENT,
  hoursInvalidatedBySettingChange,
  type NativeRouteStep,
  type RouteTank,
} from './native-route-plan';
import type { RouteData, RouteStepData, RouteWaypointData } from './native-route-socket';
import type { RouteExecutionRow, RouteStatus } from './native-route-rte';

export interface RunningNativeRoute {
  route: RouteData;
  shipId?: string;
  // RTE 行解析出的阻塞/等待状态（文案待实采校准，读不到为 undefined）。
  status?: RouteStatus;
}

export interface RunningRoutes {
  entries: RunningNativeRoute[];
  // RTE 有执行行，但既没解析出航线号也没能按航班推断出航线。
  unresolved: number;
}

// RTE 行 → 正在执行的航线。行里有航线号就直接配对；只有船时按该船当前航班
// （出发地→目的地连续航点）或停靠位置推断，多个航线同时命中则不猜。
export function matchRunningRoutes(routes: RouteData[], rows: RouteExecutionRow[]): RunningRoutes {
  const byNaturalId = new Map(
    routes
      .filter(x => typeof x.naturalId === 'string' && x.naturalId !== '')
      .map(x => [x.naturalId.toUpperCase(), x]),
  );
  const entries: RunningNativeRoute[] = [];
  const seen = new Set<string>();
  let unresolved = 0;
  for (const row of rows) {
    const route =
      (row.naturalId === undefined ? undefined : byNaturalId.get(row.naturalId.toUpperCase())) ??
      findRouteByName(routes, row.text);
    if (route === undefined) {
      const inferred = row.shipId === undefined ? undefined : inferRoute(row.shipId, routes);
      if (inferred === undefined) {
        unresolved++;
        continue;
      }
      push(inferred, row.shipId, row.status);
      continue;
    }
    push(route, row.shipId, row.status);
  }
  return { entries, unresolved };

  function push(route: RouteData, shipId: string | undefined, status?: RouteStatus) {
    const key = `${route.id}|${shipId ?? ''}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    entries.push({ route, shipId, status });
  }
}

// 行里没有航线号时，用航线名（玩家文本、非本地化）兜底；重名航线不猜。
function findRouteByName(routes: RouteData[], text: string) {
  const matches = routes.filter(x => {
    const name = typeof x.name === 'string' ? x.name.trim() : '';
    return name.length >= 2 && text.includes(name);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function inferRoute(shipId: string, routes: RouteData[]): RouteData | undefined {
  const ship = shipsStore.getById(shipId);
  if (ship === undefined) {
    return undefined;
  }
  const flight = flightsStore.all.value?.find(x => x.shipId === ship.id && !x.aborted);
  if (flight !== undefined) {
    const matches = routes.filter(route => routeHasLeg(route, flight.origin, flight.destination));
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (ship.address === null) {
    return undefined;
  }
  const matches = routes.filter(route =>
    routeWaypoints(route).some(x => destinationMatches(x.destination, ship.address!)),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function routeWaypoints(route: RouteData) {
  return Array.isArray(route.waypoints) ? route.waypoints : [];
}

// 航线按顺序飞航点，循环航线末站回到首站；两种衔接都算一条航段。
function routeHasLeg(route: RouteData, origin: PrunApi.Address, destination: PrunApi.Address) {
  const points = routeWaypoints(route);
  if (points.length < 2) {
    return false;
  }
  const legCount = route.repeats === true ? points.length : points.length - 1;
  for (let i = 0; i < legCount; i++) {
    const next = points[(i + 1) % points.length];
    if (
      destinationMatches(points[i]!.destination, origin) &&
      destinationMatches(next!.destination, destination)
    ) {
      return true;
    }
  }
  return false;
}

function destinationMatches(destination: unknown, address: PrunApi.Address) {
  const target = resolveDestination(destination);
  const encoded = encodeAddress(address);
  if (same(encoded, target.encoded)) {
    return true;
  }
  const naturalId = getEntityNaturalIdFromAddress(address);
  return same(naturalId, target.location);
}

function same(a: string | undefined, b: string | undefined) {
  return a !== undefined && b !== undefined && a.trim().toUpperCase() === b.trim().toUpperCase();
}

interface RouteLocation {
  location: string;
  encoded?: string;
}

// 航点目的地可能是编码字符串，也可能是结构化地址；统一成「展示位置 + 编码地址」。
function resolveDestination(destination: unknown): RouteLocation {
  if (typeof destination === 'string') {
    return { location: decodeRouteDestination(destination), encoded: destination };
  }
  if (isAddress(destination)) {
    return {
      location: getEntityNaturalIdFromAddress(destination) ?? '未知航点',
      encoded: encodeAddress(destination),
    };
  }
  return { location: findDestinationText(destination) ?? '未知航点' };
}

function isAddress(value: unknown): value is PrunApi.Address {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as { lines?: unknown }).lines)
  );
}

function findDestinationText(value: unknown, depth = 0): string | undefined {
  if (depth > 3 || value === null || typeof value !== 'object') {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.includes('|')) {
        return decodeRouteDestination(item);
      }
      const text = findDestinationText(item, depth + 1);
      if (text !== undefined) {
        return text;
      }
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const names = knownEntityNames();
  for (const key of ['naturalId', 'name', 'bodyId', 'planetId', 'stationId', 'id']) {
    const text = record[key];
    if (typeof text === 'string' && text !== '') {
      return names.get(text) ?? text;
    }
  }
  for (const nested of Object.values(record)) {
    const text = findDestinationText(nested, depth + 1);
    if (text !== undefined) {
      return text;
    }
  }
  return undefined;
}

// 航点 destination 是游戏内部的编码地址（"{系统}|PLA|STA,{天体}"）；用本地已知的
// 星级/空间站/基地/仓库地址把实体 id 换回 naturalId。换不出来时保留末段，至少可读。
export function decodeRouteDestination(destination: string): string {
  const parts = destination.split('|');
  if (parts.length < 2) {
    return destination;
  }
  const tail = parts.at(-1) ?? '';
  const bodyId = tail.includes(',') ? (tail.split(',').at(-1) ?? tail) : tail;
  return knownEntityNames().get(bodyId) ?? bodyId;
}

function knownEntityNames() {
  const stars = starsStore.all.value;
  const stations = stationsStore.all.value;
  const sites = sitesStore.all.value;
  const warehouses = warehousesStore.all.value;
  if (
    namesCache !== undefined &&
    namesCache.stars === stars &&
    namesCache.stations === stations &&
    namesCache.sites === sites &&
    namesCache.warehouses === warehouses
  ) {
    return namesCache.map;
  }
  const names = new Map<string, string>();
  for (const star of stars ?? []) {
    names.set(star.systemId, getStarNaturalId(star));
  }
  const add = (address?: PrunApi.Address) => {
    for (const line of address?.lines ?? []) {
      if (line.entity !== undefined) {
        names.set(line.entity.id, line.entity.naturalId);
      }
    }
  };
  for (const station of stations ?? []) {
    add(station.address);
  }
  for (const site of sites ?? []) {
    add(site.address);
  }
  for (const warehouse of warehouses ?? []) {
    add(warehouse.address);
  }
  namesCache = { stars, stations, sites, warehouses, map: names };
  return names;
}

let namesCache:
  | {
      stars: PrunApi.Star[] | undefined;
      stations: PrunApi.Station[] | undefined;
      sites: PrunApi.Site[] | undefined;
      warehouses: PrunApi.Warehouse[] | undefined;
      map: Map<string, string>;
    }
  | undefined;

// 游戏里的航线（可能是在游戏 UI 手动建的）转成 FLEET 展示用的记录。
export function gameRouteRecord(route: RouteData, shipId: string | undefined): NativeRouteRecord {
  const name = typeof route.name === 'string' ? route.name.trim() : '';
  const naturalId = typeof route.naturalId === 'string' ? route.naturalId : '';
  const ship = shipsStore.getById(shipId);
  return {
    routeId: route.id,
    naturalId,
    name: name === '' ? naturalId : name,
    shipId: shipId ?? '',
    shipLabel: ship === undefined ? '' : ship.name || ship.registration,
    chainName: '',
    createdAt: 0,
    waypoints: routeWaypoints(route).map(toWaypoint),
    repeats: route.repeats,
  };
}

// 展示记录以**游戏航线定义**为准（玩家可能在原生 RT 里改过航点/步骤/档位）；
// 本地记录只保留仍然匹配的估算值（预计飞行时长）与船/产业链元数据。
export function mergeRouteRecord(
  route: RouteData,
  shipId: string | undefined,
  local: NativeRouteRecord | undefined,
): NativeRouteRecord {
  const server = gameRouteRecord(route, shipId ?? local?.shipId);
  if (local === undefined) {
    return server;
  }
  // 时长是按生成时那艘船的质量、引擎、状况与罐容量算的：航线改派给别的船后不再成立。
  const sameShip = local.shipId === '' || server.shipId === '' || local.shipId === server.shipId;
  const first = local.waypoints[0];
  const last = local.waypoints.at(-1);
  const wraps =
    (local.loop === true || server.repeats === true) &&
    first !== undefined &&
    last !== undefined &&
    !sameWaypoint(first, last);
  const stale = sameShip
    ? staleLegIndexes(local.waypoints, server.waypoints, wraps)
    : new Set(server.waypoints.map((_, index) => index));
  const waypoints = server.waypoints.map((waypoint, index) => {
    const previous = local.waypoints[index];
    if (previous === undefined || !sameWaypoint(previous, waypoint)) {
      return waypoint;
    }
    // 服务器目的地是暂时换不出名字的结构时，用本地同名航点的可读地址兜底。
    const location =
      waypoint.location === '未知航点' && typeof previous.location === 'string'
        ? previous.location
        : waypoint.location;
    const flightHours = stale.has(index) ? undefined : previous.flightHours;
    if (flightHours === undefined) {
      return { ...waypoint, location };
    }
    return { ...waypoint, location, flightHours };
  });
  return {
    ...server,
    // 服务端名称是空/默认的 RT 号时，沿用向导写入的产业链名。
    name: server.name === server.naturalId && local.name !== '' ? local.name : server.name,
    shipId: server.shipId !== '' ? server.shipId : local.shipId,
    shipLabel: server.shipLabel !== '' ? server.shipLabel : local.shipLabel,
    chainName: local.chainName,
    createdAt: local.createdAt,
    waypoints,
    // Loop 开关以服务端为准；循环标记与生成时周期是本地元数据，沿用快照。
    repeats: server.repeats,
    loop: local.loop,
    cycleHours: local.cycleHours,
    fuelPerRound: local.fuelPerRound,
    loopOriginReturn:
      local.loopOriginReturn !== undefined &&
      local.waypoints.length === server.waypoints.length &&
      waypoints.every((waypoint, index) => sameWaypoint(local.waypoints[index]!, waypoint)) &&
      routeWaypoints(route).every((waypoint, index) =>
        waypoint.steps.every(
          step =>
            (step.type !== 'LOAD' && step.type !== 'UNLOAD') ||
            (step.minimum?.type === 'ABSOLUTE' &&
              step.maximum?.type === 'ABSOLUTE' &&
              (step.minimum.units === step.maximum.units ||
                (wraps && index === 0 && step.type === 'UNLOAD' && step.minimum.units === 0))),
        ),
      ) &&
      cargoSignature(local.waypoints, local.waypoints.length - 1) ===
        cargoSignature(server.waypoints, server.waypoints.length - 1)
        ? local.loopOriginReturn
        : undefined,
  };
}

// 服务器航线（玩家可能改过）与本地记录的差异 → 需要作废预计时长的航段下标。
// 时长描述的是「上一站 → 本站」：除了本段自身的档位、换站与上游装卸货量，**上游**的
// 燃料/反应堆档位或补油步骤也会改变出发余量，受影响的下游段一并作废（直到油罐补满）。
function staleLegIndexes(
  local: readonly NativeRouteWaypointRecord[],
  server: readonly NativeRouteWaypointRecord[],
  wraps: boolean,
) {
  const stale = new Set<number>();
  // 只有「补满」能切断下游作废：固定数量的补油（`limited`）充多少上游就决定多少。
  const refills = (step: NativeRouteStep) => step.kind === 'refuel' && step.limited !== true;
  const invalidateFrom = (index: number, tanks: readonly RouteTank[]) => {
    if (tanks.length === 0) {
      return;
    }
    for (const leg of hoursInvalidatedBySettingChange(
      server,
      index,
      server.length,
      tanks,
      refills,
      wraps,
    )) {
      stale.add(leg);
    }
  };
  if (wraps) {
    const previousLast = local.at(-1);
    const currentLast = server.at(-1);
    if (
      previousLast === undefined ||
      currentLast === undefined ||
      !sameWaypoint(previousLast, currentLast)
    ) {
      invalidateFrom(0, ['STL', 'FTL']);
    }
    if (cargoSignature(local, local.length - 1) !== cargoSignature(server, server.length - 1)) {
      stale.add(0);
    }
  }
  for (let index = 0; index < server.length; index++) {
    const previous = local[index];
    const current = server[index];
    if (previous === undefined || current === undefined || !sameWaypoint(previous, current)) {
      // 航点换了地方：飞到它的那段距离、跃迁方式都变了，消耗随之改变，之后的余量也跟着变。
      // 两段都要清——本段（飞到它）即使本站补满也不成立；从它起飞的下游段则一路作废到
      // 两个油罐都补满（首站是出发地，它换了等于第 1 段换起点）。
      if (index > 0 || wraps) {
        stale.add(index);
      }
      invalidateFrom(index + 1, ['STL', 'FTL']);
      continue;
    }
    // 起飞质量由上游装载/卸载步骤决定：货量改了，时长/燃料都不再成立。
    if (index > 0 && cargoSignature(local, index - 1) !== cargoSignature(server, index - 1)) {
      stale.add(index);
    }
    // 燃料档位必比；反应堆只在本地确实记录过（自然跃迁）时才比——系内/纯网关航段不写
    // 反应堆（写入时按默认 50%），不能因此判掉已算时长。
    if (previous.fuelPercent !== current.fuelPercent) {
      invalidateFrom(index, ['STL']);
    }
    if (
      previous.reactorPercent !== undefined &&
      previous.reactorPercent !== current.reactorPercent
    ) {
      invalidateFrom(index, ['FTL']);
    }
    // 走网关还是自然跃迁换了一条路：距离、时长与消耗都不同（本地没记录过就是未知，不判定）。
    if (
      previous.useGateways !== undefined &&
      current.useGateways !== undefined &&
      previous.useGateways !== current.useGateways
    ) {
      invalidateFrom(index, ['STL', 'FTL']);
    }
    // 着陆改成了飞掠（或反之）：这一段落地的时间/燃料变了，从本站起飞的那段也跟着变。
    if (
      previous.landing !== undefined &&
      current.landing !== undefined &&
      previous.landing !== current.landing
    ) {
      stale.add(index);
      invalidateFrom(index + 1, ['STL', 'FTL']);
    }
    // 补油步骤在本站执行（飞往下一站之前）：改的是下游各段的出发余量。
    const changedTanks = changedRefuelTanks(previous, current);
    if (changedTanks.length > 0) {
      invalidateFrom(index + 1, changedTanks);
    }
  }
  return stale;
}

// 该航点补油步骤的签名（油罐 + 是否固定数量）：补满与定量的出发余量不同，
// 玩家把游戏里的「补满」改成定量也必须算作变化。
function refuelSignature(waypoint: NativeRouteWaypointRecord) {
  const signature = new Map<RouteTank, boolean>();
  for (const step of waypoint.steps) {
    if (step.kind === 'refuel') {
      signature.set(step.tank, step.limited === true);
    }
  }
  return signature;
}

// 该航点上变化的补油油罐：增删步骤、改定量/补满都会改变下游出发余量。
function changedRefuelTanks(a: NativeRouteWaypointRecord, b: NativeRouteWaypointRecord) {
  const before = refuelSignature(a);
  const after = refuelSignature(b);
  const changed: RouteTank[] = [];
  for (const tank of new Set([...before.keys(), ...after.keys()])) {
    if (before.get(tank) !== after.get(tank)) {
      changed.push(tank);
    }
  }
  return changed;
}

// 船的航线分配随 `SHIP_SHIPS` / `SHIP_DATA` 下发（与 SHP 窗口「航线分配」同一字段），
// 不需要等 RTE 窗口渲染。值可能是服务端 id 或 RT 号，两种都保留、按航线两边比对。
interface ShipRouteAssignment {
  key: string;
  shipId: string;
}

function shipRouteAssignments(): ShipRouteAssignment[] {
  const assignments: ShipRouteAssignment[] = [];
  for (const ship of shipsStore.all.value ?? []) {
    const assigned = typeof ship.assignedRoute === 'string' ? ship.assignedRoute.trim() : '';
    if (assigned === '') {
      continue;
    }
    assignments.push({ key: assigned.toUpperCase(), shipId: ship.id });
  }
  return assignments;
}

// 「运行中」要展示的航线：**所有创建过的原生 RT**。顺序 = 执行中的在前，其余按创建时间
// 倒序；每条航线只出现一次，航点/步骤/档位一律以**游戏里的定义**为准（玩家可能在原生 RT
// 里改过，改完即使还没分配船只也要跟着变），本地记录只补仍然匹配的预计时长与船/产业链名。
// `definitions` 来自 `SHIP_ROUTES_GET_ROUTES`（还没刷新时为空，此时先显示本地记录）。
export function collectNativeRoutes(
  records: Readonly<Record<string, NativeRouteRecord>>,
  running: RunningRoutes | undefined,
  definitions: readonly RouteData[] = [],
) {
  const rows: {
    record: NativeRouteRecord;
    shipId: string;
    running: boolean;
    status?: RouteStatus;
  }[] = [];
  // 同一条航线可能同时被两艘船执行：执行行按「航线 + 船」去重，两艘船各占一张卡；
  // 而定义行/本地行按航线去重，避免给执行中的航线再补一张「未分配」的重复卡。
  const executing = new Set<string>();
  const executingRows = new Set<string>();
  // 一条分配只认领一次：认领过的船不会再从别的来源补出第二张卡。
  const assignments = shipRouteAssignments();
  const takeAssignedShips = (routeId: string, naturalId: string | undefined) => {
    const keys = [routeId, naturalId ?? ''].map(x => x.trim().toUpperCase()).filter(x => x !== '');
    if (keys.length === 0) {
      return [];
    }
    const ships: string[] = [];
    for (let index = assignments.length - 1; index >= 0; index--) {
      if (keys.includes(assignments[index]!.key)) {
        ships.unshift(assignments.splice(index, 1)[0]!.shipId);
      }
    }
    return ships;
  };
  const pushExecuting = (record: NativeRouteRecord, shipId: string, status?: RouteStatus) => {
    const identity = routeIdentity(record.routeId, record.naturalId);
    const key = `${identity}|${shipId}`;
    if (executingRows.has(key)) {
      return;
    }
    executingRows.add(key);
    executing.add(identity);
    rows.push({ record, shipId, running: true, status });
  };
  for (const entry of running?.entries ?? []) {
    const local = findRouteRecord(records, entry.route.id, entry.route.naturalId);
    // RTE 行里的船名可能配不上（或已经换船）：推送的分配才是权威答案。
    const assignedShips = takeAssignedShips(entry.route.id, entry.route.naturalId);
    const fallbackShipId = entry.shipId ?? local?.shipId ?? '';
    // Null is an explicit unassignment. RTE only fills in when the assignedRoute field is absent.
    const useFallback = shipsStore.getById(fallbackShipId)?.assignedRoute === undefined;
    const shipIds = assignedShips.length > 0 ? assignedShips : useFallback ? [fallbackShipId] : [];
    for (const shipId of shipIds) {
      pushExecuting(
        mergeRouteRecord(entry.route, shipId === '' ? undefined : shipId, local),
        shipId,
        entry.status,
      );
    }
  }
  const shown = new Set<string>();
  const addUnassigned = (record: NativeRouteRecord, shipId: string) => {
    const identity = routeIdentity(record.routeId, record.naturalId);
    if (executing.has(identity) || shown.has(identity)) {
      return;
    }
    shown.add(identity);
    rows.push({ record, shipId, running: false });
  };
  // 游戏里的全部航线定义：覆盖「还没分配船只 / 已经跑完」的航线（RTE 里看不到它们）。
  const ordered = definitions
    .map(definition => ({
      definition,
      local: findRouteRecord(records, definition.id, definition.naturalId),
    }))
    .sort((a, b) => (b.local?.createdAt ?? 0) - (a.local?.createdAt ?? 0));
  for (const { definition, local } of ordered) {
    const assignedShips = takeAssignedShips(definition.id, definition.naturalId);
    if (assignedShips.length === 0) {
      addUnassigned(mergeRouteRecord(definition, undefined, local), local?.shipId ?? '');
      continue;
    }
    for (const shipId of assignedShips) {
      pushExecuting(mergeRouteRecord(definition, shipId, local), shipId);
    }
  }
  const sorted = Object.values(records).sort((a, b) => b.createdAt - a.createdAt);
  for (const record of sorted) {
    // 还没拿到航线定义时也要按分配把执行中的卡片列出来。
    const assignedShips = takeAssignedShips(record.routeId, record.naturalId);
    if (assignedShips.length === 0) {
      // 刷新失败（没拿到定义）时仍然把本地记录显示出来，游戏里已删除的由校准负责清理。
      addUnassigned(record, record.shipId);
      continue;
    }
    for (const shipId of assignedShips) {
      pushExecuting(withAssignedShip(record, shipId), shipId);
    }
  }
  // 执行中的卡片排在最前：分配可能落在任意一条定义/记录上。
  return rows.sort((a, b) => Number(b.running) - Number(a.running));
}

// 航线改派给别的船后，按旧船算出来的各段预计时长不再成立。
function withAssignedShip(record: NativeRouteRecord, shipId: string) {
  if (record.shipId === shipId) {
    return record;
  }
  const ship = shipsStore.getById(shipId);
  return {
    ...record,
    shipId,
    shipLabel: ship === undefined ? '' : ship.name || ship.registration,
    waypoints:
      record.shipId === ''
        ? record.waypoints
        : record.waypoints.map(x => ({ ...x, flightHours: undefined })),
  };
}

// 删除成功后要清掉的本地记录：**只清被删的那条航线**。同一艘船 + 同一产业链可以有
// 多条航线（旧记录也是真实存在过的航线），共用船/产业链不代表别的航线也被删或作废。
export function recordsToRemoveAfterDelete(
  records: Readonly<Record<string, NativeRouteRecord>>,
  routeId: string,
  naturalId: string,
) {
  return Object.values(records)
    .filter(x => x.routeId === routeId || same(x.naturalId, naturalId))
    .map(x => x.routeId);
}

// 删掉一条航线后，缓存的航线定义里也要把它摘掉——否则「运行中」还会显示这张卡，
// 而游戏 UI 手动创建的航线没有本地记录，记录变化 watcher 也不会再触发刷新。
export function withoutRouteDefinition(
  definitions: readonly RouteData[],
  routeId: string,
  naturalId: string,
) {
  return definitions.filter(x => x.id !== routeId && !same(x.naturalId, naturalId));
}

// 航线身份：RT 号才是玩家认得的标识；本地 UI 路径记录只有 RT 号时 routeId 就是它。
function routeIdentity(routeId: string, naturalId: string) {
  return naturalId.trim().toUpperCase() || routeId;
}

function findRouteRecord(
  records: Readonly<Record<string, NativeRouteRecord>>,
  routeId: string,
  naturalId: string | undefined,
) {
  const key = typeof naturalId === 'string' ? naturalId.trim().toUpperCase() : '';
  return Object.values(records).find(
    x => x.routeId === routeId || x.naturalId.trim().toUpperCase() === key,
  );
}

export type RouteStopState = 'pending' | 'transit' | 'arrived' | 'done';

// 已确定的航段位置（按 航线号|船 缓存）：到港后航班从 flightsStore 消失，而 A→B→A
// 这类首末同址的航线会同时命中第 0 站与归航站——靠它把「归航已跑完」与「还没出发」分开。
const resolvedStopIndexes = new Map<string, number>();

function stopStateKey(record: NativeRouteRecord, ship: PrunApi.Ship | undefined) {
  const route = record.naturalId.trim().toUpperCase() || record.routeId;
  return `${route}|${ship?.id ?? record.shipId}`;
}

function waypointMatchesAddress(waypoint: NativeRouteWaypointRecord, address: PrunApi.Address) {
  const naturalId = getEntityNaturalIdFromAddress(address);
  if (
    naturalId !== undefined &&
    typeof waypoint.location === 'string' &&
    waypoint.location.trim().toUpperCase() === naturalId.trim().toUpperCase()
  ) {
    return true;
  }
  const encoded = encodeAddress(address);
  return (
    encoded !== undefined &&
    typeof waypoint.encoded === 'string' &&
    waypoint.encoded.trim().toUpperCase() === encoded.trim().toUpperCase()
  );
}

// 用飞船的当前航班（或在港位置）匹配航点，得到逐站状态；与「运行中」表格同一套标记。
// 游戏 UI 手动创建的航线只有编码地址，换不出 naturalId 时用编码地址直接比对航班。
// 环线的首站与归航站是同一地点：先用「上一站 → 目的地」的连续航段定位，
// 否则归航/回港时永远命中第 0 站，进度会重置成 1/N。
export function routeStopStates(
  record: NativeRouteRecord,
  ship: PrunApi.Ship | undefined,
): RouteStopState[] {
  const flight =
    ship === undefined
      ? undefined
      : flightsStore.all.value?.find(x => x.shipId === ship.id && !x.aborted);
  const address = ship?.address;
  const key = stopStateKey(record, ship);
  let index = -1;
  if (flight !== undefined) {
    index = record.waypoints.findIndex(
      (waypoint, i) =>
        (i > 0 || record.repeats === true) &&
        waypointMatchesAddress(waypoint, flight.destination) &&
        waypointMatchesAddress(record.waypoints.at(i - 1)!, flight.origin),
    );
    if (index < 0) {
      index = record.waypoints.findIndex(x => waypointMatchesAddress(x, flight.destination));
    }
    if (index >= 0) {
      resolvedStopIndexes.set(key, index);
    }
  } else if (address != null) {
    // 在港（航班已结束）：取「上一次确定位置之后」的第一个匹配点，归航完成后不会退回第 0 站。
    const remembered = resolvedStopIndexes.get(key);
    index = record.waypoints.findIndex(
      (x, i) => (remembered === undefined || i >= remembered) && waypointMatchesAddress(x, address),
    );
    if (index < 0) {
      index = record.waypoints.findIndex(x => waypointMatchesAddress(x, address));
    }
  }
  return record.waypoints.map((_, i): RouteStopState => {
    if (index < 0) {
      return 'pending';
    }
    if (i < index) {
      return 'done';
    }
    if (i > index) {
      return 'pending';
    }
    return flight === undefined ? 'arrived' : 'transit';
  });
}

// 「当前/总站数」进度文本：由逐站状态推出，与表格标记同一口径。
// 没有船就不知道它在哪一站：不要用「1/N」假装还没出发。
export function routeProgressText(record: NativeRouteRecord, ship: PrunApi.Ship | undefined) {
  if (ship === undefined) {
    return '—';
  }
  const states = routeStopStates(record, ship);
  const index = states.findIndex(x => x === 'arrived' || x === 'transit');
  const reached = states.filter(x => x === 'done').length;
  const current = index < 0 ? Math.min(reached + 1, record.waypoints.length) : index + 1;
  return `${current}/${record.waypoints.length}`;
}

// 紧凑循环航线归航箭头（↺）的阶段态：仅正在返航或停靠出发站时着色，
// 去程/途中停靠时站点 0 虽为 done（已离港），返航段尚未开始，保持 pending。
export function routeReturnArrowState(states: readonly RouteStopState[]): RouteStopState {
  const origin = states[0];
  return origin === 'transit' || origin === 'arrived' ? origin : 'pending';
}

function sameWaypoint(a: NativeRouteWaypointRecord, b: NativeRouteWaypointRecord) {
  if (typeof b.encoded === 'string') {
    return typeof a.encoded === 'string'
      ? a.encoded.trim().toUpperCase() === b.encoded.trim().toUpperCase()
      : sameLocation(a.location, b.location);
  }
  // 服务器的目的地换不出可读地址时只能按航点序号对齐（local 与 server 按 index 配对）。
  if (b.location === '未知航点') {
    return true;
  }
  return sameLocation(a.location, b.location);
}

function sameLocation(a: string, b: string) {
  return (
    typeof a === 'string' &&
    typeof b === 'string' &&
    a.trim().toUpperCase() === b.trim().toUpperCase()
  );
}

// 截至 departureIndex 的装载/卸载步骤摘要（ticker + 数量/容量标记）。
// 起飞质量直接影响转移段速度与起降燃料，上游货量变了就要作废下游时长。
function cargoSignature(waypoints: readonly NativeRouteWaypointRecord[], departureIndex: number) {
  const parts: string[] = [];
  for (let index = 0; index <= departureIndex; index++) {
    for (const step of waypoints[index]?.steps ?? []) {
      if (step.kind === 'refuel') {
        continue;
      }
      if (step.kind === 'unload-all') {
        parts.push(`${index}:unload-all`);
        continue;
      }
      const amount = step.capacity ? 'cap' : step.amount;
      parts.push(`${index}:${step.kind}:${step.ticker}:${amount}:${step.minimum ?? ''}`);
    }
  }
  return parts.join('|');
}

function toWaypoint(waypoint: RouteWaypointData): NativeRouteWaypointRecord {
  const target = resolveDestination(waypoint.destination);
  return {
    location: target.location,
    encoded: target.encoded,
    fuelPercent: percentOf(waypoint.fuelUsageFactor) ?? DEFAULT_WAYPOINT_FUEL_PERCENT,
    reactorPercent: percentOf(waypoint.reactorUsageFactor),
    // 走网关还是自然跃迁决定实际航线：时长按它算出来的，改了就作废。
    useGateways: waypoint.preferences?.useGateways,
    landing: waypoint.landing,
    steps: (waypoint.steps ?? [])
      .map(toStep)
      .filter((step): step is NativeRouteStep => step !== undefined),
  };
}

function percentOf(factor: number | undefined) {
  if (typeof factor !== 'number' || !Number.isFinite(factor)) {
    return undefined;
  }
  return Math.min(100, Math.max(1, Math.round(factor * 100)));
}

function toStep(step: RouteStepData): NativeRouteStep | undefined {
  if (step.type === 'UNLOAD_ALL') {
    return { kind: 'unload-all' };
  }
  if (step.type === 'REFUEL') {
    // 补满（CAPACITY）是默认；玩家改成固定数量后出发油量与上游消耗有关，必须记下来。
    // 上限缺失时按「非补满」处理：宁可多作废时长，也不要把不保证满罐当成边界。
    const limited = step.maximum?.type !== 'CAPACITY';
    return {
      kind: 'refuel',
      tank: step.fuel === 'FTL' ? 'FTL' : 'STL',
      limited: limited ? true : undefined,
    };
  }
  if (step.type !== 'LOAD' && step.type !== 'UNLOAD') {
    return undefined;
  }
  const ticker = step.material?.ticker;
  if (ticker === undefined) {
    return undefined;
  }
  // CAPACITY（装载=装满 / 卸船=全部）没有绝对数量，标记出来避免按 0 吨计算。
  const capacity = step.maximum?.type === 'CAPACITY' || step.minimum?.type === 'CAPACITY';
  const amount = capacity ? 0 : (step.maximum?.units ?? step.minimum?.units ?? 0);
  const optionalCargo = !capacity && step.minimum?.units === 0;
  return {
    kind: step.type === 'LOAD' ? 'load' : 'unload',
    ticker,
    amount,
    capacity: capacity || undefined,
    ...(optionalCargo ? { minimum: 0 } : {}),
  };
}
