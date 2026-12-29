import type { TickerPriceInfo } from '@src/infrastructure/fio/cx';
import { routesStore } from '@src/infrastructure/fio/routes';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type {
  PlanetDetail,
  SearchPlanet,
  Workforce,
} from '@src/features/XIT/PSEARCH/psearch-index';
import { CX_SYSTEMS, systemOfPlanet } from '@src/features/XIT/PSEARCH/psearch-jumps';
import { createChainEconomics } from '../domain/economics';
import type {
  ChainConfig,
  ChainEconomics,
  ChainExistingSite,
  ChainPriceMode,
  ExtractableResourceType,
} from '../domain/types';
import { planChainWithPlanets } from '../solver/pipeline';
import type { IndexedPlanetPool, PlanetPoolOptions } from '../solver/planet-pool';
import ChainSolverWorker from './chain-solver.worker?worker&inline';

export type ChainPlanBundle = ReturnType<typeof planChainWithPlanets>;

export type ExtractableResourceEntryValue =
  ExtractableResourceType | readonly ExtractableResourceType[];

export interface ChainSolverSolvePayload {
  catalog: readonly FioBuilding[];
  workforceNeeds: readonly WorkforceNeed[];
  extractableEntries: readonly [string, ExtractableResourceEntryValue][];
  cxPrices: Map<string, Map<string, TickerPriceInfo>> | undefined;
  exchange: string;
  priceMode: ChainPriceMode;
  ignoredMats: readonly string[];
  mmMats: readonly string[];
  massEntries: readonly [string, { weight: number; volume: number }][];
  config: ChainConfig;
  planetsVersion: number;
  /** Sent only when syncing planets or running synchronously; omitted on worker cache hits. */
  planets?: readonly SearchPlanet[];
  existingSites: readonly ChainExistingSite[];
  details: Readonly<Record<string, PlanetDetail>>;
  planetEnvs: Readonly<Record<string, PlanetEnvironment>>;
  liveCogcByPlanet: Readonly<Record<string, readonly string[]>>;
  popr: Readonly<Record<string, Workforce>>;
  planetOptions: PlanetPoolOptions;
  manualSelections: Readonly<Record<string, string>>;
  selectedRouteId?: string;
  onlyRouteId?: string;
  marketCurrency?: string;
  allowAnyFeeCurrency?: boolean;
  topN?: number;
}

export interface ChainWorkerUpdateRoutesMessage {
  type: 'updateRoutes';
  routesVersion: number;
  adjacency: Record<string, string[]>;
}

export interface ChainWorkerUpdatePlanetsMessage {
  type: 'updatePlanets';
  planetsVersion: number;
  planets: readonly SearchPlanet[];
}

export interface ChainWorkerSolveMessage {
  type: 'solve';
  requestId: number;
  payload: ChainSolverSolvePayload;
}

export type ChainWorkerRequest =
  ChainWorkerUpdateRoutesMessage | ChainWorkerUpdatePlanetsMessage | ChainWorkerSolveMessage;

export type ChainWorkerResponse =
  | { requestId: number; ok: true; result: ChainPlanBundle }
  | { requestId: number; ok: false; error: string };

export interface ChainWorkerLike {
  onmessage: ((event: { data: ChainWorkerResponse }) => void) | null;
  onerror: ((event: { message?: string; error?: unknown }) => void) | null;
  onmessageerror?: ((event: unknown) => void) | null;
  postMessage(message: ChainWorkerRequest): void;
  terminate(): void;
}

export interface ChainSolveInput extends Omit<ChainSolverSolvePayload, 'planets'> {
  planets: readonly SearchPlanet[];
  /** Optional pre-indexed pool reused only on synchronous fallback. */
  pool?: IndexedPlanetPool;
  /** Optional pre-built economics reused only on synchronous fallback. */
  economics?: ChainEconomics;
}

export interface ChainWorkerClientOptions {
  /** Custom worker factory for testing or custom instantiation. */
  createWorker?: () => ChainWorkerLike | null;
  /** Optional synchronous solver override for testing fallback behavior. */
  runSync?: (input: ChainSolveInput) => ChainPlanBundle;
  /** Optional routes snapshot provider for testing. */
  getRoutesSnapshot?: (planets: readonly SearchPlanet[]) => {
    version: number;
    adjacency: Record<string, string[]>;
  };
}

export function buildRoutesAdjacencySnapshot(
  planets: readonly SearchPlanet[],
): Record<string, string[]> {
  const adjacency: Record<string, string[]> = {};
  const visited = new Set<string>();
  const queue: string[] = [];
  const enqueue = (sys: string) => {
    const upper = sys.toUpperCase();
    if (upper && !visited.has(upper)) {
      visited.add(upper);
      queue.push(upper);
    }
  };
  for (const cxSys of Object.values(CX_SYSTEMS)) {
    enqueue(cxSys);
  }
  for (const p of planets) {
    enqueue(systemOfPlanet(p.id));
  }
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head];
    const neighbors = routesStore.getNeighbors(cur);
    if (neighbors.length > 0) {
      adjacency[cur] = neighbors;
      for (const next of neighbors) {
        enqueue(next);
      }
    }
  }
  return adjacency;
}

