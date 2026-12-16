import { computed, ref, watch } from 'vue';
import { onApiMessage } from '@src/infrastructure/prun-api/data/api-messages';
import { userDataStore } from '@src/infrastructure/prun-api/data/user-data';
import { sleep } from '@src/utils/sleep';
import { collectNativeRoutes, type RunningRoutes } from './native-route-game';
import { nativeRouteRecords } from './native-route-registry';
import { hasPendingRouteRequest, socketGetRoutes, type RouteData } from './native-route-socket';

export interface CachedRouteLabel {
  naturalId: string;
  name?: string | null;
}

const ROUTE_LABEL_CACHE_PREFIX = 'rprun.fleet.route-labels.v1';

export const gameRouteDefinitions = ref<RouteData[]>();
export const gameRunningRoutes = ref<RunningRoutes>();
export const gameRouteReadFailed = ref(false);
export const cachedRouteLabels = ref<Partial<Record<string, CachedRouteLabel>>>({});

function routeLabelCacheKey(companyId: string | undefined) {
  return companyId !== undefined && companyId !== ''
    ? `${ROUTE_LABEL_CACHE_PREFIX}.${companyId}`
    : undefined;
}

function readCachedRouteLabels(
  companyId: string | undefined,
): Partial<Record<string, CachedRouteLabel>> {
  const key = routeLabelCacheKey(companyId);
  if (key === undefined) {
    return {};
  }
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {};
    }
    const result: Partial<Record<string, CachedRouteLabel>> = {};
    for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        continue;
      }
      const { naturalId, name } = entry as Record<string, unknown>;
      if (typeof naturalId !== 'string') {
        continue;
      }
      result[id] = {
        naturalId,
        name: typeof name === 'string' || name === null ? name : undefined,
      };
    }
    return result;
  } catch {
    return {};
  }
}

function writeCachedRouteLabels(
  companyId: string | undefined,
  labels: Partial<Record<string, CachedRouteLabel>>,
) {
  const key = routeLabelCacheKey(companyId);
  if (key === undefined) {
    return;
  }
  try {
    localStorage.setItem(key, JSON.stringify(labels));
  } catch {
    // 持久化失败不影响当前会话，下次再从服务端回填。
  }
}

function toCachedRouteLabel(route: Pick<RouteData, 'naturalId' | 'name'>): CachedRouteLabel {
  return {
    naturalId: route.naturalId,
    name: route.name,
  };
}

function upsertCachedRouteLabel(route: RouteData) {
  const next = {
    ...cachedRouteLabels.value,
    [route.id]: toCachedRouteLabel(route),
  };
  cachedRouteLabels.value = next;
  writeCachedRouteLabels(userDataStore.companyId, next);
}

watch(
  () => userDataStore.companyId,
  companyId => {
    gameRouteDefinitions.value = undefined;
    gameRunningRoutes.value = undefined;
    gameRouteReadFailed.value = false;
    cachedRouteLabels.value = readCachedRouteLabels(companyId);
  },
  { immediate: true, flush: 'sync' },
);

watch(
  gameRouteDefinitions,
  routes => {
    if (routes === undefined) {
      return;
    }
    const next: Record<string, CachedRouteLabel> = {};
    for (const route of routes) {
      next[route.id] = toCachedRouteLabel(route);
    }
    cachedRouteLabels.value = next;
    writeCachedRouteLabels(userDataStore.companyId, next);
  },
  { flush: 'sync' },
);

function formatRouteLabel(route: CachedRouteLabel): string | undefined {
  const name = route.name?.trim();
  if (name !== undefined && name !== '') {
    return name;
  }
  return route.naturalId !== '' ? route.naturalId : undefined;
}

export function getRouteLabel(routeId: string | undefined): string | undefined {
  if (routeId === undefined || routeId === '') {
    return undefined;
  }
  const live = gameRouteDefinitions.value?.find(x => x.id === routeId);
  if (live !== undefined) {
    return formatRouteLabel(live);
  }
  if (Object.hasOwn(cachedRouteLabels.value, routeId)) {
    const cached = cachedRouteLabels.value[routeId];
    if (cached !== undefined) {
      return formatRouteLabel(cached);
    }
  }
  if (Object.hasOwn(nativeRouteRecords.value, routeId)) {
    const record = nativeRouteRecords.value[routeId];
    return formatRouteLabel(record);
  }
  return undefined;
}

onApiMessage({
  SHIP_ROUTES_ROUTES(data: { routes?: RouteData[] }) {
    if (Array.isArray(data.routes)) {
      gameRouteDefinitions.value = data.routes;
    }
  },
  SHIP_ROUTES_ROUTE(route: RouteData) {
    const routes = gameRouteDefinitions.value;
    if (routes !== undefined) {
      gameRouteDefinitions.value = routes.some(x => x.id === route.id)
        ? routes.map(x => (x.id === route.id ? route : x))
        : [...routes, route];
    } else {
      upsertCachedRouteLabel(route);
    }
  },
});

let pendingRead: { companyId: string; request: Promise<void> } | undefined;

export function ensureGameRouteDefinitions(): Promise<void> {
  const companyId = userDataStore.companyId;
  if (!companyId || gameRouteDefinitions.value !== undefined) {
    return Promise.resolve();
  }
  if (pendingRead?.companyId === companyId) {
    return pendingRead.request;
  }

  gameRouteReadFailed.value = false;
  const needsRead = () =>
    userDataStore.companyId === companyId && gameRouteDefinitions.value === undefined;
  const request = (async () => {
    // Wait for RT writes or an existing list request before sharing the socket response channel.
    while (needsRead() && hasPendingRouteRequest()) {
      await sleep(250);
    }
    if (needsRead()) {
      const routes = await socketGetRoutes();
      if (needsRead()) {
        gameRouteDefinitions.value = routes;
      }
    }
  })()
    .catch(() => {
      if (needsRead()) {
        gameRouteReadFailed.value = true;
      }
    })
    .finally(() => {
      if (pendingRead?.request === request) {
        pendingRead = undefined;
      }
    });
  pendingRead = { companyId, request };
  return request;
}

export const liveNativeRoutes = computed(() => {
  const definitions = gameRouteDefinitions.value;
  const executions = gameRunningRoutes.value;
  if (definitions === undefined || executions === undefined) {
    return collectNativeRoutes(nativeRouteRecords.value, executions, definitions);
  }
  // RTE can lag a refresh from either panel. Always read waypoint data from the latest definitions.
  const definitionsById = new Map(definitions.map(x => [x.id, x]));
  const entries = executions.entries.flatMap(x => {
    const route = definitionsById.get(x.route.id);
    return route === undefined ? [] : [{ ...x, route }];
  });
  return collectNativeRoutes(nativeRouteRecords.value, { ...executions, entries }, definitions);
});
