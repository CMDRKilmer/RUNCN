// Real FLEET planning, native RT, ACT completion and legacy trigger migration regressions.
// Usage: node --experimental-strip-types scripts/verify-fleet-contracts.mjs.
// Exit 0 = PASS (last line PASS n/n); assertions fail with exit 1.
// Game stores, transport and windows are fixtures. Hook lifecycle cases defer the estimator; flight models have separate regressions.
// Native RT merge cases check flight duration and resupply snapshots against fixture route payloads.
// Native RT writer cases check preflight, material step limits and skipping edits for matching responses.
// The fill-inventory cases cover how a ship's fitted days become each base's planned days.
// Resupply cases check the rounded bill against actual warehouse headroom.
// CX BURN cases cover deduplicating route bases and replacing their inventory with CX stock.
// This does not execute browser actions or contact a server.
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { effectScope, nextTick, ref } from 'vue';
register('./lib/fleet-loader.mjs', import.meta.url);
const {
  fixture,
  userData,
  userDataStore,
  sitesStore,
  shipsStore,
  starsStore,
  routesVersion,
  flightsStore,
  windows,
  estimation,
  socketMessages,
  dispatchForce,
  dispatchActionAck,
} = await import('./lib/fleet-stub.mjs');
const { collectChainPlanningSnapshot } = await import('../src/features/XIT/FLEET/chain-data.ts');
const { computeChainPlan } = await import('../src/features/XIT/FLEET/chain-plan-core.ts');
const { useChainPlanning } = await import('../src/features/XIT/FLEET/use-chain-planning.ts');
const { computeLoopPlan } = await import('../src/features/XIT/FLEET/use-chain-loop-planning.ts');
const { clampTargetDays, fitResupplyDays } =
  await import('../src/features/XIT/FLEET/supplies-cap.ts');
const { planChainRoute } = await import('../src/features/XIT/FLEET/chain-planner.ts');
const { planFastestChainSegments, splitChainPlanAcrossShips } =
  await import('../src/features/XIT/FLEET/chain-allocation.ts');
const { buildNativeWaypoints, editableNativeSteps, legLoadWeight } =
  await import('../src/features/XIT/FLEET/native-route-plan.ts');
const { completeActionPackage } = await import('../src/features/XIT/ACT/action-completion.ts');
const { migrateUserData } = await import('../src/store/user-data-migrations.ts');
const storage = new Map();
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
};
const {
  collectNativeRoutes,
  matchRunningRoutes,
  mergeRouteRecord,
  recordsToRemoveAfterDelete,
  routeProgressText,
  routeReturnArrowState,
  routeStopStates,
  withoutRouteDefinition,
} = await import('../src/features/XIT/FLEET/native-route-game.ts');
const { parseRouteStatus } = await import('../src/features/XIT/FLEET/native-route-rte.ts');
const { ensureGameRouteDefinitions, gameRouteDefinitions } =
  await import('../src/features/XIT/FLEET/native-route-live.ts');
const { exchangeBurn } = await import('../src/features/XIT/BURN/burn-totals.ts');
const { openExchangeBurnAct, openExchangeBurnGenerator } =
  await import('../src/features/XIT/BURN/exchange-burn-actions.ts');
const {
  billShortfall,
  cxShortfallPackage,
  nativeRouteOriginBill,
  nativeRoutePlannedPurchasePackage,
  nativeRoutePurchasePackage,
  nativeRouteUsableDays,
} = await import('../src/features/XIT/FLEET/native-route-purchase.ts');
const {
  fuelPerRound,
  roundBill,
  billWeightVolume,
  stockingRoundsMax,
  sustainRounds,
  fullLoadUsableDays,
  netDailyBundle,
  loopStockingBill,
  loopSustain,
  loopEligibility,
} = await import('../src/features/XIT/FLEET/native-route-loop.ts');
const { shipFuelRemainingFor } = await import('../src/features/XIT/FTC/ship-fuel.ts');
const {
  checkNativeRoute,
  planNativeRouteCargoUpdate,
  socketAssignRoute,
  socketEditStep,
  socketEditRefuelStep,
  socketGetRoutes,
  updateNativeRouteCargo,
  writeNativeRouteBySocket,
} = await import('../src/features/XIT/FLEET/native-route-socket.ts');
let passes = 0;
async function check(name, fn) {
  userData.actionPackages = [];
  userData.triggers = [];
  Object.assign(fixture, {
    bills: {},
    burns: {},
    products: {},
    supply: {},
    ships: {},
    stores: {},
    production: {},
    analyses: {},
    materials: {},
    stations: {},
    stationSystems: {},
    exchanges: {},
    warehouses: {},
    addresses: {},
    bodyPositions: {},
    gateways: [],
    gatewayConnections: [],
    bundledNeighbors: {},
    shortestPaths: {},
  });
  starsStore.all.value = [];
  routesVersion.value++;
  storage.clear();
  windows.length = 0;
  estimation.calls = [];
  estimation.pending = null;
  estimation.result = null;
  estimation.matrixCalls = [];
  estimation.matrixPending = null;
  estimation.matrixResult = null;
  shipsStore.fetched.value = true;
  shipsStore.all.value = [];
  sitesStore.all.value = [];
  flightsStore.all.value = [];
  await fn();
  passes++;
  console.log(`PASS ${name}`);
}
const capacity = { weight: 100, volume: 100, freeWeight: 100, freeVolume: 100 };
function bases() {
  return ['A', 'B'].map(id => {
    const site = { siteId: id, address: { id } };
    sitesStore.all.value.push(site);
    fixture.bills[id] = { RAT: 10 };
    fixture.burns[id] = {
      burn: { RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 } },
    };
    return { siteId: id, naturalId: id, planetName: id, site, config: { days: 10, cxBuy: true } };
  });
}
const ship = (id, items = []) => ({
  ship: { id, registration: id, name: id, address: { id: 'CX' } },
  exchangeCode: 'AI1',
  warehouseStore: { id: 'warehouse', items },
  cargoStore: {
    id: `cargo-${id}`,
    items: [],
    weightCapacity: 100,
    volumeCapacity: 100,
    weightLoad: 0,
    volumeLoad: 0,
  },
});
await check('native RT merges warehouse stops only for a repeating route', () => {
  const plan = {
    originNaturalId: 'CX',
    cxBill: { RAT: 14 },
    purchaseBill: { RAT: 10 },
    originPickup: { RAT: 4 },
    finalUnload: { FE: 3 },
    stops: [
      {
        naturalId: 'A',
        unloadCx: {},
        unloadChain: new Map(),
        load: new Map([['RAT', { amount: 2 }]]),
      },
      {
        naturalId: 'B',
        unloadCx: { RAT: 14 },
        unloadChain: new Map([['RAT', { amount: 2 }]]),
        load: new Map([['FE', { amount: 3 }]]),
      },
    ],
  };
  assert.deepEqual(buildNativeWaypoints(plan), [
    { location: 'CX', steps: [{ kind: 'load', ticker: 'RAT', amount: 14 }] },
    { location: 'A', steps: [{ kind: 'load', ticker: 'RAT', amount: 2 }] },
    {
      location: 'B',
      steps: [
        { kind: 'unload', ticker: 'RAT', amount: 16 },
        { kind: 'load', ticker: 'FE', amount: 3 },
      ],
    },
    { location: 'CX', steps: [{ kind: 'unload', ticker: 'FE', amount: 3 }] },
  ]);
  assert.deepEqual(buildNativeWaypoints({ ...plan, finalUnload: {} }).at(-1), {
    location: 'CX',
    steps: [],
  });
  const loop = buildNativeWaypoints(plan, false, true);
  assert.deepEqual(
    loop.map(x => x.location),
    ['CX', 'A', 'B'],
  );
  assert.deepEqual(loop[0].steps, [
    { kind: 'unload', ticker: 'FE', amount: 3, minimum: 0 },
    { kind: 'load', ticker: 'RAT', amount: 14 },
  ]);
  const emptyLoop = buildNativeWaypoints(plan, true, true);
  assert.equal(emptyLoop[0].steps[0].kind, 'unload-all');
  assert.deepEqual(editableNativeSteps(emptyLoop[0].steps), loop[0].steps);
  assert.throws(() => buildNativeWaypoints({ ...plan, hasUnmetChainDemand: true }));
  const procurement = nativeRoutePlannedPurchasePackage(ship('S'), plan);
  assert.deepEqual(
    procurement.actions.map(x => x.type),
    ['CX Buy'],
  );
  assert.deepEqual(procurement.actions[0].cxInvReserve, { RAT: 4 });
  assert.deepEqual(procurement.groups[0].materials, { RAT: 10 });
});
await check('native RT clears the hold only when no cargo is meant for a later stop', () => {
  const plan = {
    originNaturalId: 'CX',
    cxBill: { H2O: 100, O: 5 },
    finalUnload: { H2O: 60, FE: 4 },
    stops: [
      {
        naturalId: 'A',
        unloadCx: {},
        unloadChain: new Map(),
        load: new Map([['H2O', { amount: 60 }]]),
      },
      {
        naturalId: 'B',
        unloadCx: { H2O: 100, O: 5 },
        unloadChain: new Map(),
        load: new Map([['FE', { amount: 4 }]]),
      },
    ],
  };
  const fixed = buildNativeWaypoints(plan);
  const optimized = buildNativeWaypoints(plan, true);
  assert.deepEqual(
    optimized.map(x => x.location),
    ['CX', 'A', 'B', 'CX'],
  );
  assert.deepEqual(optimized[2].steps, fixed[2].steps);
  assert.equal(optimized[3].steps[0].kind, 'unload-all');
  assert.deepEqual(
    optimized.map(x => editableNativeSteps(x.steps)),
    fixed.map(x => x.steps),
  );

  plan.stops[1].unloadChain.set('H2O', { amount: 60 });
  plan.finalUnload = { FE: 4 };
  const allToB = buildNativeWaypoints(plan, true);
  assert.deepEqual(allToB[2].steps, [
    {
      kind: 'unload-all',
      planned: [
        { kind: 'unload', ticker: 'H2O', amount: 160 },
        { kind: 'unload', ticker: 'O', amount: 5 },
      ],
    },
    { kind: 'load', ticker: 'FE', amount: 4 },
  ]);
  assert.ok(buildNativeWaypoints(plan).every(x => x.steps.every(s => s.kind !== 'unload-all')));

  for (const loop of [false, true]) {
    const bounded = buildNativeWaypoints(plan, true, loop, true);
    assert.deepEqual(bounded, [
      {
        location: 'CX',
        steps: [
          ...(loop ? [{ kind: 'unload', ticker: 'FE', amount: 4, minimum: 0 }] : []),
          { kind: 'load', ticker: 'H2O', amount: 100, minimum: 0 },
          { kind: 'load', ticker: 'O', amount: 5, minimum: 0 },
        ],
      },
      { location: 'A', steps: [{ kind: 'load', ticker: 'H2O', amount: 60, minimum: 0 }] },
      {
        location: 'B',
        steps: [
          { kind: 'unload', ticker: 'H2O', amount: 160, minimum: 0 },
          { kind: 'unload', ticker: 'O', amount: 5, minimum: 0 },
          { kind: 'load', ticker: 'FE', amount: 4, minimum: 0 },
        ],
      },
      ...(loop
        ? []
        : [{ location: 'CX', steps: [{ kind: 'unload', ticker: 'FE', amount: 4, minimum: 0 }] }]),
    ]);
    assert.deepEqual(
      bounded.map(x => editableNativeSteps(x.steps)),
      bounded.map(x => x.steps),
    );
  }
});

await check('native RT legs use the load carried after each stop', () => {
  const plan = {
    loadOnDeparture: { weight: 12 },
    loadOnReturn: { weight: 7 },
    stops: [
      { naturalId: 'A', loadOnDeparture: { weight: 9 } },
      { naturalId: 'B', loadOnDeparture: { weight: 5 } },
    ],
  };
  // 航点 = 出发地 + 2 站 + 归航 ⇒ 3 段：出发装载 / 首站离站 / 归航舱载。
  assert.deepEqual(
    [1, 2, 3].map(index => legLoadWeight(plan, index, 3)),
    [12, 9, 7],
  );
});
await check('market cap changes every downstream bill and cargo snapshot', () => {
  fixture.supply['RAT.AI1'] = 10;
  const plan = planChainRoute({
    originNaturalId: 'CX',
    capacity,
    bases: bases(),
    exchangeCode: 'AI1',
  });
  assert.deepEqual(plan.purchaseBill, { RAT: 10 });
  assert.deepEqual(plan.cxBill, { RAT: 10 });
  assert.equal(
    plan.stops.reduce((n, stop) => n + (stop.unloadCx.RAT ?? 0), 0),
    10,
  );
  assert.equal(plan.loadOnDeparture.weight, 10);
  assert.equal(plan.loadOnReturn.weight, 0);
});
await check('zero supply removes empty stops, unknown supply preserves demand', () => {
  const bs = bases();
  fixture.supply['RAT.AI1'] = 0;
  assert.equal(
    planChainRoute({ originNaturalId: 'CX', capacity, bases: bs, exchangeCode: 'AI1' }).stops
      .length,
    0,
  );
  fixture.supply = {};
  assert.equal(
    planChainRoute({ originNaturalId: 'CX', capacity, bases: bs, exchangeCode: 'AI1' }).cxBill.RAT,
    20,
  );
});
await check('two ships reserve a shared warehouse only once', () => {
  const bs = bases();
  const items = [{ quantity: { material: { ticker: 'RAT' }, amount: 10 } }];
  const ships = [ship('S1', items), ship('S2', items)];
  const plan = planChainRoute({ originNaturalId: 'CX', capacity, bases: bs });
  const plans = splitChainPlanAcrossShips(plan, ships, bs, undefined, [['A'], ['B']]);
  assert.equal(
    plans.reduce((n, p) => n + (p.plan.originPickup.RAT ?? 0), 0),
    10,
  );
  assert.equal(
    plans.reduce((n, p) => n + (p.plan.purchaseBill.RAT ?? 0), 0),
    10,
  );
});
await check('successful retained package removes only one-shot triggers', () => {
  const pkg = { global: { name: 'Unload at A' }, groups: [], actions: [] };
  userData.actionPackages.push(pkg);
  userData.triggers.push(
    { id: 'one', packageName: pkg.global.name, autoDelete: true },
    { id: 'keep', packageName: pkg.global.name },
  );
  completeActionPackage(pkg);
  assert.equal(userData.actionPackages.length, 1);
  assert.deepEqual(
    userData.triggers.map(x => x.id),
    ['keep'],
  );
});
await check('upgrade disables generated FLEET triggers and preserves ordinary arrivals', () => {
  const arrival = {
    enabled: true,
    event: { type: 'FLIGHT_ENDED', ship: 'S', planet: 'A' },
    autoDelete: true,
  };
  const triggers = [
    { ...arrival, name: 'Edited label', packageName: '1 A Loop S 1234567890' },
    { ...arrival, name: 'A 环线站', packageName: 'A Loop S' },
    { ...arrival, name: '2 CX 归航卸货', packageName: '2 Chain Return S 1234567890' },
    { ...arrival, name: '到港卸货', packageName: 'A Unload' },
    { ...arrival, name: 'Custom Loop', packageName: 'A Loop S' },
    { ...arrival, name: 'B 环线站', packageName: 'B Loop S', autoDelete: false },
    { ...arrival, name: 'B 环线站', packageName: 'B Loop S', event: { type: 'INTERVAL' } },
  ];
  const packages = triggers.map(x => ({ global: { name: x.packageName } }));
  const data = {
    migrations: migrateUserData({}).migrations.filter(x => !x.includes('legacy FLEET')),
    triggers,
    chainRuns: { S: { stops: [{ pkgName: triggers[0].packageName }] } },
    actionPackages: packages,
  };
  migrateUserData(data);
  assert.deepEqual(
    triggers.map(x => x.enabled),
    [false, false, false, true, true, true, true],
  );
  assert.deepEqual(data.actionPackages, packages);
  assert.equal(data.actionPackages.length, 7);
});
await check('a captured plan remains reproducible after live data changes', () => {
  const bs = bases();
  const snapshot = collectChainPlanningSnapshot({
    originNaturalId: 'CX',
    capacity,
    bases: bs,
    originStock: { RAT: 5 },
  });
  const before = structuredClone(snapshot);
  const first = computeChainPlan(snapshot, String);
  fixture.bills.A.RAT = 999;
  fixture.burns.A.burn.RAT.inventory = 999;
  fixture.supply['RAT.AI1'] = 0;
  bs[0].config.days = 999;
  assert.deepEqual(computeChainPlan(snapshot, String), first);
  assert.deepEqual(snapshot, before);
  assert.equal(first.cxBill.RAT, 20);
  assert.equal(first.originPickup.RAT, 5);
});
await check('snapshot projection includes started production and arrival consumption', () => {
  const bs = bases().slice(0, 1);
  bs[0].config.days = 0;
  fixture.bills.A = {};
  fixture.products.A = ['RAW'];
  fixture.burns.A = {
    burn: { RAW: { input: 1, output: 2, workforce: 0, inventory: 3, daysLeft: Infinity } },
  };
  fixture.production.A = [
    {
      capacity: 1,
      orders: [
        {
          started: { timestamp: 1_000_000 },
          completion: { timestamp: 4_600_000 },
          duration: { millis: 3_600_000 },
          halted: false,
          recurring: false,
          inputs: [],
          outputs: [{ material: { ticker: 'RAW' }, amount: 10 }],
        },
      ],
    },
  ];
  const snapshot = collectChainPlanningSnapshot({
    originNaturalId: 'CX',
    capacity,
    bases: bs,
    arrivalHoursByNaturalId: new Map([['A', 1]]),
  });
  assert.equal(snapshot.bases[0].projectedStock.RAW, 13 - 1 / 24);
  assert.equal(computeChainPlan(snapshot, String).finalUnload.RAW, 12);
  assert.equal(fixture.burns.A.burn.RAW.output, 2);
});
await check('snapshot projection schedules recurring copies after the batch ends', () => {
  const bs = bases().slice(0, 1);
  bs[0].config.days = 0;
  fixture.bills.A = {};
  fixture.products.A = ['RAT'];
  fixture.burns.A = {
    burn: { RAT: { input: 0, output: 1, workforce: 0, inventory: 0, daysLeft: Infinity } },
  };
  // 两槽位：非循环订单到 1,010,000 结束；循环订单到 1,020,000 结束。
  // 循环副本只能从 1,020,000 开始。若提前占用 1,010,000 释放的槽位，
  // 会在 1,130,000 结算，早于实际的 1,140,000。
  fixture.production.A = [
    {
      capacity: 2,
      orders: [
        {
          started: { timestamp: 900_000 },
          completion: { timestamp: 1_010_000 },
          duration: { millis: 110_000 },
          halted: false,
          recurring: false,
          inputs: [],
          outputs: [{ material: { ticker: 'OTH' }, amount: 5 }],
        },
        {
          started: { timestamp: 900_000 },
          completion: { timestamp: 1_020_000 },
          duration: { millis: 120_000 },
          halted: false,
          recurring: true,
          inputs: [],
          outputs: [{ material: { ticker: 'RAT' }, amount: 120 }],
        },
      ],
    },
  ];
  const projectedRat = ms =>
    collectChainPlanningSnapshot({
      originNaturalId: 'CX',
      capacity,
      bases: bs,
      arrivalHoursByNaturalId: new Map([['A', ms / 3_600_000]]),
    }).bases[0].projectedStock.RAT;
  // 空闲槽位提前 10 秒释放，循环副本仍须等前一批结束。
  assert.equal(projectedRat(135_000), 120);
  assert.equal(projectedRat(140_000), 240);
});

