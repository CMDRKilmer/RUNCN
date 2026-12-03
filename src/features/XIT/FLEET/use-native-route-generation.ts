import { computeNativeRouteFuel } from './native-route-fuel';
import { gameRouteDefinitions } from './native-route-live';
import {
  DEFAULT_WAYPOINT_FUEL_PERCENT,
  withOriginRefuels,
  type NativeWaypoint,
} from './native-route-plan';
import {
  nativeRouteRecords,
  recordNativeRoute,
  type NativeRouteWaypointRecord,
} from './native-route-registry';
import {
  RouteCreateUnconfirmedError,
  socketDeleteRoute,
  socketGetRoutes,
  socketSetRouteRepeats,
  writeNativeRouteBySocket,
} from './native-route-socket';
import type { NativeRouteGeneration } from './native-route-generation';

// 清理上一次未完成航线失败时抛出：绝不能继续写新航线，否则旧航线会变成无人认领的残留。
class PartialRouteCleanupError extends Error {}

export interface PendingRouteGeneration {
  key: string;
  ship: PrunApi.Ship;
  shipLabel: string;
  name: string;
  chainName: string;
  loop: boolean;
  cycleHours?: number;
  waypoints: NativeRouteWaypointRecord[];
  phase: 'scan-fuel' | 'write' | 'enable-loop';
  busy: boolean;
  status: string;
  error?: string;
  warnings: string[];
  routeCreationUnconfirmed: boolean;
  // 尚未写完的半成品（取消、重试或关闭时必须确认删除）。
  partialRoute?: { id: string; naturalId: string };
  // 已在服务端创建的航线标识（用于去重，保留到正式卡片接手并移除待处理卡片）。
  createdRoute?: { id: string; naturalId: string };
}

export interface CompletedRouteGeneration {
  routeId: string;
  naturalId: string;
  seq: number;
}

export interface NativeRouteGenerationController {
  active: Ref<PendingRouteGeneration | undefined>;
  completed: Ref<CompletedRouteGeneration | undefined>;
  routeWarnings: Ref<Record<string, string[]>>;
  start: (generation: NativeRouteGeneration) => void;
  stop: () => void;
  retry: () => void;
  close: () => Promise<void>;
  takeUnhandledCompleted: () => CompletedRouteGeneration | undefined;
  retryEnableLoop: (routeId: string) => Promise<void>;
  clearRouteWarnings: (routeId: string) => void;
}

const LOOP_WARNING_PREFIX = '循环开关';

function isAbortError(err: unknown) {
  return (
    typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError'
  );
}

interface InternalSession {
  generation: NativeRouteGeneration;
  waypoints: NativeWaypoint[];
  fuelUsagePercents: number[];
  reactorUsagePercents: (number | '')[];
  legHours: (number | undefined)[];
}

