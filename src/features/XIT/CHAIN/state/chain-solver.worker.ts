import './chain-worker-env';
import { routesStore } from '@src/infrastructure/fio/routes';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import { createChainEconomics } from '../domain/economics';
import { planChainWithPlanets } from '../solver/pipeline';
import {
  buildIndexedPlanetPool,
  poolMatchesOptions,
  type IndexedPlanetPool,
} from '../solver/planet-pool';
import type { ChainWorkerRequest, ChainWorkerResponse } from './use-chain-worker';

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<ChainWorkerRequest>) => void) | null;
  postMessage(message: ChainWorkerResponse): void;
}

const workerScope = self as unknown as WorkerScopeLike;

let cachedPlanetsVersion = -1;
let cachedPlanets: readonly SearchPlanet[] = [];
let cachedPool: IndexedPlanetPool | undefined;

let workerRoutesVersion = 0;
let workerAdjacency = new Map<string, string[]>();
let routesPatched = false;

function applyWorkerRoutes(
  version: number,
  adjacency: Readonly<Record<string, readonly string[]>>,
) {
  const next = new Map<string, string[]>();
  for (const [sys, neighbors] of Object.entries(adjacency)) {
    next.set(sys.toUpperCase(), [...neighbors]);
  }
  workerAdjacency = next;
  workerRoutesVersion = Math.max(workerRoutesVersion + 1, version);
  if (!routesPatched) {
    routesPatched = true;
    Object.defineProperty(routesStore, 'version', {
      get: () => workerRoutesVersion,
      configurable: true,
    });
    routesStore.getNeighbors = (systemNaturalId: string) => [
      ...(workerAdjacency.get(systemNaturalId.toUpperCase()) ?? []),
    ];
  }
  cachedPool = undefined;
}

workerScope.onmessage = (event: MessageEvent<ChainWorkerRequest>) => {
  const msg = event.data as ChainWorkerRequest | undefined;
  if (!msg) {
    return;
  }

  if (msg.type === 'updateRoutes') {
    applyWorkerRoutes(msg.routesVersion, msg.adjacency);
    return;
  }

  if (msg.type === 'updatePlanets') {
    cachedPlanetsVersion = msg.planetsVersion;
    cachedPlanets = msg.planets;
    cachedPool = undefined;
    return;
  }

  const { requestId, payload } = msg;
  try {
    if (payload.planets !== undefined) {
      if (
        payload.planetsVersion !== cachedPlanetsVersion ||
        cachedPlanets.length !== payload.planets.length
      ) {
        cachedPlanetsVersion = payload.planetsVersion;
        cachedPlanets = payload.planets;
        cachedPool = undefined;
      }
    }

    const planets = payload.planets ?? cachedPlanets;
    if (!cachedPool || !poolMatchesOptions(cachedPool, payload.planetOptions)) {
      cachedPool =
        planets.length > 0 ? buildIndexedPlanetPool(planets, payload.planetOptions) : undefined;
    }

    const economics = createChainEconomics(
      payload.cxPrices,
      payload.exchange,
      payload.priceMode,
      new Set(payload.ignoredMats),
      new Set(payload.mmMats),
      new Map(payload.massEntries),
    );

    const result = planChainWithPlanets({
      catalog: payload.catalog,
      workforceNeeds: payload.workforceNeeds,
      extractableResources: new Map(payload.extractableEntries),
      economics,
      config: payload.config,
      planets,
      pool: cachedPool,
      existingSites: payload.existingSites,
      details: payload.details,
      planetEnvs: payload.planetEnvs,
      liveCogcByPlanet: payload.liveCogcByPlanet,
      popr: payload.popr,
      planetOptions: payload.planetOptions,
      manualSelections: payload.manualSelections,
      selectedRouteId: payload.selectedRouteId,
      onlyRouteId: payload.onlyRouteId,
      marketCurrency: payload.marketCurrency,
      allowAnyFeeCurrency: payload.allowAnyFeeCurrency,
      topN: payload.topN ?? 5,
    });

    workerScope.postMessage({ requestId, ok: true, result });
  } catch (err) {
    workerScope.postMessage({
      requestId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