await check(
  'chain allocation prioritizes the most urgent downstream without mutating input',
  () => {
    const mat = (input, output, inventory, daysLeft) => ({
      input,
      output,
      workforce: 0,
      inventory,
      daysLeft,
    });
    const base = (naturalId, burn, products, bill, projectedStock) => ({
      naturalId,
      planetName: naturalId,
      days: 15,
      cxBuy: true,
      burn,
      products,
      bill,
      projectedStock,
      daysUntilFull: 5,
    });
    const snapshot = {
      originNaturalId: 'CX',
      capacity,
      originStock: {},
      purchaseStock: {},
      planetRanks: { A: 0, B: 1, C: 2 },
      materials: { RAW: { weight: 1, volume: 1 } },
      consumers: new Map([['RAW', ['B', 'C']]]),
      bases: [
        base('A', { RAW: mat(0, 10, 20, Infinity) }, ['RAW'], {}, { RAW: 20 }),
        base('B', { RAW: mat(1, 0, 0, 5) }, [], { RAW: 15 }, { RAW: 0 }),
        base('C', { RAW: mat(1, 0, 0, 1) }, [], { RAW: 15 }, { RAW: 0 }),
      ],
    };
    const before = structuredClone(snapshot);
    const plan = computeChainPlan(snapshot, String);
    assert.equal(plan.stops.find(x => x.naturalId === 'C').unloadChain.get('RAW').amount, 15);
    assert.equal(plan.stops.find(x => x.naturalId === 'B').unloadChain.get('RAW').amount, 5);
    assert.deepEqual(plan.purchaseBill, {});
    assert.deepEqual(snapshot, before);
  },
);
await check('manual ordering allocates cargo only along surviving forward edges', () => {
  const producer = (naturalId, daysUntilFull, units) => ({
    naturalId,
    planetName: naturalId,
    days: 1,
    cxBuy: true,
    burn: { RAW: { input: 0, output: units, workforce: 0, inventory: units } },
    products: ['RAW'],
    bill: {},
    projectedStock: { RAW: units },
    daysUntilFull,
  });
  const consumer = (naturalId, daysLeft) => ({
    naturalId,
    planetName: naturalId,
    days: 1,
    cxBuy: true,
    burn: { RAW: { input: 10, output: 0, workforce: 0, inventory: 0, daysLeft } },
    products: [],
    bill: { RAW: 10 },
    projectedStock: {},
    daysUntilFull: Infinity,
  });
  const snapshot = {
    originNaturalId: 'CX',
    capacity,
    originStock: {},
    purchaseStock: {},
    manualBaseOrder: true,
    planetRanks: { A: 0, B: 1, C: 2, D: 3 },
    materials: { RAW: { weight: 1, volume: 1 } },
    consumers: new Map([['RAW', ['B', 'D']]]),
    bases: [producer('A', 5, 10), consumer('B', 0), producer('C', 1, 10), consumer('D', 1)],
  };
  const plan = computeChainPlan(snapshot, String);
  assert.deepEqual(
    plan.stops.map(stop => stop.naturalId),
    ['A', 'B', 'C', 'D'],
  );
  assert.equal(plan.stops[1].unloadChain.get('RAW').amount, 10);
  assert.equal(plan.stops[3].unloadChain.get('RAW').amount, 10);
  assert.equal(plan.hasUnmetChainDemand, undefined);

  snapshot.bases[0] = producer('A', 5, 4);
  const shortfall = computeChainPlan(snapshot, String);
  assert.equal(shortfall.stops[1].unloadChain.get('RAW').amount, 4);
  assert.equal(shortfall.hasUnmetChainDemand, true);

  // D is urgent and A has pickup priority, but only A can serve B.
  snapshot.bases = [producer('A', 1, 10), consumer('B', 1), producer('C', 5, 10), consumer('D', 0)];
  const constrained = computeChainPlan(snapshot, String);
  assert.deepEqual(
    constrained.stops.map(stop => stop.naturalId),
    ['A', 'B', 'C', 'D'],
  );
  assert.equal(constrained.stops[1].unloadChain.get('RAW').amount, 10);
  assert.equal(constrained.stops[3].unloadChain.get('RAW').amount, 10);
  assert.equal(constrained.hasUnmetChainDemand, undefined);

  // C has no forward consumer. Pick up its output for the return leg.
  snapshot.bases.pop();
  snapshot.consumers.set('RAW', ['B']);
  const returning = computeChainPlan(snapshot, String);
  assert.deepEqual(
    returning.stops.map(stop => stop.naturalId),
    ['A', 'B', 'C'],
  );
  assert.equal(returning.finalUnload.RAW, 10);
});
await check('equal planet ranks keep stable frontier ordering', () => {
  const raw = { input: 0, output: 1, workforce: 0, inventory: 20, daysLeft: Infinity };
  const need = { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 };
  const base = (id, burn, products, bill) => ({
    naturalId: id,
    planetName: id,
    days: 1,
    cxBuy: true,
    burn,
    products,
    bill,
    projectedStock: Object.fromEntries(
      Object.entries(burn).map(([ticker, mat]) => [ticker, mat.inventory]),
    ),
    daysUntilFull: Infinity,
  });
  const snapshot = {
    originNaturalId: 'CX',
    capacity,
    originStock: {},
    purchaseStock: {},
    planetRanks: { A: 0, B: 0, C: 0 },
    materials: { RAW: { weight: 1, volume: 1 }, RAT: { weight: 1, volume: 1 } },
    consumers: new Map([['RAW', ['B']]]),
    bases: [
      base('B', { RAW: need }, [], { RAW: 1 }),
      base('A', { RAW: raw }, ['RAW'], {}),
      base('C', { RAT: need }, [], { RAT: 1 }),
    ],
  };
  assert.deepEqual(
    computeChainPlan(snapshot, String).stops.map(x => x.naturalId),
    ['A', 'C', 'B'],
  );
});
await check('combined planning retains stops for ships at another exchange', async () => {
  const bs = bases();
  const ships = [ship('S1'), ship('S2')];
  ships[0].cargoStore.weightCapacity = ships[0].cargoStore.volumeCapacity = 10;
  ships[1].cargoStore.weightCapacity = ships[1].cargoStore.volumeCapacity = 10;
  ships[1].exchangeCode = 'NC1';
  fixture.supply['RAT.AI1'] = 0;
  fixture.supply['RAT.NC1'] = 10;
  const scope = effectScope();
  const planning = scope.run(() => useChainPlanning({ ships: () => ships, bases: () => bs }));
  assert.equal(planning.basePlan.value.stops.length, 2);
  assert.equal(planning.shipPlans.value.length, 1);
  assert.ok(planning.shipPlans.value.length > 0);
  assert.equal(planning.shipPlans.value.find(x => x.ship.ship.id === 'S2').plan.cxBill.RAT, 10);
  scope.stop();
  await nextTick();
});
await check('fastest split reverses ship order and breaks ties on total flight time', () => {
  const cap = { freeWeight: 1, freeVolume: 1 };
  const sizes = [
    { weight: 1, volume: 1 },
    { weight: 1, volume: 1 },
  ];
  const allocation = planFastestChainSegments({
    capacities: [cap, cap],
    stopSizes: sizes,
    timings: [
      { outbound: [8, 3], inbound: [2, 7], between: [undefined] },
      { outbound: [0.5, 5], inbound: [0.5, 2], between: [undefined] },
    ],
  });
  assert.deepEqual(allocation, {
    ranges: [
      { start: 1, end: 2 },
      { start: 0, end: 1 },
    ],
    hours: [10, 1],
  });
  const missing = planFastestChainSegments({
    capacities: [cap, cap],
    stopSizes: sizes,
    timings: [
      { outbound: [undefined, 3], inbound: [2, 7], between: [undefined] },
      { outbound: [0.5, undefined], inbound: [0.5, 2], between: [undefined] },
    ],
  });
  assert.deepEqual(missing, allocation);
  const oversized = planFastestChainSegments({
    capacities: [cap, cap],
    stopSizes: [sizes[0], { weight: 1, volume: 2 }],
    timings: [
      { outbound: [8, 3], inbound: [2, 7], between: [1] },
      { outbound: [0.5, 5], inbound: [0.5, 2], between: [1] },
    ],
  });
  assert.equal(oversized, undefined);
});
await check(
  'ring planning uses each origin and applies the faster order with partial estimates',
  async () => {
    const bs = bases();
    const items = [{ quantity: { material: { ticker: 'RAT' }, amount: 10 } }];
    const ships = [ship('S1', items), ship('S2', items)];
    for (const vessel of ships) {
      vessel.cargoStore.weightCapacity = vessel.cargoStore.volumeCapacity = 10;
      vessel.ship.address.id = `CX-${vessel.ship.id}`;
    }
    estimation.result = input => ({
      ok: false,
      legs: [
        { ok: true, hours: 5 },
        { ok: false, hours: 0 },
        { ok: true, hours: 5 },
      ],
      endpointHours: input.includeEndpointHours
        ? input.ship.id === 'S1'
          ? { outbound: [5, 1], inbound: [5, 1] }
          : { outbound: [1, 5], inbound: [1, 5] }
        : undefined,
    });
    const scope = effectScope();
    try {
      const planning = scope.run(() => useChainPlanning({ ships: () => ships, bases: () => bs }));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(
        estimation.calls.filter(call => call.includeEndpointHours).map(call => call.origin),
        ['CX-S1', 'CX-S2'],
      );
      assert.deepEqual(
        planning.shipPlans.value.map(p => [p.ship.ship.id, p.plan.stops[0].naturalId]),
        [
          ['S2', 'A'],
          ['S1', 'B'],
        ],
      );
      assert.equal(planning.shipPlans.value[0].plan.originPickup.RAT, 10);
      assert.equal(planning.shipPlans.value[1].plan.purchaseBill.RAT, 10);
    } finally {
      scope.stop();
      await nextTick();
    }
  },
);
await check(
  'chain selection fits each ship without using dispatch assignments or days',
  async () => {
    const bs = bases();
    for (const base of bs) {
      base.config.resupply = true;
      base.config.days = 2;
      fixture.analyses[base.siteId] = { suppliesCapDays: 40 };
      fixture.bills[base.siteId] = config =>
        config.days > 0 ? { RAT: Math.ceil(Math.min(config.days, 40)) } : {};
    }
    const first = ship('S1');
    first.cargoStore.volumeCapacity = 35;
    first.cargoStore.volumeLoad = 5;
    const second = ship('S2');
    second.cargoStore.weightCapacity = 32;
    second.cargoStore.weightLoad = 2;
    const selected = ref([first]);
    const scope = effectScope();
    try {
      const planning = scope.run(() =>
        useChainPlanning({ ships: () => selected.value, bases: () => bs }),
      );
      const days = () => planning.shipPlans.value.flatMap(p => p.plan.stops.map(stop => stop.days));
      assert.deepEqual(days(), [15, 15]);
      selected.value = [first, second];
      await nextTick();
      assert.deepEqual(days(), [30, 30]);
      assert.ok(planning.shipPlans.value.every(p => !p.plan.overCapacity));
      selected.value = [
        { ...first, cargoStore: { ...first.cargoStore, volumeCapacity: 10 } },
        second,
      ];
      await nextTick();
      assert.deepEqual(days(), [15, 15]);
      assert.deepEqual(
        planning.shipPlans.value.map(p => p.ship.ship.id),
        ['S2'],
      );
      assert.deepEqual(
        bs.map(base => [base.config.ship, base.config.days]),
        [
          [undefined, 2],
          [undefined, 2],
        ],
      );
    } finally {
      scope.stop();
      await nextTick();
    }
  },
);
await check('capacity fitting can assign complementary ships in reverse order', () => {
  const bs = bases();
  for (const base of bs) {
    base.config.resupply = true;
    fixture.analyses[base.siteId] = { suppliesCapDays: 1 };
    const ticker = base.siteId === 'A' ? 'HEAVY' : 'BULKY';
    fixture.bills[base.siteId] = config => (config.days > 0 ? { [ticker]: 1 } : {});
  }
  fixture.materials.HEAVY = { weight: 2, volume: 1 };
  fixture.materials.BULKY = { weight: 1, volume: 2 };
  const ships = [ship('S1'), ship('S2')];
  Object.assign(ships[0].cargoStore, { weightCapacity: 1, volumeCapacity: 2 });
  Object.assign(ships[1].cargoStore, { weightCapacity: 2, volumeCapacity: 1 });
  const scope = effectScope();
  try {
    const planning = scope.run(() => useChainPlanning({ ships: () => ships, bases: () => bs }));
    assert.deepEqual(
      planning.shipPlans.value.map(p => [
        p.ship.ship.id,
        p.plan.stops[0].naturalId,
        p.plan.stops[0].days,
      ]),
      [
        ['S2', 'A', 1],
        ['S1', 'B', 1],
      ],
    );
  } finally {
    scope.stop();
  }
});
await check(
  'capacity fitting lowers targets that exhaust a producer’s transferable stock',
  async () => {
    const bs = bases();
    for (const base of bs) {
      base.config.resupply = true;
      fixture.analyses[base.siteId] = { suppliesCapDays: 40 };
    }
    fixture.products.A = ['RAT'];
    fixture.burns.A.burn.RAT = {
      input: 1,
      output: 2,
      workforce: 0,
      inventory: 10,
      daysLeft: Infinity,
    };
    fixture.bills.A = {};
    fixture.bills.B = config => (config.days > 0 ? { RAT: Math.ceil(config.days) } : {});
    const ships = ref([ship('S1')]);
    estimation.result = input => ({
      ok: input.includeEndpointHours === true,
      legs: [
        { ok: true, hours: 1 },
        { ok: true, hours: 10 },
        { ok: true, hours: 1 },
      ],
      endpointHours: input.includeEndpointHours ? { outbound: [1, 1], inbound: [1, 1] } : undefined,
    });
    const scope = effectScope();
    try {
      const planning = scope.run(() =>
        useChainPlanning({ ships: () => ships.value, bases: () => bs }),
      );
      const stops = planning.shipPlans.value.flatMap(p => p.plan.stops);
      const consumer = stops.find(stop => stop.naturalId === 'B');
      assert.equal(consumer?.days, 5);
      assert.equal(consumer?.unloadChain.get('RAT')?.amount, 5);
      ships.value.push(ship('S2'));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(planning.allocStatus.value, 'ready');
      assert.equal(planning.shipPlans.value.length, 1);
      assert.equal(planning.shipPlans.value[0].plan.stops[1].unloadChain.get('RAT').amount, 5);
    } finally {
      scope.stop();
    }
  },
);
await check('fitting counts clipped deliveries without rejecting clipped surplus returns', () => {
  const bs = bases();
  for (const base of bs) {
    base.config.resupply = true;
    fixture.analyses[base.siteId] = { suppliesCapDays: 40 };
  }
  fixture.products.A = ['RAT'];
  fixture.burns.A.burn.RAT = { input: 0, output: 2, workforce: 0, inventory: 100 };
  fixture.bills.A = {};
  fixture.bills.B = config => (config.days > 0 ? { RAT: Math.ceil(config.days) } : {});
  const vessel = ship('S');
  Object.assign(vessel.cargoStore, { weightCapacity: 10, volumeCapacity: 10 });
  const scope = effectScope();
  try {
    const planning = scope.run(() => useChainPlanning({ ships: () => [vessel], bases: () => bs }));
    const plan = planning.shipPlans.value[0].plan;
    assert.equal(plan.stops[0].clipped, true);
    assert.equal(plan.hasUnmetChainDemand, undefined);
    assert.equal(plan.stops[1].days, 10);
    assert.equal(plan.stops[1].unloadChain.get('RAT').amount, 10);
  } finally {
    scope.stop();
  }
});
await check('return surplus leaves room for deliveries picked up at later stops', () => {
  const bs = ['A', 'B', 'C', 'D'].map(id => {
    const site = { siteId: id, address: { id } };
    sitesStore.all.value.push(site);
    fixture.analyses[id] = { suppliesCapDays: 30 };
    return {
      siteId: id,
      naturalId: id,
      planetName: id,
      site,
      config: { days: 5, resupply: true, cxBuy: true },
    };
  });
  fixture.products.A = ['Z'];
  fixture.products.B = ['X'];
  fixture.burns.A = { burn: { Z: { input: 1, output: 2, workforce: 0, inventory: 20 } } };
  fixture.burns.B = { burn: { X: { input: 0, output: 1, workforce: 0, inventory: 100 } } };
  fixture.burns.C = { burn: { Z: { input: 1, output: 0, workforce: 0, inventory: 0 } } };
  fixture.burns.D = { burn: { X: { input: 0.5, output: 0, workforce: 0, inventory: 0 } } };
  fixture.bills.C = config => (config.days > 0 ? { Z: Math.ceil(config.days) } : {});
  fixture.bills.D = config => (config.days > 0 ? { X: Math.ceil(config.days / 2) } : {});
  const vessel = ship('S');
  Object.assign(vessel.cargoStore, { weightCapacity: 15, volumeCapacity: 15 });

  const fiveDays = planChainRoute({
    originNaturalId: 'CX',
    bases: bs,
    capacity: { weight: 15, volume: 15, freeWeight: 15, freeVolume: 15 },
  });
  assert.equal(fiveDays.hasUnmetChainDemand, undefined);
  assert.deepEqual(
    fiveDays.stops.map(stop => stop.naturalId),
    ['A', 'B', 'C', 'D'],
  );
  assert.equal(fiveDays.stops[0].loadOnDeparture.weight, 12);
  assert.equal(fiveDays.stops[1].loadOnArrival.weight, 12);
  assert.equal(fiveDays.stops[1].loadOnDeparture.weight, 15);
  assert.deepEqual(fiveDays.loadOnReturn, { weight: 7, volume: 7 });
  assert.deepEqual(fiveDays.finalUnload, { Z: 7 });

  const scope = effectScope();
  try {
    const planning = scope.run(() => useChainPlanning({ ships: () => [vessel], bases: () => bs }));
    const plan = planning.shipPlans.value[0].plan;
    assert.equal(plan.hasUnmetChainDemand, undefined);
    assert.equal(plan.stops[2].days, 10);
    assert.equal(plan.stops[2].unloadChain.get('Z').amount, 10);
    assert.equal(plan.stops[3].unloadChain.get('X').amount, 5);
    assert.deepEqual(plan.peakLoad, { weight: 15, volume: 15 });
  } finally {
    scope.stop();
  }
});
await check('fitting checks stock at a later selected ship’s warehouse', () => {
  const bs = bases();
  for (const base of bs) {
    base.config.resupply = true;
    fixture.analyses[base.siteId] = { suppliesCapDays: 10 };
  }
  fixture.products.A = ['RAT'];
  fixture.burns.A.burn.RAT = { input: 0, output: 2, workforce: 0, inventory: 2 };
  fixture.bills.A = {};
  fixture.bills.B = config => (config.days > 0 ? { RAT: Math.ceil(config.days) } : {});
  const stocked = ship('S2', [{ quantity: { material: { ticker: 'RAT' }, amount: 100 } }]);
  stocked.warehouseStore.id = 'second-warehouse';
  const ships = [ship('S1'), stocked];
  const scope = effectScope();
  try {
    const planning = scope.run(() => useChainPlanning({ ships: () => ships, bases: () => bs }));
    const [part] = planning.shipPlans.value;
    assert.equal(part.ship.ship.id, 'S2');
    assert.equal(part.plan.stops[1].days, 10);
    assert.equal(part.plan.originPickup.RAT, 8);
    assert.equal(part.plan.stops[1].unloadChain.get('RAT').amount, 2);
  } finally {
    scope.stop();
  }
});
await check('fitting swaps split segments to use the correct warehouses', () => {
  const bs = bases();
  const producer = { ...bs[0], siteId: 'P', naturalId: 'P', config: { ...bs[0].config } };
  fixture.products.P = ['RAT', 'DW'];
  fixture.burns.P = {
    burn: Object.fromEntries(
      ['RAT', 'DW'].map(ticker => [ticker, { input: 0, output: 1, workforce: 0, inventory: 0 }]),
    ),
  };
  for (const [index, base] of bs.entries()) {
    const ticker = index === 0 ? 'RAT' : 'DW';
    base.config.resupply = true;
    fixture.analyses[base.siteId] = { suppliesCapDays: 1 };
    fixture.bills[base.siteId] = config => (config.days > 0 ? { [ticker]: 1 } : {});
    fixture.burns[base.siteId].burn = {
      [ticker]: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 },
    };
  }
  const ships = ['DW', 'RAT'].map((ticker, index) => {
    const vessel = ship(`S${index + 1}`, [{ quantity: { material: { ticker }, amount: 1 } }]);
    vessel.warehouseStore.id = ticker;
    Object.assign(vessel.cargoStore, { weightCapacity: 1, volumeCapacity: 1 });
    return vessel;
  });
  const scope = effectScope();
  try {
    const planning = scope.run(() =>
      useChainPlanning({ ships: () => ships, bases: () => [...bs, producer] }),
    );
    assert.deepEqual(
      planning.shipPlans.value.map(part => [part.ship.ship.id, part.plan.stops[0].naturalId]),
      [
        ['S2', 'A'],
        ['S1', 'B'],
      ],
    );
  } finally {
    scope.stop();
  }
});
await check('capacity fitting ignores optional return cargo', () => {
  const bs = ['A', 'B', 'C'].map(id => {
    const site = { siteId: id, address: { id } };
    sitesStore.all.value.push(site);
    fixture.analyses[id] = { suppliesCapDays: 1 };
    return {
      siteId: id,
      naturalId: id,
      planetName: id,
      site,
      config: { days: 1, resupply: true, cxBuy: true },
    };
  });
  fixture.bills.A = config => (config.days > 0 ? { M1: 6 } : {});
  fixture.bills.B = config => (config.days > 0 ? { M2: 4 } : {});
  fixture.bills.C = config => (config.days > 0 ? { M3: 10 } : {});
  fixture.products.A = ['Z'];
  fixture.burns.A = { burn: { Z: { input: 0, output: 1, workforce: 0, inventory: 12 } } };
  fixture.burns.B = { burn: { M2: { input: 1, output: 0, workforce: 0, inventory: 0 } } };
  fixture.burns.C = { burn: { M3: { input: 1, output: 0, workforce: 0, inventory: 0 } } };
  const ships = [ship('S1'), ship('S2')];
  for (const vessel of ships) {
    Object.assign(vessel.cargoStore, { weightCapacity: 10, volumeCapacity: 10 });
  }
  const scope = effectScope();
  try {
    const planning = scope.run(() => useChainPlanning({ ships: () => ships, bases: () => bs }));
    assert.deepEqual(
      planning.shipPlans.value.map(part => [
        part.ship.ship.id,
        part.plan.stops.map(stop => [stop.naturalId, stop.days]),
      ]),
      [
        [
          'S1',
          [
            ['A', 1],
            ['B', 1],
          ],
        ],
        ['S2', [['C', 1]]],
      ],
    );
    assert.ok(planning.shipPlans.value.every(part => !part.plan.overCapacity));
  } finally {
    scope.stop();
  }
});
await check('capacity fitting counts chain cargo once per segment', () => {
  const bs = ['A', 'B', 'C'].map(id => {
    const site = { siteId: id, address: { id } };
    sitesStore.all.value.push(site);
    fixture.analyses[id] = { suppliesCapDays: 10 };
    return {
      siteId: id,
      naturalId: id,
      planetName: id,
      site,
      config: { days: 10, resupply: true, cxBuy: true },
    };
  });
  fixture.products.A = ['X'];
  fixture.burns.A = { burn: { X: { input: 0, output: 1, workforce: 0, inventory: 100 } } };
  fixture.burns.B = { burn: { X: { input: 1, output: 0, workforce: 0, inventory: 0 } } };
  fixture.burns.C = { burn: { Y: { input: 1, output: 0, workforce: 0, inventory: 0 } } };
  fixture.bills.A = {};
  fixture.bills.B = config => (config.days > 0 ? { X: Math.ceil(config.days) } : {});
  fixture.bills.C = config => (config.days > 0 ? { Y: Math.ceil(config.days) } : {});
  const ships = [ship('S1'), ship('S2')];
  for (const vessel of ships) {
    Object.assign(vessel.cargoStore, { weightCapacity: 10, volumeCapacity: 10 });
  }
  const scope = effectScope();
  try {
    const planning = scope.run(() => useChainPlanning({ ships: () => ships, bases: () => bs }));
    const plans = planning.shipPlans.value;
    assert.deepEqual(
      plans.map(part => [part.ship.ship.id, part.plan.stops.map(stop => stop.naturalId)]),
      [
        ['S1', ['A', 'B']],
        ['S2', ['C']],
      ],
    );
    assert.equal(plans[0].plan.stops[1].days, 10);
    assert.equal(plans[0].plan.stops[1].unloadChain.get('X').amount, 10);
    assert.equal(plans[1].plan.stops[0].unloadCx.Y, 10);
    assert.ok(plans.every(part => !part.plan.overCapacity));
  } finally {
    scope.stop();
  }
});
await check('zero supply excludes empty ship plans', async () => {
  const bs = bases();
  const vessel = ship('S');
  fixture.ships.S = vessel.ship;
  fixture.supply['RAT.AI1'] = 0;
  const scope = effectScope();
  const planning = scope.run(() => useChainPlanning({ ships: () => [vessel], bases: () => bs }));
  assert.equal(planning.basePlan.value.stops.length, 2);
  assert.deepEqual(planning.shipPlans.value, []);
  scope.stop();
  await nextTick();
});
await check('zero market supply retains deliveries backed by warehouse stock', () => {
  const bs = bases();
  const items = [{ quantity: { material: { ticker: 'RAT' }, amount: 10 } }];
  const vessel = ship('S', items);
  fixture.supply['RAT.AI1'] = 0;
  const plan = planChainRoute({ originNaturalId: 'CX', capacity, bases: bs });
  const plans = splitChainPlanAcrossShips(plan, [vessel], bs);
  assert.equal(plans.length, 1);
  assert.equal(plans[0].plan.stops.length, 1);
  assert.deepEqual(plans[0].plan.originPickup, { RAT: 10 });
  assert.deepEqual(plans[0].plan.purchaseBill, {});
  assert.deepEqual(plans[0].plan.stops[0].unloadCx, { RAT: 10 });
});
await check('buy gap lets single-trip planning purchase a group-produced shortfall', async () => {
  const bs = bases();
  fixture.products.A = ['RAT'];
  fixture.burns.A.burn.RAT = {
    input: 0,
    output: 2,
    workforce: 0,
    inventory: 0,
    daysLeft: Infinity,
  };
  fixture.burns.B.burn.RAT = { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 };
  fixture.bills.A = {};
  fixture.bills.B = config => (config.days > 0 ? { RAT: Math.ceil(config.days) } : {});
  fixture.supply['RAT.AI1'] = 100;
  const items = [{ quantity: { material: { ticker: 'RAT' }, amount: 4 } }];
  const vessel = ship('S', items);
  const buyGap = ref(false);
  const scope = effectScope();
  try {
    const planning = scope.run(() =>
      useChainPlanning({ ships: () => [vessel], bases: () => bs, buyGap: () => buyGap.value }),
    );
    const before = planning.shipPlans.value[0]?.plan;
    assert.equal(before?.hasUnmetChainDemand, true);
    assert.deepEqual(before?.purchaseBill, {});
    buyGap.value = true;
    await nextTick();
    const after = planning.shipPlans.value[0]?.plan;
    assert.equal(after?.hasUnmetChainDemand, undefined);
    assert.deepEqual(after?.purchaseBill, { RAT: 6 });
    assert.deepEqual(after?.originPickup, { RAT: 4 });
    assert.deepEqual(after?.cxBill, { RAT: 10 });
  } finally {
    scope.stop();
    await nextTick();
  }
});
await check('clearing selection invalidates pending allocation and flight estimates', async () => {
  const bs = bases();
  const selected = ref([ship('S1'), ship('S2')]);
  let release;
  estimation.pending = new Promise(resolve => {
    release = resolve;
  });
  const scope = effectScope();
  const planning = scope.run(() =>
    useChainPlanning({ ships: () => selected.value, bases: () => bs }),
  );
  assert.equal(planning.allocStatus.value, 'computing');
  selected.value = [];
  await nextTick();
  release({ ok: false, legs: [], totalHours: 100, approximatedLegs: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(planning.allocStatus.value, 'idle');
  assert.equal(planning.flightEstimates.value.size, 0);
  assert.equal(planning.shipPlans.value.length, 0);
  scope.stop();
});
await check('a disposed planning scope cannot publish its pending result', async () => {
  const bs = bases();
  let release;
  estimation.pending = new Promise(resolve => {
    release = resolve;
  });
  const scope = effectScope();
  const planning = scope.run(() =>
    useChainPlanning({ ships: () => [ship('S1')], bases: () => bs }),
  );
  scope.stop();
  release({ ok: false, legs: [], totalHours: 100, approximatedLegs: 0 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(planning.flightEstimates.value.size, 0);
});
await check(
  'single-trip maxSupplyDays caps target days while respecting ship and base capacities',
  () => {
    const bs = bases();
    for (const base of bs) {
      base.config.resupply = true;
      fixture.analyses[base.siteId] = { suppliesCapDays: 30 };
      fixture.bills[base.siteId] = config => {
        const cap = fixture.analyses[base.siteId]?.suppliesCapDays ?? Infinity;
        const days = Math.max(0, Math.min(config.days, cap));
        return days > 0 ? { RAT: Math.ceil(days) } : {};
      };
    }
    const vessel = ship('S1');
    Object.assign(vessel.cargoStore, { weightCapacity: 12, volumeCapacity: 12 });
    const maxDays = ref(5);
    const scope = effectScope();
    try {
      const planning = scope.run(() =>
        useChainPlanning({
          ships: () => [vessel],
          bases: () => bs,
          maxSupplyDays: () => maxDays.value,
        }),
      );
      // Requested 5d fits both ship (12t = 6d for 2 bases) and storage cap (30d).
      assert.equal(planning.fittedSupplyDays.value, 5);
      assert.equal(planning.shipPlans.value[0].plan.stops[0].days, 5);
      assert.equal(planning.shipPlans.value[0].plan.stops[0].unloadCx.RAT, 5);
      assert.equal(planning.shipPlans.value[0].plan.stops[1].unloadCx.RAT, 5);

      // Requested 20d exceeds ship remaining capacity (12t -> 6d): clamped to 6d.
      maxDays.value = 20;
      assert.equal(planning.fittedSupplyDays.value, 6);
      assert.equal(planning.shipPlans.value[0].plan.stops[0].unloadCx.RAT, 6);
      assert.equal(planning.shipPlans.value[0].plan.stops[1].unloadCx.RAT, 6);

      // Clearing to undefined restores auto-fit (still 6d under 12t ship).
      maxDays.value = undefined;
      assert.equal(planning.fittedSupplyDays.value, 6);

      // Lowering to 3d reactively shrinks the plan.
      maxDays.value = 3;
      assert.equal(planning.fittedSupplyDays.value, 3);
      assert.equal(planning.shipPlans.value[0].plan.stops[0].unloadCx.RAT, 3);
    } finally {
      scope.stop();
    }

    // Large ship (100t) with tighter base storage caps (A=8d, B=4d): requested 20d clamps to 8d overall and 4d for B.
    fixture.analyses.A = { suppliesCapDays: 8 };
    fixture.analyses.B = { suppliesCapDays: 4 };
    const bigShip = ship('S2');
    const scope2 = effectScope();
    try {
      const planning = scope2.run(() =>
        useChainPlanning({
          ships: () => [bigShip],
          bases: () => bs,
          maxSupplyDays: () => 20,
        }),
      );
      assert.equal(planning.fittedSupplyDays.value, 8);
      assert.equal(planning.shipPlans.value[0].plan.stops[0].days, 8);
      assert.equal(planning.shipPlans.value[0].plan.stops[0].unloadCx.RAT, 8);
      assert.equal(planning.shipPlans.value[0].plan.stops[1].days, 4);
      assert.equal(planning.shipPlans.value[0].plan.stops[1].unloadCx.RAT, 4);
    } finally {
      scope2.stop();
    }
  },
);
// 原生 RT：服务器航线（玩家可能改过）与本地记录合并时，只有输入完全一致才沿用预计时长。
// refuels 项可以是油罐名（补满），也可以是 { tank, limited }（游戏里改成固定数量）。
const refuelsOf = waypoint =>
  (waypoint.refuels ?? []).map(x => (typeof x === 'string' ? { tank: x } : x));

function nativeRouteServer(waypoints) {
  return {
    id: 'route-1',
    naturalId: 'RT-A-1',
    name: 'RT-A-1',
    waypoints: waypoints.map((waypoint, index) => ({
      id: `w${index}`,
      destination: `S|PLA|STA,${waypoint.location}`,
      landing: waypoint.landing ?? true,
      fuelUsageFactor: waypoint.fuelPercent / 100,
      reactorUsageFactor: 0.5,
      preferences: {
        ftlPreference: 'LEAST_JUMPS',
        useGateways: waypoint.useGateways ?? true,
      },
      steps: refuelsOf(waypoint).map(step => ({
        type: 'REFUEL',
        fuel: step.tank,
        minimum: { type: 'CAPACITY', units: 0 },
        maximum: { type: step.limited ? 'ABSOLUTE' : 'CAPACITY', units: step.limited ? 1 : 0 },
      })),
    })),
  };
}

function nativeRouteLocal(waypoints, hours) {
  return {
    routeId: 'route-1',
    naturalId: 'RT-A-1',
    name: 'RT-A-1',
    shipId: 'S',
    shipLabel: 'S',
    chainName: '',
    createdAt: 1,
    waypoints: waypoints.map((waypoint, index) => ({
      location: waypoint.location,
      fuelPercent: waypoint.fuelPercent,
      useGateways: waypoint.useGateways ?? true,
      landing: waypoint.landing ?? true,
      steps: refuelsOf(waypoint).map(step => ({
        kind: 'refuel',
        tank: step.tank,
        ...(step.limited ? { limited: true } : {}),
      })),
      ...(hours[index] === undefined ? {} : { flightHours: hours[index] }),
    })),
  };
}

function mergedHours(localStops, serverStops, hours, executingShipId = 'S') {
  const merged = mergeRouteRecord(
    nativeRouteServer(serverStops),
    executingShipId,
    nativeRouteLocal(localStops, hours),
  );
  return merged.waypoints.map(x => x.flightHours);
}

const stops = (...fuel) =>
  fuel.map((fuelPercent, index) => ({ location: `B${index}`, fuelPercent }));

await check('native RT preserves the merged warehouse estimate and resupply snapshot', () => {
  const points = stops(60, 25);
  points[0].refuels = ['STL', 'FTL'];
  const local = nativeRouteLocal(points, [20, 10]);
  local.loop = true;
  local.loopOriginReturn = { RAT: 4 };
  local.waypoints[0].steps.unshift({ kind: 'unload', ticker: 'RAT', amount: 4, minimum: 0 });
  const server = nativeRouteServer(points);
  server.repeats = true;
  server.waypoints[0].steps.unshift({
    type: 'UNLOAD',
    material: { ticker: 'RAT' },
    minimum: { type: 'ABSOLUTE', units: 0 },
    maximum: { type: 'ABSOLUTE', units: 4 },
  });
  const merged = mergeRouteRecord(server, 'S', local);
  assert.deepEqual(
    merged.waypoints.map(x => x.flightHours),
    [20, 10],
  );
  assert.deepEqual(merged.loopOriginReturn, { RAT: 4 });
  server.waypoints[1].fuelUsageFactor = 0.35;
  assert.deepEqual(
    mergeRouteRecord(server, 'S', local).waypoints.map(x => x.flightHours),
    [undefined, undefined],
  );
  server.waypoints[0].steps[0].minimum.units = 4;
  assert.equal(mergeRouteRecord(server, 'S', local).loopOriginReturn, undefined);
});

await check('native RT reads UNLOAD_ALL and includes it in flight estimate invalidation', () => {
  const points = stops(25, 50, 50);
  const local = nativeRouteLocal(points, [undefined, 10, 20]);
  const server = nativeRouteServer(points);
  server.waypoints[1].steps.push({ id: 'clear', type: 'UNLOAD_ALL' });
  const merged = mergeRouteRecord(server, 'S', local);
  assert.deepEqual(merged.waypoints[1].steps, [{ kind: 'unload-all' }]);
  assert.deepEqual(
    merged.waypoints.map(x => x.flightHours),
    [undefined, 10, undefined],
  );
  local.waypoints[1].steps.push({ kind: 'unload-all' });
  const unchanged = mergeRouteRecord(server, 'S', local);
  assert.deepEqual(
    unchanged.waypoints.map(x => x.flightHours),
    [undefined, 10, 20],
  );
});

await check('native RT merge: unchanged route keeps every estimate', async () => {
  const stopsWithFuel = stops(25, 50, 50);
  assert.deepEqual(mergedHours(stopsWithFuel, stopsWithFuel, [undefined, 10, 20]), [
    undefined,
    10,
    20,
  ]);
});

await check('native RT merge: upstream fuel change drops downstream estimates', async () => {
  assert.deepEqual(mergedHours(stops(25, 50, 50), stops(25, 60, 50), [undefined, 10, 20]), [
    undefined,
    undefined,
    undefined,
  ]);
});

await check('native RT merge: refuel stops the invalidation at the refilled tank', async () => {
  const localStops = [
    { location: 'B0', fuelPercent: 25 },
    { location: 'B1', fuelPercent: 50, refuels: ['STL'] },
    { location: 'B2', fuelPercent: 50 },
  ];
  const serverStops = [
    { location: 'B0', fuelPercent: 25 },
    { location: 'B1', fuelPercent: 60, refuels: ['STL'] },
    { location: 'B2', fuelPercent: 50 },
  ];
  assert.deepEqual(mergedHours(localStops, serverStops, [undefined, 10, 20]), [
    undefined,
    undefined,
    20,
  ]);
});

await check(
  'native RT merge: adding an origin refuel drops every downstream estimate',
  async () => {
    const serverStops = [
      { location: 'B0', fuelPercent: 25, refuels: ['STL'] },
      { location: 'B1', fuelPercent: 50 },
      { location: 'B2', fuelPercent: 50 },
    ];
    assert.deepEqual(mergedHours(stops(25, 50, 50), serverStops, [undefined, 10, 20]), [
      undefined,
      undefined,
      undefined,
    ]);
  },
);

await check('native RT merge: a different executing ship drops every estimate', async () => {
  const stopsWithFuel = stops(25, 50, 50);
  assert.deepEqual(mergedHours(stopsWithFuel, stopsWithFuel, [undefined, 10, 20], 'S2'), [
    undefined,
    undefined,
    undefined,
  ]);
});

const legStops = (locations, refuelAt = -1) =>
  locations.map((location, index) => ({
    location,
    fuelPercent: 50,
    ...(index === refuelAt ? { refuels: ['STL', 'FTL'] } : {}),
  }));

await check(
  'native RT merge: an intermediate waypoint change drops every downstream estimate',
  async () => {
    assert.deepEqual(
      mergedHours(legStops(['A', 'B', 'C', 'E']), legStops(['A', 'D', 'C', 'E']), [
        undefined,
        10,
        20,
        30,
      ]),
      [undefined, undefined, undefined, undefined],
    );
  },
);

await check('native RT merge: a refill stops waypoint-change invalidation', async () => {
  assert.deepEqual(
    mergedHours(legStops(['A', 'B', 'C', 'E'], 2), legStops(['A', 'D', 'C', 'E'], 2), [
      undefined,
      10,
      20,
      30,
    ]),
    [undefined, undefined, undefined, 30],
  );
});

await check('native RT merge: a moved refuel waypoint still drops its outgoing leg', async () => {
  // B/D 两个油罐都补满，但从它起飞的那一段已经换了起点，旧时长不能用。
  assert.deepEqual(
    mergedHours(legStops(['A', 'B', 'C', 'E'], 1), legStops(['A', 'D', 'C', 'E'], 1), [
      undefined,
      10,
      20,
      30,
    ]),
    [undefined, undefined, undefined, undefined],
  );
});

await check(
  'native RT merge: a refill switched to a fixed amount drops downstream estimates',
  async () => {
    const localStops = [
      { location: 'A', fuelPercent: 25, refuels: ['STL'] },
      { location: 'B', fuelPercent: 50 },
    ];
    const serverStops = [
      { location: 'A', fuelPercent: 25, refuels: [{ tank: 'STL', limited: true }] },
      { location: 'B', fuelPercent: 50 },
    ];
    assert.deepEqual(mergedHours(localStops, serverStops, [undefined, 10]), [undefined, undefined]);
  },
);

await check('native RT merge: a fixed-amount refill is not an invalidation boundary', async () => {
  const localStops = [
    { location: 'A', fuelPercent: 25, refuels: [{ tank: 'STL', limited: true }] },
    { location: 'B', fuelPercent: 50 },
    { location: 'C', fuelPercent: 50 },
  ];
  const serverStops = localStops.map(x => ({ ...x, fuelPercent: 60 }));
  assert.deepEqual(mergedHours(localStops, serverStops, [undefined, 10, 20]), [
    undefined,
    undefined,
    undefined,
  ]);
});

await check('native RT merge: a landing-mode change drops the adjacent legs', async () => {
  const localStops = [
    { location: 'A', fuelPercent: 25 },
    { location: 'B', fuelPercent: 50 },
    { location: 'C', fuelPercent: 50 },
  ];
  const serverStops = [
    { location: 'A', fuelPercent: 25 },
    { location: 'B', fuelPercent: 50, landing: false },
    { location: 'C', fuelPercent: 50 },
  ];
  assert.deepEqual(mergedHours(localStops, serverStops, [undefined, 10, 20]), [
    undefined,
    undefined,
    undefined,
  ]);
});

await check(
  'native RT merge: a routing preference change drops the leg and downstream',
  async () => {
    const localStops = [
      { location: 'A', fuelPercent: 25 },
      { location: 'B', fuelPercent: 50 },
      { location: 'C', fuelPercent: 50 },
    ];
    const serverStops = [
      { location: 'A', fuelPercent: 25 },
      { location: 'B', fuelPercent: 50, useGateways: false },
      { location: 'C', fuelPercent: 50 },
    ];
    assert.deepEqual(mergedHours(localStops, serverStops, [undefined, 10, 20]), [
      undefined,
      undefined,
      undefined,
    ]);
  },
);

// ---- 运行中进度：A→B→A 的首末同址航线 ----
// 到港后航班从 flightsStore 消失，只看在港位置会把归航误判成「还没出发」。
function nativeRouteProgressCase() {
  const record = {
    routeId: 'route-p',
    naturalId: 'RT-A-P',
    name: 'RT-A-P',
    shipId: 'S',
    shipLabel: 'S',
    chainName: '',
    createdAt: 1,
    waypoints: ['A', 'B', 'A'].map(location => ({
      location,
      fuelPercent: 50,
      steps: [],
    })),
  };
  const ship = { id: 'S', address: { id: 'A' } };
  const docked = at => ({ ...ship, address: { id: at } });
  const flying = (origin, destination) => {
    flightsStore.all.value = [
      { shipId: 'S', origin: { id: origin }, destination: { id: destination }, aborted: false },
    ];
    return ship;
  };
  const arrive = () => {
    flightsStore.all.value = [];
  };
  return { record, docked, flying, arrive };
}

await check('native RT progress: a fresh route at the origin shows stop 1', async () => {
  const { record, docked } = nativeRouteProgressCase();
  assert.deepEqual(routeStopStates(record, docked('A')), ['arrived', 'pending', 'pending']);
  assert.equal(routeProgressText(record, docked('A')), '1/3');
});

await check('native RT progress: arrival at the origin keeps the return-leg position', async () => {
  const { record, docked, flying, arrive } = nativeRouteProgressCase();
  assert.deepEqual(routeStopStates(record, flying('A', 'B')), ['done', 'transit', 'pending']);
  arrive();
  assert.deepEqual(routeStopStates(record, docked('B')), ['done', 'arrived', 'pending']);
  assert.deepEqual(routeStopStates(record, flying('B', 'A')), ['done', 'done', 'transit']);
  arrive();
  assert.deepEqual(routeStopStates(record, docked('A')), ['done', 'done', 'arrived']);
  assert.equal(routeProgressText(record, docked('A')), '3/3');
});

await check('native RT progress: a compact loop returns to its first waypoint', () => {
  const { record, docked, flying, arrive } = nativeRouteProgressCase();
  record.repeats = true;
  record.waypoints.pop();
  assert.deepEqual(routeStopStates(record, flying('B', 'A')), ['transit', 'pending']);
  arrive();
  assert.deepEqual(routeStopStates(record, docked('A')), ['arrived', 'pending']);
  assert.equal(routeProgressText(record, docked('A')), '1/2');
});

await check('native RT return arrow: compact 2-stop loop colors only transit/arrived at origin', () => {
  const { record, docked, flying, arrive } = nativeRouteProgressCase();
  record.naturalId = 'RT-LOOP-2';
  record.repeats = true;
  record.waypoints.pop();

  arrive();
  assert.equal(routeReturnArrowState(routeStopStates(record, docked('A'))), 'arrived');
  assert.equal(routeReturnArrowState(routeStopStates(record, flying('A', 'B'))), 'pending');
  arrive();
  assert.equal(routeReturnArrowState(routeStopStates(record, docked('B'))), 'pending');
  assert.equal(routeReturnArrowState(routeStopStates(record, flying('B', 'A'))), 'transit');
  arrive();
  assert.equal(routeReturnArrowState(routeStopStates(record, docked('A'))), 'arrived');
  assert.equal(routeReturnArrowState([]), 'pending');
  assert.equal(routeReturnArrowState(['pending', 'pending']), 'pending');
});

await check('native RT return arrow: compact 3-stop loop stays pending throughout outbound legs', () => {
  const { record, docked, flying, arrive } = nativeRouteProgressCase();
  record.naturalId = 'RT-LOOP-3';
  record.repeats = true;
  record.waypoints[2].location = 'C';

  arrive();
  assert.equal(routeReturnArrowState(routeStopStates(record, docked('A'))), 'arrived');
  assert.equal(routeReturnArrowState(routeStopStates(record, flying('A', 'B'))), 'pending');
  arrive();
  assert.equal(routeReturnArrowState(routeStopStates(record, docked('B'))), 'pending');
  assert.equal(routeReturnArrowState(routeStopStates(record, flying('B', 'C'))), 'pending');
  arrive();
  assert.equal(routeReturnArrowState(routeStopStates(record, docked('C'))), 'pending');
  assert.equal(routeReturnArrowState(routeStopStates(record, flying('C', 'A'))), 'transit');
  arrive();
  assert.equal(routeReturnArrowState(routeStopStates(record, docked('A'))), 'arrived');
});

await check('native RT return arrow: non-loop A→B→A uses final leg state directly', () => {
  const { record, docked, flying, arrive } = nativeRouteProgressCase();
  record.naturalId = 'RT-NONLOOP-3';

  arrive();
  assert.equal(routeStopStates(record, docked('A'))[2], 'pending');
  assert.equal(routeStopStates(record, flying('A', 'B'))[2], 'pending');
  arrive();
  assert.equal(routeStopStates(record, docked('B'))[2], 'pending');
  assert.equal(routeStopStates(record, flying('B', 'A'))[2], 'transit');
  arrive();
  assert.equal(routeStopStates(record, docked('A'))[2], 'arrived');
});

// ---- 「运行中」列表：所有创建过的航线都要出现 ----
function listingRecords() {
  const make = (routeId, naturalId, shipId, createdAt, fuelPercent) => ({
    routeId,
    naturalId,
    name: naturalId,
    shipId,
    shipLabel: shipId,
    chainName: '',
    createdAt,
    waypoints: [
      { location: 'A', fuelPercent, steps: [] },
      { location: 'B', fuelPercent, steps: [] },
    ],
  });
  return {
    'route-1': make('route-1', 'RT-A-1', 'S', 1, 25),
    'route-2': make('route-2', 'RT-A-2', 'S2', 2, 35),
  };
}

await check(
  'native RT listing: every created route is listed without a running snapshot',
  async () => {
    const rows = collectNativeRoutes(listingRecords(), undefined);
    assert.deepEqual(
      rows.map(x => x.record.naturalId),
      ['RT-A-2', 'RT-A-1'],
    );
    assert.deepEqual(
      rows.map(x => x.record.waypoints[0].fuelPercent),
      [35, 25],
    );
  },
);

await check('native RT listing: fetched definitions override unassigned local routes', async () => {
  const rows = collectNativeRoutes(listingRecords(), undefined, [
    nativeRouteServer([
      { location: 'A', fuelPercent: 70 },
      { location: 'B', fuelPercent: 70 },
    ]),
  ]);
  // 游戏里有定义的两条航线都要出现（本地 route-1 + 只存在于游戏里的 route-1 definition 合并），
  // 未在游戏里出现的本地记录（route-2）仍然保留。
  assert.deepEqual(rows.map(x => x.record.naturalId).sort(), ['RT-A-1', 'RT-A-2']);
  const route1 = rows.find(x => x.record.naturalId === 'RT-A-1');
  assert.equal(route1.record.waypoints[0].fuelPercent, 70);
  const route2 = rows.find(x => x.record.naturalId === 'RT-A-2');
  assert.equal(route2.record.waypoints[0].fuelPercent, 35);
});

await check(
  'native RT listing: deleting a route keeps other records on the same ship',
  async () => {
    const records = listingRecords();
    // route-2 与 route-1 同船、同产业链：只删 route-1 时 route-2 的记录必须保留。
    records['route-2'] = { ...records['route-2'], shipId: 'S', chainName: '' };
    records['route-1'] = { ...records['route-1'], chainName: '' };
    assert.deepEqual(recordsToRemoveAfterDelete(records, 'route-1', 'RT-A-1'), ['route-1']);
    // UI 路径记录只有 RT 号：按 RT 号也要能命中唯一一条。
    assert.deepEqual(recordsToRemoveAfterDelete(records, 'RT-A-2', 'RT-A-2'), ['route-2']);
  },
);

await check('native RT listing: two ships on the same route get one card each', async () => {
  const route = nativeRouteServer([
    { location: 'A', fuelPercent: 50 },
    { location: 'B', fuelPercent: 50 },
  ]);
  const rows = collectNativeRoutes(
    listingRecords(),
    {
      entries: [
        { route, shipId: 'S1' },
        { route, shipId: 'S9' },
      ],
      unresolved: 0,
    },
    [route],
  );
  // 两艘船各一张卡；航线定义不再给这条航线补第三张「未分配」卡。
  assert.deepEqual(
    rows.map(x => `${x.record.naturalId}|${x.shipId}`),
    ['RT-A-1|S1', 'RT-A-1|S9', 'RT-A-2|S2'],
  );
});

await check('native RT listing: a deleted route leaves the cached definitions', async () => {
  const deleted = nativeRouteServer([
    { location: 'A', fuelPercent: 50 },
    { location: 'B', fuelPercent: 50 },
  ]);
  const kept = {
    ...nativeRouteServer([
      { location: 'A', fuelPercent: 50 },
      { location: 'B', fuelPercent: 50 },
    ]),
    id: 'route-9',
    naturalId: 'RT-A-9',
  };
  const definitions = withoutRouteDefinition([deleted, kept], 'route-1', 'RT-A-1');
  assert.deepEqual(
    definitions.map(x => x.id),
    ['route-9'],
  );
  assert.deepEqual(
    collectNativeRoutes({}, undefined, definitions).map(x => x.record.naturalId),
    ['RT-A-9'],
  );
});

await check('native RT listing: an executing route wins over its local copy', async () => {
  const records = listingRecords();
  const running = {
    entries: [
      {
        route: {
          id: 'route-1',
          naturalId: 'RT-A-1',
          name: 'RT-A-1',
          waypoints: nativeRouteServer([
            { location: 'A', fuelPercent: 60 },
            { location: 'B', fuelPercent: 60 },
          ]).waypoints,
        },
        shipId: 'S',
      },
    ],
    unresolved: 0,
  };
  const rows = collectNativeRoutes(records, running);
  assert.deepEqual(
    rows.map(x => x.record.naturalId),
    ['RT-A-1', 'RT-A-2'],
  );
  // 执行中的卡片用游戏里的档位，本地那条仍保留自己的值。
  assert.equal(rows[0].record.waypoints[0].fuelPercent, 60);
  assert.equal(rows[1].record.waypoints[0].fuelPercent, 35);
});

// ---- 「运行中」的船来自推送的 assignedRoute（不依赖 RTE 窗口渲染）----
function assignedShip(assignedRoute) {
  const ship = {
    id: 'S1',
    registration: 'AVI-06AGK',
    name: 'Planet-EARTH',
    assignedRoute,
    address: null,
  };
  fixture.ships[ship.id] = ship;
  shipsStore.all.value = [ship];
  return ship;
}

await check('native RT listing: assignedRoute marks the route as executing', async () => {
  const ship = assignedShip('route-1');
  // 游戏 UI 手动创建的航线没有本地记录：只能靠分配把它挂到船上。
  const rows = collectNativeRoutes({}, undefined, [
    nativeRouteServer([
      { location: 'A', fuelPercent: 50 },
      { location: 'B', fuelPercent: 50 },
    ]),
  ]);
  assert.deepEqual(
    rows.map(x => `${x.record.naturalId}|${x.shipId}`),
    ['RT-A-1|S1'],
  );
  // 有船才能按航班定位：A→B 在飞 = 第 2 站 / 共 2 站。
  flightsStore.all.value = [
    { shipId: ship.id, origin: { id: 'A' }, destination: { id: 'B' }, aborted: false },
  ];
  assert.equal(routeProgressText(rows[0].record, shipsStore.getById(rows[0].shipId)), '2/2');
});

await check('native RT listing: assignedRoute may hold the RT number', async () => {
  assignedShip('rt-a-1');
  const rows = collectNativeRoutes(listingRecords(), undefined);
  // 本地记录上记的旧船 S 被推送的分配取代，另一条没有分配的记录不受影响。
  assert.deepEqual(
    rows.map(x => `${x.record.naturalId}|${x.shipId}`),
    ['RT-A-1|S1', 'RT-A-2|S2'],
  );
  assert.equal(rows[0].record.shipId, 'S1');
});

await check('native RT listing: an explicit unassignment overrides a stale RTE row', async () => {
  const ship = assignedShip(null);
  const route = nativeRouteServer([{ location: 'A', fuelPercent: 50 }]);
  const running = { entries: [{ route, shipId: ship.id }], unresolved: 0 };
  const rows = collectNativeRoutes({}, running, [route]);
  assert.equal(rows[0].running, false);
  assert.equal(rows[0].shipId, '');
});

await check('CX BURN: merge each running loop base once and use only CX inventory', async () => {
  const route = (...locations) => ({
    running: true,
    record: {
      repeats: true,
      waypoints: locations.map(location => ({ location })),
    },
  });
  const base = (siteId, input, output, workforce) => ({
    siteId,
    burn: { RAT: { input, output, workforce, inventory: 900, remainingAllocation: 100 } },
  });
  const bases = {
    A: base('site-a', 20, 2, 3),
    'ALIAS-A': base('site-a', 20, 2, 3),
    B: base('site-b', 5, 9, 1),
    C: base('site-c', 99, 0, 0),
  };
  const singleRun = route('HRT', 'C');
  singleRun.record.repeats = false;
  const result = exchangeBurn(
    'HRT',
    [
      route('HRT', 'A', 'HRT'),
      route('hrt', 'B', 'ALIAS-A'),
      route('OTHER-CX', 'C'),
      { ...route('HRT', 'C'), running: false },
      singleRun,
    ],
    x => bases[x],
    { RAT: 54, SF: 90 },
  );
  assert.deepEqual(result, {
    RAT: {
      inventory: 54,
      input: 25,
      output: 11,
      dailyAmount: -18,
      daysLeft: 3,
      workforce: 4,
      remainingAllocation: 0,
      type: 'output',
    },
  });
});

await check('CX BURN: unreceived warehouse stock differs from an empty warehouse', async () => {
  const routes = [
    {
      running: true,
      record: { repeats: true, waypoints: [{ location: 'HRT' }, { location: 'A' }] },
    },
  ];
  const findBase = x =>
    x === 'A'
      ? {
          siteId: 'site-a',
          burn: {
            DW: { input: 2, output: 0, workforce: 1, inventory: 10, remainingAllocation: 5 },
          },
        }
      : undefined;
  const unknown = exchangeBurn('HRT', routes, findBase, undefined);
  assert.equal(unknown.DW.dailyAmount, -3);
  assert.equal(unknown.DW.inventory, undefined);
  assert.equal(unknown.DW.daysLeft, undefined);
  const empty = exchangeBurn('HRT', routes, findBase, {});
  assert.equal(empty.DW.inventory, 0);
  assert.equal(empty.DW.daysLeft, 0);
});

await check('CX BURN: ACT uses the supplied shortfall at the report CX', () => {
  openExchangeBurnAct('IC1', { RAT: 12, DW: 7 });
  assert.deepEqual(userData.actionPackages, [
    {
      global: { name: 'BURN CX IC1 Buy' },
      groups: [{ type: 'Manual', name: 'Resupply', materials: { RAT: 12, DW: 7 } }],
      actions: [
        { type: 'CX Buy', name: 'CX Buy', group: 'Resupply', exchange: 'IC1', useCXInv: false },
      ],
    },
  ]);
  assert.deepEqual(windows, [{ command: 'XIT ACT_BURN_CX_IC1_Buy', options: undefined }]);
  openExchangeBurnAct('IC1', {});
  assert.equal(windows.length, 1);
});

await check('CX BURN: ACT opens BURNGEN with the report material filter', () => {
  openExchangeBurnGenerator('IC1', false, true);
  assert.deepEqual(windows, [{ command: 'XIT BURNGEN CX IC1 WF', options: undefined }]);
  assert.equal(userData.actionPackages.length, 0);

  openExchangeBurnAct('IC1', { RAT: 4 }, 'CX IC1 Resupply 2.5d');
  assert.equal(userData.actionPackages[0].global.name, 'CX IC1 Resupply 2.5d');
  assert.equal(windows[1].command, 'XIT ACT_CX_IC1_Resupply_2.5d');
});

await check('CX BURN: concurrent panels share one automatic route read', async () => {
  userDataStore.companyId = 'company-cx-burn';
  socketMessages.length = 0;
  try {
    const first = ensureGameRouteDefinitions();
    const second = ensureGameRouteDefinitions();
    assert.equal(second, first);
    await Promise.resolve();
    assert.deepEqual(
      socketMessages.map(x => x.messageType),
      ['SHIP_ROUTES_GET_ROUTES'],
    );

    const routes = [{ id: 'loop', naturalId: 'RT-TEST-1', repeats: true, waypoints: [] }];
    dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes } });
    await Promise.all([first, second]);
    assert.deepEqual(gameRouteDefinitions.value, routes);
    await ensureGameRouteDefinitions();
    assert.equal(socketMessages.length, 1);
  } finally {
    userDataStore.companyId = '';
  }
});

await check('native RT progress: a route without a ship has no position', async () => {
  const rows = collectNativeRoutes({}, undefined, [
    nativeRouteServer([
      { location: 'A', fuelPercent: 50 },
      { location: 'B', fuelPercent: 50 },
    ]),
  ]);
  assert.equal(rows[0].shipId, '');
  // 没有船就无法定位：不能显示 1/N 假装还没出发。
  assert.equal(routeProgressText(rows[0].record, undefined), '—');
});

// ---- 未运行的航线：按出发地装载清单备货 ----
function purchaseRecord(originSteps, stopSteps = []) {
  return {
    routeId: 'route-p',
    naturalId: 'RT-A-P',
    name: 'RT-A-P',
    shipId: '',
    shipLabel: '',
    chainName: '',
    createdAt: 1,
    waypoints: [
      { location: 'HRT', fuelPercent: 50, steps: originSteps },
      { location: 'B', fuelPercent: 50, steps: stopSteps },
    ],
  };
}

await check('native RT purchase: only the origin load steps are bought', async () => {
  const record = purchaseRecord(
    [
      { kind: 'load', ticker: 'RAT', amount: 100 },
      { kind: 'load', ticker: 'DW', amount: 40 },
      { kind: 'unload', ticker: 'OVE', amount: 5 },
      { kind: 'refuel', tank: 'STL' },
      { kind: 'load', ticker: 'FE', amount: 900, capacity: true },
    ],
    [{ kind: 'load', ticker: 'HE3', amount: 7 }],
  );
  // 中途站装的货不在这里买；按容量装载没有确定数量，不能下单。
  assert.deepEqual(nativeRouteOriginBill(record), { RAT: 100, DW: 40 });
});

await check('native RT purchase: the bill is reduced by the origin stock', async () => {
  assert.deepEqual(billShortfall({ RAT: 100, DW: 40 }, { RAT: 60, DW: 40, OVE: 99 }), {
    RAT: 40,
  });
  assert.deepEqual(billShortfall({ RAT: 100 }, { RAT: 120 }), {});
});

await check('native RT purchase: an unplanned route gets a CX Buy package', async () => {
  fixture.stations.HRT = { naturalId: 'HRT', warehouseId: 'station-wh' };
  fixture.exchanges.HRT = { code: 'IC1' };
  fixture.warehouses.HRT = { warehouseId: 'player-wh', storeId: 'wh' };
  // 站级 warehouseId 不是玩家 store id：诱饵库存若被读到说明键型又混了。
  fixture.stores['station-wh'] = {
    id: 'station-wh',
    items: [{ quantity: { material: { ticker: 'RAT' }, amount: 1000 } }],
  };
  fixture.stores.wh = {
    id: 'wh',
    items: [{ quantity: { material: { ticker: 'RAT' }, amount: 30 } }],
  };
  const pkg = nativeRoutePurchasePackage(
    purchaseRecord([
      { kind: 'load', ticker: 'RAT', amount: 100 },
      { kind: 'load', ticker: 'DW', amount: 40 },
    ]),
  );
  assert.deepEqual(pkg.groups[0].materials, { RAT: 70, DW: 40 });
  assert.deepEqual(pkg.actions[0], {
    type: 'CX Buy',
    name: '购买 IC1',
    group: '购买 IC1',
    exchange: 'IC1',
    useCXInv: false,
  });
});

await check('native RT purchase: no package outside a CX or with full stock', async () => {
  const record = purchaseRecord([{ kind: 'load', ticker: 'RAT', amount: 100 }]);
  assert.equal(nativeRoutePurchasePackage(record), undefined);
  fixture.exchanges.HRT = { code: 'IC1' };
  fixture.stations.HRT = { naturalId: 'HRT', warehouseId: 'station-wh' };
  fixture.warehouses.HRT = { warehouseId: 'player-wh', storeId: 'wh' };
  fixture.stores.wh = {
    id: 'wh',
    items: [{ quantity: { material: { ticker: 'RAT' }, amount: 100 } }],
  };
  assert.equal(nativeRoutePurchasePackage(record), undefined);
});

await check(
  'loop stocking preserves manual starter cargo when a ticker is also bought as fuel',
  () => {
    fixture.exchanges.HRT = { code: 'IC1' };
    fixture.warehouses.HRT = { storeId: 'wh' };
    fixture.stores.wh = {
      id: 'wh',
      items: [{ quantity: { material: { ticker: 'SF' }, amount: 2 } }],
    };
    const pkg = cxShortfallPackage('HRT', { SF: 12, COF: 3 }, { SF: 5, COF: 3 });
    assert.deepEqual(pkg.groups[0].materials, { SF: 7 });
  },
);

// ---- 基地补给天数：每基地手填值由本基地仓储上限钳制 ----
await check('target days clamp to the base supplies cap', () => {
  assert.equal(clampTargetDays(40, 25), 25);
  assert.equal(clampTargetDays(10, 25), 10);
  assert.equal(clampTargetDays(40, undefined), 40);
  assert.equal(clampTargetDays(-5, 25), 0);
});

await check('limited resupply fits the additional bill on top of current stock', () => {
  const site = { siteId: 'A' };
  fixture.analyses.A = {
    suppliesCapDays: 9.5,
    suppliesReserveFraction: 0.05,
    weightCapacity: 100,
    weightLoad: 50,
    volumeCapacity: 100,
    volumeLoad: 50,
  };
  fixture.materials.H2O = { weight: 1, volume: 1 };
  assert.equal(
    fitResupplyDays(site, 10, days => ({ H2O: Math.ceil(days * 10) })),
    4.5,
  );
  assert.equal(
    fitResupplyDays(site, 10, days => ({ H2O: Math.max(0, Math.ceil(days * 10 - 50)) })),
    9.5,
  );

  fixture.materials.H2O.volume = 2;
  assert.equal(
    fitResupplyDays(site, 10, days => ({ H2O: Math.ceil(days * 10) })),
    2.2,
  );
});

// ---- 原生 RT 循环：周期、每轮账单、备货/支撑轮数、资格、min/max ----
await check('loop fuel per round sums leg usage and falls back to tank caps', () => {
  const legs = [
    { stlUsed: 10, ftlUsed: 1 },
    { stlUsed: 20, ftlUsed: 2 },
    { stlUsed: 5, ftlUsed: 0 },
  ];
  assert.deepEqual(fuelPerRound(legs, { stlCap: 1500, ftlCap: 300 }), { stl: 35, ftl: 3 });
  // 某油罐缺一段油耗 → 该罐回退上限，另一罐仍按实耗。
  assert.deepEqual(
    fuelPerRound([{ stlUsed: 10 }, { stlUsed: 20, ftlUsed: 2 }], { stlCap: 1500, ftlCap: 300 }),
    { stl: 30, ftl: 300 },
  );
  assert.deepEqual(fuelPerRound([], { stlCap: 1500, ftlCap: 300 }), { stl: 1500, ftl: 300 });
});

await check('loop round bill adds SF/FF to the origin load', () => {
  assert.deepEqual(roundBill({ RAT: 100 }, { stl: 35, ftl: 3 }), { RAT: 100, SF: 35, FF: 3 });
  // cxBill 已含燃料时叠加；零燃料不写键。
  assert.deepEqual(roundBill({ SF: 10 }, { stl: 5, ftl: 0 }), { SF: 15 });
  assert.deepEqual(roundBill({ RAT: 100 }, { stl: 0, ftl: 0 }), { RAT: 100 });
});

await check('loop stocking cap limits rounds to one full ship load', () => {
  const materials = { RAT: { weight: 1, volume: 2 }, SF: { weight: 0.5, volume: 0.5 } };
  const bill = roundBill({ RAT: 10 }, { stl: 4, ftl: 0 });
  const cycle = billWeightVolume(bill, materials);
  assert.deepEqual(cycle, { weight: 12, volume: 22 });
  // min(100/12, 100/22) = 4.54 → 4 轮。
  assert.equal(stockingRoundsMax({ weight: 100, volume: 100 }, cycle), 4);
  assert.equal(
    stockingRoundsMax({ weight: 100, volume: 100 }, cycle, { weight: 25, volume: 45 }),
    3,
  );
  // 单轮就超舱 → 至少备 1 轮。
  assert.equal(stockingRoundsMax({ weight: 5, volume: 5 }, cycle), 1);
  assert.equal(stockingRoundsMax({ weight: 100, volume: 100 }, { weight: 0, volume: 0 }), 1);
});

await check('loop sustain rounds follow the first material to run out', () => {
  assert.equal(sustainRounds({ RAT: 10, SF: 5 }, { RAT: 25, SF: 100 }), 2);
  assert.equal(sustainRounds({ RAT: 10 }, { RAT: 0 }), 0);
  assert.equal(sustainRounds({ RAT: 10 }, {}), 0);
  assert.equal(sustainRounds({}, { RAT: 10 }), Infinity);
});

await check('loop full-load usable days weight capacity by net daily need', () => {
  // 总舱容 100t/100m³：单基地净日耗 2t/2m³ → 50 天；两基地相同净日耗 → 25 天。
  const bundle = { weight: 2, volume: 2 };
  assert.equal(fullLoadUsableDays({ weight: 100, volume: 100 }, [bundle]), 50);
  assert.equal(fullLoadUsableDays({ weight: 100, volume: 100 }, [bundle, bundle]), 25);
  // 加权分摊：净日耗 1:3 的两基地按份额分舱 → 各 25 天（均分口径只有 16.7）。
  assert.equal(
    fullLoadUsableDays({ weight: 100, volume: 100 }, [
      { weight: 1, volume: 1 },
      { weight: 3, volume: 3 },
    ]),
    25,
  );
  // 重量/体积取较小：体积瓶颈 100/4 = 25 天。
  assert.equal(fullLoadUsableDays({ weight: 100, volume: 100 }, [{ weight: 2, volume: 4 }]), 25);
  // 自给基地不占分摊：剩一个净消耗基地独享全舱 → 50 天；无基地/全自给 → undefined。
  assert.equal(
    fullLoadUsableDays({ weight: 100, volume: 100 }, [{ weight: 0, volume: 0 }, bundle]),
    50,
  );
  assert.equal(fullLoadUsableDays({ weight: 100, volume: 100 }, []), undefined);
  assert.equal(
    fullLoadUsableDays({ weight: 100, volume: 100 }, [{ weight: 0, volume: 0 }]),
    undefined,
  );
});

await check('loop net daily bundle sums net need with material weight/volume', () => {
  const burn = {
    RAT: { input: 2, workforce: 0.5, output: 0 },
    COF: { input: 1, workforce: 0, output: 1 },
    PG: { input: 3, workforce: 0, output: 1 },
  };
  const bundle = netDailyBundle(burn, t =>
    t === 'RAT' ? { weight: 2, volume: 1 } : { weight: 1, volume: 3 },
  );
  // RAT 净 2.5 → 5t/2.5m³；PG 净 2 → 2t/6m³；COF 自给不计。
  assert.deepEqual(bundle, { weight: 7, volume: 8.5 });
  // 缺重量/体积 → 不出数（宁可显示 —，也不按 0 重量报出偏大的天数）。
  assert.equal(
    netDailyBundle({ RAT: { input: 2, workforce: 0, output: 0 } }, () => undefined),
    undefined,
  );
  // 自给材料缺维度不算缺数据（它不占分摊）。
  assert.deepEqual(
    netDailyBundle({ RAT: { input: 1, workforce: 0, output: 1 } }, () => undefined),
    { weight: 0, volume: 0 },
  );
});

await check('loop sustain leaves fuel out and reports unknown without a per-round snapshot', () => {
  // 游戏里手建的循环航线没有每轮燃料快照：不能拿罐容量当整圈油耗，支撑轮数留空。
  assert.deepEqual(loopSustain({ RAT: 10 }, undefined, { RAT: 100 }), {
    bill: { RAT: 10 },
    sustain: undefined,
  });
  assert.deepEqual(loopSustain({ RAT: 10 }, { stl: 5, ftl: 0 }, { RAT: 100, SF: 100 }), {
    bill: { RAT: 10, SF: 5 },
    sustain: 10,
  });
});

await check(
  'loop eligibility requires one ship, bases, two destinations and a full estimate',
  () => {
    assert.deepEqual(
      loopEligibility({ shipCount: 1, baseCount: 1, distinctDestinations: 2, estimateOk: true }),
      {
        ok: true,
        reasons: [],
      },
    );
    assert.equal(
      loopEligibility({ shipCount: 2, baseCount: 1, distinctDestinations: 2, estimateOk: true }).ok,
      false,
    );
    assert.equal(
      loopEligibility({ shipCount: 1, baseCount: 0, distinctDestinations: 2, estimateOk: true }).ok,
      false,
    );
    assert.equal(
      loopEligibility({ shipCount: 1, baseCount: 1, distinctDestinations: 1, estimateOk: true }).ok,
      false,
    );
    assert.equal(
      loopEligibility({ shipCount: 1, baseCount: 1, distinctDestinations: 2, estimateOk: false })
        .ok,
      false,
    );
  },
);

await check('loop plan balances chain flow on steady net need', () => {
  // B 日耗 RAW 1、库存 5、目标 10 天：单趟 need=ceil(10−5)=5，循环稳态净缺口=ceil(10)=10。
  const mat = (input, output, inventory, daysLeft) => ({
    input,
    output,
    workforce: 0,
    inventory,
    daysLeft,
  });
  const base = (naturalId, burn, products, bill, projectedStock) => ({
    naturalId,
    planetName: naturalId,
    days: 10,
    cxBuy: true,
    burn,
    products,
    bill,
    projectedStock,
    daysUntilFull: Infinity,
  });
  const snapshot = {
    originNaturalId: 'CX',
    capacity,
    originStock: {},
    purchaseStock: {},
    planetRanks: { A: 0, B: 1 },
    materials: { RAW: { weight: 1, volume: 1 } },
    consumers: new Map([['RAW', ['B']]]),
    bases: [
      base('A', { RAW: mat(0, 10, 100, Infinity) }, ['RAW'], {}, { RAW: 100 }),
      base('B', { RAW: mat(1, 0, 5, 5) }, [], { RAW: 10 }, { RAW: 5 }),
    ],
  };
  const single = computeChainPlan(snapshot, String);
  const loop = computeChainPlan({ ...snapshot, loop: true }, String);
  assert.equal(single.stops.find(x => x.naturalId === 'B').unloadChain.get('RAW').amount, 5);
  assert.equal(loop.stops.find(x => x.naturalId === 'B').unloadChain.get('RAW').amount, 10);
  // 提取口径：循环 = 周期×日产（10×10=100）扣已送下游 10 → 运回 90；
  // 单趟 = 到港预计库存装尽（100）扣已送 5 → 运回 95。
  assert.equal(loop.stops.find(x => x.naturalId === 'A').returnLoad.RAW, 90);
  assert.equal(single.stops.find(x => x.naturalId === 'A').returnLoad.RAW, 95);
  // 一次运输实际可用 = 满载加权分摊展示口径：100t/100m³ 仅 B 有净消耗（1t/1m³）独享全舱 → 100 天；单趟不算。
  assert.equal(loop.fullLoadUsableDays, 100);
  assert.equal(single.fullLoadUsableDays, undefined);
});

await check('loop snapshot bills follow one day of BURN net need, not config days', () => {
  const bs = bases();
  // config.days=10、fixture 账单 RAT:10 都不参与循环口径；人口消耗计入、库存不减。
  fixture.burns.A = {
    burn: { RAT: { input: 1, output: 0, workforce: 0.5, inventory: 99, daysLeft: 0 } },
  };
  const loop = collectChainPlanningSnapshot({
    originNaturalId: 'CX',
    capacity,
    bases: bs,
    loop: true,
  });
  // A 的日净耗 1.5 向上取整；B 的日净耗为 1。
  assert.deepEqual(
    loop.bases.map(b => b.bill),
    [{ RAT: 2 }, { RAT: 1 }],
  );
  assert.deepEqual(
    loop.bases.map(b => b.days),
    [1, 1],
  );
  // 循环不用到港预计库存（提取按 BURN 日产）。
  assert.deepEqual(
    loop.bases.map(b => b.projectedStock),
    [{}, {}],
  );
  const single = collectChainPlanningSnapshot({ originNaturalId: 'CX', capacity, bases: bs });
  assert.deepEqual(
    single.bases.map(b => b.bill),
    [{ RAT: 10 }, { RAT: 10 }],
  );
});

await check('loop cargo and usable days follow BURN without started-order supplements', () => {
  const bs = bases().slice(0, 1);
  fixture.burns.A.burn.DRF = { input: 4, output: 4, workforce: 0, inventory: 0 };
  fixture.materials.RAT = { weight: 2, volume: 1 };
  fixture.materials.DRF = { weight: 1, volume: 1 };
  fixture.production.A = [
    {
      capacity: 1,
      orders: [
        {
          started: { timestamp: 1_000_000 },
          duration: { millis: 3 * 3_600_000 },
          halted: false,
          recurring: false,
          inputs: [{ material: { ticker: 'DRF' }, amount: 2 }],
          outputs: [],
        },
      ],
    },
  ];
  const input = { originNaturalId: 'CX', capacity, bases: bs };
  const plan = planChainRoute({ ...input, loop: true });
  assert.deepEqual(plan.purchaseBill, { RAT: 1 });
  const waypoints = buildNativeWaypoints(plan);
  assert.deepEqual(waypoints, [
    { location: 'CX', steps: [{ kind: 'load', ticker: 'RAT', amount: 1 }] },
    { location: 'A', steps: [{ kind: 'unload', ticker: 'RAT', amount: 1 }] },
    { location: 'CX', steps: [] },
  ]);
  assert.equal(plan.fullLoadUsableDays, 50);
  assert.equal(nativeRouteUsableDays(waypoints, capacity), 50);
  const single = collectChainPlanningSnapshot(input);
  assert.equal(single.bases[0].burn.DRF.input, 20);
});

await check('loop self-produced material delivers net shortfall and extracts net surplus', () => {
  // C 产 RAW 10/日；A 产 RAW 10/日且自耗 12/日（净消耗）；B 耗 2/日。10 天周期。
  // A 净缺口 20 由 C 送达；A 自产 100 全留作一轮生产所需，提取 0。
  const mat = (input, output, daysLeft) => ({
    input,
    output,
    workforce: 0,
    inventory: 0,
    daysLeft,
  });
  const base = (naturalId, burn, products) => ({
    naturalId,
    planetName: naturalId,
    days: 10,
    cxBuy: true,
    burn,
    products,
    bill: {},
    projectedStock: {},
    daysUntilFull: Infinity,
  });
  const snapshot = {
    originNaturalId: 'CX',
    // 舱容放大：本例只验证提取口径，不让返航裁剪干扰断言。
    capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
    originStock: {},
    purchaseStock: {},
    planetRanks: { C: 0, A: 1, B: 2 },
    materials: { RAW: { weight: 1, volume: 1 } },
    consumers: new Map([['RAW', ['A', 'B']]]),
    bases: [
      base('C', { RAW: mat(0, 10, Infinity) }, ['RAW']),
      base('A', { RAW: mat(12, 10, 1) }, ['RAW']),
      base('B', { RAW: mat(2, 0, 5) }, []),
    ],
    loop: true,
  };
  const plan = computeChainPlan(snapshot, String);
  const a = plan.stops.find(x => x.naturalId === 'A');
  // A 日耗 12、日产 10 → 稳态净缺口 20 由 C 送达；自产部分基地自留一轮生产所需。
  assert.equal(a.unloadChain.get('RAW').amount, 20);
  // A 提取 = 日产 100 − 未被送达覆盖的自用 (120−20) = 0，不运回。
  assert.equal(a.returnLoad.RAW, undefined);
  // 满载加权分摊：500t/500m³ ÷ (A 2 + B 2) = 125 天（C 自产不占分摊）。
  assert.equal(plan.fullLoadUsableDays, 500 / 2 / 2);
  // C 日产 100 送下游 40，余量 60 运回。
  assert.equal(plan.stops.find(x => x.naturalId === 'C').returnLoad.RAW, 60);
});

await check('loop self-sufficient base keeps one round need and extracts net surplus', () => {
  // 单基地自给（日产 10 ≥ 日耗 1）：不安排送达，提取净余量 90，覆盖不计自给材料。
  const snapshot = {
    originNaturalId: 'CX',
    capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
    originStock: {},
    purchaseStock: {},
    planetRanks: { A: 0 },
    materials: { RAW: { weight: 1, volume: 1 } },
    consumers: new Map(),
    bases: [
      {
        naturalId: 'A',
        planetName: 'A',
        days: 10,
        cxBuy: true,
        burn: { RAW: { input: 1, output: 10, workforce: 0, inventory: 50, daysLeft: Infinity } },
        products: ['RAW'],
        bill: {},
        projectedStock: {},
        daysUntilFull: Infinity,
      },
    ],
    loop: true,
  };
  const plan = computeChainPlan(snapshot, String);
  assert.deepEqual(plan.stops[0].unloadCx, {});
  assert.equal(plan.stops[0].unloadChain.size, 0);
  assert.equal(plan.stops[0].returnLoad.RAW, 90);
  // 全自给基地无净消耗 → 满载分摊无瓶颈可言。
  assert.equal(plan.fullLoadUsableDays, undefined);
});

await check('loop self-sufficient base gets no delivery bill with fractional daily rates', () => {
  const site = { siteId: 'A', address: { id: 'A' } };
  sitesStore.all.value.push(site);
  const billOf = (input, output) => {
    fixture.burns.A = {
      burn: { RAT: { input, output, workforce: 0, inventory: 0, daysLeft: 0 } },
    };
    const snapshot = collectChainPlanningSnapshot({
      originNaturalId: 'CX',
      capacity,
      bases: [
        { siteId: 'A', naturalId: 'A', planetName: 'A', site, config: { days: 10, cxBuy: true } },
      ],
      loop: true,
    });
    return snapshot.bases[0].bill;
  };
  // 自给和净产不能因逐项取整而虚报缺口。
  assert.deepEqual(billOf(2.4, 2.4), {});
  assert.deepEqual(billOf(1.2, 1.3), {});
  assert.deepEqual(billOf(2.5, 1), { RAT: 2 });
});

await check('loop usable days stay blank when a net-consumer material has no dimensions', () => {
  const snapshot = {
    originNaturalId: 'CX',
    capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
    originStock: {},
    purchaseStock: {},
    planetRanks: { A: 0 },
    materials: {},
    consumers: new Map(),
    bases: [
      {
        naturalId: 'A',
        planetName: 'A',
        days: 10,
        cxBuy: true,
        burn: { RAW: { input: 2, output: 0, workforce: 0, inventory: 0, daysLeft: Infinity } },
        products: [],
        bill: {},
        projectedStock: {},
        daysUntilFull: Infinity,
      },
    ],
    loop: true,
  };
  // 物料维度没下发：宁可显示 —，也不按 0 重量报出偏大的天数。
  assert.equal(computeChainPlan(snapshot, String).fullLoadUsableDays, undefined);
  const weighed = computeChainPlan(
    { ...snapshot, materials: { RAW: { weight: 2, volume: 1 } } },
    String,
  );
  // 净日耗 2 × 2t = 4t/日 → 500t ÷ 4 = 125 天（体积 250 天，重量先到）。
  assert.equal(weighed.fullLoadUsableDays, 125);
});

await check('loop net producer at fractional cycle neither blocks nor under-extracts', () => {
  // 自产 3/日、自耗 2/日、周期 1.5 天：净余 1.5/轮，不得生成送达缺口（否则整条环线被阻塞）。
  const snapshot = {
    originNaturalId: 'CX',
    capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
    originStock: {},
    purchaseStock: {},
    planetRanks: { A: 0 },
    materials: { RAW: { weight: 1, volume: 1 } },
    consumers: new Map(),
    bases: [
      {
        naturalId: 'A',
        planetName: 'A',
        days: 1.5,
        cxBuy: true,
        burn: { RAW: { input: 2, output: 3, workforce: 0, inventory: 0, daysLeft: Infinity } },
        products: ['RAW'],
        bill: {},
        projectedStock: {},
        daysUntilFull: Infinity,
      },
    ],
    loop: true,
  };
  const plan = computeChainPlan(snapshot, String);
  assert.equal(plan.hasUnmetChainDemand, undefined);
  assert.deepEqual(plan.stops[0].unloadCx, {});
  assert.equal(plan.stops[0].returnLoad.RAW, 1);
});

await check('loop counts net-consuming group-made cargo as recurring external supply', () => {
  // 出发库存足够首轮，后续没有归航补回。
  const snapshot = {
    originNaturalId: 'CX',
    capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
    originStock: { COF: 200 },
    purchaseStock: {},
    planetRanks: { A: 0 },
    materials: { COF: { weight: 1, volume: 1 } },
    consumers: new Map(),
    bases: [
      {
        naturalId: 'A',
        planetName: 'A',
        days: 10,
        cxBuy: true,
        burn: { COF: { input: 0, output: 1, workforce: 12, inventory: 0, daysLeft: Infinity } },
        products: ['COF'],
        bill: { COF: 110 },
        projectedStock: {},
        daysUntilFull: Infinity,
      },
    ],
    loop: true,
  };
  const plan = computeChainPlan(snapshot, String);
  assert.equal(plan.stops[0].unloadCx.COF, 110);
  assert.equal(plan.stops[0].returnLoad.COF, undefined);
  assert.equal(plan.fullLoadUsableDays, 500 / 11);
  assert.deepEqual(plan.purchaseBill, { COF: 110 });
  assert.deepEqual(plan.loopOriginReturn, {});
  assert.deepEqual(plan.originPickup, {});
  assert.equal(plan.hasUnmetChainDemand, undefined);
});

await check('loop usable days read ship capacity and base BURN, not UNLOAD steps', () => {
  sitesStore.all.value = [{ siteId: 'A', address: { id: 'A' } }];
  fixture.burns.A = {
    burn: { RAT: { input: 2, output: 0, workforce: 0, inventory: 0, daysLeft: 0 } },
  };
  fixture.materials.RAT = { weight: 2, volume: 1 };
  const waypoints = [{ location: 'CX' }, { location: 'A' }, { location: 'CX' }];
  // 单基地独享 100t/100m³：净日耗 4t/2m³ → min(25, 50) = 25 天（与 UNLOAD 步骤量无关）。
  assert.equal(nativeRouteUsableDays(waypoints, { weight: 100, volume: 100 }), 25);
  // 游戏里手建的 Loop 首站就是基地：按基地去重、跳过非基地航点，不再机械跳过首末站。
  sitesStore.all.value.push({ siteId: 'B', address: { id: 'B' } });
  fixture.burns.B = {
    burn: { RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 0 } },
  };
  const baseLoop = [{ location: 'A' }, { location: 'B' }, { location: 'A' }];
  // A 净 2/日 × (2t,1m³) + B 净 1/日 × (2t,1m³) → 100 ÷ 6 = 16.67 天（重量先到）。
  assert.equal(nativeRouteUsableDays(baseLoop, { weight: 100, volume: 100 }), 100 / 6);
  // BURN 未加载 → 不伪造（物料维度缺失的守卫在 netDailyBundle/规划侧断言）。
  delete fixture.burns.A;
  assert.equal(nativeRouteUsableDays(waypoints, { weight: 100, volume: 100 }), undefined);
});