export interface ChainWorkerClient {
  solve(input: ChainSolveInput): Promise<ChainPlanBundle | undefined>;
  cancelPending(): void;
  terminate(): void;
  isUsingWorker(): boolean;
}

export function runChainPlanSync(input: ChainSolveInput): ChainPlanBundle {
  const economics =
    input.economics ??
    createChainEconomics(
      input.cxPrices,
      input.exchange,
      input.priceMode,
      new Set(input.ignoredMats),
      new Set(input.mmMats),
      new Map(input.massEntries),
    );
  return planChainWithPlanets({
    catalog: input.catalog,
    workforceNeeds: input.workforceNeeds,
    extractableResources: new Map(input.extractableEntries),
    economics,
    config: input.config,
    planets: input.planets,
    pool: input.pool,
    existingSites: input.existingSites,
    details: input.details,
    planetEnvs: input.planetEnvs,
    liveCogcByPlanet: input.liveCogcByPlanet,
    popr: input.popr,
    planetOptions: input.planetOptions,
    manualSelections: input.manualSelections,
    selectedRouteId: input.selectedRouteId,
    onlyRouteId: input.onlyRouteId,
    marketCurrency: input.marketCurrency,
    allowAnyFeeCurrency: input.allowAnyFeeCurrency,
    topN: input.topN ?? 5,
  });
}

function defaultCreateWorker(): ChainWorkerLike | null {
  if (typeof Worker === 'undefined') {
    return null;
  }
  try {
    return new ChainSolverWorker() as unknown as ChainWorkerLike;
  } catch {
    return null;
  }
}

interface PendingSolve {
  requestId: number;
  input: ChainSolveInput;
  resolve: (value: ChainPlanBundle | undefined) => void;
  reject: (reason?: unknown) => void;
}

