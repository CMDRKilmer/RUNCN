// 星图与跳跃数。
//
// 直接复用航线模块（XIT FTC / RTE 用的 `routesStore`）：它已经在启动时加载内置
// `json/star-connections.json`（698 个星系的天然连接），并合并游戏下发的在线网关，
// 提供 `findShortestPath` 的 BFS 最短跃迁路径。这里不再单独请求 FIO 的 systemstars，
// 也不自己维护邻接表。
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

/** 星球自然 ID（JS-570d）→ 所属星系自然 ID（JS-570）。 */
export function systemOfPlanet(planetId: string): string {
  return planetId.slice(0, 6).toUpperCase();
}

/** 路径缓存：同一颗星球在一次渲染里会被筛选取值、排序、表格列反复问到。 */
let cacheVersion = -1;
const cache = new Map<string, Jumps | undefined>();

/**
 * 某颗星球到四个交易所的跳数；找不到路径（或星球不在星图里）返回 undefined。
 * 读取 `routesStore.version` 建立响应式依赖：航线数据（在线网关）更新后自动重算。
 */
export function jumpsFor(planetId: string): Jumps | undefined {
  const version = routesStore.version;
  if (version !== cacheVersion) {
    cache.clear();
    cacheVersion = version;
  }
  if (cache.has(planetId)) {
    return cache.get(planetId);
  }
  const system = systemOfPlanet(planetId);
  const jumps = {} as Jumps;
  let ok = true;
  for (const code of Object.keys(CX_SYSTEMS) as ExchangeCode[]) {
    const path = routesStore.findShortestPath(system, CX_SYSTEMS[code]);
    if (path === undefined) {
      ok = false;
      break;
    }
    // 路径含起点，跳数 = 段数。
    jumps[code] = path.length - 1;
  }
  const result = ok ? jumps : undefined;
  cache.set(planetId, result);
  return result;
}