await check(
  'waypoints: each ticker gets one exact-amount step (purchased + chain UNLOAD merge)',
  () => {
    const plan = {
      originNaturalId: 'CX',
      cxBill: { RAT: 14 },
      finalUnload: { FE: 3 },
      stops: [
        {
          naturalId: 'A',
          unloadCx: {},
          unloadChain: new Map(),
          load: new Map([['RAT', { amount: 2 }]]),
        },
        {
          naturalId: 'B',
          unloadCx: { RAT: 14 },
          unloadChain: new Map([['RAT', { amount: 2 }]]),
          load: new Map([['FE', { amount: 3 }]]),
        },
      ],
    };
    // 默认模式的基地定量装卸使用 min=max=计划量，同料号的采购与链上卸货合并。
    const expected = [
      { location: 'CX', steps: [{ kind: 'load', ticker: 'RAT', amount: 14 }] },
      { location: 'A', steps: [{ kind: 'load', ticker: 'RAT', amount: 2 }] },
      {
        location: 'B',
        steps: [
          { kind: 'unload', ticker: 'RAT', amount: 16 },
          { kind: 'load', ticker: 'FE', amount: 3 },
        ],
      },
      { location: 'CX', steps: [{ kind: 'unload', ticker: 'FE', amount: 3 }] },
    ];
    assert.deepEqual(buildNativeWaypoints(plan), expected);
  },
);

