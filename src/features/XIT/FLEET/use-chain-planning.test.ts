import { effectScope, nextTick, ref, triggerRef } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  bills: {} as Record<
    string,
    | Partial<Record<string, number>>
    | ((config: { days: number }) => Partial<Record<string, number>>)
  >,
  burns: {} as Record<
    string,
    {
      burn: Record<
        string,
        { input: number; output: number; workforce: number; inventory: number; daysLeft: number }
      >;
    }
  >,
  products: {} as Record<string, string[]>,
  analyses: {} as Record<string, { suppliesCapDays: number }>,
  supply: new Map<string, number>(),
  supplyVersion: { value: 0 },
  supplyCalls: [] as string[],
  fitTargetDaysCalls: 0,
  estimateCalls: 0,
  estimateOk: true,
  sites: [] as unknown[],
  shipsFetched: { value: true },
}));

vi.mock('@src/infrastructure/prun-api/data/cxob', async () => {
  const { shallowRef } = await import('vue');
  const versionRef = shallowRef(0);
  state.supplyVersion = versionRef;
  return {
    cxobStore: {
      getByTicker: (key: string) => {
        // Mirror createEntityStore + createMapGetter: any packet invalidates all readers.
        void versionRef.value;
        state.supplyCalls.push(key);
        const value = state.supply.get(key);
        return value === undefined ? undefined : { supply: value };
      },
    },
  };
});

vi.mock('@src/features/XIT/FLEET/supplies-cap', async importOriginal => {
  const original = await importOriginal<typeof import('@src/features/XIT/FLEET/supplies-cap')>();
  return {
    ...original,
    fitTargetDays: (cap: number, fits: (days: number) => boolean) => {
      state.fitTargetDaysCalls++;
      return original.fitTargetDays(cap, fits);
    },
  };
});

vi.mock('./chain-flight-time', () => ({
  estimateChainFlightTimes: vi.fn(async () => {
    state.estimateCalls++;
    return {
      ok: state.estimateOk,
      legs: [],
      totalHours: state.estimateOk ? 1 : 0,
      approximatedLegs: 0,
    };
  }),
  findOptimalFlightTimeOrder: vi.fn(async () => ({
    ok: false,
    order: [],
    totalHours: 0,
    hours: {},
  })),
}));

vi.mock('@src/core/burn', () => ({
  getPlanetBurn: (siteId: string) => state.burns[siteId],
}));
vi.mock('@src/core/base-products', () => ({
  getBaseProducts: (siteId: string) => state.products[siteId],
}));
vi.mock('@src/core/game-lookups', () => ({
  comparePlanets: (a: string, b: string) => a.localeCompare(b),
}));
vi.mock('@src/core/storage-analysis', () => ({
  getBaseStorageAnalysis: (site?: { siteId: string }) =>
    (site ? state.analyses[site.siteId] : undefined) ?? { suppliesCapDays: Infinity },
}));
vi.mock('@src/features/XIT/FLEET/utils', () => ({
  combinedBaseBill: (id: string, config: { days: number }) => {
    const bill = state.bills[id];
    return { ...(typeof bill === 'function' ? bill(config) : bill) };
  },
}));
vi.mock('@src/infrastructure/prun-api/data/materials', () => ({
  materialsStore: { getByTicker: () => ({ weight: 1, volume: 1 }) },
}));
vi.mock('@src/infrastructure/prun-api/data/production', () => ({
  productionStore: { getBySiteId: () => undefined },
}));
vi.mock('@src/infrastructure/prun-api/data/addresses', () => ({
  getEntityNaturalIdFromAddress: (address?: { id?: string }) => address?.id,
  getSystemLineFromAddress: () => undefined,
}));
vi.mock('@src/infrastructure/prun-api/data/sites', () => ({
  sitesStore: { all: ref(state.sites) },
}));
vi.mock('@src/infrastructure/prun-api/data/storage', () => ({
  storagesStore: { getByAddressableId: () => [], getById: () => undefined },
}));
vi.mock('@src/infrastructure/prun-api/data/stars', () => ({
  starsVersion: ref(0),
  starsStore: {
    all: ref([]),
    getByNaturalId: () => undefined,
    getByPlanetNaturalId: () => undefined,
  },
  getStarNaturalId: () => '',
}));
vi.mock('@src/infrastructure/prun-api/data/stations', () => ({
  stationsStore: { getByNaturalId: () => undefined },
}));
vi.mock('@src/infrastructure/prun-api/data/exchanges', () => ({
  exchangesStore: { getByNaturalId: () => undefined, getByCode: () => undefined },
}));
vi.mock('@src/infrastructure/prun-api/data/warehouses', () => ({
  warehousesStore: { getByEntityNaturalId: () => undefined },
}));
vi.mock('@src/infrastructure/prun-api/data/ships', async () => {
  const { ref } = await import('vue');
  const fetched = ref(true);
  state.shipsFetched = fetched;
  return {
    shipsStore: { all: ref([]), fetched, getById: () => undefined },
  };
});
vi.mock('@src/infrastructure/prun-api/data/blueprints', () => ({
  blueprintsStore: { getByNaturalId: () => undefined },
}));
vi.mock('@src/infrastructure/fio/routes', () => ({
  routesStore: { version: 0 },
}));
vi.mock('@src/infrastructure/fio/orbit', () => ({
  gameNow: () => 1_000_000,
  orbitVersion: ref(0),
  getStationSystem: () => undefined,
  predictPosition: () => undefined,
}));
vi.mock('@src/utils/format', () => ({
  fixed0: (n: number) => String(Math.round(n)),
  fixed02: (n: number) => String(Math.round(n * 100) / 100),
}));

