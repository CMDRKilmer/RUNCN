import { onApiMessageForce } from '@src/infrastructure/prun-api/data/api-messages';
import { companyContextId } from '@src/infrastructure/prun-api/data/user-data';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { stationsStore } from '@src/infrastructure/prun-api/data/stations';
import {
  encodeAddress,
  resolveEntity,
} from '@src/infrastructure/prun-api/data/flight-test-collector';
import { sendServerMessage } from '@src/infrastructure/prun-api/socket-io-middleware';
import { editableNativeSteps, type NativeWaypoint } from './native-route-plan';

// 原生 RT 的 socket 写入（协议来自游戏实采：SHIP_ROUTES_* 一组 action 消息）。
// 每次变更下发一份完整的 SHIP_ROUTES_ROUTE，据此按依赖分层并发写入并核对终态。

export interface RouteStepData {
  id: string;
  type: string;
  material?: { id: string; ticker: string };
  // 补油步骤的油箱；游戏 UI 手动创建的航线可能没有绝对数量（type = CAPACITY）。
  fuel?: 'STL' | 'FTL';
  source?: string;
  minimum?: { type?: string; units?: number };
  maximum?: { type?: string; units?: number };
  retain?: number;
}

export interface RouteWaypointData {
  id: string;
  // 航点目的地。写入请求用 "{系统}|PLA|STA,{天体}" 编码字符串，但真实响应里
  // 是结构化对象（地址/实体），所以这里不能按 string 断言。
  destination?: unknown;
  landing: boolean;
  fuelUsageFactor: number;
  reactorUsageFactor: number;
  // 航线偏好：`useGateways` 决定走网关还是自然跃迁，直接改变距离、时长与消耗。
  preferences?: { ftlPreference?: string; useGateways?: boolean };
  steps: RouteStepData[];
}

export interface RouteData {
  id: string;
  naturalId: string;
  name?: string | null;
  // 循环开关，服务端响应已带该字段（实采 2026-11-19）。
  repeats?: boolean;
  waypoints: RouteWaypointData[];
}

const ROUTE_TIMEOUT_MS = 15000;
const ROUTE_BATCH_SIZE = 20;
const ROUTE_BATCH_QUIET_MS = 1500;

export class RouteCreateUnconfirmedError extends Error {}

// 变更类请求回 SHIP_ROUTES_ROUTE（单条完整航线），删除/拉取回 SHIP_ROUTES_ROUTES（列表）。
// 游戏里其它窗口也可能同时发航线请求，每个请求或批次按 actionId（如有）、类型与航线 id 过滤。
type RouteResponse =
  | { kind: 'route'; route: RouteData; actionId?: string }
  | { kind: 'routes'; routes: RouteData[]; actionId?: string }
  | { kind: 'ship'; ship: { id?: string; assignedRoute?: string | null }; actionId?: string }
  | { kind: 'execution'; shipId?: string; routeId?: string; actionId?: string };
type ResponseMatcher = (response: RouteResponse, sentActionId: string) => boolean;
type HandleResult = 'ignore' | 'keep' | 'done';

interface PendingRequest {
  handle: (response: RouteResponse) => HandleResult;
}

const pending = new Set<PendingRequest>();

onApiMessageForce({
  SHIP_ROUTES_ROUTE(data: RouteData, actionId?: string) {
    dispatchRouteResponse({ kind: 'route', route: data, actionId });
  },
  SHIP_ROUTES_ROUTES(data: { routes?: RouteData[] }, actionId?: string) {
    dispatchRouteResponse({ kind: 'routes', routes: data.routes ?? [], actionId });
  },
  SHIP_DATA(data: { id?: string; assignedRoute?: string | null }, actionId?: string) {
    dispatchRouteResponse({ kind: 'ship', ship: data, actionId });
  },
  SHIP_ROUTES_EXECUTION(data: { shipId?: string; route?: { id?: string } }, actionId?: string) {
    dispatchRouteResponse({
      kind: 'execution',
      shipId: data.shipId,
      routeId: data.route?.id,
      actionId,
    });
  },
});

function dispatchRouteResponse(response: RouteResponse) {
  for (const request of pending) {
    const result = request.handle(response);
    if (result === 'ignore') {
      continue;
    }
    if (result === 'done') {
      pending.delete(request);
    }
    return;
  }
}

// 全局互斥队列：同时间只执行一个单请求或同一航线的批次，避免校准与写入互相干扰。
let queue: Promise<unknown> = Promise.resolve();

function serialize<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task, task);
  queue = run.catch(() => undefined);
  return run;
}

function abortError(signal: AbortSignal) {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  return new DOMException('Aborted', 'AbortError');
}

function withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(abortError(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      err => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

// 发一条航线请求，等第一条匹配的响应（不解释内容）。
function sendRouteRequest(
  messageType: string,
  payload: Record<string, unknown>,
  match: ResponseMatcher = () => true,
  signal?: AbortSignal,
) {
  return new Promise<RouteResponse>((resolve, reject) => {
    const actionId = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      pending.delete(request);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(abortError(signal!));
    };
    const request: PendingRequest = {
      handle(response) {
        if (response.actionId !== undefined && response.actionId !== actionId) {
          return 'ignore';
        }
        if (!match(response, actionId)) {
          return 'ignore';
        }
        cleanup();
        resolve(response);
        return 'done';
      },
    };
    timer = setTimeout(() => {
      cleanup();
      reject(
        messageType === 'SHIP_ROUTES_CREATE_ROUTE'
          ? new RouteCreateUnconfirmedError('未能确认服务器是否已创建航线。')
          : new Error(`${messageType} 无响应`),
      );
    }, ROUTE_TIMEOUT_MS);
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.add(request);
    const sent = sendServerMessage({
      messageType,
      payload: { ...payload, actionId },
      contextId: companyContextId.value,
    });
    if (!sent) {
      cleanup();
      reject(new Error('游戏 socket 未就绪，请刷新页面后重试'));
    }
  });
}

interface RouteBatchMessage {
  messageType: string;
  payload: Record<string, unknown>;
}

interface RouteBatchResult {
  route?: RouteData;
  converged: boolean;
}

// 在同一条航线上并发发送一批独立请求，等待完整 SHIP_ROUTES_ROUTE 收敛到目标状态。
// 仅在 canQuietSettle 允许时启用静默超时，避免对非幂等追加请求提前重发导致重复写入。
function sendRouteBatch(
  routeId: string,
  messages: readonly RouteBatchMessage[],
  isConverged: (route: RouteData) => boolean,
  signal?: AbortSignal,
  canQuietSettle?: (route: RouteData) => boolean,
): Promise<RouteBatchResult> {
  if (messages.length === 0) {
    return Promise.resolve({ converged: true });
  }
  return withAbort(
    serialize(() => {
      signal?.throwIfAborted();
      return new Promise<RouteBatchResult>((resolve, reject) => {
        let latest: RouteData | undefined;
        let maxTimer: ReturnType<typeof setTimeout> | undefined;
        let quietTimer: ReturnType<typeof setTimeout> | undefined;
        const sentActionIds = new Set<string>();
        const cleanup = () => {
          if (maxTimer !== undefined) {
            clearTimeout(maxTimer);
            maxTimer = undefined;
          }
          if (quietTimer !== undefined) {
            clearTimeout(quietTimer);
            quietTimer = undefined;
          }
          pending.delete(request);
          signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = () => {
          cleanup();
          reject(abortError(signal!));
        };
        const bumpQuiet = () => {
          if (quietTimer !== undefined) {
            clearTimeout(quietTimer);
          }
          quietTimer = setTimeout(() => {
            cleanup();
            resolve({ route: latest, converged: false });
          }, ROUTE_BATCH_QUIET_MS);
        };
        const request: PendingRequest = {
          handle(response) {
            if (response.kind !== 'route' || response.route.id !== routeId) {
              return 'ignore';
            }
            if (response.actionId !== undefined && !sentActionIds.has(response.actionId)) {
              return 'ignore';
            }
            latest = response.route;
            if (isConverged(latest)) {
              cleanup();
              resolve({ route: latest, converged: true });
              return 'done';
            }
            if (canQuietSettle === undefined || canQuietSettle(latest)) {
              bumpQuiet();
            }
            return 'keep';
          },
        };
        maxTimer = setTimeout(() => {
          cleanup();
          if (latest !== undefined) {
            resolve({ route: latest, converged: false });
            return;
          }
          reject(new Error(`${messages[0]!.messageType} 无响应`));
        }, ROUTE_TIMEOUT_MS);
        signal?.addEventListener('abort', onAbort, { once: true });
        pending.add(request);
        for (const message of messages) {
          if (!pending.has(request)) {
            return;
          }
          const actionId = crypto.randomUUID();
          sentActionIds.add(actionId);
          const sent = sendServerMessage({
            messageType: message.messageType,
            payload: { ...message.payload, actionId },
            contextId: companyContextId.value,
          });
          if (!sent) {
            cleanup();
            reject(new Error('游戏 socket 未就绪，请刷新页面后重试'));
            return;
          }
        }
      });
    }),
    signal,
  );
}

function sendRouteAction(
  messageType: string,
  payload: Record<string, unknown>,
  routeId?: string,
  matches?: ResponseMatcher,
  signal?: AbortSignal,
) {
  return withAbort(
    serialize(async () => {
      signal?.throwIfAborted();
      const response = await sendRouteRequest(
        messageType,
        payload,
        (response, sentActionId) => {
          // 变更类 action 只回单条 SHIP_ROUTES_ROUTE：游戏里其它窗口的列表响应（哪怕带着
          // 本条航线）是变更前的状态，当成自己的响应会让后续步骤改错航点。
          if (response.kind !== 'route') {
            return false;
          }
          if (matches !== undefined && !matches(response, sentActionId)) {
            return false;
          }
          // 请求指定了航线就必须是这条航线——否则后续航点/改名会写到别的航线上。
          return routeId === undefined || response.route.id === routeId;
        },
        messageType === 'SHIP_ROUTES_CREATE_ROUTE' ? undefined : signal,
      );
      const route = response.kind === 'route' ? response.route : undefined;
      if (route === undefined) {
        throw new Error(`${messageType} 未返回航线数据`);
      }
      return route;
    }),
    signal,
  );
}

function isFreshEmptyRoute(route: RouteData) {
  return (
    route.waypoints.length === 0 &&
    (route.name === undefined || route.name === null || route.name === '') &&
    route.repeats !== true
  );
}

// 建航线响应优先用 ACTION_COMPLETED 外层 actionId 精确归属；响应未带 actionId 时
// 复用调用方传入的已知航线 id 快照并核对新航线为空，未提供快照则先拉取列表。
// 发包后若调用方取消，仍把底层确认的新航线 id 交给 onCreated，避免遗留无法清理的半成品。
export async function socketCreateRoute(
  existingIds?: ReadonlySet<string>,
  signal?: AbortSignal,
  onCreated?: (routeId: string, naturalId: string) => void,
) {
  const existing =
    existingIds ?? new Set((await withAbort(socketGetRoutes(), signal)).map(x => x.id));
  signal?.throwIfAborted();
  const createPromise = serialize(async () => {
    signal?.throwIfAborted();
    const response = await sendRouteRequest(
      'SHIP_ROUTES_CREATE_ROUTE',
      {},
      (response, sentActionId) => {
        if (response.kind !== 'route') {
          return false;
        }
        if (response.actionId !== undefined) {
          return response.actionId === sentActionId;
        }
        return (
          !existing.has(response.route.id) &&
          (existingIds === undefined || isFreshEmptyRoute(response.route))
        );
      },
    );
    const route = response.kind === 'route' ? response.route : undefined;
    if (route === undefined) {
      throw new Error('SHIP_ROUTES_CREATE_ROUTE 未返回航线数据');
    }
    onCreated?.(route.id, route.naturalId);
    return route;
  });
  return await withAbort(createPromise, signal);
}

// 写航线期间禁止其它模块插入航线类请求（串行队列已经兜住，这里是额外的显示层守卫）。
let activeSessions = 0;

export function hasPendingRouteRequest() {
  return activeSessions > 0 || pending.size > 0;
}

// 拉取游戏里现有的航线：用来丢弃本地记录里已被删掉的航线（包括在游戏 UI 里删的）。
export async function socketGetRoutes() {
  return await serialize(async () => {
    // 只接受列表响应：单条 SHIP_ROUTES_ROUTE 可能来自游戏里其它窗口。
    const response = await sendRouteRequest('SHIP_ROUTES_GET_ROUTES', {}, x => x.kind === 'routes');
    return response.kind === 'routes' ? response.routes : [];
  });
}

// 删除航线：响应是航线列表（SHIP_ROUTES_ROUTES），列表里已无该 routeId 才算删掉。
export async function socketDeleteRoute(routeId: string) {
  await serialize(async () => {
    const response = await sendRouteRequest(
      'SHIP_ROUTES_DELETE_ROUTE',
      { routeId },
      x => x.kind === 'routes',
    );
    if (response.kind === 'routes' && response.routes.some(x => x.id === routeId)) {
      throw new Error('服务端仍返回该航线，删除未生效');
    }
  });
}

// 分配飞船到航线：服务端返回 SHIP_DATA（assignedRoute 已更新）或 SHIP_ROUTES_EXECUTION 确认生效。
export async function socketAssignRoute(shipId: string, routeId: string, beforeSend?: () => void) {
  await serialize(async () => {
    beforeSend?.();
    await sendRouteRequest(
      'SHIP_ROUTES_ASSIGN_ROUTE',
      { shipId, routeId },
      x =>
        (x.kind === 'ship' && x.ship.id === shipId && x.ship.assignedRoute === routeId) ||
        (x.kind === 'execution' && x.shipId === shipId && x.routeId === routeId),
    );
  });
}

export async function socketAddWaypoint(routeId: string, destination: string) {
  return await sendRouteAction('SHIP_ROUTES_ADD_WAYPOINT', { routeId, destination }, routeId);
}

const waypointPreferences = { ftlPreference: 'LEAST_JUMPS', useGateways: true };

function editWaypointPayload(
  routeId: string,
  waypointId: string,
  destination: string,
  fuelUsageFactor: number,
  reactorUsageFactor: number,
) {
  return {
    routeId,
    waypointId,
    destination,
    landing: true,
    fuelUsageFactor,
    reactorUsageFactor,
    // 与游戏自己写入航点时的默认偏好一致（实采值）。
    preferences: waypointPreferences,
  };
}

export async function socketEditWaypoint(
  routeId: string,
  waypointId: string,
  destination: string,
  fuelUsageFactor: number,
  reactorUsageFactor: number,
) {
  return await sendRouteAction(
    'SHIP_ROUTES_EDIT_WAYPOINT',
    editWaypointPayload(routeId, waypointId, destination, fuelUsageFactor, reactorUsageFactor),
    routeId,
  );
}

export async function socketAddStep(
  routeId: string,
  waypointId: string,
  type: 'LOAD' | 'UNLOAD' | 'REFUEL' | 'UNLOAD_ALL',
) {
  return await sendRouteAction('SHIP_ROUTES_ADD_STEP', { routeId, waypointId, type }, routeId);
}

function editStepPayload(
  routeId: string,
  waypointId: string,
  stepId: string,
  materialId: string,
  units: number,
  minimum = units,
) {
  return {
    routeId,
    waypointId,
    stepId,
    material: materialId,
    minimum: { type: 'ABSOLUTE', units: minimum },
    maximum: { type: 'ABSOLUTE', units },
    retain: 0,
  };
}

export async function socketEditStep(
  routeId: string,
  waypointId: string,
  stepId: string,
  type: 'LOAD' | 'UNLOAD',
  materialId: string,
  units: number,
  minimum = units,
) {
  return await sendRouteAction(
    `SHIP_ROUTES_EDIT_${type}_STEP`,
    editStepPayload(routeId, waypointId, stepId, materialId, units, minimum),
    routeId,
  );
}

export async function socketRenameRoute(routeId: string, name: string) {
  return await sendRouteAction('SHIP_ROUTES_RENAME_ROUTE', { routeId, name }, routeId);
}

// 循环开关：SHIP_ROUTES_SET_REPEAT 回单条 SHIP_ROUTES_ROUTE，repeats 已翻转。
export async function socketSetRouteRepeats(routeId: string, repeats: boolean) {
  const route = await sendRouteAction('SHIP_ROUTES_SET_REPEAT', { routeId, repeats }, routeId);
  if (route.repeats !== repeats) {
    throw new Error(`循环开关未生效（服务端 repeats=${String(route.repeats)}）。`);
  }
  return route;
}

function editRefuelStepPayload(
  routeId: string,
  waypointId: string,
  stepId: string,
  fuel: 'STL' | 'FTL',
) {
  return {
    routeId,
    waypointId,
    stepId,
    fuel,
    source: 'LOCAL_STORE',
    minimum: { type: 'CAPACITY', units: 0 },
    maximum: { type: 'CAPACITY', units: 0 },
  };
}

// 补油步骤：source 固定本地仓库，上下限都用 CAPACITY（= 补满），与游戏 UI 的最终状态一致。
export async function socketEditRefuelStep(
  routeId: string,
  waypointId: string,
  stepId: string,
  fuel: 'STL' | 'FTL',
) {
  return await sendRouteAction(
    'SHIP_ROUTES_EDIT_REFUEL_STEP',
    editRefuelStepPayload(routeId, waypointId, stepId, fuel),
    routeId,
  );
}

export async function checkNativeRoute(waypoints: readonly NativeWaypoint[], signal: AbortSignal) {
  const addresses = new Map<string, string | undefined>();
  const materialIds = new Map<string, string | undefined>();
  const unresolved: string[] = [];
  signal.throwIfAborted();
  for (const waypoint of waypoints) {
    const { location } = waypoint;
    if (addresses.has(location)) {
      continue;
    }
    const knownAddress =
      sitesStore.getByPlanetNaturalId(location)?.address ??
      stationsStore.getByNaturalId(location)?.address;
    const address = knownAddress === undefined ? undefined : encodeAddress(knownAddress);
    addresses.set(location, address);
    if (address === undefined) {
      unresolved.push(location);
    }
  }
  if (unresolved.length > 0) {
    const resolvedList = await Promise.all(
      unresolved.map(x => resolveEntity(x).catch(() => undefined)),
    );
    signal.throwIfAborted();
    for (const [index, location] of unresolved.entries()) {
      const resolved = resolvedList[index];
      addresses.set(location, resolved === undefined ? undefined : encodeAddress(resolved));
    }
  }
  const issues: string[] = [];
  for (const waypoint of waypoints) {
    const { location } = waypoint;
    if (addresses.get(location) === undefined) {
      issues.push(`无法确认航点 ${location} 的地址。`);
    }
    for (const step of editableNativeSteps(waypoint.steps)) {
      if (step.kind === 'refuel') {
        continue;
      }
      if (!materialIds.has(step.ticker)) {
        materialIds.set(step.ticker, materialsStore.getByTicker(step.ticker)?.id);
      }
      if (materialIds.get(step.ticker) === undefined) {
        issues.push(`${location} · 找不到物料 ${step.ticker}。`);
      }
    }
  }
  return { addresses, materialIds, issues: [...new Set(issues)] };
}

export type CheckedRoute = Awaited<ReturnType<typeof checkNativeRoute>>;

export interface RouteWritePlan {
  waypoints: readonly NativeWaypoint[];
  legs: readonly { fuelPercent: number; reactorPercent?: number }[];
  checkedRoute: CheckedRoute;
}

interface SocketWriteInput extends RouteWritePlan {
  name: string;
  repeats?: boolean;
  existingRouteIds?: ReadonlySet<string>;
}

export interface SocketWriteResult {
  routeId: string;
  naturalId: string;
  repeats?: boolean;
  // 未能写入的部分，由对话框提示。
  warnings: string[];
}

type RouteWriteProgress = (status: string, completedWaypoints: number) => void;

function waypointDestination(waypoint: RouteWaypointData) {
  const { destination } = waypoint;
  if (typeof destination === 'string') {
    return destination;
  }
  if (
    typeof destination === 'object' &&
    destination !== null &&
    'lines' in destination &&
    Array.isArray(destination.lines)
  ) {
    return encodeAddress(destination as PrunApi.Address);
  }
  return undefined;
}

function extractDestinationField(value: unknown, depth = 0): string | undefined {
  if (depth > 3 || value === null || typeof value !== 'object') {
    return undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string' && item.includes('|')) {
        return item;
      }
      const nested = extractDestinationField(item, depth + 1);
      if (nested !== undefined) {
        return nested;
      }
    }
    return undefined;
  }
  const record = value as Record<string, unknown>;
  for (const key of ['naturalId', 'bodyId', 'planetId', 'stationId', 'id']) {
    const field = record[key];
    if (typeof field === 'string' && field !== '') {
      return field;
    }
  }
  for (const nested of Object.values(record)) {
    const found = extractDestinationField(nested, depth + 1);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function matchesWaypointDestination(
  waypoint: RouteWaypointData | undefined,
  expectedEncoded: string,
  expectedLocation?: string,
) {
  if (waypoint === undefined) {
    return false;
  }
  const encoded = waypointDestination(waypoint);
  if (encoded !== undefined) {
    return encoded === expectedEncoded;
  }
  const field = extractDestinationField(waypoint.destination);
  if (field === undefined) {
    return false;
  }
  if (field === expectedEncoded) {
    return true;
  }
  const tail = expectedEncoded.split('|').at(-1) ?? '';
  const bodyId = tail.includes(',') ? (tail.split(',').at(-1) ?? tail) : tail;
  if (bodyId !== '' && field === bodyId) {
    return true;
  }
  return (
    expectedLocation !== undefined &&
    field.trim().toUpperCase() === expectedLocation.trim().toUpperCase()
  );
}

function matchesWaypointSettings(
  waypoint: RouteWaypointData,
  destination: string,
  leg: RouteWritePlan['legs'][number],
  location?: string,
) {
  return (
    matchesWaypointDestination(waypoint, destination, location) &&
    waypoint.landing === true &&
    waypoint.fuelUsageFactor === leg.fuelPercent / 100 &&
    waypoint.reactorUsageFactor === (leg.reactorPercent ?? 50) / 100 &&
    waypoint.preferences?.ftlPreference === waypointPreferences.ftlPreference &&
    waypoint.preferences.useGateways === waypointPreferences.useGateways
  );
}

function matchesRefuelStep(step: RouteStepData, tank: 'STL' | 'FTL') {
  return (
    step.type === 'REFUEL' &&
    step.fuel === tank &&
    step.source === 'LOCAL_STORE' &&
    step.minimum?.type === 'CAPACITY' &&
    step.maximum?.type === 'CAPACITY'
  );
}

function matchesMaterialStep(
  step: RouteStepData,
  type: 'LOAD' | 'UNLOAD',
  materialId: string,
  units: number,
  minimum: number,
) {
  return (
    step.type === type &&
    step.material?.id === materialId &&
    step.minimum?.type === 'ABSOLUTE' &&
    step.minimum.units === minimum &&
    step.maximum?.type === 'ABSOLUTE' &&
    step.maximum.units === units &&
    step.retain === 0
  );
}

function matchesCargoChange(route: RouteData, change: NativeRouteCargoChange) {
  const step = route.waypoints
    .find(x => x.id === change.waypointId)
    ?.steps.find(x => x.id === change.stepId);
  return (
    step !== undefined &&
    matchesMaterialStep(step, change.type, change.materialId, change.amount, change.minimum)
  );
}

export interface NativeRouteCargoChange {
  waypointId: string;
  stepId: string;
  location: string;
  type: 'LOAD' | 'UNLOAD';
  ticker: string;
  materialId: string;
  before: number;
  amount: number;
  minimum: number;
}

export function planNativeRouteCargoUpdate(
  route: RouteData,
  plan: RouteWritePlan,
): NativeRouteCargoChange[] | undefined {
  if (plan.checkedRoute.issues.length !== 0 || route.waypoints.length !== plan.waypoints.length) {
    return undefined;
  }
  const changes: NativeRouteCargoChange[] = [];
  for (const [index, waypoint] of plan.waypoints.entries()) {
    const current = route.waypoints[index]!;
    const address = plan.checkedRoute.addresses.get(waypoint.location);
    const leg = plan.legs[index];
    if (
      address === undefined ||
      leg === undefined ||
      !matchesWaypointSettings(current, address, leg, waypoint.location) ||
      current.steps.length !== waypoint.steps.length
    ) {
      return undefined;
    }
    for (const [stepIndex, step] of waypoint.steps.entries()) {
      const actual = current.steps[stepIndex]!;
      if (step.kind === 'refuel' || step.kind === 'unload-all') {
        const matches =
          step.kind === 'refuel'
            ? matchesRefuelStep(actual, step.tank)
            : actual.type === 'UNLOAD_ALL';
        if (!matches) {
          return undefined;
        }
        continue;
      }
      const type = step.kind === 'load' ? 'LOAD' : 'UNLOAD';
      const materialId = plan.checkedRoute.materialIds.get(step.ticker);
      const before = actual.maximum?.units;
      if (
        actual.type !== type ||
        materialId === undefined ||
        actual.material?.id !== materialId ||
        actual.retain !== 0 ||
        actual.minimum?.type !== 'ABSOLUTE' ||
        actual.maximum?.type !== 'ABSOLUTE' ||
        before === undefined ||
        actual.minimum.units !== (step.minimum ?? before)
      ) {
        return undefined;
      }
      if (before !== step.amount) {
        changes.push({
          waypointId: current.id,
          stepId: actual.id,
          location: waypoint.location,
          type,
          ticker: step.ticker,
          materialId,
          before,
          amount: step.amount,
          minimum: step.minimum ?? step.amount,
        });
      }
    }
  }
  return changes;
}

export async function updateNativeRouteCargo(
  routeId: string,
  plan: RouteWritePlan,
  changes: readonly NativeRouteCargoChange[],
  isUnassigned: (route: RouteData) => boolean,
  onWrite: () => void,
) {
  if (hasPendingRouteRequest()) {
    throw new Error('原生 RT 正在处理，请稍后重试。');
  }
  activeSessions++;
  try {
    let route = (await socketGetRoutes()).find(x => x.id === routeId);
    if (
      route === undefined ||
      JSON.stringify(planNativeRouteCargoUpdate(route, plan)) !== JSON.stringify(changes)
    ) {
      throw new Error('原生 RT 已变化，请重新预览。');
    }
    if (!isUnassigned(route)) {
      throw new Error('无法确认原生 RT 未分配，请核对后重新预览。');
    }
    if (changes.length > 0) {
      onWrite();
    }
    for (let start = 0; start < changes.length; start += ROUTE_BATCH_SIZE) {
      if (start > 0 && !isUnassigned(route)) {
        throw new Error('无法确认原生 RT 未分配，请核对后重新预览。');
      }
      const end = Math.min(start + ROUTE_BATCH_SIZE, changes.length);
      const chunk = changes.slice(start, end);
      const batchResult = await sendRouteBatch(
        routeId,
        chunk.map(x => ({
          messageType: `SHIP_ROUTES_EDIT_${x.type}_STEP`,
          payload: editStepPayload(
            routeId,
            x.waypointId,
            x.stepId,
            x.materialId,
            x.amount,
            x.minimum,
          ),
        })),
        r => chunk.every(x => matchesCargoChange(r, x)),
      );
      if (batchResult.route === undefined) {
        throw new Error('服务端未返回配货更新后的航线数据，请重新预览。');
      }
      route = batchResult.route;
      if (!batchResult.converged) {
        for (const change of chunk) {
          if (matchesCargoChange(route, change)) {
            continue;
          }
          if (!isUnassigned(route)) {
            throw new Error('无法确认原生 RT 未分配，请核对后重新预览。');
          }
          route = await sendRouteAction(
            `SHIP_ROUTES_EDIT_${change.type}_STEP`,
            editStepPayload(
              routeId,
              change.waypointId,
              change.stepId,
              change.materialId,
              change.amount,
              change.minimum,
            ),
            routeId,
            response => response.kind === 'route' && matchesCargoChange(response.route, change),
          );
        }
      }
      if (
        JSON.stringify(planNativeRouteCargoUpdate(route, plan)) !==
        JSON.stringify(changes.slice(end))
      ) {
        throw new Error('服务端回包与配货计划不一致，请重新预览剩余差异。');
      }
    }
    return route;
  } finally {
    activeSessions--;
  }
}

// 按依赖分层并发写入：建航线 → 批量航点/改名/循环 → 批量航点档位与添加步骤 → 批量步骤属性。
// 全部走 socket，不开窗口、不点 UI。onCreated 在航线创建后立即回调，
// 中止写入时调用方可根据它删除半成品，避免下次重试再建一条重复航线。
export async function writeNativeRouteBySocket(
  input: SocketWriteInput,
  signal: AbortSignal,
  onProgress: RouteWriteProgress,
  onCreated?: (routeId: string, naturalId: string) => void,
): Promise<SocketWriteResult> {
  signal.throwIfAborted();
  const { addresses, materialIds, issues } = input.checkedRoute;
  if (issues.length !== 0) {
    throw new Error(issues.join('\n'));
  }
  const destinations = input.waypoints.map(waypoint => {
    const destination = addresses.get(waypoint.location);
    if (destination === undefined) {
      throw new Error(`航点 ${waypoint.location} 尚未校验。`);
    }
    for (const step of editableNativeSteps(waypoint.steps)) {
      if (step.kind !== 'refuel' && materialIds.get(step.ticker) === undefined) {
        throw new Error(`${waypoint.location} · 物料 ${step.ticker} 尚未校验。`);
      }
    }
    return destination;
  });
  onProgress('创建航线', 0);
  activeSessions++;
  try {
    return await writeRoute(input, destinations, signal, onProgress, onCreated);
  } finally {
    activeSessions--;
  }
}

type Stage3Op =
  | {
      kind: 'edit-waypoint';
      wpIndex: number;
      waypointId: string;
      destination: string;
      leg: RouteWritePlan['legs'][number];
    }
  | {
      kind: 'add-step';
      wpIndex: number;
      waypointId: string;
      stepType: 'LOAD' | 'UNLOAD' | 'REFUEL' | 'UNLOAD_ALL';
    };

type Stage4Edit =
  | {
      kind: 'refuel';
      wpIndex: number;
      stepIndex: number;
      waypointId: string;
      stepId: string;
      tank: 'STL' | 'FTL';
    }
  | {
      kind: 'material';
      wpIndex: number;
      stepIndex: number;
      waypointId: string;
      stepId: string;
      type: 'LOAD' | 'UNLOAD';
      materialId: string;
      amount: number;
      minimum: number;
    };

function matchesStage4Edit(route: RouteData, edit: Stage4Edit) {
  const step = route.waypoints[edit.wpIndex]?.steps[edit.stepIndex];
  if (step === undefined || step.id !== edit.stepId) {
    return false;
  }
  return edit.kind === 'refuel'
    ? matchesRefuelStep(step, edit.tank)
    : matchesMaterialStep(step, edit.type, edit.materialId, edit.amount, edit.minimum);
}

async function writeRoute(
  input: SocketWriteInput,
  destinations: readonly string[],
  signal: AbortSignal,
  onProgress: RouteWriteProgress,
  onCreated?: (routeId: string, naturalId: string) => void,
): Promise<SocketWriteResult> {
  const warnings: string[] = [];
  const created = await socketCreateRoute(input.existingRouteIds, signal, onCreated);
  let route = created;

  const name = input.name.trim();
  const wantRepeats = input.repeats === true;
  const totalWaypoints = input.waypoints.length;

  // Stage 2: 批量写入全部航点，末批顺带改名与开启循环。
  let repeatSent = false;
  for (let start = 0; start < totalWaypoints; start += ROUTE_BATCH_SIZE) {
    signal.throwIfAborted();
    onProgress('写入航点', start);
    const end = Math.min(start + ROUTE_BATCH_SIZE, totalWaypoints);
    const messages: RouteBatchMessage[] = [];
    for (let index = start; index < end; index++) {
      messages.push({
        messageType: 'SHIP_ROUTES_ADD_WAYPOINT',
        payload: { routeId: route.id, destination: destinations[index]! },
      });
    }
    const isLast = end === totalWaypoints;
    const extraCount = (name !== '' ? 1 : 0) + (wantRepeats ? 1 : 0);
    const includeRename = isLast && name !== '' && messages.length + extraCount <= ROUTE_BATCH_SIZE;
    const includeRepeat = isLast && wantRepeats && messages.length + extraCount <= ROUTE_BATCH_SIZE;
    if (includeRename) {
      messages.push({
        messageType: 'SHIP_ROUTES_RENAME_ROUTE',
        payload: { routeId: route.id, name },
      });
    }
    if (includeRepeat) {
      messages.push({
        messageType: 'SHIP_ROUTES_SET_REPEAT',
        payload: { routeId: route.id, repeats: true },
      });
      repeatSent = true;
    }
    const batchDestinationsMatch = (r: RouteData) => {
      for (let index = start; index < end; index++) {
        if (
          !matchesWaypointDestination(
            r.waypoints[index],
            destinations[index]!,
            input.waypoints[index]!.location,
          )
        ) {
          return false;
        }
      }
      return true;
    };
    const batchResult = await sendRouteBatch(
      route.id,
      messages,
      r =>
        r.waypoints.length > end ||
        (r.waypoints.length === end &&
          (!batchDestinationsMatch(r) ||
            ((!includeRename || r.name === name) && (!includeRepeat || r.repeats === true)))),
      signal,
      // 仅在全部非幂等 ADD_WAYPOINT 均已落库后才允许静默收口（只对改名/循环做降级）。
      r => r.waypoints.length >= end,
    );
    route = batchResult.route ?? route;
    if (route.waypoints.length !== end) {
      throw new Error(`航点数量与计划不一致（期望 ${end}，实际 ${route.waypoints.length}）。`);
    }
    for (let index = 0; index < end; index++) {
      if (
        !matchesWaypointDestination(
          route.waypoints[index],
          destinations[index]!,
          input.waypoints[index]!.location,
        )
      ) {
        throw new Error(`航点 ${input.waypoints[index]!.location} 顺序或地址与计划不一致。`);
      }
    }
  }

  // Stage 3: 批量写入不符默认的航点设置与全部步骤占位。
  const stage3Ops: Stage3Op[] = [];
  for (const [wpIndex, waypoint] of input.waypoints.entries()) {
    const current = route.waypoints[wpIndex]!;
    const destination = destinations[wpIndex]!;
    const leg = input.legs[wpIndex];
    if (
      leg !== undefined &&
      !matchesWaypointSettings(current, destination, leg, waypoint.location)
    ) {
      stage3Ops.push({
        kind: 'edit-waypoint',
        wpIndex,
        waypointId: current.id,
        destination,
        leg,
      });
    }
    for (const step of waypoint.steps) {
      const stepType =
        step.kind === 'unload-all'
          ? 'UNLOAD_ALL'
          : step.kind === 'refuel'
            ? 'REFUEL'
            : step.kind === 'load'
              ? 'LOAD'
              : 'UNLOAD';
      stage3Ops.push({
        kind: 'add-step',
        wpIndex,
        waypointId: current.id,
        stepType,
      });
    }
  }

  const expectedTypesByWp = input.waypoints.map(() => [] as string[]);
  for (let start = 0; start < stage3Ops.length; start += ROUTE_BATCH_SIZE) {
    signal.throwIfAborted();
    const chunk = stage3Ops.slice(start, start + ROUTE_BATCH_SIZE);
    const editedWps: Extract<Stage3Op, { kind: 'edit-waypoint' }>[] = [];
    const touchedWps = new Set<number>();
    const messages: RouteBatchMessage[] = [];
    for (const op of chunk) {
      if (op.kind === 'edit-waypoint') {
        editedWps.push(op);
        messages.push({
          messageType: 'SHIP_ROUTES_EDIT_WAYPOINT',
          payload: editWaypointPayload(
            route.id,
            op.waypointId,
            op.destination,
            op.leg.fuelPercent / 100,
            (op.leg.reactorPercent ?? 50) / 100,
          ),
        });
      } else {
        expectedTypesByWp[op.wpIndex]!.push(op.stepType);
        touchedWps.add(op.wpIndex);
        messages.push({
          messageType: 'SHIP_ROUTES_ADD_STEP',
          payload: { routeId: route.id, waypointId: op.waypointId, type: op.stepType },
        });
      }
    }
    const progressWp = chunk[0]!.wpIndex;
    onProgress('写入航点设置与步骤', progressWp);
    const allStepsLanded = (r: RouteData) =>
      [...touchedWps].every(
        wpIndex => (r.waypoints[wpIndex]?.steps.length ?? 0) >= expectedTypesByWp[wpIndex]!.length,
      );
    const batchResult = await sendRouteBatch(
      route.id,
      messages,
      r =>
        allStepsLanded(r) &&
        editedWps.every(x => {
          const wp = r.waypoints[x.wpIndex];
          return (
            wp !== undefined &&
            matchesWaypointSettings(wp, x.destination, x.leg, input.waypoints[x.wpIndex]!.location)
          );
        }),
      signal,
      // 仅在全部非幂等 ADD_STEP 均已落库后才允许静默收口（只对幂等 EDIT_WAYPOINT 补写）。
      allStepsLanded,
    );
    route = batchResult.route ?? route;
    for (const op of editedWps) {
      const location = input.waypoints[op.wpIndex]!.location;
      if (
        !matchesWaypointSettings(route.waypoints[op.wpIndex]!, op.destination, op.leg, location)
      ) {
        signal.throwIfAborted();
        route = await sendRouteAction(
          'SHIP_ROUTES_EDIT_WAYPOINT',
          editWaypointPayload(
            route.id,
            op.waypointId,
            op.destination,
            op.leg.fuelPercent / 100,
            (op.leg.reactorPercent ?? 50) / 100,
          ),
          route.id,
          response => {
            if (response.kind !== 'route') {
              return false;
            }
            const wp = response.route.waypoints[op.wpIndex];
            return (
              wp !== undefined && matchesWaypointSettings(wp, op.destination, op.leg, location)
            );
          },
          signal,
        );
        if (
          !matchesWaypointSettings(route.waypoints[op.wpIndex]!, op.destination, op.leg, location)
        ) {
          throw new Error(`${location} 的航点设置未能生效。`);
        }
      }
    }
    for (const wpIndex of touchedWps) {
      const location = input.waypoints[wpIndex]!.location;
      const expected = expectedTypesByWp[wpIndex]!;
      const actualSteps = route.waypoints[wpIndex]?.steps ?? [];
      if (actualSteps.length !== expected.length) {
        throw new Error(
          `${location} 的步骤数量与计划不一致（期望 ${expected.length}，实际 ${actualSteps.length}）。`,
        );
      }
      for (let stepIndex = 0; stepIndex < expected.length; stepIndex++) {
        if (actualSteps[stepIndex]!.type !== expected[stepIndex]) {
          throw new Error(
            expected[stepIndex] === 'UNLOAD_ALL'
              ? `${location} 的「卸载全部」步骤没有写入。`
              : `${location} 的步骤顺序与计划不一致。`,
          );
        }
      }
    }
  }

  // Stage 4: 按回包核对并批量补写装卸/补油步骤属性。
  const stage4Edits: Stage4Edit[] = [];
  for (const [wpIndex, waypoint] of input.waypoints.entries()) {
    const wp = route.waypoints[wpIndex]!;
    for (const [stepIndex, step] of waypoint.steps.entries()) {
      if (step.kind === 'unload-all') {
        continue;
      }
      const actual = wp.steps[stepIndex]!;
      if (step.kind === 'refuel') {
        if (!matchesRefuelStep(actual, step.tank)) {
          stage4Edits.push({
            kind: 'refuel',
            wpIndex,
            stepIndex,
            waypointId: wp.id,
            stepId: actual.id,
            tank: step.tank,
          });
        }
        continue;
      }
      const type = step.kind === 'load' ? 'LOAD' : 'UNLOAD';
      const materialId = input.checkedRoute.materialIds.get(step.ticker)!;
      const minimum = step.minimum ?? step.amount;
      if (!matchesMaterialStep(actual, type, materialId, step.amount, minimum)) {
        stage4Edits.push({
          kind: 'material',
          wpIndex,
          stepIndex,
          waypointId: wp.id,
          stepId: actual.id,
          type,
          materialId,
          amount: step.amount,
          minimum,
        });
      }
    }
  }

  for (let start = 0; start < stage4Edits.length; start += ROUTE_BATCH_SIZE) {
    signal.throwIfAborted();
    const chunk = stage4Edits.slice(start, start + ROUTE_BATCH_SIZE);
    onProgress('写入装卸数量', chunk[0]!.wpIndex);
    const messages: RouteBatchMessage[] = chunk.map(x =>
      x.kind === 'refuel'
        ? {
            messageType: 'SHIP_ROUTES_EDIT_REFUEL_STEP',
            payload: editRefuelStepPayload(route.id, x.waypointId, x.stepId, x.tank),
          }
        : {
            messageType: `SHIP_ROUTES_EDIT_${x.type}_STEP`,
            payload: editStepPayload(
              route.id,
              x.waypointId,
              x.stepId,
              x.materialId,
              x.amount,
              x.minimum,
            ),
          },
    );
    const batchResult = await sendRouteBatch(
      route.id,
      messages,
      r => chunk.every(x => matchesStage4Edit(r, x)),
      signal,
    );
    route = batchResult.route ?? route;
    if (!batchResult.converged) {
      for (const edit of chunk) {
        if (matchesStage4Edit(route, edit)) {
          continue;
        }
        signal.throwIfAborted();
        route = await sendRouteAction(
          edit.kind === 'refuel'
            ? 'SHIP_ROUTES_EDIT_REFUEL_STEP'
            : `SHIP_ROUTES_EDIT_${edit.type}_STEP`,
          edit.kind === 'refuel'
            ? editRefuelStepPayload(route.id, edit.waypointId, edit.stepId, edit.tank)
            : editStepPayload(
                route.id,
                edit.waypointId,
                edit.stepId,
                edit.materialId,
                edit.amount,
                edit.minimum,
              ),
          route.id,
          response => response.kind === 'route' && matchesStage4Edit(response.route, edit),
          signal,
        );
        if (!matchesStage4Edit(route, edit)) {
          throw new Error(`${input.waypoints[edit.wpIndex]!.location} 的步骤属性未能生效。`);
        }
      }
    }
  }

  // Stage 5: 补写未随 Stage 2 生效的改名；循环开关若未生效则交由调用方按降级逻辑重试/提示。
  if (name !== '' && route.name !== name) {
    signal.throwIfAborted();
    onProgress(`改名为 ${name}`, totalWaypoints);
    route = await sendRouteAction(
      'SHIP_ROUTES_RENAME_ROUTE',
      { routeId: route.id, name },
      route.id,
      response => response.kind === 'route' && response.route.name === name,
      signal,
    );
  } else {
    onProgress(name === '' ? '航点写入完成' : `改名为 ${name}`, totalWaypoints);
  }
  if (wantRepeats && !repeatSent && route.repeats !== true) {
    signal.throwIfAborted();
    try {
      route = await socketSetRouteRepeats(route.id, true);
    } catch (err) {
      if (signal.aborted) {
        throw err;
      }
      // 保留航线，交由调用方重试开启循环或给出告警。
    }
  }
  signal.throwIfAborted();
  // 终态整体结构校验：核对名称、航点数、目的地、档位以及每条步骤的类型与属性。
  if (name !== '' && route.name !== name) {
    throw new Error(`航线改名为 ${name} 未能生效。`);
  }
  if (route.waypoints.length !== totalWaypoints) {
    throw new Error(
      `航点数量与计划不一致（期望 ${totalWaypoints}，实际 ${route.waypoints.length}）。`,
    );
  }
  for (const [wpIndex, waypoint] of input.waypoints.entries()) {
    const wp = route.waypoints[wpIndex]!;
    if (!matchesWaypointDestination(wp, destinations[wpIndex]!, waypoint.location)) {
      throw new Error(`航点 ${waypoint.location} 顺序或地址与计划不一致。`);
    }
    if (wp.steps.length !== waypoint.steps.length) {
      throw new Error(
        `${waypoint.location} 的步骤数量与计划不一致（期望 ${waypoint.steps.length}，实际 ${wp.steps.length}）。`,
      );
    }
    const leg = input.legs[wpIndex];
    if (
      leg !== undefined &&
      !matchesWaypointSettings(wp, destinations[wpIndex]!, leg, waypoint.location)
    ) {
      throw new Error(`${waypoint.location} 的航点设置未能生效。`);
    }
    for (const [stepIndex, planned] of waypoint.steps.entries()) {
      const actual = wp.steps[stepIndex]!;
      const ok =
        planned.kind === 'unload-all'
          ? actual.type === 'UNLOAD_ALL'
          : planned.kind === 'refuel'
            ? matchesRefuelStep(actual, planned.tank)
            : matchesMaterialStep(
                actual,
                planned.kind === 'load' ? 'LOAD' : 'UNLOAD',
                input.checkedRoute.materialIds.get(planned.ticker)!,
                planned.amount,
                planned.minimum ?? planned.amount,
              );
      if (!ok) {
        throw new Error(`${waypoint.location} 的步骤属性与计划不一致。`);
      }
    }
  }
  return { routeId: route.id, naturalId: route.naturalId, repeats: route.repeats, warnings };
}