await check(
  'socket step payload: LOAD/UNLOAD send min=max=units, refuel stays CAPACITY',
  async () => {
    // 写入口径的报文断言（用户 2026-11-21 定）：同一个数量同时下发到 minimum 与 maximum，
    // 缺量时由原生步骤原地等待；新建步骤默认 min=1，所以 minimum 必须显式写。
    socketMessages.length = 0;
    const edit = socketEditStep('r1', 'w1', 's1', 'LOAD', 'm1', 42);
    await new Promise(resolve => setTimeout(resolve, 0));
    const sent = socketMessages.at(-1);
    assert.equal(sent.messageType, 'SHIP_ROUTES_EDIT_LOAD_STEP');
    assert.equal(sent.contextId, 'CTX');
    assert.deepEqual(sent.payload.minimum, { type: 'ABSOLUTE', units: 42 });
    assert.deepEqual(sent.payload.maximum, { type: 'ABSOLUTE', units: 42 });
    assert.equal(sent.payload.stores, 'BASE_AND_WAREHOUSE');
    assert.equal(sent.payload.retain, 0);
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: { id: 'r1', naturalId: 'N1', waypoints: [] },
    });
    assert.equal((await edit).id, 'r1');

    // 补油是唯一例外：上下限都 CAPACITY（= 补满），不带绝对数量。
    const refuel = socketEditRefuelStep('r1', 'w1', 's1', 'STL');
    await new Promise(resolve => setTimeout(resolve, 0));
    const fuel = socketMessages.at(-1).payload;
    assert.deepEqual(fuel.minimum, { type: 'CAPACITY', units: 0 });
    assert.deepEqual(fuel.maximum, { type: 'CAPACITY', units: 0 });
    assert.equal(fuel.source, 'LOCAL_STORE');
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: { id: 'r1', naturalId: 'N1', waypoints: [] },
    });
    await refuel;
  },
);