import { useChainPlanning } from './use-chain-planning';
import { splitChainPlanAcrossShips } from './chain-allocation';
import { planChainRoute } from './chain-planner';
import type { DispatchShip } from './utils';
import type { ChainPlannerBase } from './chain-types';

function setBroker(key: string, supply: number) {
  state.supply.set(key, supply);
  state.supplyVersion.value++;
  triggerRef(state.supplyVersion as ReturnType<typeof ref>);
}

function makeShip(id: string, exchangeCode = 'AI1', capacity = 100): DispatchShip {
  return {
    ship: {
      id,
      registration: id,
      name: id,
      address: { id: 'CX' },
      blueprintNaturalId: 'BP',
      condition: 1,
    } as unknown as PrunApi.Ship,
    exchangeCode,
    warehouseStore: { id: `wh-${id}`, items: [] } as unknown as PrunApi.Store,
    cargoStore: {
      id: `cargo-${id}`,
      items: [],
      weightCapacity: capacity,
      volumeCapacity: capacity,
      weightLoad: 0,
      volumeLoad: 0,
    } as unknown as PrunApi.Store,
  } as DispatchShip;
}

function makeBase(
  id: string,
  options?: { resupply?: boolean; days?: number; cxBuy?: boolean },
): ChainPlannerBase {
  const site = { siteId: id, address: { id } } as unknown as PrunApi.Site;
  state.sites.push(site);
  return {
    siteId: id,
    naturalId: id,
    planetName: id,
    site,
    config: {
      days: options?.days ?? 10,
      cxBuy: options?.cxBuy ?? true,
      resupply: options?.resupply ?? false,
    },
  } as ChainPlannerBase;
}

