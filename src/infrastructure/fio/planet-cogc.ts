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

export async function fetchPlanetCogc(planetId: string): Promise<PlanetCogcInfo | undefined> {
  const normalized = planetId.trim();
  if (normalized === '') {
    return undefined;
  }
  const key = normalized.toUpperCase();
  const cached = cache.get(key);
  if (cached !== undefined && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.info;
  }

  const pending = inFlight.get(key);
  if (pending !== undefined) {
    return pending;
  }

  const request = (async (): Promise<PlanetCogcInfo | undefined> => {
    try {
      const resp = await fetch(`https://rest.fnar.net/planet/${encodeURIComponent(normalized)}`);
      if (!resp.ok || resp.status === 204) {
        return undefined;
      }
      const data = (await resp.json()) as {
        COGCProgramStatus?: unknown;
        COGCPrograms?: unknown;
      };
      const status = typeof data.COGCProgramStatus === 'string' ? data.COGCProgramStatus : null;
      const programs = Array.isArray(data.COGCPrograms)
        ? (data.COGCPrograms as PlanetCogcProgram[])
        : [];
      const info: PlanetCogcInfo = { status, programs };
      cache.set(key, { fetchedAt: Date.now(), info });
      return info;
    } catch {
      return undefined;
    } finally {
      inFlight.delete(key);
    }
  })();

  inFlight.set(key, request);
  return request;
}
