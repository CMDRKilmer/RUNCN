import { describe, expect, it, vi } from 'vitest';
import type { TickerPriceInfo } from '@src/infrastructure/fio/cx';
import {
  makeConfig,
  makeSearchPlanet,
  MOCK_ROUTE_GRAPH,
  TEST_CATALOG,
  TEST_RESOURCES,
  TEST_WORKFORCE_NEEDS,
} from '../__tests__/fixtures';

vi.mock('@src/infrastructure/fio/routes', () => ({
  routesStore: {
    version: 1,
    getNeighbors: (systemId: string) => MOCK_ROUTE_GRAPH[systemId.toUpperCase()] ?? [],
  },
}));
import {
  buildRefinedPlanRequest,
  canScheduleRefine,
  createChainWorkerClient,
  type ChainPlanBundle,
  type ChainSolveInput,
  type ChainWorkerLike,
  type ChainWorkerRequest,
  type ChainWorkerResponse,
} from './use-chain-worker';

class MockWorker implements ChainWorkerLike {
  onmessage: ((event: { data: ChainWorkerResponse }) => void) | null = null;
  onerror: ((event: { message?: string; error?: unknown }) => void) | null = null;
  onmessageerror: ((event: unknown) => void) | null = null;
  readonly posted: ChainWorkerRequest[] = [];
  terminated = false;
  postMessageImpl?: (msg: ChainWorkerRequest) => void;

  postMessage(message: ChainWorkerRequest): void {
    this.posted.push(message);
    this.postMessageImpl?.(message);
  }

  emitResponse(data: ChainWorkerResponse): void {
    this.onmessage?.({ data });
  }

  emitError(message = 'Worker error'): void {
    this.onerror?.({ message });
  }

  terminate(): void {
    this.terminated = true;
  }
}

function makeCxPrices(prices: Record<string, number>): Map<string, Map<string, TickerPriceInfo>> {
  const ic1 = new Map<string, TickerPriceInfo>();
  for (const [ticker, price] of Object.entries(prices)) {
    ic1.set(ticker, {
      MaterialTicker: ticker,
      ExchangeCode: 'IC1',
      PriceAverage: price,
      VWAP7D: price,
      Ask: price,
      Bid: price,
    });
  }
  return new Map([['IC1', ic1]]);
}

function makeSolveInput(overrides: Partial<ChainSolveInput> = {}): ChainSolveInput {
  const planets = [
    makeSearchPlanet('VH-331a', {
      resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 40, maxDaily: 70 }],
    }),
    makeSearchPlanet('VH-331b', {
      fertility: 0.5,
      resources: [{ ticker: 'H2O', type: 'LIQUID', daily: 50, maxDaily: 80 }],
    }),
  ];
  return {
    catalog: TEST_CATALOG,
    workforceNeeds: TEST_WORKFORCE_NEEDS,
    extractableEntries: [...TEST_RESOURCES.entries()],
    cxPrices: makeCxPrices({
      BSE: 500,
      RAT: 120,
      FEO: 40,
      FE: 150,
      STL: 350,
      GAD: 1200,
      H2O: 10,
      GRN: 80,
    }),
    exchange: 'IC1',
    priceMode: 'DEFAULT',
    ignoredMats: [],
    mmMats: [],
    massEntries: [
      ['BSE', { weight: 1, volume: 1 }],
      ['RAT', { weight: 0.2, volume: 0.2 }],
      ['FEO', { weight: 0.5, volume: 0.5 }],
      ['FE', { weight: 0.5, volume: 0.5 }],
      ['STL', { weight: 0.5, volume: 0.5 }],
      ['GAD', { weight: 0.5, volume: 0.5 }],
    ],
    config: makeConfig({
      targetTicker: 'GAD',
      targets: [{ ticker: 'GAD', baseCount: 1 }],
      minAvgBaseProfit: 0,
      minSingleBaseProfit: 0,
    }),
    planetsVersion: 1,
    planets,
    existingSites: [],
    details: {},
    planetEnvs: {},
    liveCogcByPlanet: {},
    popr: {},
    planetOptions: {
      anchorExchange: 'IC1',
      normalEnvOnly: false,
      allowGasPlanets: false,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    },
    manualSelections: {},
    marketCurrency: 'CIS',
    allowAnyFeeCurrency: false,
    topN: 5,
    ...overrides,
  };
}