export function createChainWorkerClient(options: ChainWorkerClientOptions = {}): ChainWorkerClient {
  const createWorker = options.createWorker ?? defaultCreateWorker;
  const runSync = options.runSync ?? runChainPlanSync;
  const getRoutesSnapshot =
    options.getRoutesSnapshot ??
    ((planets: readonly SearchPlanet[]) => ({
      version: routesStore.version,
      adjacency: buildRoutesAdjacencySnapshot(planets),
    }));

  let worker: ChainWorkerLike | null = null;
  let workerDisabled = false;
  let terminated = false;
  let latestRequestId = 0;
  let syncedRoutesVersion = -1;
  let syncedPlanetsVersion = -1;
  let syncedPlanetsRef: readonly SearchPlanet[] | undefined;
  let activePending: PendingSolve | undefined;

  function resolveSuperseded() {
    if (activePending) {
      const prev = activePending;
      activePending = undefined;
      prev.resolve(undefined);
    }
  }

  function disableWorkerAndFallback() {
    workerDisabled = true;
    syncedRoutesVersion = -1;
    syncedPlanetsVersion = -1;
    syncedPlanetsRef = undefined;
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // Ignore termination errors on a broken worker
      }
      worker = null;
    }
    const pending = activePending;
    activePending = undefined;
    if (!pending || terminated || pending.requestId !== latestRequestId) {
      pending?.resolve(undefined);
      return;
    }
    try {
      pending.resolve(runSync(pending.input));
    } catch (err) {
      pending.reject(err);
    }
  }

  function ensureWorker(): ChainWorkerLike | null {
    if (workerDisabled || terminated) {
      return null;
    }
    if (worker) {
      return worker;
    }
    let created: ChainWorkerLike | null = null;
    try {
      created = createWorker();
    } catch {
      workerDisabled = true;
      return null;
    }
    if (!created) {
      workerDisabled = true;
      return null;
    }
    created.onmessage = event => {
      const msg = event.data as ChainWorkerResponse | undefined;
      if (!msg || terminated) {
        return;
      }
      if (msg.requestId !== latestRequestId || activePending?.requestId !== msg.requestId) {
        return;
      }
      const pending = activePending;
      activePending = undefined;
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(new Error(msg.error || 'CHAIN worker solver failed'));
      }
    };
    created.onerror = () => {
      disableWorkerAndFallback();
    };
    created.onmessageerror = () => {
      disableWorkerAndFallback();
    };
    worker = created;
    return worker;
  }

  function toWorkerPayload(input: ChainSolveInput): ChainSolverSolvePayload {
    return {
      catalog: input.catalog,
      workforceNeeds: input.workforceNeeds,
      extractableEntries: input.extractableEntries,
      cxPrices: input.cxPrices,
      exchange: input.exchange,
      priceMode: input.priceMode,
      ignoredMats: input.ignoredMats,
      mmMats: input.mmMats,
      massEntries: input.massEntries,
      config: input.config,
      planetsVersion: input.planetsVersion,
      existingSites: input.existingSites,
      details: input.details,
      planetEnvs: input.planetEnvs,
      liveCogcByPlanet: input.liveCogcByPlanet,
      popr: input.popr,
      planetOptions: input.planetOptions,
      manualSelections: input.manualSelections,
      selectedRouteId: input.selectedRouteId,
      onlyRouteId: input.onlyRouteId,
      marketCurrency: input.marketCurrency,
      allowAnyFeeCurrency: input.allowAnyFeeCurrency,
      topN: input.topN,
    };
  }

  function solve(input: ChainSolveInput): Promise<ChainPlanBundle | undefined> {
    if (terminated) {
      return Promise.resolve(undefined);
    }
    resolveSuperseded();
    const requestId = ++latestRequestId;
    const w = ensureWorker();
    if (!w) {
      try {
        return Promise.resolve(runSync(input));
      } catch (err) {
        return Promise.reject(err);
      }
    }

    return new Promise<ChainPlanBundle | undefined>((resolve, reject) => {
      activePending = { requestId, input, resolve, reject };
      try {
        const routesSnap = getRoutesSnapshot(input.planets);
        if (syncedRoutesVersion !== routesSnap.version) {
          w.postMessage({
            type: 'updateRoutes',
            routesVersion: routesSnap.version,
            adjacency: routesSnap.adjacency,
          });
          syncedRoutesVersion = routesSnap.version;
        }
        if (syncedPlanetsVersion !== input.planetsVersion || syncedPlanetsRef !== input.planets) {
          w.postMessage({
            type: 'updatePlanets',
            planetsVersion: input.planetsVersion,
            planets: input.planets,
          });
          syncedPlanetsVersion = input.planetsVersion;
          syncedPlanetsRef = input.planets;
        }
        w.postMessage({
          type: 'solve',
          requestId,
          payload: toWorkerPayload(input),
        });
      } catch {
        disableWorkerAndFallback();
      }
    });
  }

  function cancelPending() {
    latestRequestId++;
    resolveSuperseded();
  }

  function terminate() {
    terminated = true;
    latestRequestId++;
    resolveSuperseded();
    syncedRoutesVersion = -1;
    syncedPlanetsVersion = -1;
    syncedPlanetsRef = undefined;
    if (worker) {
      try {
        worker.terminate();
      } catch {
        // Ignore termination errors
      }
      worker = null;
    }
  }

  function isUsingWorker() {
    return !workerDisabled && !terminated && worker !== null;
  }

  return {
    solve,
    cancelPending,
    terminate,
    isUsingWorker,
  };
}

export function canScheduleRefine(params: {
  planningBusy: boolean;
  planRequestId?: number;
  settledPlanRequestId?: number;
  refinePasses?: number;
  maxRefinePasses: number;
}): boolean {
  if (params.planningBusy) {
    return false;
  }
  if (
    params.planRequestId === undefined ||
    params.settledPlanRequestId === undefined ||
    params.planRequestId !== params.settledPlanRequestId
  ) {
    return false;
  }
  return (params.refinePasses ?? 0) < params.maxRefinePasses;
}

export function buildRefinedPlanRequest<
  TReq extends {
    details: Record<string, PlanetDetail>;
    planetEnvs: Record<string, PlanetEnvironment>;
    liveCogcByPlanet: Record<string, readonly string[]>;
    existingSites: readonly ChainExistingSite[];
    selectedRouteId?: string;
    onlyRouteId?: string;
    refinePasses: number;
  },
>(params: {
  currentRequest: TReq;
  currentSelectedRouteId?: string;
  nextDetails: Record<string, PlanetDetail>;
  nextEnvs: Record<string, PlanetEnvironment>;
  nextLiveCogc: Record<string, readonly string[]>;
  existingSites: readonly ChainExistingSite[];
}): TReq {
  const lockedRouteId = params.currentSelectedRouteId || params.currentRequest.selectedRouteId;
  return {
    ...params.currentRequest,
    details: params.nextDetails,
    planetEnvs: params.nextEnvs,
    liveCogcByPlanet: params.nextLiveCogc,
    existingSites: params.existingSites,
    ...(lockedRouteId ? { onlyRouteId: lockedRouteId } : {}),
    refinePasses: params.currentRequest.refinePasses + 1,
  };
}

export function useChainWorker(options?: ChainWorkerClientOptions): ChainWorkerClient {
  const client = createChainWorkerClient(options);
  onBeforeUnmount(() => {
    client.terminate();
  });
  return client;
}