await check(
  'socket assign route sends SHIP_ROUTES_ASSIGN_ROUTE and matches SHIP_DATA or SHIP_ROUTES_EXECUTION',
  async () => {
    socketMessages.length = 0;
    const assignByShip = socketAssignRoute('ship-1', 'route-1');
    await new Promise(resolve => setImmediate(resolve));
    const sent = socketMessages.at(-1);
    assert.equal(sent.messageType, 'SHIP_ROUTES_ASSIGN_ROUTE');
    assert.equal(sent.contextId, 'CTX');
    assert.equal(sent.payload.shipId, 'ship-1');
    assert.equal(sent.payload.routeId, 'route-1');
    assert.equal(typeof sent.payload.actionId, 'string');
    let settled = false;
    assignByShip.then(() => {
      settled = true;
    });
    // Unrelated ship or different route assignment must not resolve this request.
    dispatchForce({
      type: 'SHIP_DATA',
      data: { id: 'ship-2', assignedRoute: 'route-1' },
    });
    dispatchForce({
      type: 'SHIP_DATA',
      data: { id: 'ship-1', assignedRoute: 'route-other' },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    dispatchForce({
      type: 'SHIP_DATA',
      data: { id: 'ship-1', assignedRoute: 'route-1' },
    });
    await assignByShip;
    assert.equal(settled, true);

    const assignByExec = socketAssignRoute('ship-1', 'route-2');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socketMessages.at(-1).messageType, 'SHIP_ROUTES_ASSIGN_ROUTE');
    dispatchForce({
      type: 'SHIP_ROUTES_EXECUTION',
      data: { shipId: 'ship-1', route: { id: 'route-2' } },
    });
    await assignByExec;

    const sentCount = socketMessages.length;
    await assert.rejects(
      socketAssignRoute('ship-1', 'route-3', () => {
        throw new Error('stale ship state');
      }),
      /stale ship state/,
    );
    assert.equal(socketMessages.length, sentCount);
  },
);

await check('RT preflight reports unresolved waypoints and materials before creation', async () => {
  socketMessages.length = 0;
  fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
  const waypoints = [
    { location: 'CX', steps: [{ kind: 'load', ticker: 'UNKNOWN', amount: 10 }] },
    { location: 'MISSING', steps: [{ kind: 'unload', ticker: 'UNKNOWN', amount: 10 }] },
  ];
  const signal = new AbortController().signal;
  const checkedRoute = await checkNativeRoute(waypoints, signal);
  assert.deepEqual(checkedRoute.issues, [
    'CX · 找不到物料 UNKNOWN。',
    '无法确认航点 MISSING 的地址。',
    'MISSING · 找不到物料 UNKNOWN。',
  ]);
  await assert.rejects(
    writeNativeRouteBySocket({ waypoints, legs: [], name: '', checkedRoute }, signal, () => {}),
    /无法确认航点 MISSING/,
  );
  assert.deepEqual(socketMessages, []);
});

await check(
  'RT writer checks defaults, pipelines stages, writes ranged load/unload, and adds UNLOAD_ALL directly',
  async () => {
    socketMessages.length = 0;
    fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
    fixture.addresses.A = { encoded: 'OTHER|PLA,A' };
    fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
    const waypoints = [
      {
        location: 'CX',
        steps: [
          { kind: 'unload', ticker: 'H2O', amount: 4, minimum: 0 },
          { kind: 'refuel', tank: 'STL' },
          { kind: 'load', ticker: 'H2O', amount: 10 },
          { kind: 'load', ticker: 'H2O', amount: 8, minimum: 0 },
        ],
      },
      {
        location: 'A',
        steps: [{ kind: 'unload', ticker: 'H2O', amount: 10 }, { kind: 'unload-all' }],
      },
    ];
    const signal = new AbortController().signal;
    const checkedRoute = await checkNativeRoute(waypoints, signal);
    assert.deepEqual(checkedRoute.issues, []);
    assert.deepEqual(socketMessages, []);
    const legs = [{ fuelPercent: 25 }, { fuelPercent: 25 }];
    const completedWaypoints = [];
    const written = writeNativeRouteBySocket(
      { waypoints, legs, name: '', checkedRoute },
      signal,
      (_, completed) => completedWaypoints.push(completed),
    );
    const route = { id: 'r1', naturalId: 'RT-TEST-1', repeats: false, waypoints: [] };
    let cursor = 0;
    async function nextMessages(expectedTypes) {
      await new Promise(resolve => setImmediate(resolve));
      const batch = socketMessages.slice(cursor);
      cursor = socketMessages.length;
      assert.deepEqual(
        batch.map(x => x.messageType),
        expectedTypes.map(x => 'SHIP_ROUTES_' + x),
      );
      return batch;
    }
    const first = {
      id: 'w1',
      destination: 'HOME|STA,CX',
      landing: true,
      fuelUsageFactor: 0.25,
      reactorUsageFactor: 0.5,
      preferences: { ftlPreference: 'LEAST_JUMPS', useGateways: true },
      steps: [],
    };
    const second = {
      ...first,
      id: 'w2',
      destination: { lines: [], encoded: 'OTHER|PLA,A' },
      preferences: { ...first.preferences, useGateways: false },
      steps: [],
    };
    await nextMessages(['GET_ROUTES']);
    dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes: [] } });
    await nextMessages(['CREATE_ROUTE']);
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });

    // Stage 2: both waypoints in one burst.
    await nextMessages(['ADD_WAYPOINT', 'ADD_WAYPOINT']);
    route.waypoints.push(first, second);
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });

    // Stage 3: only w2 needs EDIT_WAYPOINT, plus all 6 ADD_STEP in one burst.
    const stage3 = await nextMessages([
      'ADD_STEP',
      'ADD_STEP',
      'ADD_STEP',
      'ADD_STEP',
      'EDIT_WAYPOINT',
      'ADD_STEP',
      'ADD_STEP',
    ]);
    assert.equal(stage3.at(-1).payload.type, 'UNLOAD_ALL');
    second.preferences.useGateways = true;
    const returnUnload = {
      id: 's0',
      type: 'UNLOAD',
      material: { id: 'water' },
      minimum: { type: 'ABSOLUTE', units: 1 },
      maximum: { type: 'ABSOLUTE', units: 4 },
    };
    const optionalLoad = {
      id: 's4',
      type: 'LOAD',
      material: { id: 'water' },
      minimum: { type: 'ABSOLUTE', units: 1 },
      maximum: { type: 'ABSOLUTE', units: 8 },
      retain: 0,
    };
    first.steps.push(
      returnUnload,
      {
        id: 's1',
        type: 'REFUEL',
        fuel: 'STL',
        source: 'LOCAL_STORE',
        minimum: { type: 'CAPACITY', units: 0 },
        maximum: { type: 'CAPACITY', units: 0 },
      },
      {
        id: 's3',
        type: 'LOAD',
        material: { id: 'water' },
        minimum: { type: 'ABSOLUTE', units: 10 },
        maximum: { type: 'ABSOLUTE', units: 10 },
        retain: 0,
      },
      optionalLoad,
    );
    const unload = {
      id: 's2',
      type: 'UNLOAD',
      material: { id: 'water' },
      minimum: { type: 'ABSOLUTE', units: 1 },
      maximum: { type: 'ABSOLUTE', units: 10 },
    };
    second.steps.push(unload, { id: 'clear', type: 'UNLOAD_ALL' });
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });

    // Stage 4: only the 3 non-matching steps are edited in one burst.
    const stage4 = await nextMessages(['EDIT_UNLOAD_STEP', 'EDIT_LOAD_STEP', 'EDIT_UNLOAD_STEP']);
    assert.deepEqual(stage4[0].payload.minimum, { type: 'ABSOLUTE', units: 0 });
    assert.deepEqual(stage4[0].payload.maximum, { type: 'ABSOLUTE', units: 4 });
    assert.deepEqual(stage4[1].payload.minimum, { type: 'ABSOLUTE', units: 0 });
    assert.deepEqual(stage4[1].payload.maximum, { type: 'ABSOLUTE', units: 8 });
    assert.deepEqual(stage4[2].payload.minimum, { type: 'ABSOLUTE', units: 10 });
    assert.deepEqual(stage4[2].payload.maximum, { type: 'ABSOLUTE', units: 10 });
    returnUnload.minimum.units = 0;
    optionalLoad.minimum.units = 0;
    unload.minimum.units = 10;
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });

    const result = await written;
    assert.equal(result.routeId, 'r1');
    assert.equal(result.repeats, false);
    assert.equal(completedWaypoints.at(-1), 2);
    assert.equal(socketMessages.length, 14);
  },
);

await check(
  'RT writer skips GET_ROUTES with known route IDs, pipelines rename/repeat, and rejects wrong order',
  async () => {
    socketMessages.length = 0;
    fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
    fixture.addresses.A = { encoded: 'OTHER|PLA,A' };
    const waypoints = [
      { location: 'CX', steps: [] },
      { location: 'A', steps: [] },
    ];
    const signal = new AbortController().signal;
    const checkedRoute = await checkNativeRoute(waypoints, signal);
    const written = writeNativeRouteBySocket(
      {
        waypoints,
        legs: [{ fuelPercent: 25 }, { fuelPercent: 25 }],
        name: 'Loop Chain',
        repeats: true,
        existingRouteIds: new Set(['old-1']),
        checkedRoute,
      },
      signal,
      () => {},
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(
      socketMessages.map(x => x.messageType),
      ['SHIP_ROUTES_CREATE_ROUTE'],
    );
    const createActionId = socketMessages[0].payload.actionId;
    // Unrelated existing, foreign-actionId empty, or non-empty route responses must be ignored.
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: { id: 'old-1', naturalId: 'RT-OLD', waypoints: [] },
    });
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: {
        id: 'manual-empty',
        naturalId: 'RT-MANUAL',
        name: null,
        repeats: false,
        waypoints: [],
      },
      actionId: 'foreign-action-id',
    });
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: { id: 'other-busy', naturalId: 'RT-OTHER', name: 'Other', waypoints: [] },
    });
    const route = { id: 'r2', naturalId: 'RT-TEST-2', name: null, repeats: false, waypoints: [] };
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: structuredClone(route),
      actionId: createActionId,
    });

    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(
      socketMessages.slice(1).map(x => x.messageType),
      [
        'SHIP_ROUTES_ADD_WAYPOINT',
        'SHIP_ROUTES_ADD_WAYPOINT',
        'SHIP_ROUTES_RENAME_ROUTE',
        'SHIP_ROUTES_SET_REPEAT',
      ],
    );
    assert.equal(socketMessages[1].payload.destination, 'HOME|STA,CX');
    assert.equal(socketMessages[2].payload.destination, 'OTHER|PLA,A');
    const wp = (id, destination) => ({
      id,
      destination,
      landing: true,
      fuelUsageFactor: 0.25,
      reactorUsageFactor: 0.5,
      preferences: { ftlPreference: 'LEAST_JUMPS', useGateways: true },
      steps: [],
    });
    route.name = 'Loop Chain';
    route.repeats = true;
    // Also verify entity-field destination fallback without lines array.
    route.waypoints.push(wp('w1', 'HOME|STA,CX'), wp('w2', { entity: { naturalId: 'A' } }));
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
    const result = await written;
    assert.equal(result.routeId, 'r2');
    assert.equal(result.repeats, true);
    assert.equal(socketMessages.length, 5);

    // Reversed waypoint order from server must fail loudly.
    socketMessages.length = 0;
    const reversed = assert.rejects(
      writeNativeRouteBySocket(
        {
          waypoints,
          legs: [{ fuelPercent: 25 }, { fuelPercent: 25 }],
          name: '',
          existingRouteIds: new Set(['r2']),
          checkedRoute,
        },
        signal,
        () => {},
      ),
      /顺序或地址与计划不一致/,
    );
    await new Promise(resolve => setImmediate(resolve));
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: { id: 'r3', naturalId: 'RT-TEST-3', name: null, repeats: false, waypoints: [] },
    });
    await new Promise(resolve => setImmediate(resolve));
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: {
        id: 'r3',
        naturalId: 'RT-TEST-3',
        name: null,
        repeats: false,
        waypoints: [wp('w2', 'OTHER|PLA,A'), wp('w1', 'HOME|STA,CX')],
      },
    });
    await reversed;
  },
);