function makeFakeBundle(routeId: string): ChainPlanBundle {
  return {
    plan: {
      targetTicker: 'GAD',
      targetTickers: ['GAD'],
      targetDailyOutputs: { GAD: 10 },
      bases: [],
      nodes: [],
      alternatives: [],
      selectedRouteId: routeId,
      targetDailyOutput: 10,
      totalDailyProfit: 1000,
      avgBaseProfit: 1000,
      minBaseProfit: 1000,
      meetsProfitThreshold: true,
      meetsSingleBaseProfitThreshold: true,
      totalBuildCost: 5000,
      paybackDays: 5,
      minStorageCycleDays: 10,
      netPurchases: [],
      workforcePurchases: [],
      netSales: [],
      marketWarnings: [],
      unpricedTickers: [],
      cyclesDetected: [],
    },
    recommendation: {
      anchorCx: 'IC1',
      candidatesByBase: new Map(),
      selectedByBase: new Map(),
      landedEvalByBase: new Map(),
      avgCxJumps: 0,
      warnings: [],
      diagnostics: [],
      unmatchedBaseKeys: [],
      unusedSiteIds: [],
    },
  };
}

describe('createChainWorkerClient', () => {
  it('discards stale responses when a newer requestId is issued', async () => {
    const mockWorker = new MockWorker();
    const client = createChainWorkerClient({
      createWorker: () => mockWorker,
    });
    const input = makeSolveInput();

    const p1 = client.solve(input);
    const p2 = client.solve(input);

    // Request #1 is superseded immediately and resolves to undefined
    await expect(p1).resolves.toBeUndefined();

    const solveMsgs = mockWorker.posted.filter(m => m.type === 'solve');
    expect(solveMsgs).toHaveLength(2);
    expect(solveMsgs[0].requestId).toBe(1);
    expect(solveMsgs[1].requestId).toBe(2);

    // Late response for request #1 must be discarded
    const staleBundle = makeFakeBundle('route-stale');
    const freshBundle = makeFakeBundle('route-fresh');
    mockWorker.emitResponse({ requestId: 1, ok: true, result: staleBundle });
    mockWorker.emitResponse({ requestId: 2, ok: true, result: freshBundle });

    const res2 = await p2;
    expect(res2?.plan.selectedRouteId).toBe('route-fresh');
    expect(client.isUsingWorker()).toBe(true);

    client.terminate();
    expect(mockWorker.terminated).toBe(true);
  });

  it('syncs planets only when planetsVersion or planets reference changes', async () => {
    const mockWorker = new MockWorker();
    const client = createChainWorkerClient({
      createWorker: () => mockWorker,
    });
    const input = makeSolveInput({ planetsVersion: 3 });

    // Call 1: sends updateRoutes + updatePlanets + solve (with payload.planets omitted)
    const p1 = client.solve(input);
    mockWorker.emitResponse({ requestId: 1, ok: true, result: makeFakeBundle('r1') });
    await p1;

    expect(mockWorker.posted.map(m => m.type)).toEqual(['updateRoutes', 'updatePlanets', 'solve']);
    const firstSolve = mockWorker.posted[2];
    expect(firstSolve.type === 'solve' && firstSolve.payload.planets).toBeUndefined();

    // Call 2: same routesVersion, planetsVersion & same planets array -> ONLY solve!
    const p2 = client.solve(input);
    mockWorker.emitResponse({ requestId: 2, ok: true, result: makeFakeBundle('r2') });
    await p2;

    expect(mockWorker.posted.map(m => m.type)).toEqual([
      'updateRoutes',
      'updatePlanets',
      'solve',
      'solve',
    ]);

    // Call 3: bumped planetsVersion -> sends updatePlanets again (not updateRoutes)
    const updatedPlanets = [...input.planets, makeSearchPlanet('AA-001a')];
    const p3 = client.solve({
      ...input,
      planetsVersion: 4,
      planets: updatedPlanets,
    });
    mockWorker.emitResponse({ requestId: 3, ok: true, result: makeFakeBundle('r3') });
    await p3;

    expect(mockWorker.posted.map(m => m.type)).toEqual([
      'updateRoutes',
      'updatePlanets',
      'solve',
      'solve',
      'updatePlanets',
      'solve',
    ]);
    const secondUpdate = mockWorker.posted[4];
    expect(secondUpdate.type === 'updatePlanets' && secondUpdate.planetsVersion).toBe(4);
    expect(secondUpdate.type === 'updatePlanets' && secondUpdate.planets).toHaveLength(3);

    client.terminate();
  });

  it('falls back to synchronous planChainWithPlanets when Worker is unavailable', async () => {
    const client = createChainWorkerClient({
      createWorker: () => null,
    });
    const input = makeSolveInput();

    const result = await client.solve(input);
    expect(result).toBeDefined();
    expect(result!.plan.targetTicker).toBe('GAD');
    expect(result!.plan.bases.length).toBeGreaterThan(0);
    expect(client.isUsingWorker()).toBe(false);
  });

  it('falls back to synchronous execution when worker constructor throws (e.g. strict CSP)', async () => {
    const syncSpy = vi.fn(() => makeFakeBundle('sync-csp'));
    const client = createChainWorkerClient({
      createWorker: () => {
        throw new Error('SecurityError: Blocked by CSP');
      },
      runSync: syncSpy,
    });

    const result = await client.solve(makeSolveInput());
    expect(result?.plan.selectedRouteId).toBe('sync-csp');
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(client.isUsingWorker()).toBe(false);
  });

  it('falls back to synchronous execution if postMessage throws or worker emits error', async () => {
    const mockWorker = new MockWorker();
    const syncSpy = vi.fn(() => makeFakeBundle('sync-fallback'));
    const client = createChainWorkerClient({
      createWorker: () => mockWorker,
      runSync: syncSpy,
    });

    // Simulate runtime worker error while request #1 is in flight
    const p1 = client.solve(makeSolveInput());
    mockWorker.emitError('Script execution blocked');
    const res1 = await p1;
    expect(res1?.plan.selectedRouteId).toBe('sync-fallback');
    expect(mockWorker.terminated).toBe(true);
    expect(client.isUsingWorker()).toBe(false);

    // Subsequent call stays in sync fallback without re-creating broken worker
    const res2 = await client.solve(makeSolveInput());
    expect(res2?.plan.selectedRouteId).toBe('sync-fallback');
    expect(syncSpy).toHaveBeenCalledTimes(2);
  });

  it('falls back to sync when postMessage throws DataCloneError', async () => {
    const mockWorker = new MockWorker();
    mockWorker.postMessageImpl = () => {
      throw new Error('DataCloneError');
    };
    const syncSpy = vi.fn(() => makeFakeBundle('sync-clone-fallback'));
    const client = createChainWorkerClient({
      createWorker: () => mockWorker,
      runSync: syncSpy,
    });

    const res = await client.solve(makeSolveInput());
    expect(res?.plan.selectedRouteId).toBe('sync-clone-fallback');
    expect(mockWorker.terminated).toBe(true);
    expect(syncSpy).toHaveBeenCalledTimes(1);
  });

  it('resolves pending solve to undefined on cancelPending and terminate', async () => {
    const mockWorker = new MockWorker();
    const client = createChainWorkerClient({
      createWorker: () => mockWorker,
    });

    const p1 = client.solve(makeSolveInput());
    client.cancelPending();
    await expect(p1).resolves.toBeUndefined();

    const p2 = client.solve(makeSolveInput());
    client.terminate();
    await expect(p2).resolves.toBeUndefined();
    expect(mockWorker.terminated).toBe(true);

    // Calling solve after terminate returns undefined immediately
    await expect(client.solve(makeSolveInput())).resolves.toBeUndefined();
  });
});

