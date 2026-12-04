// 基地就近分组的计算核心：收集基地 → 算星系间最短跳数 → 全连接贪心聚类 →
// 把 userData.baseGroups 聚合成「已有分组」并校验组内最远跳数。
//
// 这里不碰任何 UI，也尽量不碰响应式：输入是普通数组，输出是新数组，
// 组件里用 computed 包一层即可。分组写入（setBaseGroups）也放在这里，
// 因为「哪些基地算一组」和「怎么把一组写进分组标签」是同一套规则。
//
// 聚类用「全连接」口径而不是连通分量：组内任意两座基地都必须 ≤ 阈值。
// 否则 A-B 3 跳、B-C 3 跳会把相隔 6 跳的 A、C 并进同一组，跑一条航线并不顺。
import { getEntityNameFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { routesStore } from '@src/infrastructure/fio/routes';
import { setBaseGroups } from '@src/core/base-groups';
import { userData } from '@src/store/user-data';
import { jumpsFor, jumpsToSystem, systemOfPlanet, type Jumps } from '../PSEARCH/psearch-jumps';

/** 四个可交易的 CX 交易所；表格里四列跳数就按这个顺序。 */
export const CX_CODES = ['AI1', 'CI1', 'IC1', 'NC1'] as const;
export type CxCode = (typeof CX_CODES)[number];

/** 参与分组计算的一座基地（从 sitesStore + userData 拍平出来的快照）。 */
export interface BaseEntry {
  siteId: string;
  naturalId: string;
  planetName: string;
  alias: string;
  products: string[];
  groups: string[];
  system: string;
  jumps: Jumps | undefined;
}

/** 一组建议（或落单）基地；maxJumps 是组内最远的一对。 */
export interface Cluster {
  bases: BaseEntry[];
  maxJumps: number;
}

/** userData.baseGroups 聚合出来的一个正式分组。 */
export interface NamedGroup {
  name: string;
  bases: BaseEntry[];
  maxJumps: number | undefined;
  over: boolean;
}

/**
 * 收集所有基地并排序。
 *
 * 排序不只是为了好看：聚类按传入顺序贪心，顺序稳定结果才稳定，
 * 否则每次重算都可能换一种分法，用户刚看好的组合就会变。
 * 规则：有别名的按别名排前面，其余按自然 ID。
 */
export function collectBases(): BaseEntry[] {
  const out: BaseEntry[] = [];
  for (const site of sitesStore.all.value ?? []) {
    // AddressLine 的兜底变体上 entity 是可选的，逐级判空；取不到星球就跳过。
    const naturalId = site.address.lines.find(x => x.type === 'PLANET')?.entity?.naturalId;
    if (!naturalId) {
      continue;
    }
    out.push({
      siteId: site.siteId,
      naturalId,
      planetName: getEntityNameFromAddress(site.address) ?? naturalId,
      alias: userData.baseAliases[site.siteId] ?? '',
      products: userData.baseProducts[site.siteId] ?? [],
      groups: userData.baseGroups[site.siteId] ?? [],
      system: systemOfPlanet(naturalId),
      jumps: jumpsFor(naturalId),
    });
  }
  out.sort((a, b) => {
    if (a.alias && b.alias) {
      return a.alias.toLowerCase().localeCompare(b.alias.toLowerCase());
    }
    if (a.alias) {
      return -1;
    }
    if (b.alias) {
      return 1;
    }
    return a.naturalId.localeCompare(b.naturalId);
  });
  return out;
}

// 星系间距离是纯函数结果，按星图版本整体失效，省得每处调用各建一张 BFS 表。
let distanceVersion = -1;
const distanceCache = new Map<string, number | undefined>();

/** 两座基地所在星系的最短跳数；同星系 0，取不到距离返回 undefined。 */
export function jumpsBetween(a: BaseEntry, b: BaseEntry): number | undefined {
  if (a.system === b.system) {
    return 0;
  }
  if (distanceVersion !== routesStore.version) {
    distanceCache.clear();
    distanceVersion = routesStore.version;
  }
  const key = a.system < b.system ? `${a.system}|${b.system}` : `${b.system}|${a.system}`;
  if (!distanceCache.has(key)) {
    distanceCache.set(key, jumpsToSystem(a.naturalId, b.system));
  }
  return distanceCache.get(key);
}

/** 组内最远的一对跳数；有取不到距离的成员时返回 undefined。 */
export function maxPairwise(list: BaseEntry[]): number | undefined {
  let max = 0;
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const dist = jumpsBetween(list[i], list[j]);
      if (dist === undefined) {
        return undefined;
      }
      if (dist > max) {
        max = dist;
      }
    }
  }
  return max;
}

/**
 * 全连接贪心聚类：新成员必须与组内每一座都在阈值内；同样合格时选更紧的那组。
 * 传入列表的顺序决定结果，所以调用前请用 collectBases 排好序。
 */
