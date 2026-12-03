export interface PlanetCogcProgram {
  ProgramType?: string | null;
  StartEpochMs?: number;
  EndEpochMs?: number;
}

export interface PlanetCogcInfo {
  status: string | null;
  programs: PlanetCogcProgram[];
}

interface CacheEntry {
  fetchedAt: number;
  info: PlanetCogcInfo;
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<PlanetCogcInfo | undefined>>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parsePlanetCogcResponse(data: unknown): PlanetCogcInfo | undefined {
  if (!isPlainObject(data)) {
    return undefined;
  }
  const rawStatus = data.COGCProgramStatus;
  if (rawStatus !== null && typeof rawStatus !== 'string') {
    return undefined;
  }
  const rawPrograms = data.COGCPrograms;
  if (rawPrograms === null || rawPrograms === undefined) {
    return { status: rawStatus, programs: [] };
  }
  if (!Array.isArray(rawPrograms) || !rawPrograms.every(x => isPlainObject(x))) {
    return undefined;
  }
  return {
    status: rawStatus,
    programs: rawPrograms as PlanetCogcProgram[],
  };
}

export async function fetchPlanetCogc(planetId: string): Promise<PlanetCogcInfo | undefined> {
  const normalized = planetId.trim();
  if (normalized === '') {
    return undefined;
  }
  const cached = cache.get(normalized);
  if (cached !== undefined && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.info;
  }

  const pending = inFlight.get(normalized);
  if (pending !== undefined) {
    return pending;
  }

  const request = (async (): Promise<PlanetCogcInfo | undefined> => {
    try {
      const resp = await fetch(`https://rest.fnar.net/planet/${encodeURIComponent(normalized)}`);
      if (!resp.ok || resp.status === 204) {
        return undefined;
      }
      const data: unknown = await resp.json();
      const info = parsePlanetCogcResponse(data);
      if (info === undefined) {
        return undefined;
      }
      cache.set(normalized, { fetchedAt: Date.now(), info });
      return info;
    } catch {
      return undefined;
    } finally {
      inFlight.delete(normalized);
    }
  })();

  inFlight.set(normalized, request);
  return request;
}