describe('XIT/FLEET/use-chain-planning cxobStore reactivity', () => {
  const scopes: ReturnType<typeof effectScope>[] = [];

  beforeEach(() => {
    state.bills = {};
    state.burns = {};
    state.products = {};
    state.analyses = {};
    state.supply.clear();
    state.supplyVersion.value = 0;
    state.supplyCalls.length = 0;
    state.fitTargetDaysCalls = 0;
    state.estimateCalls = 0;
    state.estimateOk = true;
    state.sites.length = 0;
    state.shipsFetched.value = true;
  });

  afterEach(() => {
    for (const scope of scopes.splice(0)) {
      scope.stop();
    }
  });

  it('ignores unrelated and abundant order books while still capping real shortages', async () => {
    const base = makeBase('A', { resupply: true, days: 2 });
    state.analyses.A = { suppliesCapDays: 20 };
    state.burns.A = {
      burn: { RAT: { input: 2, output: 0, workforce: 0, inventory: 0, daysLeft: 0 } },
    };
    state.bills.A = config => (config.days > 0 ? { RAT: Math.ceil(config.days * 2) } : {});
    const vessel = makeShip('S1', 'AI1', 100);

    const scope = effectScope();
    scopes.push(scope);
    const planning = scope.run(() =>
      useChainPlanning({ ships: () => [vessel], bases: () => [base] }),
    )!;
    await nextTick();
    await Promise.resolve();

    const initialShipPlans = planning.shipPlans.value;
    const initialFitCalls = state.fitTargetDaysCalls;
    const initialEstimateCalls = state.estimateCalls;
    expect(initialShipPlans[0].plan.purchaseBill.RAT).toBe(40);
    expect(initialFitCalls).toBeGreaterThan(0);
    expect(initialEstimateCalls).toBe(1);

    // Unrelated ticker packet should not rerun fitTargetDays or restart flight estimates.
    setBroker('XYZ.IC1', 0);
    await nextTick();
    await Promise.resolve();
    expect(state.fitTargetDaysCalls).toBe(initialFitCalls);
    expect(state.estimateCalls).toBe(initialEstimateCalls);
    expect(planning.shipPlans.value).toBe(initialShipPlans);

    // Abundant supply (>= demand ceiling at 20d = 40) should not rerun or restart either.
    setBroker('RAT.AI1', 500);
    setBroker('RAT.AI1', 1000);
    setBroker('RAT.AI1', Infinity);
    await nextTick();
    await Promise.resolve();
    expect(state.fitTargetDaysCalls).toBe(initialFitCalls);
    expect(state.estimateCalls).toBe(initialEstimateCalls);
    expect(planning.shipPlans.value).toBe(initialShipPlans);

    // Real shortage below needed supply must cap purchaseBill, warn, and re-estimate.
    setBroker('RAT.AI1', 15);
    await nextTick();
    await Promise.resolve();
    expect(state.fitTargetDaysCalls).toBeGreaterThan(initialFitCalls);
    expect(state.estimateCalls).toBeGreaterThan(initialEstimateCalls);
    expect(planning.shipPlans.value[0].plan.purchaseBill.RAT).toBe(15);
    expect(planning.shipPlans.value[0].plan.warnings.some(w => w.includes('RAT'))).toBe(true);

    // Restoring zero supply removes empty stop cleanly.
    setBroker('RAT.AI1', 0);
    await nextTick();
    await Promise.resolve();
    expect(planning.shipPlans.value).toEqual([]);
  });

  it('clears unknown gap warnings without restarting flight estimates when buyGap supply is abundant', async () => {
    const producer = makeBase('P', { days: 10 });
    const consumer = makeBase('C', { days: 10 });
    state.products.P = ['RAT'];
    state.burns.P = {
      burn: { RAT: { input: 0, output: 1, workforce: 0, inventory: 0, daysLeft: Infinity } },
    };
    state.burns.C = {
      burn: { RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 } },
    };
    state.bills.P = {};
    state.bills.C = { RAT: 10 };
    const vessel = makeShip('S1', 'AI1', 100);

    const scope = effectScope();
    scopes.push(scope);
    const planning = scope.run(() =>
      useChainPlanning({
        ships: () => [vessel],
        bases: () => [producer, consumer],
        buyGap: () => true,
      }),
    )!;
    await nextTick();
    await Promise.resolve();

    expect(planning.shipPlans.value[0].plan.warnings.some(w => w.includes('供给未知'))).toBe(true);
    const initialEstimateCalls = state.estimateCalls;

    setBroker('RAT.AI1', 50);
    await nextTick();
    await Promise.resolve();
    expect(planning.shipPlans.value[0].plan.warnings.some(w => w.includes('供给未知'))).toBe(false);
    expect(planning.shipPlans.value[0].plan.purchaseBill.RAT).toBe(10);
    expect(state.estimateCalls).toBe(initialEstimateCalls);

    setBroker('RAT.AI1', 4);
    await nextTick();
    await Promise.resolve();
    expect(planning.shipPlans.value[0].plan.hasUnmetChainDemand).toBe(true);
    expect(planning.shipPlans.value[0].plan.purchaseBill.RAT).toBe(4);
    expect(state.estimateCalls).toBeGreaterThan(initialEstimateCalls);
  });

  it('handles unbounded resupply caps and non-finite supply values without crashing', async () => {
    const base = makeBase('A', { resupply: true, days: 5 });
    state.analyses.A = { suppliesCapDays: Infinity };
    state.burns.A = {
      burn: { RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 } },
    };
    state.bills.A = config => (config.days > 0 ? { RAT: Math.ceil(config.days) } : {});
    const vessel = makeShip('S1', 'AI1', 20);

    const scope = effectScope();
    scopes.push(scope);
    const planning = scope.run(() =>
      useChainPlanning({ ships: () => [vessel], bases: () => [base] }),
    )!;
    await nextTick();
    await Promise.resolve();

    const initialFitCalls = state.fitTargetDaysCalls;
    setBroker('UNRELATED.IC1', 12);
    await nextTick();
    await Promise.resolve();
    expect(state.fitTargetDaysCalls).toBe(initialFitCalls);

    setBroker('RAT.AI1', NaN);
    await nextTick();
    await Promise.resolve();
    expect(planning.shipPlans.value[0].plan.purchaseBill.RAT).toBe(20);

    setBroker('RAT.AI1', 7);
    await nextTick();
    await Promise.resolve();
    expect(planning.shipPlans.value[0].plan.purchaseBill.RAT).toBe(7);

    setBroker('RAT.AI1', Infinity);
    await nextTick();
    await Promise.resolve();
    expect(planning.shipPlans.value[0].plan.purchaseBill.RAT).toBe(20);
  });

  it('never calls cxobStore.getByTicker when splitChainPlanAcrossShips receives marketSupply', () => {
    const base = makeBase('A', { days: 10 });
    state.burns.A = {
      burn: { RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 } },
    };
    state.bills.A = { RAT: 10 };
    const vessel = makeShip('S1', 'AI1', 100);
    const plan = planChainRoute({
      originNaturalId: 'CX',
      capacity: { weight: 100, volume: 100, freeWeight: 100, freeVolume: 100 },
      bases: [base],
    })!;
    state.supply.set('RAT.AI1', 0);
    state.supplyCalls.length = 0;

    const plans = splitChainPlanAcrossShips(plan, [vessel], [base], undefined, undefined, {
      marketSupply: { AI1: { RAT: 6 } },
    });
    expect(state.supplyCalls).toEqual([]);
    expect(plans[0].plan.purchaseBill.RAT).toBe(6);

    const missingPlans = splitChainPlanAcrossShips(plan, [vessel], [base], undefined, undefined, {
      marketSupply: { AI1: {} },
    });
    expect(state.supplyCalls).toEqual([]);
    expect(missingPlans[0].plan.purchaseBill.RAT).toBe(10);
  });

  it('normalizes NaN broker.supply in the direct cxobStore branch of splitChainPlanAcrossShips', () => {
    const producer = makeBase('P', { days: 10 });
    const consumer = makeBase('C', { days: 10 });
    state.products.P = ['RAT'];
    state.burns.P = {
      burn: { RAT: { input: 0, output: 1, workforce: 0, inventory: 0, daysLeft: Infinity } },
    };
    state.burns.C = {
      burn: { RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 } },
    };
    state.bills.P = {};
    state.bills.C = { RAT: 10 };
    const vessel = makeShip('S1', 'AI1', 100);
    const plan = planChainRoute({
      originNaturalId: 'CX',
      capacity: { weight: 100, volume: 100, freeWeight: 100, freeVolume: 100 },
      bases: [producer, consumer],
      buyGap: true,
    })!;

    state.supply.set('RAT.AI1', Number.NaN);
    const plans = splitChainPlanAcrossShips(
      plan,
      [vessel],
      [producer, consumer],
      undefined,
      undefined,
      {
        buyGap: true,
      },
    );
    expect(plans[0].plan.purchaseBill.RAT).toBe(10);
    expect(Number.isNaN(plans[0].plan.purchaseBill.RAT)).toBe(false);
    expect(plans[0].plan.warnings.some(w => w.includes('供给未知'))).toBe(true);
  });

  it('does not retain reusable flight estimate signature when estimate returns ok:false', async () => {
    const producer = makeBase('P', { days: 10 });
    const consumer = makeBase('C', { days: 10 });
    state.products.P = ['RAT'];
    state.burns.P = {
      burn: { RAT: { input: 0, output: 1, workforce: 0, inventory: 0, daysLeft: Infinity } },
    };
    state.burns.C = {
      burn: { RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 } },
    };
    state.bills.P = {};
    state.bills.C = { RAT: 10 };
    const vessel = makeShip('S1', 'AI1', 100);

    state.estimateOk = false;
    const scope = effectScope();
    scopes.push(scope);
    const planning = scope.run(() =>
      useChainPlanning({
        ships: () => [vessel],
        bases: () => [producer, consumer],
        buyGap: () => true,
      }),
    )!;
    await nextTick();
    await Promise.resolve();

    expect(state.estimateCalls).toBe(1);
    expect(planning.flightEstimates.value.get('S1')?.ok).toBe(false);

    // Condition recovers and an abundant supply update triggers baseShipPlans with the same
    // stops and legPayloads signature; the failed signature must not block re-estimation.
    state.estimateOk = true;
    setBroker('RAT.AI1', 50);
    await nextTick();
    await Promise.resolve();

    expect(state.estimateCalls).toBe(2);
    expect(planning.flightEstimates.value.get('S1')?.ok).toBe(true);

    // Stable effectiveMarketSupplyKey path ('a' -> 'a') keeps shipPlans reference and skips re-estimation.
    const afterRecoveryPlans = planning.shipPlans.value;
    setBroker('RAT.AI1', 60);
    await nextTick();
    await Promise.resolve();
    expect(planning.shipPlans.value).toBe(afterRecoveryPlans);
    expect(state.estimateCalls).toBe(2);

    // Force baseShipPlans to genuinely recompute ('a' -> 'u' restores the unknown-supply warning)
    // while keeping stops and legPayloads identical; exercises the planSignature dedup branch.
    state.supply.delete('RAT.AI1');
    state.supplyVersion.value++;
    triggerRef(state.supplyVersion as ReturnType<typeof ref>);
    await nextTick();
    await Promise.resolve();
    expect(planning.shipPlans.value).not.toBe(afterRecoveryPlans);
    expect(planning.shipPlans.value[0].plan.warnings.some(w => w.includes('供给未知'))).toBe(true);
    expect(state.estimateCalls).toBe(2);
  });
});