export function clusterByJumps(list: BaseEntry[], threshold: number): Cluster[] {
  const groups: Cluster[] = [];
  for (const base of list) {
    let target: Cluster | undefined;
    let targetMax = Infinity;
    for (const group of groups) {
      let max = 0;
      let usable = true;
      for (const member of group.bases) {
        const dist = jumpsBetween(base, member);
        if (dist === undefined) {
          usable = false;
          break;
        }
        if (dist > max) {
          max = dist;
        }
      }
      if (usable && max <= threshold && max < targetMax) {
        target = group;
        targetMax = max;
      }
    }
    if (target) {
      target.bases.push(base);
      target.maxJumps = Math.max(target.maxJumps, targetMax);
    } else {
      groups.push({ bases: [base], maxJumps: 0 });
    }
  }
  return groups;
}

/**
 * 已有分组：按 userData.baseGroups 聚合，并校验组内是否真的在阈值内。
 * 组名大小写不同视为同一组（写回时保留首次出现的写法）。
 */
export function describeNamedGroups(bases: BaseEntry[], limit: number): NamedGroup[] {
  const map = new Map<string, BaseEntry[]>();
  for (const base of bases) {
    for (const name of base.groups) {
      const key = name.toLowerCase();
      const list = map.get(key);
      if (list) {
        list.push(base);
      } else {
        map.set(key, [base]);
      }
    }
  }
  const out: NamedGroup[] = [];
  for (const [key, list] of map) {
    const maxJumps = maxPairwise(list);
    out.push({
      name: list[0].groups.find(x => x.toLowerCase() === key) ?? key,
      bases: list,
      maxJumps,
      over: maxJumps === undefined || maxJumps > limit,
    });
  }
  // 按组名稳定排序：之前按成员数排，移出一个基地整排就会重排，找起来乱。
  // numeric 让 R2 排在 R10 前面，sensitivity: 'base' 让大小写不影响顺序。
  out.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }));
  return out;
}

/** 建议组的默认名：跳过已被占用的 R 编号，避免和已有分组撞名。 */
export function suggestDefaultName(usedNames: Iterable<string>, index: number): string {
  const used = new Set<string>();
  for (const name of usedNames) {
    used.add(name.toLowerCase());
  }
  let seen = 0;
  for (let i = 1; ; i++) {
    const candidate = `R${i}`;
    if (used.has(candidate.toLowerCase())) {
      continue;
    }
    if (seen === index) {
      return candidate;
    }
    seen++;
  }
}

/** 组内到四个交易所最近的那个跳数，用来在表格里加粗「最近交易所」。 */
export function bestCxJump(base: BaseEntry): number | undefined {
  if (!base.jumps) {
    return undefined;
  }
  return Math.min(...CX_CODES.map(code => base.jumps![code]));
}

export function cxJumpOf(base: BaseEntry, code: CxCode): number | undefined {
  return base.jumps?.[code];
}

/**
 * 行内分组编辑（BSN.vue 的 commitGroups）按空格/逗号/顿号拆分名称，
 * 所以新入口写入的名称也必须遵守同一格式，否则下次编辑行内分组时
 * 一个名字会被拆成多个分组，导致基地退出原分组。
 */
export function isValidGroupName(name: string): boolean {
  const tag = name.trim();
  return tag.length > 0 && !/[,\s，、]/.test(tag);
}

/** 把一批基地写成同一个分组名：追加到各自的分组里，不动它们已有的其它分组。 */
export function writeClusterTag(list: BaseEntry[], name: string): void {
  if (!isValidGroupName(name)) {
    return;
  }
  const tag = name.trim();
  for (const base of list) {
    if (base.groups.some(x => x.toLowerCase() === tag.toLowerCase())) {
      continue;
    }
    setBaseGroups(base.siteId, [...base.groups, tag]);
  }
}

/** 把单座基地加进某个已有分组。 */
export function addGroupTag(base: BaseEntry, name: string): void {
  if (!isValidGroupName(name)) {
    return;
  }
  const tag = name.trim();
  if (base.groups.some(x => x.toLowerCase() === tag.toLowerCase())) {
    return;
  }
  setBaseGroups(base.siteId, [...base.groups, tag]);
}

/** 把基地从某个分组里移出（它的其它分组保留）。 */
export function removeGroupTag(base: BaseEntry, name: string): void {
  setBaseGroups(
    base.siteId,
    base.groups.filter(x => x.toLowerCase() !== name.toLowerCase()),
  );
}

/** 重命名 / 并入：把 from 这个名字整体换成 to（同一个基地上会去重）。 */
export function renameGroupTag(bases: BaseEntry[], from: string, to: string): void {
  if (!isValidGroupName(to)) {
    return;
  }
  const tag = to.trim();
  if (tag.toLowerCase() === from.toLowerCase()) {
    return;
  }
  for (const base of bases) {
    if (!base.groups.some(x => x.toLowerCase() === from.toLowerCase())) {
      continue;
    }
    setBaseGroups(
      base.siteId,
      base.groups.map(x => (x.toLowerCase() === from.toLowerCase() ? tag : x)),
    );
  }
}