await check('RT writer repairs missing step edits after partial batch quiet timeout', async () => {
  socketMessages.length = 0;
  fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
  fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
  const waypoints = [
    {
      location: 'CX',
      steps: [
        { kind: 'load', ticker: 'H2O', amount: 12 },
        { kind: 'load', ticker: 'H2O', amount: 15 },
      ],
    },
  ];
  const signal = new AbortController().signal;
  const checkedRoute = await checkNativeRoute(waypoints, signal);
  const written = writeNativeRouteBySocket(
    {
      waypoints,
      legs: [{ fuelPercent: 25 }],
      name: '',
      existingRouteIds: new Set(),
      checkedRoute,
    },
    signal,
    () => {},
  );
  const route = { id: 'r4', naturalId: 'RT-TEST-4', name: null, repeats: false, waypoints: [] };
  await new Promise(resolve => setImmediate(resolve));
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await new Promise(resolve => setImmediate(resolve));
  const wp = {
    id: 'w1',
    destination: 'HOME|STA,CX',
    landing: true,
    fuelUsageFactor: 0.25,
    reactorUsageFactor: 0.5,
    preferences: { ftlPreference: 'LEAST_JUMPS', useGateways: true },
    steps: [],
  };
  route.waypoints.push(wp);
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await new Promise(resolve => setImmediate(resolve));
  const s1 = {
    id: 's1',
    type: 'LOAD',
    material: { id: 'water' },
    minimum: { type: 'ABSOLUTE', units: 1 },
    maximum: { type: 'ABSOLUTE', units: 1 },
    retain: 0,
  };
  const s2 = {
    id: 's2',
    type: 'LOAD',
    material: { id: 'water' },
    minimum: { type: 'ABSOLUTE', units: 1 },
    maximum: { type: 'ABSOLUTE', units: 1 },
    retain: 0,
  };
  wp.steps.push(s1, s2);
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(socketMessages.length, 6);
  // Only s1 lands in the batch response; s2 must be repaired after the quiet window.
  let settled = false;
  written.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  s1.minimum.units = 12;
  s1.maximum.units = 12;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  const deadline = Date.now() + 5000;
  while (socketMessages.length < 7) {
    if (settled) {
      assert.fail('write settled before issuing step repair');
    }
    if (Date.now() > deadline) {
      assert.fail('timed out waiting for step repair message');
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const repair = socketMessages.at(-1);
  assert.equal(repair.messageType, 'SHIP_ROUTES_EDIT_LOAD_STEP');
  assert.equal(repair.payload.stepId, 's2');
  assert.equal(repair.payload.maximum.units, 15);
  // Stale response where s2 is still unedited must be ignored by repair wait.
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  s2.minimum.units = 15;
  s2.maximum.units = 15;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  const result = await written;
  assert.equal(result.routeId, 'r4');
  assert.equal(socketMessages.length, 7);
});

await check(
  'RT writer confirms waypoint fuel repair against stale late replies and aborts queued batches immediately',
  async () => {
    socketMessages.length = 0;
    fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
    const waypoints = [{ location: 'CX', steps: [{ kind: 'unload-all' }] }];
    const signal = new AbortController().signal;
    const checkedRoute = await checkNativeRoute(waypoints, signal);
    const written = writeNativeRouteBySocket(
      {
        waypoints,
        legs: [{ fuelPercent: 40 }],
        name: '',
        existingRouteIds: new Set(),
        checkedRoute,
      },
      signal,
      () => {},
    );
    const route = { id: 'r5', naturalId: 'RT-TEST-5', name: null, repeats: false, waypoints: [] };
    await new Promise(resolve => setImmediate(resolve));
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
    await new Promise(resolve => setImmediate(resolve));
    const wp = {
      id: 'w1',
      destination: 'HOME|STA,CX',
      landing: true,
      fuelUsageFactor: 0.25,
      reactorUsageFactor: 0.5,
      preferences: { ftlPreference: 'LEAST_JUMPS', useGateways: true },
      steps: [],
    };
    route.waypoints.push(wp);
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socketMessages.length, 4);
    // Step lands, but fuel is still 25%; after quiet window, EDIT_WAYPOINT repair must wait for 40%.
    let settled = false;
    written.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    wp.steps.push({ id: 'clear', type: 'UNLOAD_ALL' });
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
    const deadline = Date.now() + 5000;
    while (socketMessages.length < 5) {
      if (settled) {
        assert.fail('write settled before issuing waypoint fuel repair');
      }
      if (Date.now() > deadline) {
        assert.fail('timed out waiting for waypoint fuel repair');
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const fuelRepair = socketMessages.at(-1);
    assert.equal(fuelRepair.messageType, 'SHIP_ROUTES_EDIT_WAYPOINT');
    assert.equal(fuelRepair.payload.waypointId, 'w1');
    assert.equal(fuelRepair.payload.fuelUsageFactor, 0.4);
    // Stale 25% snapshot must NOT satisfy the repair wait.
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false);
    wp.fuelUsageFactor = 0.4;
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
    assert.equal((await written).routeId, 'r5');
    assert.equal(socketMessages.length, 5);

    // Aborting after CREATE_ROUTE is already in flight still hands off the confirmed route ID to onCreated.
    socketMessages.length = 0;
    const createAc = new AbortController();
    const handedOff = [];
    const abortedCreate = writeNativeRouteBySocket(
      {
        waypoints,
        legs: [{ fuelPercent: 25 }],
        name: '',
        existingRouteIds: new Set(),
        checkedRoute,
      },
      createAc.signal,
      () => {},
      (id, naturalId) => handedOff.push({ id, naturalId }),
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socketMessages[0].messageType, 'SHIP_ROUTES_CREATE_ROUTE');
    createAc.abort();
    await assert.rejects(abortedCreate, err => err?.name === 'AbortError');
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: { id: 'r-late', naturalId: 'RT-LATE', name: null, repeats: false, waypoints: [] },
      actionId: socketMessages[0].payload.actionId,
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(handedOff, [{ id: 'r-late', naturalId: 'RT-LATE' }]);

    // Final whole-route verification rejects snapshots where an earlier step drifted from the plan.
    socketMessages.length = 0;
    fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
    const driftWaypoints = [
      {
        location: 'CX',
        steps: [
          { kind: 'load', ticker: 'H2O', amount: 12 },
          { kind: 'load', ticker: 'H2O', amount: 15 },
        ],
      },
    ];
    const driftChecked = await checkNativeRoute(driftWaypoints, signal);
    const driftWrite = assert.rejects(
      writeNativeRouteBySocket(
        {
          waypoints: driftWaypoints,
          legs: [{ fuelPercent: 25 }],
          name: 'Renamed',
          existingRouteIds: new Set(),
          checkedRoute: driftChecked,
        },
        signal,
        () => {},
      ),
      /步骤属性与计划不一致/,
    );
    const driftRoute = {
      id: 'r-drift',
      naturalId: 'RT-DRIFT',
      name: null,
      repeats: false,
      waypoints: [],
    };
    await new Promise(resolve => setImmediate(resolve));
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(driftRoute) });
    await new Promise(resolve => setImmediate(resolve));
    const driftWp = {
      id: 'w1',
      destination: 'HOME|STA,CX',
      landing: true,
      fuelUsageFactor: 0.25,
      reactorUsageFactor: 0.5,
      preferences: { ftlPreference: 'LEAST_JUMPS', useGateways: true },
      steps: [],
    };
    driftRoute.name = 'Renamed';
    driftRoute.waypoints.push(driftWp);
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(driftRoute) });
    await new Promise(resolve => setImmediate(resolve));
    // Step 1 matches default (12) so Stage 4 skips it; Step 2 needs edit (1 -> 15).
    driftWp.steps.push(
      {
        id: 'd1',
        type: 'LOAD',
        material: { id: 'water' },
        minimum: { type: 'ABSOLUTE', units: 12 },
        maximum: { type: 'ABSOLUTE', units: 12 },
        retain: 0,
      },
      {
        id: 'd2',
        type: 'LOAD',
        material: { id: 'water' },
        minimum: { type: 'ABSOLUTE', units: 1 },
        maximum: { type: 'ABSOLUTE', units: 1 },
        retain: 0,
      },
    );
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(driftRoute) });
    await new Promise(resolve => setImmediate(resolve));
    const driftEdit = socketMessages.at(-1);
    assert.equal(driftEdit.messageType, 'SHIP_ROUTES_EDIT_LOAD_STEP');
    assert.equal(driftEdit.payload.stepId, 'd2');
    assert.deepEqual(driftEdit.payload.minimum, { type: 'ABSOLUTE', units: 15 });
    assert.deepEqual(driftEdit.payload.maximum, { type: 'ABSOLUTE', units: 15 });
    // Simulate concurrent drift on d1 while d2 reaches 15.
    driftWp.steps[0].minimum.units = 1;
    driftWp.steps[0].maximum.units = 1;
    driftWp.steps[1].minimum.units = 15;
    driftWp.steps[1].maximum.units = 15;
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(driftRoute) });
    await driftWrite;

    // Queued batch cancels immediately when signal aborts while an earlier route request is in flight.
    socketMessages.length = 0;
    const ac = new AbortController();
    let blocker;
    const queued = writeNativeRouteBySocket(
      {
        waypoints,
        legs: [{ fuelPercent: 25 }],
        name: '',
        existingRouteIds: new Set(),
        checkedRoute,
      },
      ac.signal,
      () => {},
      () => {
        // Occupy the route queue right before Stage 2 calls sendRouteBatch.
        blocker = socketGetRoutes();
      },
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socketMessages[0].messageType, 'SHIP_ROUTES_CREATE_ROUTE');
    dispatchForce({
      type: 'SHIP_ROUTES_ROUTE',
      data: { id: 'r6', naturalId: 'RT-TEST-6', name: null, repeats: false, waypoints: [] },
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(
      socketMessages.map(x => x.messageType),
      ['SHIP_ROUTES_CREATE_ROUTE', 'SHIP_ROUTES_GET_ROUTES'],
    );
    // Abort while Stage 2 sendRouteBatch is queued behind GET_ROUTES: rejects immediately without sending ADD_WAYPOINT.
    ac.abort();
    await assert.rejects(queued, err => err?.name === 'AbortError');
    dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes: [] } });
    await blocker;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socketMessages.length, 2);
  },
);

function nativeCargoUpdateFixture() {
  const route = nativeRouteServer([
    { location: 'CX', fuelPercent: 35, refuels: ['STL'] },
    { location: 'A', fuelPercent: 25 },
  ]);
  route.repeats = true;
  route.waypoints[0].steps[0].source = 'LOCAL_STORE';
  const load = (id, type, units, minimum = units) => ({
    id,
    type,
    material: { id: 'water', ticker: 'H2O' },
    maximum: { type: 'ABSOLUTE', units },
    minimum: { type: 'ABSOLUTE', units: minimum },
    retain: 0,
  });
  route.waypoints[0].steps.unshift(load('return', 'UNLOAD', 4, 0));
  route.waypoints[0].steps.push(load('warehouse-load', 'LOAD', 10));
  route.waypoints[1].steps.push(load('base-unload', 'UNLOAD', 10));
  route.waypoints[1].steps.push(load('base-load', 'LOAD', 4));
  const plan = {
    waypoints: [
      {
        location: 'CX',
        steps: [
          { kind: 'unload', ticker: 'H2O', amount: 5, minimum: 0 },
          { kind: 'refuel', tank: 'STL' },
          { kind: 'load', ticker: 'H2O', amount: 10 },
        ],
      },
      {
        location: 'A',
        steps: [
          { kind: 'unload', ticker: 'H2O', amount: 10 },
          { kind: 'load', ticker: 'H2O', amount: 5 },
        ],
      },
    ],
    legs: [{ fuelPercent: 35 }, { fuelPercent: 25 }],
    checkedRoute: {
      issues: [],
      addresses: new Map([
        ['CX', 'S|PLA|STA,CX'],
        ['A', 'S|PLA|STA,A'],
      ]),
      materialIds: new Map([['H2O', 'water']]),
    },
  };
  return { route, plan };
}

await check('RT cargo preview rejects different steps and different flight settings', () => {
  const { route, plan } = nativeCargoUpdateFixture();
  const changes = planNativeRouteCargoUpdate(route, plan);
  assert.deepEqual(
    changes.map(x => [x.stepId, x.before, x.amount, x.minimum]),
    [
      ['return', 4, 5, 0],
      ['base-load', 4, 5, 5],
    ],
  );
  const different = structuredClone(route);
  different.waypoints[0].fuelUsageFactor = 0.4;
  assert.equal(planNativeRouteCargoUpdate(different, plan), undefined);
  different.waypoints[0].fuelUsageFactor = 0.35;
  different.waypoints[0].steps[0].minimum.units = 4;
  assert.equal(planNativeRouteCargoUpdate(different, plan), undefined);
  different.waypoints[0].steps[0].minimum.units = 0;
  different.waypoints[0].steps.reverse();
  assert.equal(planNativeRouteCargoUpdate(different, plan), undefined);
  const unknownStores = structuredClone(route);
  unknownStores.waypoints[0].steps[0].stores = 'UNKNOWN_SCOPE';
  assert.equal(planNativeRouteCargoUpdate(unknownStores, plan), undefined);

  // 保留用户显式设置的 BASE / WAREHOUSE stores，不拦截也不静默改写为 BASE_AND_WAREHOUSE。
  const scoped = structuredClone(route);
  scoped.waypoints[0].steps[0].stores = 'WAREHOUSE';
  scoped.waypoints[1].steps[0].stores = 'BASE';
  scoped.waypoints[1].steps[1].stores = 'BASE';
  const scopedChanges = planNativeRouteCargoUpdate(scoped, plan);
  assert.deepEqual(
    scopedChanges.map(x => [x.stepId, x.stores]),
    [
      ['return', 'WAREHOUSE'],
      ['base-load', 'BASE'],
    ],
  );
});

await check(
  'RT cargo update writes only changed amounts to existing step IDs in batch',
  async () => {
    socketMessages.length = 0;
    const { route, plan } = nativeCargoUpdateFixture();
    const changes = planNativeRouteCargoUpdate(route, plan);
    let started = 0;
    const written = updateNativeRouteCargo(
      route.id,
      plan,
      changes,
      () => true,
      () => started++,
    );
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socketMessages.at(-1).messageType, 'SHIP_ROUTES_GET_ROUTES');
    dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes: [structuredClone(route)] } });
    await new Promise(resolve => setImmediate(resolve));
    const edits = socketMessages.slice(1);
    assert.deepEqual(
      edits.map(x => x.messageType),
      ['SHIP_ROUTES_EDIT_UNLOAD_STEP', 'SHIP_ROUTES_EDIT_LOAD_STEP'],
    );
    for (const [index, change] of changes.entries()) {
      const { payload } = edits[index];
      assert.equal(payload.routeId, 'route-1');
      assert.equal(payload.stepId, index === 0 ? 'return' : 'base-load');
      assert.equal(payload.minimum.units, index === 0 ? 0 : 5);
      assert.equal(payload.maximum.units, 5);
      const step = route.waypoints[index].steps.find(step => step.id === change.stepId);
      step.minimum.units = payload.minimum.units;
      step.maximum.units = payload.maximum.units;
    }
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
    assert.equal((await written).naturalId, 'RT-A-1');
    assert.equal(started, 1);
    assert.equal(socketMessages.length, 3);
    assert.deepEqual(planNativeRouteCargoUpdate(route, plan), []);

    const resync = updateNativeRouteCargo(
      route.id,
      plan,
      [],
      () => true,
      () => assert.fail('unexpected write'),
    );
    await new Promise(resolve => setImmediate(resolve));
    dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes: [structuredClone(route)] } });
    assert.equal((await resync).id, route.id);
    assert.equal(socketMessages.length, 4);
    assert.equal(socketMessages.at(-1).messageType, 'SHIP_ROUTES_GET_ROUTES');
  },
);

await check(
  'RT cargo update rechecks preview and stops between batches if a ship is assigned mid-write',
  async () => {
    socketMessages.length = 0;
    const { route, plan } = nativeCargoUpdateFixture();
    const changes = planNativeRouteCargoUpdate(route, plan);
    const changedRoute = structuredClone(route);
    changedRoute.waypoints[0].steps[0].maximum.units = 6;
    const stale = assert.rejects(
      updateNativeRouteCargo(
        route.id,
        plan,
        changes,
        () => true,
        () => assert.fail('unexpected write'),
      ),
      /已变化/,
    );
    await new Promise(resolve => setImmediate(resolve));
    dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes: [changedRoute] } });
    await stale;
    assert.equal(socketMessages.length, 1);

    // 21 changes split into two batches (20 + 1); assigning a ship after batch 1 stops batch 2.
    socketMessages.length = 0;
    const bigRoute = nativeRouteServer([{ location: 'CX', fuelPercent: 25 }]);
    const bigSteps = [];
    for (let i = 0; i < 21; i++) {
      bigRoute.waypoints[0].steps.push({
        id: `s-${i}`,
        type: 'LOAD',
        material: { id: 'water', ticker: 'H2O' },
        minimum: { type: 'ABSOLUTE', units: 10 },
        maximum: { type: 'ABSOLUTE', units: 10 },
        retain: 0,
      });
      bigSteps.push({ kind: 'load', ticker: 'H2O', amount: 11 + i });
    }
    const bigPlan = {
      waypoints: [{ location: 'CX', steps: bigSteps }],
      legs: [{ fuelPercent: 25 }],
      checkedRoute: {
        issues: [],
        addresses: new Map([['CX', 'S|PLA|STA,CX']]),
        materialIds: new Map([['H2O', 'water']]),
      },
    };
    const bigChanges = planNativeRouteCargoUpdate(bigRoute, bigPlan);
    assert.equal(bigChanges.length, 21);
    let unassigned = true;
    const partial = assert.rejects(
      updateNativeRouteCargo(
        bigRoute.id,
        bigPlan,
        bigChanges,
        () => unassigned,
        () => {},
      ),
      /无法确认原生 RT 未分配/,
    );
    await new Promise(resolve => setImmediate(resolve));
    dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes: [structuredClone(bigRoute)] } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socketMessages.length, 21);
    for (let i = 0; i < 20; i++) {
      const step = bigRoute.waypoints[0].steps[i];
      step.minimum.units = 11 + i;
      step.maximum.units = 11 + i;
    }
    unassigned = false;
    dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(bigRoute) });
    await partial;
    assert.equal(socketMessages.length, 21);
    assert.deepEqual(
      planNativeRouteCargoUpdate(bigRoute, bigPlan).map(x => x.stepId),
      ['s-20'],
    );
  },
);

const loopInput = bs => ({
  ship: { id: 'S', registration: 'S' },
  origin: 'CX',
  bases: bs,
  capacity: { weight: 100, volume: 100, freeWeight: 100, freeVolume: 100 },
});
const fakeEstimate =
  hoursOf =>
  async ({ stops }) => {
    const h = hoursOf();
    const legs = [];
    let t = 1_000_000;
    const per = h / (stops.length + 1);
    for (let i = 0; i <= stops.length; i++) {
      legs.push({ ok: true, hours: per, departAtMs: t, arriveAtMs: t + per * 3600000 });
      t += per * 3600000;
    }
    return { ok: true, shipRegistration: 'S', legs, totalHours: h };
  };

await check('loop rounds full trip hours up to whole provisioning days', async () => {
  const bs = bases();
  for (const base of bs) {
    fixture.burns[base.siteId].burn.RAT.input = 8;
  }
  for (const [hours, days] of [
    [3.5, 1],
    [24, 1],
    [24.01, 2],
    [48, 2],
    [48.01, 3],
    [72, 3],
  ]) {
    const inputs = [];
    const result = await computeLoopPlan(loopInput(bs), input => {
      inputs.push(input);
      assert.equal(input.nativeRoute, true);
      assert.equal(input.refuelAtOrigin, true);
      return fakeEstimate(() => hours)(input);
    });
    assert.equal(result.ok, true);
    assert.equal(result.supplyDays, days);
    assert.equal(result.cycleHours, hours);
    assert.deepEqual(result.plan.cxBill, { RAT: 16 * days });
    assert.ok(
      result.plan.stops.every(stop => stop.days === days && stop.unloadCx.RAT === 8 * days),
    );
    assert.equal(result.plan.fullLoadUsableDays, 6.25);
    assert.deepEqual(buildNativeWaypoints(result.plan)[0].steps, [
      { kind: 'load', ticker: 'RAT', amount: 16 * days },
    ]);
    assert.equal(inputs.length, days === 1 ? 1 : 2);
    assert.deepEqual(inputs.at(-1).legPayloads, [16 * days, 8 * days, 0]);
  }
});

await check(
  'manual waypoint order drives ship subplans, loop estimates and native RT',
  async () => {
    const bs = bases().reverse();
    const input = { originNaturalId: 'CX', capacity, bases: bs };
    const stopIds = plan => plan.stops.map(stop => stop.naturalId);
    assert.deepEqual(stopIds(planChainRoute(input)), ['A', 'B']);
    const manual = planChainRoute({ ...input, manualBaseOrder: true });
    assert.deepEqual(stopIds(manual), ['B', 'A']);
    const parts = splitChainPlanAcrossShips(manual, [ship('S1')], bs, undefined, undefined, {
      manualBaseOrder: true,
    });
    assert.deepEqual(stopIds(parts[0].plan), ['B', 'A']);
    assert.deepEqual(
      buildNativeWaypoints(parts[0].plan).map(stop => stop.location),
      ['CX', 'B', 'A', 'CX'],
    );

    const loop = await computeLoopPlan(
      { ...loopInput(bs), manualBaseOrder: true },
      estimateInput => {
        assert.deepEqual(
          estimateInput.stops.map(stop => stop.naturalId),
          ['B', 'A'],
        );
        return fakeEstimate(() => 12)(estimateInput);
      },
    );
    assert.equal(loop.ok, true);
    assert.deepEqual(
      buildNativeWaypoints(loop.plan, false, true).map(stop => stop.location),
      ['CX', 'B', 'A'],
    );
  },
);

await check('loop re-estimates when a heavier load crosses into the next day', async () => {
  const bs = bases();
  for (const base of bs) {
    fixture.burns[base.siteId].burn.RAT.input = 8;
  }
  const estimates = [25, 49, 52];
  const loads = [];
  const result = await computeLoopPlan(loopInput(bs), input => {
    loads.push(input.legPayloads[0]);
    return fakeEstimate(() => estimates[loads.length - 1])(input);
  });
  assert.equal(result.ok, true);
  assert.equal(result.supplyDays, 3);
  assert.equal(result.cycleHours, 52);
  assert.deepEqual(loads, [16, 32, 48]);
});

await check('loop declines conflicting day estimates and loads that no longer fit', async () => {
  const bs = bases();
  const alternating = await computeLoopPlan(loopInput(bs), input =>
    fakeEstimate(() => (input.legPayloads[0] === 2 ? 25 : 24))(input),
  );
  assert.equal(alternating.ok, false);
  assert.match(alternating.reasons.join(' '), /未收敛/);

  const result = await computeLoopPlan(
    {
      ...loopInput(bs),
      capacity: { weight: 3, volume: 3, freeWeight: 3, freeVolume: 3 },
    },
    input => fakeEstimate(() => 25)(input),
  );
  assert.equal(result.ok, false);
  assert.equal(result.supplyDays, 2);
  assert.match(result.reasons.join(' '), /2 天.*舱容/);
  assert.deepEqual(result.previousTiming, { supplyDays: 1, flightHours: 25 });
  assert.equal(result.estimate, undefined);
});

