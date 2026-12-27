// 星图与跳跃数。
//
// 直接复用航线模块（XIT FTC / RTE 用的 `routesStore`）：它已经在启动时加载内置
// `json/star-connections.json`（698 个星系的天然连接），并合并游戏下发的在线网关。
// 这里用 `routesStore.getNeighbors` 做单源 BFS 距离表缓存，既支持四个交易所，
// 也支持任意自选星球/星系起点。
//
// 星球 ID 自带所属星系：`JS-570d` 的系统就是前 6 位的 `JS-570`。
import { routesStore } from '@src/infrastructure/fio/routes';

/** 四个玩家交易所所在星系（Moria / Antares I / Benten / Hortus），与空间站默认数据一致。 */
export const CX_SYSTEMS = {
  AI1: 'ZV-307',
  CI1: 'UV-351',
  IC1: 'VH-331',
  NC1: 'OT-580',
} as const;

export type ExchangeCode = keyof typeof CX_SYSTEMS;
export type Jumps = Record<ExchangeCode, number>;

export interface JumpOrigin {
  system: string;
  label: string;
}

export interface JumpPlanetRef {
  id: string;
  name: string;
}

export interface JumpStarRef {
  id: string;
  name: string;
}

const CX_CODES = Object.keys(CX_SYSTEMS) as ExchangeCode[];
const PLANET_ID_PATTERN = /^[A-Z]{2}-\d{3}[A-Z]$/;

/** 星球自然 ID（JS-570d）→ 所属星系自然 ID（JS-570）。 */
export function systemOfPlanet(planetId: string): string {
  return planetId.slice(0, 6).toUpperCase();
}

/** 距离表缓存：按目标星系缓存单源 BFS 结果，航线版本变化时整体失效。 */
let cacheVersion = -1;
const distanceCache = new Map<string, Map<string, number> | undefined>();
const cxJumpsCache = new Map<string, Jumps | undefined>();

function syncCacheVersion() {
  const version = routesStore.version;
  if (version !== cacheVersion) {
    distanceCache.clear();
    cxJumpsCache.clear();
    cacheVersion = version;
  }
}

/** 从指定星系出发做一次 BFS，返回所有可达星系的最短跳数表；星图未就绪或星系不在图中返回 undefined。 */
export function getSystemDistanceMap(
  targetSystem: string,
): ReadonlyMap<string, number> | undefined {
  return distanceMapFrom(targetSystem);
}

function distanceMapFrom(targetSystem: string): Map<string, number> | undefined {
  syncCacheVersion();
  const origin = targetSystem.trim().toUpperCase();
  if (origin === '') {
    return undefined;
  }
  if (distanceCache.has(origin)) {
    return distanceCache.get(origin);
  }
  const firstNeighbors = routesStore.getNeighbors(origin);
  if (firstNeighbors.length === 0) {
    distanceCache.set(origin, undefined);
    return undefined;
  }
  const distances = new Map<string, number>([[origin, 0]]);
  const queue = [origin];
  for (let head = 0; head < queue.length; head++) {
    const current = queue[head];
    const nextDistance = distances.get(current)! + 1;
    const neighbors = head === 0 ? firstNeighbors : routesStore.getNeighbors(current);
    for (const next of neighbors) {
      if (!distances.has(next)) {
        distances.set(next, nextDistance);
        queue.push(next);
      }
    }
  }
  distanceCache.set(origin, distances);
  return distances;
}

/** 某颗星球到指定星系的跃迁跳数；找不到路径或星图未就绪返回 undefined。 */
export function jumpsToSystem(planetId: string, targetSystem: string): number | undefined {
  const distances = distanceMapFrom(targetSystem);
  if (distances === undefined) {
    return undefined;
  }
  return distances.get(systemOfPlanet(planetId));
}

/**
 * 某颗星球到四个交易所的跳数；找不到路径（或星球不在星图里）返回 undefined。
 * 读取 `routesStore.version` 建立响应式依赖：航线数据（在线网关）更新后自动重算。
 */
export function jumpsFor(planetId: string): Jumps | undefined {
  syncCacheVersion();
  const system = systemOfPlanet(planetId);
  if (cxJumpsCache.has(system)) {
    return cxJumpsCache.get(system);
  }
  const jumps = {} as Jumps;
  for (const code of CX_CODES) {
    const distance = distanceMapFrom(CX_SYSTEMS[code])?.get(system);
    if (distance === undefined) {
      cxJumpsCache.set(system, undefined);
      return undefined;
    }
    jumps[code] = distance;
  }
  cxJumpsCache.set(system, jumps);
  return jumps;
}

/**
 * 将用户输入解析为跃迁起点星系。
 * 支持交易所代号（AI1）、星球 ID（PG-899b）、星球名（Promitor）、星系 ID（ZV-307）与星系名（Antares）。
 */
export function resolveJumpOrigin(
  input: string,
  planets: readonly JumpPlanetRef[],
  stars: readonly JumpStarRef[] = [],
): JumpOrigin | undefined {
  const raw = input.trim();
  if (raw === '') {
    return undefined;
  }
  const upper = raw.toUpperCase();
  const lower = raw.toLowerCase();

  if (upper in CX_SYSTEMS) {
    return { system: CX_SYSTEMS[upper as ExchangeCode], label: upper };
  }

  for (const planet of planets) {
    if (planet.id.toUpperCase() === upper) {
      return { system: systemOfPlanet(planet.id), label: planet.id };
    }
  }

  for (const planet of planets) {
    if (planet.name.toLowerCase() === lower) {
      return { system: systemOfPlanet(planet.id), label: planet.id };
    }
  }

  if (
    routesStore.getNeighbors(upper).length > 0 ||
    planets.some(x => systemOfPlanet(x.id) === upper)
  ) {
    return { system: upper, label: upper };
  }

  for (const star of stars) {
    if (star.id.toUpperCase() === upper || star.name.toLowerCase() === lower) {
      const id = star.id.toUpperCase();
      return { system: id, label: id };
    }
  }

  if (PLANET_ID_PATTERN.test(upper)) {
    const system = systemOfPlanet(upper);
    if (routesStore.getNeighbors(system).length > 0) {
      return { system, label: `${system}${raw.slice(6).toLowerCase()}` };
    }
  }

  return undefined;
}