describe('buildRefinedPlanRequest', () => {
  it('locks onlyRouteId to the current plan selectedRouteId on background refine', () => {
    const baseReq = {
      id: 7,
      details: {},
      planetEnvs: {},
      liveCogcByPlanet: {} as Record<string, readonly string[]>,
      existingSites: [],
      selectedRouteId: undefined as string | undefined,
      onlyRouteId: undefined as string | undefined,
      refinePasses: 0,
    };

    const refined = buildRefinedPlanRequest({
      currentRequest: baseReq,
      currentSelectedRouteId: 'route-best-1',
      nextDetails: {},
      nextEnvs: {},
      nextLiveCogc: { 'VH-331A': ['ADVERTISING_METALLURGY'] },
      existingSites: [],
    });

    expect(refined.onlyRouteId).toBe('route-best-1');
    expect(refined.refinePasses).toBe(1);
    expect(refined.liveCogcByPlanet['VH-331A']).toEqual(['ADVERTISING_METALLURGY']);
    expect(refined.id).toBe(baseReq.id);
  });
});

describe('canScheduleRefine', () => {
  it('blocks refine while planningBusy or when planRequest has not settled', () => {
    // In-flight new request (#2) while settled bundle is still from #1
    expect(
      canScheduleRefine({
        planningBusy: true,
        planRequestId: 2,
        settledPlanRequestId: 1,
        refinePasses: 0,
        maxRefinePasses: 6,
      }),
    ).toBe(false);

    // Even if planningBusy were false, mismatched request vs settled ID must block refine
    expect(
      canScheduleRefine({
        planningBusy: false,
        planRequestId: 2,
        settledPlanRequestId: 1,
        refinePasses: 0,
        maxRefinePasses: 6,
      }),
    ).toBe(false);

    // Missing settled request (e.g. first plan in flight or cleared) must block refine
    expect(
      canScheduleRefine({
        planningBusy: false,
        planRequestId: 1,
        settledPlanRequestId: undefined,
        refinePasses: 0,
        maxRefinePasses: 6,
      }),
    ).toBe(false);

    // Max refine passes reached must block refine
    expect(
      canScheduleRefine({
        planningBusy: false,
        planRequestId: 2,
        settledPlanRequestId: 2,
        refinePasses: 6,
        maxRefinePasses: 6,
      }),
    ).toBe(false);

    // Settled and idle with remaining budget allows refine
    expect(
      canScheduleRefine({
        planningBusy: false,
        planRequestId: 2,
        settledPlanRequestId: 2,
        refinePasses: 1,
        maxRefinePasses: 6,
      }),
    ).toBe(true);
  });
});