await check(
  'loop flight-time refinement recovers after a candidate changes to a previously tried day',
  async () => {
    const bs = bases();
    const result = await computeLoopPlan(
      { ...loopInput(bs), waypointSortMode: 'flight-time' },
      input => fakeEstimate(() => (input.stops[0]?.naturalId === 'B' ? 20 : 30))(input),
      async () => ({
        ok: true,
        order: ['A', 'B'],
        totalHours: 3,
        hours: {
          CX: { A: 1, B: 2 },
          A: { CX: 1, B: 2 },
          B: { CX: 1, A: 2 },
        },
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.supplyDays, 1);
    assert.equal(result.cycleHours, 20);
    assert.deepEqual(
      result.plan.stops.map(stop => stop.naturalId),
      ['B', 'A'],
    );
  },
);

await check('loop re-estimates a refreshed candidate plan before reporting its cycle', async () => {
  const bs = bases();
  let baCalls = 0;
  const result = await computeLoopPlan(
    { ...loopInput(bs), waypointSortMode: 'flight-time' },
    input => {
      if (input.stops[0]?.naturalId === 'B') {
        baCalls++;
        return fakeEstimate(() => (baCalls === 1 ? 30 : 34))(input);
      }
      return fakeEstimate(() => 40)(input);
    },
    async () => ({
      ok: true,
      order: ['A', 'B'],
      totalHours: 4,
      hours: {},
    }),
  );
  assert.equal(result.ok, true);
  assert.equal(result.supplyDays, 2);
  assert.equal(result.cycleHours, 34);
  assert.equal(baCalls, 2);
  assert.deepEqual(
    result.plan.stops.map(stop => stop.naturalId),
    ['B', 'A'],
  );
});

await check(
  'loop flight-time refinement keeps the accepted active-stop order with filtered bases',
  async () => {
    const bs = bases();
    const siteC = { siteId: 'C', address: { id: 'C' } };
    sitesStore.all.value.push(siteC);
    fixture.burns.C = { burn: {} };
    fixture.bills.C = {};
    bs.push({
      siteId: 'C',
      naturalId: 'C',
      planetName: 'C',
      site: siteC,
      config: { days: 10, cxBuy: true },
    });
    const result = await computeLoopPlan(
      { ...loopInput(bs), waypointSortMode: 'flight-time' },
      input => fakeEstimate(() => (input.stops[0]?.naturalId === 'B' ? 20 : 30))(input),
      async input => ({
        ok: true,
        order: input.stops.map(stop => stop.naturalId).sort(),
        totalHours: 3,
        hours: {},
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.supplyDays, 1);
    assert.equal(result.cycleHours, 20);
    assert.deepEqual(
      result.plan.stops.map(stop => stop.naturalId),
      ['B', 'A'],
    );
  },
);

await check(
  'loop candidate estimate failures are skipped without discarding the converged plan',
  async () => {
    const bs = bases();
    const result = await computeLoopPlan(
      { ...loopInput(bs), waypointSortMode: 'flight-time' },
      input => {
        if (input.stops[0]?.naturalId === 'B') {
          throw new Error('candidate estimate failed');
        }
        return fakeEstimate(() => 12)(input);
      },
      async () => ({
        ok: true,
        order: ['A', 'B'],
        totalHours: 3,
        hours: {},
      }),
    );
    assert.equal(result.ok, true);
    assert.equal(result.cycleHours, 12);
    assert.deepEqual(
      result.plan.stops.map(stop => stop.naturalId),
      ['A', 'B'],
    );
  },
);

await check('loop flight-time refinement respects an aborted signal', async () => {
  const bs = bases();
  const controller = new AbortController();
  controller.abort();
  const result = await computeLoopPlan(
    { ...loopInput(bs), waypointSortMode: 'flight-time', signal: controller.signal },
    async () => assert.fail('aborted loop should not estimate'),
    async () => ({
      ok: true,
      order: ['A', 'B'],
      totalHours: 3,
      hours: {},
    }),
  );
  assert.equal(result.ok, false);
  assert.match(result.reasons.join(' '), /取消/);
});

await check(
  'loop rejects a one-day load that exceeds free cargo capacity before estimation',
  async () => {
    const result = await computeLoopPlan(
      {
        ...loopInput(bases()),
        capacity: { weight: 100, volume: 100, freeWeight: 1, freeVolume: 1 },
      },
      async () => assert.fail('invalid cargo should not be sent to the estimator'),
    );
    assert.equal(result.ok, false);
    assert.ok(result.reasons.some(reason => reason.includes('舱容')));
  },
);

await check(
  'loop turns warehouse and market shortages into readiness gaps, not smaller loads',
  () => {
    const snapshot = collectChainPlanningSnapshot({
      originNaturalId: 'CX',
      bases: bases(),
      capacity,
      loop: true,
    });
    const supplied = computeChainPlan({ ...snapshot, originStock: { RAT: 2 } }, String);
    const empty = computeChainPlan(
      { ...snapshot, originStock: {}, purchaseStock: { RAT: 0 } },
      String,
    );
    assert.deepEqual(buildNativeWaypoints(supplied), buildNativeWaypoints(empty));
    assert.deepEqual(empty.cxBill, { RAT: 2 });
    const first = loopStockingBill(empty.cxBill, {}, { stl: 10, ftl: 0 }, { stl: 3, ftl: 0 }, 1);
    assert.deepEqual(billShortfall(first, { RAT: 2, SF: 3 }), {});
    assert.deepEqual(billShortfall(first, { RAT: 1, SF: 3 }), { RAT: 1 });
  },
);

await check('loop reserves return capacity for the next round before optional cargo', async () => {
  const bs = bases();
  const material = (input, output) => ({ input, output, workforce: 0, inventory: 0, daysLeft: 0 });
  fixture.burns.A.burn = { RAW: material(0, 4), COF: material(3, 0), RAT: material(0, 10) };
  fixture.burns.B.burn = { RAW: material(4, 0), COF: material(0, 3) };
  fixture.products.A = ['RAW', 'RAT'];
  fixture.products.B = ['COF'];
  const result = await computeLoopPlan(
    {
      ...loopInput(bs),
      capacity: { weight: 5, volume: 5, freeWeight: 5, freeVolume: 5 },
    },
    fakeEstimate(() => 24),
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.plan.loopOriginReturn, { COF: 3 });
  assert.deepEqual(result.plan.cxBill, { COF: 3 });
  assert.equal(result.plan.finalUnload.COF, 3);
  assert.equal(result.plan.finalUnload.RAT, 1);
  assert.deepEqual(result.plan.purchaseBill, {});
  assert.deepEqual(
    loopStockingBill(
      result.plan.cxBill,
      result.plan.loopOriginReturn,
      { stl: 10, ftl: 0 },
      { stl: 3, ftl: 0 },
      3,
    ),
    { COF: 3, SF: 23 },
  );
  assert.match(result.plan.warnings.join(' '), /RAT.*留存 9/);
});

await check('loop buys the recurring shortfall and reuses the planned return', async () => {
  const material = (input, output) => ({ input, output, workforce: 0, inventory: 0, daysLeft: 0 });
  const bs = bases();
  fixture.burns.A.burn = { RAW: material(0, 4), BSC: material(5, 0) };
  fixture.burns.B.burn = { RAW: material(4, 0), BSC: material(0, 2) };
  fixture.products.A = ['RAW'];
  fixture.products.B = ['BSC'];
  const result = await computeLoopPlan(
    loopInput(bs),
    fakeEstimate(() => 4),
  );
  assert.equal(result.ok, true);
  assert.equal(result.supplyDays, 1);
  assert.equal(result.plan.cxBill.BSC, 5);
  assert.equal(result.plan.finalUnload.BSC, 2);
  assert.deepEqual(result.plan.loopOriginReturn, { BSC: 2 });
  assert.deepEqual(result.plan.originPickup, { BSC: 2 });
  assert.deepEqual(result.plan.purchaseBill, { BSC: 3 });
  assert.match(result.plan.warnings.join(' '), /BSC.*回运 2.*外部补给 3/);
  assert.deepEqual(buildNativeWaypoints(result.plan)[0].steps, [
    { kind: 'load', ticker: 'BSC', amount: 5 },
  ]);
  const noFuel = { stl: 0, ftl: 0 };
  const bill = loopStockingBill(
    result.plan.cxBill,
    result.plan.loopOriginReturn,
    noFuel,
    noFuel,
    2,
  );
  assert.deepEqual(bill, { BSC: 8 });
  fixture.exchanges.CX = { code: 'AI1' };
  const pkg = cxShortfallPackage('CX', bill, result.plan.loopOriginReturn);
  assert.deepEqual(pkg.groups[0].materials, { BSC: 6 });
});

await check('loop blocks when flight estimate is incomplete', async () => {
  const r = await computeLoopPlan(loopInput(bases()), async () => ({
    ok: false,
    shipRegistration: 'S',
    legs: [],
    totalHours: 0,
  }));
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some(x => x.includes('估时')));
});

await check('loop requires at least one base', async () => {
  const r = await computeLoopPlan(
    loopInput([]),
    fakeEstimate(() => 48),
  );
  assert.equal(r.ok, false);
  assert.ok(r.reasons.some(x => x.includes('基地')));
});

await check('native RT merge: server repeats overrides local loop snapshot', () => {
  const server = { ...nativeRouteServer(stops(25, 50)), repeats: true };
  const local = {
    ...nativeRouteLocal(stops(25, 50), [undefined, 10]),
    loop: true,
    cycleHours: 48,
    repeats: false,
  };
  const merged = mergeRouteRecord(server, 'S', local);
  // Loop 开关以服务端为准（本地 false 被覆盖）；循环标记与周期沿用本地元数据。
  assert.equal(merged.repeats, true);
  assert.equal(merged.loop, true);
  assert.equal(merged.cycleHours, 48);
  // 服务端关闭循环同样覆盖本地开启。
  assert.equal(mergeRouteRecord({ ...server, repeats: false }, 'S', local).repeats, false);
  // 无本地记录（游戏 UI 手建）：只有服务端 repeats，无循环元数据。
  const fresh = mergeRouteRecord(server, 'S', undefined);
  assert.equal(fresh.repeats, true);
  assert.equal(fresh.loop, undefined);
  assert.equal(fresh.cycleHours, undefined);
});

await check('native RT merge preserves optional load and exact unload bounds', () => {
  const waypoint = steps => ({
    id: 'w0',
    destination: 'S|PLA|STA,B0',
    landing: true,
    fuelUsageFactor: 0.25,
    reactorUsageFactor: 0.5,
    preferences: { ftlPreference: 'LEAST_JUMPS', useGateways: true },
    steps,
  });
  const server = {
    id: 'route-1',
    naturalId: 'RT-A-1',
    name: 'RT-A-1',
    repeats: true,
    waypoints: [
      waypoint([
        {
          type: 'LOAD',
          material: { id: 'm', ticker: 'RAT' },
          minimum: { type: 'ABSOLUTE', units: 0 },
          maximum: { type: 'ABSOLUTE', units: 50 },
        },
        {
          type: 'UNLOAD',
          material: { id: 'm', ticker: 'RAT' },
          minimum: { type: 'ABSOLUTE', units: 50 },
          maximum: { type: 'ABSOLUTE', units: 50 },
        },
      ]),
    ],
  };
  const stepsOut = mergeRouteRecord(server, undefined, undefined).waypoints[0].steps;
  assert.deepEqual(stepsOut, [
    { kind: 'load', ticker: 'RAT', amount: 50, capacity: undefined, minimum: 0 },
    { kind: 'unload', ticker: 'RAT', amount: 50, capacity: undefined },
  ]);
});

await check('RTE status parses blocked/waiting candidates, undefined otherwise', () => {
  // 文案待实采校准：先识别手册候选英文关键词，读不到保留 undefined。
  assert.equal(parseRouteStatus('RT-A-1 S1 Step blocked'), 'blocked');
  assert.equal(parseRouteStatus('RT-A-1 S1 Blocked'), 'blocked');
  assert.equal(parseRouteStatus('RT-A-1 S1 Waiting'), 'waiting');
  assert.equal(parseRouteStatus('RT-A-1 S1'), undefined);
});

await check('RTE status flows into running route entries', () => {
  const routes = [nativeRouteServer(stops(25, 50))];
  const rows = [
    { text: 'RT-A-1 S1 Blocked', naturalId: 'RT-A-1', shipId: 'S1', status: 'blocked' },
    { text: 'RT-A-1 S2 Waiting', naturalId: 'RT-A-1', shipId: 'S2', status: 'waiting' },
  ];
  const running = matchRunningRoutes(routes, rows);
  assert.equal(running.entries.length, 2);
  assert.equal(running.entries.find(x => x.shipId === 'S1').status, 'blocked');
  assert.equal(running.entries.find(x => x.shipId === 'S2').status, 'waiting');
});

await check('native RT merge preserves per-round fuel snapshot', () => {
  const server = { ...nativeRouteServer(stops(25, 50)), repeats: true };
  const local = {
    ...nativeRouteLocal(stops(25, 50), [undefined, 10]),
    loop: true,
    fuelPerRound: { stl: 120, ftl: 30 },
  };
  assert.deepEqual(mergeRouteRecord(server, 'S', local).fuelPerRound, { stl: 120, ftl: 30 });
  assert.equal(mergeRouteRecord(server, 'S', undefined).fuelPerRound, undefined);
});

await check('loop bills each base for one day, not the hand-entered days', () => {
  const bs = bases();
  for (const base of bs) {
    fixture.bills[base.siteId] = config => ({ RAT: config.days });
  }
  const single = collectChainPlanningSnapshot({ originNaturalId: 'CX', capacity, bases: bs });
  assert.equal(single.bases[0].bill.RAT, 10);
  assert.equal(single.bases[0].days, 10);
  const looped = collectChainPlanningSnapshot({
    originNaturalId: 'CX',
    capacity,
    bases: bs,
    loop: true,
  });
  assert.deepEqual(
    looped.bases.map(base => [base.bill.RAT, base.days]),
    [
      [1, 1],
      [1, 1],
    ],
  );
  // 每轮 CX 采购量为一天 × 两个基地。
  assert.equal(computeChainPlan(looped, String).cxBill.RAT, 2);
});

await check('fuel tank capacity converts tonnes to units and floors the fraction', () => {
  fixture.materials.SF = { weight: 0.06, volume: 10 };
  fixture.materials.FF = { weight: 0.05, volume: 10 };
  fixture.stores.sf = {
    id: 'sf',
    weightCapacity: 210,
    items: [{ type: 'INVENTORY', quantity: { amount: 100 } }],
  };
  fixture.stores.ff = { id: 'ff', weightCapacity: 500, items: [] };
  const fuel = shipFuelRemainingFor({ stlFuelStoreId: 'sf', ftlFuelStoreId: 'ff' });
  // 210 t / 0.06 t/u = 3499.9999999999995 → 整数罐容量 3500 u（带小数尾巴会流进备货账）。
  assert.equal(fuel.stlCap, 3500);
  assert.equal(fuel.stlRemaining, 100);
  assert.equal(fuel.ftlCap, 10000);
  assert.equal(fuel.ftlRemaining, 0);
  assert.equal(shipFuelRemainingFor({}).stlCap, 0);
  assert.equal(shipFuelRemainingFor({}).ftlCap, 0);
});
// Server acks every request with ACTION_COMPLETED { actionId, status, message: null }.
// When the connection drops, those acks vanish too: the writer must read the server state
// back and resend only what is missing instead of failing the whole route.
const lostReplyTimeoutMs = 20000;
const routeAck = messageType => {
  const sent = socketMessages.at(-1);
  assert.equal(sent.messageType, messageType);
  dispatchActionAck({ actionId: sent.payload.actionId, status: 0 });
};
const countSince = (type, since) =>
  socketMessages.slice(since).filter(x => x.messageType === type).length;
async function waitForCount(type, since, expected, label) {
  const deadline = Date.now() + lostReplyTimeoutMs;
  while (countSince(type, since) < expected) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${label}`);
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}
const testWaypoint = destination => ({
  id: 'w1',
  destination,
  landing: true,
  fuelUsageFactor: 0.25,
  reactorUsageFactor: 0.5,
  preferences: { ftlPreference: 'LEAST_JUMPS', useGateways: true },
  steps: [],
});
const testStep = (id, units) => ({
  id,
  type: 'LOAD',
  material: { id: 'water' },
  minimum: { type: 'ABSOLUTE', units },
  maximum: { type: 'ABSOLUTE', units },
  retain: 0,
});

await check('RT writer resumes lost stage requests after reading the route back', async () => {
  socketMessages.length = 0;
  fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
  fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
  const waypoints = [
    {
      location: 'CX',
      steps: [
        { kind: 'load', ticker: 'H2O', amount: 12 },
        { kind: 'load', ticker: 'H2O', amount: 15 },
      ],
    },
  ];
  const signal = new AbortController().signal;
  const checkedRoute = await checkNativeRoute(waypoints, signal);
  const written = writeNativeRouteBySocket(
    { waypoints, legs: [{ fuelPercent: 25 }], name: '', existingRouteIds: new Set(), checkedRoute },
    signal,
    () => {},
  );
  const route = { id: 'r7', naturalId: 'RT-TEST-7', name: null, repeats: false, waypoints: [] };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await tick();
  // Ack the waypoint so the writer knows this server confirms requests.
  routeAck('SHIP_ROUTES_ADD_WAYPOINT');
  const wp = testWaypoint('HOME|STA,CX');
  route.waypoints.push(wp);
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_ADD_STEP', 0, 2, 'stage 3 adds');
  // Both ADD_STEP requests are lost: no ack, no route response.
  const lost = socketMessages.length;
  const lostAt = Date.now();
  await waitForCount('SHIP_ROUTES_GET_ROUTES', lost, 1, 'recovery list read');
  assert.ok(Date.now() - lostAt < 12000, 'stall detected by ack silence, not the request timeout');
  const resumed = socketMessages.length;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes: [structuredClone(route)] } });
  await waitForCount('SHIP_ROUTES_ADD_STEP', resumed, 2, 'resumed adds');
  assert.equal(route.waypoints.length, 1);
  wp.steps.push(testStep('s1', 1), testStep('s2', 1));
  const editing = socketMessages.length;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_EDIT_LOAD_STEP', editing, 2, 'stage 4 edits');
  wp.steps[0].minimum.units = 12;
  wp.steps[0].maximum.units = 12;
  wp.steps[1].minimum.units = 15;
  wp.steps[1].maximum.units = 15;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  assert.equal((await written).routeId, 'r7');
  assert.equal(socketMessages.length, editing + 2);
});

await check('RT writer retries a step edit batch that never got a reply', async () => {
  socketMessages.length = 0;
  fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
  fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
  const waypoints = [{ location: 'CX', steps: [{ kind: 'load', ticker: 'H2O', amount: 12 }] }];
  const signal = new AbortController().signal;
  const checkedRoute = await checkNativeRoute(waypoints, signal);
  const written = writeNativeRouteBySocket(
    { waypoints, legs: [{ fuelPercent: 25 }], name: '', existingRouteIds: new Set(), checkedRoute },
    signal,
    () => {},
  );
  const route = { id: 'r8', naturalId: 'RT-TEST-8', name: null, repeats: false, waypoints: [] };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await tick();
  routeAck('SHIP_ROUTES_ADD_WAYPOINT');
  const wp = testWaypoint('HOME|STA,CX');
  route.waypoints.push(wp);
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_ADD_STEP', 0, 1, 'stage 3 add');
  routeAck('SHIP_ROUTES_ADD_STEP');
  wp.steps.push(testStep('s1', 1));
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_EDIT_LOAD_STEP', 0, 1, 'stage 4 edit');
  // The edit request is lost entirely.
  const lost = socketMessages.length;
  const lostAt = Date.now();
  await waitForCount('SHIP_ROUTES_GET_ROUTES', lost, 1, 'recovery list read');
  assert.ok(Date.now() - lostAt < 12000, 'stall detected by ack silence, not the request timeout');
  const resumed = socketMessages.length;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes: [structuredClone(route)] } });
  await waitForCount('SHIP_ROUTES_EDIT_LOAD_STEP', resumed, 1, 'resumed edit');
  wp.steps[0].minimum.units = 12;
  wp.steps[0].maximum.units = 12;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  assert.equal((await written).routeId, 'r8');
});

await check('RT writer surfaces a non-zero action status instead of a bare timeout', async () => {
  socketMessages.length = 0;
  fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
  fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
  const waypoints = [{ location: 'CX', steps: [{ kind: 'load', ticker: 'H2O', amount: 12 }] }];
  const signal = new AbortController().signal;
  const checkedRoute = await checkNativeRoute(waypoints, signal);
  const written = writeNativeRouteBySocket(
    { waypoints, legs: [{ fuelPercent: 25 }], name: '', existingRouteIds: new Set(), checkedRoute },
    signal,
    () => {},
  );
  const route = { id: 'r9', naturalId: 'RT-TEST-9', name: null, repeats: false, waypoints: [] };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await tick();
  routeAck('SHIP_ROUTES_ADD_WAYPOINT');
  const wp = testWaypoint('HOME|STA,CX');
  route.waypoints.push(wp);
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_ADD_STEP', 0, 1, 'stage 3 add');
  routeAck('SHIP_ROUTES_ADD_STEP');
  wp.steps.push(testStep('s1', 1));
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_EDIT_LOAD_STEP', 0, 1, 'stage 4 edit');
  // The server acknowledges the edit with a non-zero status and never applies it.
  dispatchActionAck({ actionId: socketMessages.at(-1).payload.actionId, status: 5 });
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await assert.rejects(
    written,
    /步骤属性未能生效（服务端拒绝：SHIP_ROUTES_EDIT_LOAD_STEP status=5）/,
  );
});

await check('RT writer skips unload steps that omit the retain field', async () => {
  socketMessages.length = 0;
  fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
  fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
  const waypoints = [
    {
      location: 'CX',
      steps: [
        { kind: 'unload', ticker: 'H2O', amount: 4, minimum: 0 },
        { kind: 'load', ticker: 'H2O', amount: 10 },
      ],
    },
  ];
  const signal = new AbortController().signal;
  const checkedRoute = await checkNativeRoute(waypoints, signal);
  const written = writeNativeRouteBySocket(
    { waypoints, legs: [{ fuelPercent: 25 }], name: '', existingRouteIds: new Set(), checkedRoute },
    signal,
    () => {},
  );
  const route = { id: 'r10', naturalId: 'RT-TEST-10', name: null, repeats: false, waypoints: [] };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await tick();
  const wp = testWaypoint('HOME|STA,CX');
  route.waypoints.push(wp);
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_ADD_STEP', 0, 2, 'stage 3 adds');
  // Real server payloads carry retain only on LOAD steps.
  wp.steps.push(
    {
      id: 'u1',
      type: 'UNLOAD',
      material: { id: 'water' },
      minimum: { type: 'ABSOLUTE', units: 0 },
      maximum: { type: 'ABSOLUTE', units: 4 },
    },
    testStep('l1', 1),
  );
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_EDIT_LOAD_STEP', 0, 1, 'stage 4 load edit');
  assert.equal(countSince('SHIP_ROUTES_EDIT_UNLOAD_STEP', 0), 0);
  wp.steps[1].minimum.units = 10;
  wp.steps[1].maximum.units = 10;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  assert.equal((await written).routeId, 'r10');
});

await check('RT writer waits for a late snapshot after every request is acked', async () => {
  socketMessages.length = 0;
  fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
  fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
  const waypoints = [{ location: 'CX', steps: [{ kind: 'load', ticker: 'H2O', amount: 10 }] }];
  const signal = new AbortController().signal;
  const checkedRoute = await checkNativeRoute(waypoints, signal);
  const written = writeNativeRouteBySocket(
    { waypoints, legs: [{ fuelPercent: 25 }], name: '', existingRouteIds: new Set(), checkedRoute },
    signal,
    () => {},
  );
  const route = { id: 'r11', naturalId: 'RT-TEST-11', name: null, repeats: false, waypoints: [] };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await tick();
  routeAck('SHIP_ROUTES_ADD_WAYPOINT');
  const wp = testWaypoint('HOME|STA,CX');
  route.waypoints.push(wp);
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_ADD_STEP', 0, 1, 'stage 3 add');
  // Acked, but the snapshot arrives later than the ack-silence window.
  routeAck('SHIP_ROUTES_ADD_STEP');
  await new Promise(resolve => setTimeout(resolve, 6500));
  assert.equal(countSince('SHIP_ROUTES_GET_ROUTES', 0), 0);
  wp.steps.push(testStep('l1', 1));
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_EDIT_LOAD_STEP', 0, 1, 'stage 4 edit');
  wp.steps[0].minimum.units = 10;
  wp.steps[0].maximum.units = 10;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  assert.equal((await written).routeId, 'r11');
  assert.equal(countSince('SHIP_ROUTES_GET_ROUTES', 0), 0);
});

await check('RT writer reports a rejected batch without attempting recovery', async () => {
  socketMessages.length = 0;
  fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
  fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
  const waypoints = [{ location: 'CX', steps: [{ kind: 'load', ticker: 'H2O', amount: 10 }] }];
  const signal = new AbortController().signal;
  const checkedRoute = await checkNativeRoute(waypoints, signal);
  const written = writeNativeRouteBySocket(
    { waypoints, legs: [{ fuelPercent: 25 }], name: '', existingRouteIds: new Set(), checkedRoute },
    signal,
    () => {},
  );
  const route = { id: 'r12', naturalId: 'RT-TEST-12', name: null, repeats: false, waypoints: [] };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await tick();
  routeAck('SHIP_ROUTES_ADD_WAYPOINT');
  const wp = testWaypoint('HOME|STA,CX');
  route.waypoints.push(wp);
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_ADD_STEP', 0, 1, 'stage 3 add');
  routeAck('SHIP_ROUTES_ADD_STEP');
  wp.steps.push(testStep('l1', 1));
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_EDIT_LOAD_STEP', 0, 1, 'stage 4 edit');
  // 服务端拒绝，且从不给航线快照：全部回执到齐后应直接按拒绝报错，不再读回恢复。
  dispatchActionAck({ actionId: socketMessages.at(-1).payload.actionId, status: 5 });
  await assert.rejects(written, /服务端拒绝：SHIP_ROUTES_EDIT_LOAD_STEP status=5/);
  assert.equal(countSince('SHIP_ROUTES_GET_ROUTES', 0), 0);
});

await check('RT writer reads the route back before resending appends after a timeout', async () => {
  socketMessages.length = 0;
  fixture.stations.CX = { address: { encoded: 'HOME|STA,CX' } };
  fixture.materials.H2O = { id: 'water', weight: 1, volume: 1 };
  const waypoints = [
    {
      location: 'CX',
      steps: [
        { kind: 'load', ticker: 'H2O', amount: 10 },
        { kind: 'load', ticker: 'H2O', amount: 20 },
      ],
    },
  ];
  const signal = new AbortController().signal;
  const checkedRoute = await checkNativeRoute(waypoints, signal);
  const written = writeNativeRouteBySocket(
    { waypoints, legs: [{ fuelPercent: 25 }], name: '', existingRouteIds: new Set(), checkedRoute },
    signal,
    () => {},
  );
  const route = { id: 'r13', naturalId: 'RT-TEST-13', name: null, repeats: false, waypoints: [] };
  const tick = () => new Promise(resolve => setImmediate(resolve));
  await tick();
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await tick();
  routeAck('SHIP_ROUTES_ADD_WAYPOINT');
  const wp = testWaypoint('HOME|STA,CX');
  route.waypoints.push(wp);
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  await waitForCount('SHIP_ROUTES_ADD_STEP', 0, 2, 'stage 3 adds');
  // 两条追加都已回执，但快照只带了第一条：总超时后必须先读回终态，不能直接补发。
  for (const sent of socketMessages.slice(-2)) {
    dispatchActionAck({ actionId: sent.payload.actionId, status: 0 });
  }
  wp.steps.push(testStep('s1', 1));
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  const timedOut = socketMessages.length;
  await waitForCount('SHIP_ROUTES_GET_ROUTES', timedOut, 1, 'recovery list read');
  const resumed = socketMessages.length;
  // 服务端其实两条都落库了，补发的 ADD_STEP 会变成重复步骤。
  wp.steps.push(testStep('s2', 1));
  dispatchForce({ type: 'SHIP_ROUTES_ROUTES', data: { routes: [structuredClone(route)] } });
  await waitForCount('SHIP_ROUTES_EDIT_LOAD_STEP', resumed, 2, 'stage 4 edits');
  assert.equal(countSince('SHIP_ROUTES_ADD_STEP', resumed), 0);
  wp.steps[0].minimum.units = 10;
  wp.steps[0].maximum.units = 10;
  wp.steps[1].minimum.units = 20;
  wp.steps[1].maximum.units = 20;
  dispatchForce({ type: 'SHIP_ROUTES_ROUTE', data: structuredClone(route) });
  assert.equal((await written).routeId, 'r13');
});

await check('waypointSortMode switches between production chain and shortest-loop distance', () => {
  // Two branches: O - E1 - E2 and O - W1.
  // Chain: B_E1 -> B_W1 (FE) -> B_E2 (DW) zigzags across O (8 hops in chain mode).
  // Shortest loop visits E1 -> E2 -> W1 (6 hops, skipping W1 -> E2).
  starsStore.all.value = [
    { systemId: 'O', position: { x: 0, y: 0, z: 0 }, connections: ['E1', 'W1'] },
    { systemId: 'E1', position: { x: 12, y: 0, z: 0 }, connections: ['O', 'E2'] },
    { systemId: 'E2', position: { x: 24, y: 0, z: 0 }, connections: ['E1'] },
    { systemId: 'W1', position: { x: -12, y: 0, z: 0 }, connections: ['O'] },
  ];
  fixture.stationSystems.CX = 'O';
  const makeBase = (id, systemId, burn, bill, products = []) => {
    const site = { siteId: id, address: { id, systemId } };
    sitesStore.all.value.push(site);
    fixture.burns[id] = { burn };
    fixture.bills[id] = bill;
    fixture.products[id] = products;
    return { siteId: id, naturalId: id, planetName: id, site, config: { days: 5, cxBuy: true } };
  };
  const group = [
    makeBase(
      'B_E2',
      'E2',
      {
        RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 1 },
        DW: { input: 2, output: 0, workforce: 0, inventory: 0, daysLeft: 1 },
      },
      { RAT: 5, DW: 10 },
    ),
    makeBase(
      'B_W1',
      'W1',
      {
        RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 1 },
        FE: { input: 2, output: 0, workforce: 0, inventory: 0, daysLeft: 1 },
        DW: { input: 0, output: 4, workforce: 0, inventory: 20, daysLeft: 1000 },
      },
      { RAT: 5, FE: 10 },
      ['DW'],
    ),
    makeBase(
      'B_E1',
      'E1',
      {
        RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 1 },
        FE: { input: 0, output: 4, workforce: 0, inventory: 20, daysLeft: 1000 },
      },
      { RAT: 5 },
      ['FE'],
    ),
  ];

  // Chain mode strictly follows B_E1 -> B_W1 -> B_E2 (8 hops, 0 ignored edges).
  const chainPlan = planChainRoute({
    originNaturalId: 'CX',
    capacity,
    bases: group,
    waypointSortMode: 'chain',
  });
  assert.deepEqual(
    chainPlan.stops.map(s => s.naturalId),
    ['B_E1', 'B_W1', 'B_E2'],
  );

  // Distance mode picks the 6-hop loop B_E1 -> B_E2 -> B_W1, ignoring W1 -> E2.
  const distPlan = planChainRoute({
    originNaturalId: 'CX',
    capacity,
    bases: group,
    waypointSortMode: 'distance',
  });
  assert.deepEqual(
    distPlan.stops.map(s => s.naturalId),
    ['B_E1', 'B_E2', 'B_W1'],
  );
  assert.equal(
    distPlan.warnings.some(w => w.includes('已忽略 1 条链上输送')),
    true,
  );
});

await check(
  'distance sort uses operational gateways with starsStore and falls back offline',
  () => {
    // Natural graph: O - A - B - C and O - X - D.
    starsStore.all.value = [
      { systemId: 'O', position: { x: 0, y: 0, z: 0 }, connections: ['A', 'X'] },
      { systemId: 'A', position: { x: 12, y: 0, z: 0 }, connections: ['O', 'B'] },
      { systemId: 'B', position: { x: 24, y: 0, z: 0 }, connections: ['A', 'C'] },
      { systemId: 'C', position: { x: 36, y: 0, z: 0 }, connections: ['B'] },
      { systemId: 'X', position: { x: -12, y: 0, z: 0 }, connections: ['O', 'D'] },
      { systemId: 'D', position: { x: -24, y: 0, z: 0 }, connections: ['X'] },
    ];
    fixture.stationSystems.CX = 'O';
    const makeBase = (id, systemId) => {
      const site = { siteId: id, address: { id, systemId } };
      sitesStore.all.value.push(site);
      fixture.burns[id] = {
        burn: { RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 1 } },
      };
      fixture.bills[id] = { RAT: 5 };
      return { siteId: id, naturalId: id, planetName: id, site, config: { days: 5, cxBuy: true } };
    };
    const group = [makeBase('BASE_D', 'D'), makeBase('BASE_C', 'C'), makeBase('BASE_B', 'B')];

    // Without gateways: O->B(2)->C(1)->D(5)->O(2) = 10 hops (B before C before D).
    const naturalPlan = planChainRoute({
      originNaturalId: 'CX',
      capacity,
      bases: group,
      waypointSortMode: 'distance',
    });
    assert.deepEqual(
      naturalPlan.stops.map(s => s.naturalId),
      ['BASE_B', 'BASE_C', 'BASE_D'],
    );

    // Operational gateways O<->C and B<->D make O->C(1)->B(1)->D(1)->O(2) = 5 hops optimal.
    fixture.gateways = [
      { naturalId: 'G_O', systemId: 'O', operational: true },
      { naturalId: 'G_C', systemId: 'C', operational: true },
      { naturalId: 'G_B', systemId: 'B', operational: true },
      { naturalId: 'G_D', systemId: 'D', operational: true },
    ];
    fixture.gatewayConnections = [
      { fromSystem: 'O', toSystem: 'C', fromGatewayId: 'G_O', toGatewayId: 'G_C', seen: 1 },
      { fromSystem: 'B', toSystem: 'D', fromGatewayId: 'G_B', toGatewayId: 'G_D', seen: 1 },
    ];
    const gwPlan = planChainRoute({
      originNaturalId: 'CX',
      capacity,
      bases: group,
      waypointSortMode: 'distance',
    });
    assert.deepEqual(
      gwPlan.stops.map(s => s.naturalId),
      ['BASE_C', 'BASE_B', 'BASE_D'],
    );

    // Non-operational gateway must be excluded even if only one endpoint gateway ID is recorded,
    // and primary search must not resurrect it via routesStore.findShortestPath.
    fixture.gateways = [
      { naturalId: 'G_O', systemId: 'O', operational: false },
      { naturalId: 'G_C', systemId: 'C', operational: true },
      { naturalId: 'G_B', systemId: 'B', operational: true },
      { naturalId: 'G_D', systemId: 'D', operational: true },
    ];
    fixture.gatewayConnections = [
      { fromSystem: 'O', toSystem: 'C', fromGatewayId: 'G_O', seen: 1 },
      { fromSystem: 'B', toSystem: 'D', fromGatewayId: 'G_B', toGatewayId: 'G_D', seen: 1 },
    ];
    fixture.shortestPaths = { 'O|C': ['O', 'C'] };
    const partialDownPlan = planChainRoute({
      originNaturalId: 'CX',
      capacity,
      bases: group,
      waypointSortMode: 'distance',
    });
    // With O<->C down, O->C is 3 hops while O->B is 2 hops, so C must not come first.
    assert.notEqual(partialDownPlan.stops[0].naturalId, 'BASE_C');

    // Without starsStore loaded, offline BFS uses bundled natural neighbors + operational gateways only.
    starsStore.all.value = [];
    routesVersion.value++;
    fixture.bundledNeighbors = {
      O: ['A', 'X'],
      A: ['O', 'B'],
      B: ['A', 'C'],
      C: ['B'],
      X: ['O', 'D'],
      D: ['X'],
    };
    fixture.gateways = [
      { naturalId: 'G_O', systemId: 'O', operational: true },
      { naturalId: 'G_C', systemId: 'C', operational: true },
      { naturalId: 'G_B', systemId: 'B', operational: true },
      { naturalId: 'G_D', systemId: 'D', operational: true },
    ];
    fixture.gatewayConnections = [
      { fromSystem: 'O', toSystem: 'C', fromGatewayId: 'G_O', toGatewayId: 'G_C', seen: 1 },
      { fromSystem: 'B', toSystem: 'D', fromGatewayId: 'G_B', toGatewayId: 'G_D', seen: 1 },
    ];
    const offlinePlan = planChainRoute({
      originNaturalId: 'CX',
      capacity,
      bases: group,
      waypointSortMode: 'distance',
    });
    assert.deepEqual(
      offlinePlan.stops.map(s => s.naturalId),
      ['BASE_C', 'BASE_B', 'BASE_D'],
    );

    // Turning O<->C offline excludes it from offline BFS too.
    fixture.gateways[0].operational = false;
    routesVersion.value++;
    const offlineDownPlan = planChainRoute({
      originNaturalId: 'CX',
      capacity,
      bases: group,
      waypointSortMode: 'distance',
    });
    assert.notEqual(offlineDownPlan.stops[0].naturalId, 'BASE_C');
  },
);

await check(
  'switching sort mode ignores stale flightEstimates when projecting arrival stock',
  async () => {
    starsStore.all.value = [
      { systemId: 'O', position: { x: 0, y: 0, z: 0 }, connections: ['S1'] },
      { systemId: 'S1', position: { x: 12, y: 0, z: 0 }, connections: ['O', 'S2'] },
      { systemId: 'S2', position: { x: 24, y: 0, z: 0 }, connections: ['S1'] },
    ];
    fixture.stationSystems.CX = 'O';
    const siteA = { siteId: 'A', address: { id: 'A', systemId: 'S2' } };
    const siteB = { siteId: 'B', address: { id: 'B', systemId: 'S1' } };
    sitesStore.all.value.push(siteA, siteB);
    fixture.burns.A = {
      burn: {
        RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 1 },
        FE: { input: 0, output: 1, workforce: 0, inventory: 10, daysLeft: 1000 },
      },
    };
    fixture.burns.B = {
      burn: {
        RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 1 },
        FE: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 1 },
        DW: { input: 0, output: 1, workforce: 0, inventory: 10, daysLeft: 1000 },
      },
    };
    fixture.bills.A = { RAT: 5 };
    fixture.bills.B = { RAT: 5, FE: 5 };
    fixture.products.A = ['FE'];
    fixture.products.B = ['DW'];
    // B finishes an extra +20 DW at +2h after gameNow (1_000_000).
    fixture.production.B = [
      {
        capacity: 1,
        orders: [
          {
            started: { timestamp: 1_000_000 },
            completion: { timestamp: 1_000_000 + 2 * 3600000 },
            duration: { millis: 2 * 3600000 },
            recurring: false,
            halted: false,
            outputs: [{ material: { ticker: 'DW' }, amount: 20 }],
            inputs: [],
          },
        ],
      },
    ];
    const group = [
      {
        siteId: 'A',
        naturalId: 'A',
        planetName: 'A',
        site: siteA,
        config: { days: 5, cxBuy: true },
      },
      {
        siteId: 'B',
        naturalId: 'B',
        planetName: 'B',
        site: siteB,
        config: { days: 5, cxBuy: true },
      },
    ];
    estimation.result = () => ({
      ok: true,
      shipRegistration: 'S1',
      totalHours: 4,
      legs: [
        {
          from: 'CX',
          to: 'A',
          ok: true,
          hours: 1,
          departAtMs: 1_000_000,
          arriveAtMs: 1_000_000 + 3600000,
        },
        {
          from: 'A',
          to: 'B',
          ok: true,
          hours: 2,
          departAtMs: 1_000_000 + 3600000,
          arriveAtMs: 1_000_000 + 3 * 3600000,
        },
        {
          from: 'B',
          to: 'CX',
          ok: true,
          hours: 1,
          departAtMs: 1_000_000 + 3 * 3600000,
          arriveAtMs: 1_000_000 + 4 * 3600000,
        },
      ],
    });
    const manual = ref(false);
    const orderedBases = ref(group);
    const scope = effectScope();
    const state = scope.run(() =>
      useChainPlanning({
        ships: () => [ship('S1')],
        bases: () => orderedBases.value,
        manualBaseOrder: () => manual.value,
      }),
    );
    await nextTick();
    await new Promise(resolve => setImmediate(resolve));
    // Chain order A -> B: B arrives at 3h (> 2h batch), so projected DW = 10 + 20 = 30.
    assert.equal(state.shipPlans.value[0].plan.finalUnload.DW, 30);

    // Switch order to B -> A while the new estimate is pending:
    // stale legs (CX->A->B->CX) must not project into B; falls back to current stock (10).
    let resolvePending;
    estimation.pending = new Promise(resolve => {
      resolvePending = resolve;
    });
    orderedBases.value = [group[1], group[0]];
    manual.value = true;
    await nextTick();
    assert.deepEqual(
      state.shipPlans.value[0].plan.stops.map(s => s.naturalId),
      ['B', 'A'],
    );
    assert.equal(state.shipPlans.value[0].plan.finalUnload.DW, 10);

    // Once matching estimate for CX -> B (1h) -> A (3h) -> CX resolves, B arrives at 1h (< 2h).
    resolvePending({
      ok: true,
      shipRegistration: 'S1',
      totalHours: 4,
      legs: [
        {
          from: 'CX',
          to: 'B',
          ok: true,
          hours: 1,
          departAtMs: 1_000_000,
          arriveAtMs: 1_000_000 + 3600000,
        },
        {
          from: 'B',
          to: 'A',
          ok: true,
          hours: 2,
          departAtMs: 1_000_000 + 3600000,
          arriveAtMs: 1_000_000 + 3 * 3600000,
        },
        {
          from: 'A',
          to: 'CX',
          ok: true,
          hours: 1,
          departAtMs: 1_000_000 + 3 * 3600000,
          arriveAtMs: 1_000_000 + 4 * 3600000,
        },
      ],
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.shipPlans.value[0].plan.finalUnload.DW, 10);
    scope.stop();
  },
);

await check(
  'flight-time sort mode orders single-trip and loop routes by shortest directed hours',
  async () => {
    const group = bases();
    // Directed matrix makes CX -> B (1h) -> A (1h) -> CX (1h) = 3h beat CX -> A (5h) -> B (5h) -> CX (5h) = 15h.
    let resolveMatrix;
    estimation.matrixPending = new Promise(resolve => {
      resolveMatrix = resolve;
    });
    const mode = ref('flight-time');
    const scope = effectScope();
    const state = scope.run(() =>
      useChainPlanning({
        ships: () => [ship('S1')],
        bases: () => group,
        waypointSortMode: () => mode.value,
      }),
    );
    await nextTick();
    assert.equal(state.flightTimeOrderStatus.value, 'computing');
    assert.equal(estimation.matrixCalls.length, 1);
    assert.equal(estimation.matrixCalls[0].nativeRoute, false);

    resolveMatrix({
      ok: true,
      order: ['B', 'A'],
      totalHours: 3,
      hours: {
        CX: { A: 5, B: 1 },
        A: { CX: 1, B: 5 },
        B: { CX: 5, A: 1 },
      },
    });
    await new Promise(resolve => setImmediate(resolve));
    await nextTick();
    assert.equal(state.flightTimeOrderStatus.value, 'ready');
    assert.deepEqual(
      state.shipPlans.value[0].plan.stops.map(s => s.naturalId),
      ['B', 'A'],
    );

    // Loop mode reuses one time-dependent solve across supply-day convergence and rejects incomplete inputs.
    let matrixCallCount = 0;
    let estimateCallCount = 0;
    const loopRes = await computeLoopPlan(
      {
        ship: ship('S1').ship,
        origin: 'CX',
        bases: group,
        waypointSortMode: 'flight-time',
        capacity,
      },
      async input => {
        estimateCallCount++;
        const order = input.stops.map(s => s.naturalId);
        const fasterOrder = order.join(',') === 'B,A';
        const legHours = fasterOrder ? 10 : 11;
        return {
          ok: true,
          shipRegistration: 'S1',
          totalHours: legHours * 3,
          legs: [
            {
              from: 'CX',
              to: order[0],
              ok: true,
              hours: legHours,
              departAtMs: 0,
              arriveAtMs: legHours,
              stlUsed: 5,
              ftlUsed: 0,
            },
            {
              from: order[0],
              to: order[1],
              ok: true,
              hours: legHours,
              departAtMs: legHours,
              arriveAtMs: legHours * 2,
              stlUsed: 5,
              ftlUsed: 0,
            },
            {
              from: order[1],
              to: 'CX',
              ok: true,
              hours: legHours,
              departAtMs: legHours * 2,
              arriveAtMs: legHours * 3,
              stlUsed: 5,
              ftlUsed: 0,
            },
          ],
        };
      },
      async input => {
        matrixCallCount++;
        assert.equal(input.nativeRoute, true);
        return {
          ok: true,
          order: ['B', 'A'],
          totalHours: 3,
          hours: {
            CX: { A: 5, B: 1 },
            A: { CX: 1, B: 5 },
            B: { CX: 5, A: 1 },
          },
        };
      },
    );
    assert.equal(loopRes.ok, true);
    assert.equal(matrixCallCount, 1);
    assert.equal(estimateCallCount, 3);
    assert.deepEqual(
      loopRes.plan.stops.map(s => s.naturalId),
      ['B', 'A'],
    );

    const failedLoop = await computeLoopPlan(
      {
        ship: ship('S1').ship,
        origin: 'CX',
        bases: group,
        waypointSortMode: 'flight-time',
        capacity,
      },
      async () => {
        throw new Error('should not estimate loop when matrix fails');
      },
      async () => ({ ok: false, order: [], totalHours: 0, hours: {}, error: '缺少飞船蓝图数据' }),
    );
    assert.equal(failedLoop.ok, false);
    assert.equal(
      failedLoop.reasons.some(r => r.includes('缺少飞船蓝图数据')),
      true,
    );

    scope.stop();
  },
);

await check(
  'single-trip flight-time sort refines candidate order using actual loaded estimates',
  async () => {
    const group = bases();
    const basesRef = ref(group);
    const maxDays = ref(undefined);
    estimation.matrixResult = () => ({
      ok: true,
      order: ['A', 'B'],
      totalHours: 3,
      hours: {
        CX: { A: 1, B: 2 },
        A: { CX: 1, B: 2 },
        B: { CX: 1, A: 2 },
      },
    });
    estimation.result = input => {
      const order = input.stops.map(stop => stop.naturalId);
      const faster = order.join(',') === 'B,A';
      const legHours = faster ? 1 : 2;
      const legs = [input.origin, ...order, input.origin].slice(1).map((to, index, list) => {
        const from = index === 0 ? input.origin : list[index - 1];
        return {
          from,
          to,
          ok: true,
          hours: legHours,
          departAtMs: 1_000_000 + index * legHours * 3600000,
          arriveAtMs: 1_000_000 + (index + 1) * legHours * 3600000,
        };
      });
      return {
        ok: true,
        shipRegistration: 'S1',
        totalHours: legHours * 3,
        legs,
      };
    };
    const scope = effectScope();
    const state = scope.run(() =>
      useChainPlanning({
        ships: () => [ship('S1')],
        bases: () => basesRef.value,
        waypointSortMode: () => 'flight-time',
        maxSupplyDays: () => maxDays.value,
      }),
    );
    const waitForReady = async (beforeCalls, label) => {
      for (
        let i = 0;
        i < 80 &&
        (estimation.matrixCalls.length === beforeCalls ||
          state.flightTimeOrderStatus.value !== 'ready');
        i++
      ) {
        await nextTick();
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.ok(
        estimation.matrixCalls.length > beforeCalls,
        `${label} should invalidate the cached flight-time order`,
      );
      assert.equal(state.flightTimeOrderStatus.value, 'ready');
    };
    for (let i = 0; i < 20 && state.flightTimeOrderStatus.value !== 'ready'; i++) {
      await nextTick();
      await new Promise(resolve => setImmediate(resolve));
    }
    for (let i = 0; i < 20 && !state.flightEstimates.value.has('S1'); i++) {
      await nextTick();
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(state.flightTimeOrderStatus.value, 'ready');
    assert.deepEqual(
      state.shipPlans.value[0].plan.stops.map(stop => stop.naturalId),
      ['B', 'A'],
    );
    assert.equal(state.flightEstimates.value.get('S1').totalHours, 3);
    assert.equal(
      estimation.calls.some(call => call.autoGateway === true),
      true,
    );
    const scoredCalls = estimation.calls.filter(call => call.abortAfterHours !== undefined);
    assert.ok(scoredCalls.length > 0);
    assert.ok(scoredCalls.every(call => call.startAtMs === scoredCalls[0].startAtMs));
    assert.ok(estimation.calls.every(call => typeof call.startAtMs === 'number'));

    const stockCalls = estimation.matrixCalls.length;
    fixture.burns.A.burn.RAT.inventory = 5;
    basesRef.value = [...group];
    await waitForReady(stockCalls, 'base inventory change');

    const daysCalls = estimation.matrixCalls.length;
    maxDays.value = 5;
    await waitForReady(daysCalls, 'max supply days change');

    const burstCalls = estimation.matrixCalls.length;
    fixture.burns.A.burn.RAT.inventory = 6;
    basesRef.value = [...group];
    await nextTick();
    fixture.burns.A.burn.RAT.inventory = 7;
    basesRef.value = [...group];
    await waitForReady(burstCalls, 'rapid inventory changes');
    assert.equal(estimation.matrixCalls.length, burstCalls + 1);

    scope.stop();
  },
);

await check('distance sort uses current intra-system orbital positions when available', () => {
  fixture.stationSystems.CX = 'S1';
  fixture.bodyPositions = {
    CX: { x: 0, y: 0, z: 0 },
    P1: { x: 100, y: 0, z: 0 },
    P2: { x: 10, y: 0, z: 0 },
    P3: { x: 50, y: 0, z: 0 },
  };
  const makeBase = id => {
    const site = { siteId: id, address: { id, systemId: 'S1' } };
    sitesStore.all.value.push(site);
    fixture.burns[id] = {
      burn: { RAT: { input: 1, output: 0, workforce: 0, inventory: 0, daysLeft: 1 } },
    };
    fixture.bills[id] = { RAT: 5 };
    return { siteId: id, naturalId: id, planetName: id, site, config: { days: 5, cxBuy: true } };
  };
  const plan = planChainRoute({
    originNaturalId: 'CX',
    capacity,
    bases: [makeBase('P1'), makeBase('P2'), makeBase('P3')],
    waypointSortMode: 'distance',
  });
  assert.deepEqual(
    plan.stops.map(s => s.naturalId),
    ['P2', 'P3', 'P1'],
  );
});

console.log(`PASS ${passes}/${passes}`);
