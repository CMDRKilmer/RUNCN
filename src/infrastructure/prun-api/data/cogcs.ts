import { createEntityStore } from '@src/infrastructure/prun-api/data/create-entity-store';
import { onApiMessage } from '@src/infrastructure/prun-api/data/api-messages';
import { createMapGetter } from '@src/infrastructure/prun-api/data/create-map-getter';
import { sendServerMessage } from '@src/infrastructure/prun-api/socket-io-middleware';
import { companyContextId } from '@src/infrastructure/prun-api/data/user-data';

const REQUEST_COOLDOWN_MS = 10 * 60 * 1000;
const COGC_ENTITY_ID = '00000000000000000000000000000000';

const store = createEntityStore<PrunApi.Cogc>({ selectId: x => x.planet.id });
const state = store.state;

const planetIdsByKey = new Map<string, string>();
const requestedAt = new Map<string, number>();

function isPlanetSummary(
  body: unknown,
): body is { planetId: string; naturalId?: string; name?: string } {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as { planetId?: unknown }).planetId === 'string'
  );
}

onApiMessage({
  CLIENT_CONNECTION_OPENED() {
    planetIdsByKey.clear();
    requestedAt.clear();
  },
  DATA_DATA(data: { body: unknown; path: string[] }) {
    if (data.path.length === 2 && data.path[0] === 'planets' && isPlanetSummary(data.body)) {
      const { planetId, naturalId, name } = data.body;
      if (naturalId !== undefined && naturalId !== '') {
        planetIdsByKey.set(naturalId.toLowerCase(), planetId);
      }
      if (name !== undefined && name !== '') {
        planetIdsByKey.set(name.toLowerCase(), planetId);
      }
      return;
    }
    if (data.path.length !== 4 || data.path[0] !== 'planets' || data.path[2] !== 'cogc') {
      return;
    }
    store.setOne(data.body as PrunApi.Cogc);
    store.setFetched();
  },
});

export function requestPlanetCogc(naturalIdOrName: string, now = Date.now()): boolean {
  const key = naturalIdOrName.trim().toLowerCase();
  if (key === '') {
    return false;
  }
  const planetId = planetIdsByKey.get(key);
  if (planetId === undefined) {
    return false;
  }
  const lastRequested = requestedAt.get(planetId);
  if (lastRequested !== undefined && now - lastRequested < REQUEST_COOLDOWN_MS) {
    return false;
  }
  const sent = sendServerMessage({
    messageType: 'DATA_GET_DATA',
    payload: {
      path: ['planets', planetId, 'cogc', COGC_ENTITY_ID],
      filters: null,
      actionId: crypto.randomUUID(),
    },
    contextId: companyContextId.value,
  });
  if (sent) {
    requestedAt.set(planetId, now);
  }
  return sent;
}

const getByPlanetNaturalId = createMapGetter(state.all, x => x.planet.naturalId);
const getByPlanetName = createMapGetter(state.all, x => x.planet.name);

const findByPlanet = (naturalIdOrName?: string | null) =>
  getByPlanetNaturalId(naturalIdOrName) ?? getByPlanetName(naturalIdOrName);

export const cogcsStore = {
  ...state,
  getByPlanetNaturalId,
  findByPlanet,
};
