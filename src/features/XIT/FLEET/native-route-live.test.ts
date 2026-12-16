import { beforeEach, describe, expect, it, vi } from 'vitest';

const { storageMap, handlers } = vi.hoisted(() => {
  const map = new Map<string, string>();
  const mockLocalStorage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
    clear: () => {
      map.clear();
    },
  };
  vi.stubGlobal('localStorage', mockLocalStorage);
  return {
    storageMap: map,
    handlers: {} as Record<string, (data: unknown) => void>,
  };
});

vi.mock('@src/infrastructure/prun-api/data/api-messages', () => ({
  onApiMessage: (map: Record<string, (data: unknown) => void>) => {
    Object.assign(handlers, map);
  },
}));

vi.mock('@src/infrastructure/prun-api/data/user-data', async () => {
  const { reactive } = await import('vue');
  return {
    userDataStore: reactive<{ companyId: string | undefined }>({
      companyId: undefined,
    }),
  };
});

vi.mock('@src/features/XIT/FLEET/native-route-registry', async () => {
  const { ref } = await import('vue');
  return {
    nativeRouteRecords: ref<Record<string, { routeId: string; naturalId: string; name: string }>>(
      {},
    ),
  };
});

vi.mock('@src/features/XIT/FLEET/native-route-game', () => ({
  collectNativeRoutes: () => [],
}));

vi.mock('@src/features/XIT/FLEET/native-route-socket', () => ({
  hasPendingRouteRequest: () => false,
  socketGetRoutes: async () => [],
}));

import { userDataStore } from '@src/infrastructure/prun-api/data/user-data';
import { nativeRouteRecords } from '@src/features/XIT/FLEET/native-route-registry';
import {
  cachedRouteLabels,
  gameRouteDefinitions,
  getRouteLabel,
} from '@src/features/XIT/FLEET/native-route-live';

const mockUserData = userDataStore as { companyId: string | undefined };
const mockNativeRecords = nativeRouteRecords as unknown as {
  value: Record<string, { routeId: string; naturalId: string; name: string }>;
};

describe('XIT/FLEET/native-route-live route label cache', () => {
  beforeEach(() => {
    storageMap.clear();
    mockUserData.companyId = undefined;
    mockNativeRecords.value = {};
    gameRouteDefinitions.value = undefined;
  });

  it('loads cached route labels immediately on company selection before server definitions arrive', () => {
    storageMap.set(
      'rprun.fleet.route-labels.v1.company-a',
      JSON.stringify({
        'route-1': { naturalId: 'RT-AAAA-0001', name: '采矿线' },
        'route-2': { naturalId: 'RT-AAAA-0002', name: '   ' },
      }),
    );

    mockUserData.companyId = 'company-a';

    expect(gameRouteDefinitions.value).toBeUndefined();
    expect(getRouteLabel('route-1')).toBe('采矿线');
    expect(getRouteLabel('route-2')).toBe('RT-AAAA-0002');
    expect(getRouteLabel('missing')).toBeUndefined();
  });

  it('updates cache and overrides stale label when SHIP_ROUTES_ROUTES arrives', () => {
    storageMap.set(
      'rprun.fleet.route-labels.v1.company-a',
      JSON.stringify({
        'route-1': { naturalId: 'RT-AAAA-0001', name: '旧名字' },
      }),
    );
    mockUserData.companyId = 'company-a';
    expect(getRouteLabel('route-1')).toBe('旧名字');

    handlers.SHIP_ROUTES_ROUTES({
      routes: [{ id: 'route-1', naturalId: 'RT-AAAA-0001', name: '新名字', waypoints: [] }],
    });

    expect(getRouteLabel('route-1')).toBe('新名字');
    expect(JSON.parse(storageMap.get('rprun.fleet.route-labels.v1.company-a') ?? '{}')).toEqual({
      'route-1': { naturalId: 'RT-AAAA-0001', name: '新名字' },
    });
  });

  it('upserts cache on SHIP_ROUTES_ROUTE even before full route list is loaded', () => {
    mockUserData.companyId = 'company-a';

    handlers.SHIP_ROUTES_ROUTE({
      id: 'route-3',
      naturalId: 'RT-AAAA-0003',
      name: '单条推送',
      waypoints: [],
    });

    expect(gameRouteDefinitions.value).toBeUndefined();
    expect(getRouteLabel('route-3')).toBe('单条推送');
    expect(cachedRouteLabels.value['route-3']).toEqual({
      naturalId: 'RT-AAAA-0003',
      name: '单条推送',
    });
  });

  it('isolates cached labels across companies and falls back to nativeRouteRecords', () => {
    storageMap.set(
      'rprun.fleet.route-labels.v1.company-a',
      JSON.stringify({
        'route-a': { naturalId: 'RT-AAAA-0001', name: '公司A航线' },
      }),
    );
    storageMap.set(
      'rprun.fleet.route-labels.v1.company-b',
      JSON.stringify({
        'route-b': { naturalId: 'RT-BBBB-0001', name: '公司B航线' },
      }),
    );

    mockUserData.companyId = 'company-a';
    expect(getRouteLabel('route-a')).toBe('公司A航线');
    expect(getRouteLabel('route-b')).toBeUndefined();

    mockUserData.companyId = 'company-b';
    expect(getRouteLabel('route-a')).toBeUndefined();
    expect(getRouteLabel('route-b')).toBe('公司B航线');

    mockNativeRecords.value = {
      'route-local': { routeId: 'route-local', naturalId: 'RT-BBBB-0009', name: '本地记录' },
    };
    expect(getRouteLabel('route-local')).toBe('本地记录');
  });
});
