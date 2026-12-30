import { nextTick, ref } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockShips, mockShipsFetched, mockStorages } = vi.hoisted(() => ({
  mockShips: { value: [] as PrunApi.Ship[] | undefined },
  mockShipsFetched: { value: true },
  mockStorages: new Map<string, PrunApi.Store>(),
}));

vi.mock('@src/infrastructure/prun-api/data/ships', async () => {
  const vue = await import('vue');
  const shipsRef = vue.ref<PrunApi.Ship[] | undefined>(mockShips.value);
  const fetchedRef = vue.ref(mockShipsFetched.value);
  Object.defineProperty(mockShips, 'value', {
    get: () => shipsRef.value,
    set: v => {
      shipsRef.value = v;
    },
  });
  Object.defineProperty(mockShipsFetched, 'value', {
    get: () => fetchedRef.value,
    set: v => {
      fetchedRef.value = v;
    },
  });
  return {
    shipsStore: {
      all: shipsRef,
      fetched: fetchedRef,
    },
  };
});

vi.mock('@src/infrastructure/prun-api/data/storage', () => ({
  storagesStore: {
    getById: (id: string) => mockStorages.get(id),
  },
}));

vi.mock('@src/infrastructure/prun-api/data/exchanges', () => ({
  exchangesStore: {
    getNaturalIdFromCode: (code: string) =>
      ({
        IC1: 'HRT',
        NC1: 'MOR',
      })[code],
  },
}));

vi.mock('@src/infrastructure/prun-api/data/addresses', () => ({
  getEntityNaturalIdFromAddress: (address?: { lines?: { entity?: { naturalId?: string } }[] }) =>
    address?.lines?.at(-1)?.entity?.naturalId,
}));

vi.mock('@src/features/XIT/ACT/actions/utils', () => ({
  serializeStorage: (store: { name?: string; id: string }) => `${store.name ?? store.id} Cargo`,
}));

import { buildShippingActions, getExchangeWarehouseName, useShipTransfer } from './plan-transfer';

function makeShip(overrides: Partial<PrunApi.Ship> & { stationId?: string }): PrunApi.Ship {
  const { stationId = 'HRT', ...rest } = overrides;
  return {
    id: 'ship-1',
    idShipStore: 'store-1',
    registration: 'L-C',
    name: 'Hauler',
    flightId: null,
    address: {
      lines: [{ entity: { naturalId: stationId } }],
    },
    ...rest,
  } as unknown as PrunApi.Ship;
}

describe('plan-transfer', () => {
  beforeEach(() => {
    mockShipsFetched.value = true;
    mockShips.value = [];
    mockStorages.clear();
  });

  it('includes docked station ships and excludes in-flight or other-station ships', async () => {
    mockStorages.set('store-docked', {
      id: 'store-docked',
      type: 'SHIP_STORE',
      name: 'L-D',
      weightCapacity: 500,
      volumeCapacity: 500,
    } as unknown as PrunApi.Store);
    mockStorages.set('store-flight', {
      id: 'store-flight',
      type: 'SHIP_STORE',
      name: 'L-F',
      weightCapacity: 500,
      volumeCapacity: 500,
    } as unknown as PrunApi.Store);
    mockStorages.set('store-other', {
      id: 'store-other',
      type: 'SHIP_STORE',
      name: 'L-O',
      weightCapacity: 500,
      volumeCapacity: 500,
    } as unknown as PrunApi.Store);

    const docked = makeShip({
      id: 'ship-docked',
      idShipStore: 'store-docked',
      registration: 'L-D',
      name: 'Docked',
      flightId: null,
      stationId: 'HRT',
    });
    const inFlight = makeShip({
      id: 'ship-flight',
      idShipStore: 'store-flight',
      registration: 'L-F',
      name: 'InFlight',
      flightId: 'flt-123',
      stationId: 'HRT',
    });
    const otherStation = makeShip({
      id: 'ship-other',
      idShipStore: 'store-other',
      registration: 'L-O',
      name: 'OtherStation',
      flightId: null,
      stationId: 'MOR',
    });

    mockShips.value = [docked, inFlight, otherStation];
    const exchange = ref('IC1');
    const state = useShipTransfer(exchange);

    expect(state.eligibleShips.value.map(x => x.id)).toEqual(['ship-docked']);
    expect(state.shipMissing.value).toBe(true);

    state.selectedShipId.value = 'ship-docked';
    expect(state.shipMissing.value).toBe(false);

    // Departing the selected ship clears the selection so stale ship IDs are not used.
    mockShips.value = [{ ...docked, flightId: 'flt-999' } as PrunApi.Ship, inFlight, otherStation];
    await nextTick();
    expect(state.eligibleShips.value).toEqual([]);
    expect(state.selectedShipId.value).toBe('');
    expect(state.shipMissing.value).toBe(true);
  });

  it('returns safe warehouse names and avoids undefined prefixes', () => {
    expect(getExchangeWarehouseName('IC1')).toBe('Hortus Station Warehouse');
    expect(getExchangeWarehouseName('UNKNOWN')).toBe('');
  });

  it('omits shipping actions when origin warehouse is empty', () => {
    expect(
      buildShippingActions({
        group: 'Construction',
        originWarehouse: '',
        transferMode: 'base',
        includeFlightControl: true,
        flightDestination: 'LS-014a',
      }),
    ).toEqual([]);
  });
});