export function useNativeRouteGeneration(): NativeRouteGenerationController {
  const active = ref<PendingRouteGeneration>();
  const completed = ref<CompletedRouteGeneration>();
  const routeWarnings = ref<Record<string, string[]>>({});
  let internal: InternalSession | undefined;
  let controller: AbortController | undefined;
  let disposed = false;
  let seq = 0;
  let handledCompletedSeq = 0;

  function buildWaypointRecords(session: InternalSession): NativeRouteWaypointRecord[] {
    return session.waypoints.map((waypoint, index) => {
      const reactor = session.reactorUsagePercents[index];
      return {
        location: waypoint.location,
        fuelPercent: session.fuelUsagePercents[index] ?? DEFAULT_WAYPOINT_FUEL_PERCENT,
        reactorPercent: reactor === undefined || reactor === '' ? undefined : reactor,
        useGateways: true,
        landing: true,
        flightHours: session.legHours[index],
        steps: waypoint.steps,
      };
    });
  }

  function setRouteWarnings(routeId: string, warnings: string[]) {
    if (warnings.length === 0) {
      clearRouteWarnings(routeId);
      return;
    }
    routeWarnings.value = { ...routeWarnings.value, [routeId]: warnings };
  }

  function clearRouteWarnings(routeId: string) {
    if (!(routeId in routeWarnings.value)) {
      return;
    }
    const next = { ...routeWarnings.value };
    delete next[routeId];
    routeWarnings.value = next;
  }

  async function cleanupPartialRoute(state: PendingRouteGeneration) {
    const partial = state.partialRoute;
    if (partial === undefined) {
      return;
    }
    try {
      await socketDeleteRoute(partial.id);
    } catch (err) {
      const routes = await socketGetRoutes().catch(() => undefined);
      if (routes === undefined || routes.some(found => found.id === partial.id)) {
        throw new PartialRouteCleanupError(
          `上次未完成的航线 ${partial.naturalId} 删除失败` +
            `（${err instanceof Error ? err.message : String(err)}）。` +
            '请先在原生 RT 手动删除或稍后重试。',
        );
      }
    }
    state.partialRoute = undefined;
    state.createdRoute = undefined;
  }

  async function run() {
    const state = active.value;
    const session = internal;
    if (
      disposed ||
      state === undefined ||
      session === undefined ||
      state.busy ||
      state.routeCreationUnconfirmed
    ) {
      return;
    }
    const isStale = () => disposed || active.value !== state;
    state.error = undefined;
    state.busy = true;
    const abort = new AbortController();
    controller = abort;
    try {
      if (state.phase === 'scan-fuel') {
        state.status = `正在计算 ${state.ship.registration} 的各段燃料消耗`;
        const results = await computeNativeRouteFuel(
          session.generation.candidate,
          session.waypoints,
          abort.signal,
          status => {
            if (!isStale()) {
              state.status = status;
            }
          },
        );
        if (abort.signal.aborted || isStale()) {
          return;
        }
        session.fuelUsagePercents = results.legs.map(x => x.fuelPercent);
        session.reactorUsagePercents = results.legs.map(x => x.reactorPercent ?? '');
        session.legHours = results.legs.map(x => x.hours);
        state.warnings = [...results.warnings];
        state.waypoints = buildWaypointRecords(session);
        state.phase = 'write';
      }

      if (state.phase === 'write') {
        state.status = '正在创建原生 RT';
        await cleanupPartialRoute(state);
        if (abort.signal.aborted || isStale()) {
          return;
        }
        const legs = session.waypoints.map((_, index) => {
          const reactor = session.reactorUsagePercents[index];
          return {
            fuelPercent: session.fuelUsagePercents[index] ?? DEFAULT_WAYPOINT_FUEL_PERCENT,
            reactorPercent: reactor === undefined || reactor === '' ? undefined : reactor,
          };
        });
        const total = session.waypoints.length;
        const existingRouteIds =
          gameRouteDefinitions.value === undefined
            ? undefined
            : new Set(gameRouteDefinitions.value.map(x => x.id));
        const result = await writeNativeRouteBySocket(
          {
            waypoints: session.waypoints,
            legs,
            name: state.chainName,
            repeats: state.loop ? true : undefined,
            existingRouteIds,
            checkedRoute: session.generation.checkedRoute,
          },
          abort.signal,
          (status, doneCount) => {
            if (!isStale()) {
              state.status = doneCount > 0 ? `${status}（${doneCount}/${total}）` : status;
            }
          },
          (id, naturalId) => {
            // 窗口已卸载、会话已关闭或已启动新一轮重试但上次建航线响应晚到：立即补删，避免遗留半成品。
            if (isStale() || (abort.signal.aborted && state.busy)) {
              void socketDeleteRoute(id).catch(() => undefined);
              return;
            }
            const created = { id, naturalId };
            state.partialRoute = created;
            state.createdRoute = created;
          },
        );
        if (abort.signal.aborted || isStale()) {
          return;
        }
        // 航点与步骤已写完，不再按半成品删除；保留 createdRoute 供去重直到正式卡片接手。
        state.partialRoute = undefined;
        state.createdRoute = { id: result.routeId, naturalId: result.naturalId };
        const warnings = [...state.warnings, ...result.warnings];
        let repeats = result.repeats;
        if (state.loop && repeats !== true) {
          state.phase = 'enable-loop';
          state.status = '正在开启循环执行';
          try {
            const updated = await socketSetRouteRepeats(result.routeId, true);
            repeats = updated.repeats === true;
            if (!repeats) {
              warnings.push('循环开关未生效（服务端 repeats 仍为关），请重试开启或手动开启。');
            }
          } catch (err) {
            repeats = false;
            warnings.push(
              `循环开关打开失败：${err instanceof Error ? err.message : String(err)}。` +
                '已保留航线，请开启循环后再分配飞船。',
            );
          }
          if (isStale()) {
            return;
          }
        }
        const name = state.chainName;
        recordNativeRoute({
          routeId: result.routeId,
          naturalId: result.naturalId,
          name: name === '' ? result.naturalId : name,
          shipId: state.ship.id,
          shipLabel: state.shipLabel,
          chainName: name,
          createdAt: Date.now(),
          loop: state.loop ? true : undefined,
          cycleHours: session.generation.loopPlan?.cycleHours,
          repeats,
          fuelPerRound: session.generation.loopPlan?.fuel,
          loopOriginReturn:
            session.generation.loopPlan === undefined
              ? undefined
              : (session.generation.candidate.plan.loopOriginReturn ?? {}),
          waypoints: buildWaypointRecords(session),
        });
        setRouteWarnings(result.routeId, warnings);
        active.value = undefined;
        internal = undefined;
        completed.value = { routeId: result.routeId, naturalId: result.naturalId, seq: ++seq };
      }
    } catch (err) {
      if (isStale()) {
        return;
      }
      if (isAbortError(err)) {
        state.status = '已暂停';
        return;
      }
      if (err instanceof RouteCreateUnconfirmedError) {
        state.routeCreationUnconfirmed = true;
      }
      state.error = err instanceof Error ? err.message : String(err);
    } finally {
      if (controller === abort) {
        controller = undefined;
      }
      if (!isStale()) {
        state.busy = false;
      }
    }
  }

  function start(generation: NativeRouteGeneration) {
    if (active.value !== undefined) {
      return;
    }
    const loop = generation.loopPlan !== undefined;
    const waypoints = withOriginRefuels(generation.initialWaypoints, ['STL', 'FTL']);
    const fuelUsagePercents = generation.initialWaypoints.map(
      (_, index) => generation.loopPlan?.legs[index]?.fuelPercent ?? DEFAULT_WAYPOINT_FUEL_PERCENT,
    );
    const reactorUsagePercents: (number | '')[] = generation.initialWaypoints.map(
      (_, index) => generation.loopPlan?.legs[index]?.reactorPercent ?? '',
    );
    const legHours = generation.loopPlan?.legs.map(leg => leg.hours) ?? [];
    const session: InternalSession = {
      generation,
      waypoints,
      fuelUsagePercents,
      reactorUsagePercents,
      legHours,
    };
    const ship = generation.candidate.ship.ship;
    const chainName = generation.chainName.trim();
    internal = session;
    active.value = {
      key: `pending-${++seq}`,
      ship,
      shipLabel: ship.name || ship.registration,
      name: chainName === '' ? '新建原生 RT' : chainName,
      chainName,
      loop,
      cycleHours: generation.loopPlan?.cycleHours,
      waypoints: buildWaypointRecords(session),
      phase: loop ? 'write' : 'scan-fuel',
      busy: false,
      status: loop ? '准备创建原生 RT' : `正在计算 ${ship.registration} 的各段燃料消耗`,
      warnings: [],
      routeCreationUnconfirmed: false,
    };
    void run();
  }

  function stop() {
    if (active.value?.phase === 'enable-loop') {
      return;
    }
    controller?.abort();
  }

  function retry() {
    void run();
  }

  async function close() {
    const state = active.value;
    if (disposed || state === undefined || state.busy) {
      return;
    }
    if (state.partialRoute !== undefined) {
      state.busy = true;
      state.error = undefined;
      state.status = '正在删除未完成航线';
      try {
        await cleanupPartialRoute(state);
      } catch (err) {
        if (!disposed && active.value === state) {
          state.error = err instanceof Error ? err.message : String(err);
          state.busy = false;
        }
        return;
      }
      if (disposed || active.value !== state) {
        return;
      }
    }
    active.value = undefined;
    internal = undefined;
  }

  function takeUnhandledCompleted() {
    const current = completed.value;
    if (current === undefined || current.seq <= handledCompletedSeq) {
      return undefined;
    }
    handledCompletedSeq = current.seq;
    return current;
  }

  async function retryEnableLoop(routeId: string) {
    const route = await socketSetRouteRepeats(routeId, true);
    const record = nativeRouteRecords.value[routeId];
    if (record !== undefined) {
      recordNativeRoute({ ...record, repeats: route.repeats === true });
    }
    const others = (routeWarnings.value[routeId] ?? []).filter(
      x => !x.startsWith(LOOP_WARNING_PREFIX),
    );
    setRouteWarnings(routeId, others);
  }

  onBeforeUnmount(() => {
    disposed = true;
    controller?.abort();
    const state = active.value;
    const partial = state?.partialRoute;
    if (state !== undefined && partial !== undefined) {
      void socketDeleteRoute(partial.id).catch(() => undefined);
      state.partialRoute = undefined;
    }
  });

  return {
    active,
    completed,
    routeWarnings,
    start,
    stop,
    retry,
    close,
    takeUnhandledCompleted,
    retryEnableLoop,
    clearRouteWarnings,
  };
}
