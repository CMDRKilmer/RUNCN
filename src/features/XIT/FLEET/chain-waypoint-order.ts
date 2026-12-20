import type { ChainFlow, RouteLegCost } from './chain-types';

export interface BodyPosition3D {
  x: number;
  y: number;
  z: number;
}

export interface DistanceOrderInput {
  ids: readonly string[];
  originNaturalId?: string;
  originSystem?: string;
  baseSystems: Readonly<Record<string, string>>;
  routeCosts: Readonly<Record<string, Readonly<Record<string, RouteLegCost>>>>;
  // Optional current orbital positions (km) for intra-system distance optimization.
  bodyPositions?: Readonly<Record<string, BodyPosition3D>>;
  edges: readonly Pick<ChainFlow, 'from' | 'to'>[];
  comparePlanets: (a: string, b: string) => number;
}

export interface FlightTimeOrderInput {
  ids: readonly string[];
  originNaturalId?: string;
  legHours: Readonly<Record<string, Readonly<Record<string, number>>>>;
  edges: readonly Pick<ChainFlow, 'from' | 'to'>[];
  comparePlanets: (a: string, b: string) => number;
  // 同星系产业链顺序约束需要的基地→星系映射（缺省时不约束）。
  baseSystems?: Readonly<Record<string, string>>;
}

export interface TimeDependentLegResult {
  hours?: number;
  fatal?: boolean;
}

export interface TimeDependentOrderInput {
  ids: readonly string[];
  originNaturalId: string;
  startAtMs: number;
  edges: readonly Pick<ChainFlow, 'from' | 'to'>[];
  comparePlanets: (a: string, b: string) => number;
  // 同星系产业链顺序约束需要的基地→星系映射（缺省时不约束）。
  baseSystems?: Readonly<Record<string, string>>;
  evaluateLeg: (
    from: string,
    to: string,
    departAtMs: number,
  ) => TimeDependentLegResult | Promise<TimeDependentLegResult>;
  signal?: AbortSignal;
}

export interface SyncTimeDependentOrderInput {
  ids: readonly string[];
  originNaturalId: string;
  startAtMs: number;
  edges: readonly Pick<ChainFlow, 'from' | 'to'>[];
  comparePlanets: (a: string, b: string) => number;
  // 同星系产业链顺序约束需要的基地→星系映射（缺省时不约束）。
  baseSystems?: Readonly<Record<string, string>>;
  evaluateLeg: (from: string, to: string, departAtMs: number) => TimeDependentLegResult;
  signal?: AbortSignal;
}

export interface TimeDependentOrderResult {
  ok: boolean;
  order: string[];
  totalHours: number;
  staticLegHours: Record<string, Record<string, number>>;
}

interface IntegerLegCost {
  unreachable: number;
  hops: number;
  distanceMpc: number;
}

const EXACT_SYSTEM_LIMIT = 12;
export const TD_EXACT_DFS_LIMIT = 5;
const TD_LOCAL_SEARCH_MAX_PASSES = 2;

export function topologicalOrder(
  ids: readonly string[],
  edges: readonly Pick<ChainFlow, 'from' | 'to'>[],
  comparePlanets: (a: string, b: string) => number,
): { order: string[]; hasCycle: boolean } {
  const idSet = new Set(ids);
  const adjacency = new Map<string, Set<string>>();
  const inDegree = new Map<string, number>();
  for (const id of ids) {
    adjacency.set(id, new Set());
    inDegree.set(id, 0);
  }
  for (const edge of edges) {
    if (!idSet.has(edge.from) || !idSet.has(edge.to) || edge.from === edge.to) {
      continue;
    }
    adjacency.get(edge.from)!.add(edge.to);
  }
  for (const tos of adjacency.values()) {
    for (const to of tos) {
      inDegree.set(to, inDegree.get(to)! + 1);
    }
  }
  const order: string[] = [];
  const frontier = ids.filter(x => inDegree.get(x) === 0).sort(comparePlanets);
  while (frontier.length > 0) {
    const next = frontier.shift()!;
    order.push(next);
    for (const to of adjacency.get(next)!) {
      const degree = inDegree.get(to)! - 1;
      inDegree.set(to, degree);
      if (degree === 0) {
        frontier.push(to);
      }
    }
    frontier.sort(comparePlanets);
  }
  const hasCycle = order.length < ids.length;
  if (hasCycle) {
    const ordered = new Set(order);
    for (const id of [...ids].sort(comparePlanets)) {
      if (!ordered.has(id)) {
        order.push(id);
      }
    }
  }
  return { order, hasCycle };
}

export interface ChainPrecedence {
  from: string;
  to: string;
}

// 按飞行时间优化时，同星系内仍需保持产业链上下游先后（上游先于下游）。
// 只把同星系内的产业链有向边作为硬约束；跨星系的先后仍由飞行时间决定。
export function intraSystemChainPrecedences(
  ids: readonly string[],
  baseSystems: Readonly<Record<string, string>> | undefined,
  edges: readonly Pick<ChainFlow, 'from' | 'to'>[],
  comparePlanets: (a: string, b: string) => number,
): ChainPrecedence[] {
  if (baseSystems === undefined) {
    return [];
  }
  const bySystem = new Map<string, Set<string>>();
  for (const id of ids) {
    const sys = baseSystems[id];
    if (sys === undefined || sys === '') {
      continue;
    }
    const members = bySystem.get(sys) ?? new Set<string>();
    members.add(id);
    bySystem.set(sys, members);
  }
  const precedences: ChainPrecedence[] = [];
  for (const members of bySystem.values()) {
    if (members.size < 2) {
      continue;
    }
    const memberIds = [...members];
    const topo = topologicalOrder(memberIds, edges, comparePlanets).order;
    const pos = new Map(topo.map((id, i) => [id, i] as const));
    for (const edge of edges) {
      if (edge.from === edge.to || !members.has(edge.from) || !members.has(edge.to)) {
        continue;
      }
      const fromPos = pos.get(edge.from);
      const toPos = pos.get(edge.to);
      // 循环依赖时拓扑排序会切段排序：只保留与拓扑序同向的边，反向边无法同时满足。
      if (fromPos !== undefined && toPos !== undefined && fromPos < toPos) {
        precedences.push({ from: edge.from, to: edge.to });
      }
    }
  }
  return precedences;
}

export function respectsChainPrecedences(
  order: readonly string[],
  precedences: readonly ChainPrecedence[],
): boolean {
  if (precedences.length === 0) {
    return true;
  }
  const pos = new Map(order.map((id, i) => [id, i] as const));
  for (const { from, to } of precedences) {
    const fromPos = pos.get(from);
    const toPos = pos.get(to);
    if (fromPos !== undefined && toPos !== undefined && fromPos > toPos) {
      return false;
    }
  }
  return true;
}

function buildPredecessorLists(
  orderedIds: readonly string[],
  precedences: readonly ChainPrecedence[],
): number[][] {
  const index = new Map(orderedIds.map((id, i) => [id, i] as const));
  const preds = orderedIds.map(() => [] as number[]);
  for (const { from, to } of precedences) {
    const fromIdx = index.get(from);
    const toIdx = index.get(to);
    if (fromIdx === undefined || toIdx === undefined || fromIdx === toIdx) {
      continue;
    }
    if (!preds[toIdx]!.includes(fromIdx)) {
      preds[toIdx]!.push(fromIdx);
    }
  }
  return preds;
}

function isValidPrecedenceOrder(
  order: readonly number[],
  predLists: readonly (readonly number[])[],
): boolean {
  const visited = new Array<boolean>(predLists.length).fill(false);
  for (const node of order) {
    for (const pred of predLists[node] ?? []) {
      if (!visited[pred]) {
        return false;
      }
    }
    visited[node] = true;
  }
  return true;
}

function toPredecessorMasks(predLists: readonly (readonly number[])[]): number[] {
  return predLists.map(list => list.reduce((mask, pred) => mask | (1 << pred), 0));
}

function satisfiesPrecedenceMasks(order: readonly number[], masks: readonly number[]): boolean {
  let visited = 0;
  for (const node of order) {
    if ((masks[node]! & ~visited) !== 0) {
      return false;
    }
    visited |= 1 << node;
  }
  return true;
}

function toIntegerHoursCost(hours: number | undefined): IntegerLegCost {
  if (hours === undefined || !Number.isFinite(hours) || hours < 0) {
    return { unreachable: 1, hops: 0, distanceMpc: 0 };
  }
  return {
    unreachable: 0,
    hops: 0,
    distanceMpc: Math.round(hours * 3600),
  };
}

function toIntegerCost(cost: RouteLegCost | undefined): IntegerLegCost {
  if (
    cost === undefined ||
    !Number.isFinite(cost.hops) ||
    !Number.isFinite(cost.distance) ||
    cost.hops < 0 ||
    cost.distance < 0
  ) {
    return { unreachable: 1, hops: 0, distanceMpc: 0 };
  }
  return {
    unreachable: 0,
    hops: Math.round(cost.hops),
    distanceMpc: Math.round(cost.distance * 1000),
  };
}

function compareCost(a: IntegerLegCost, b: IntegerLegCost): number {
  if (a.unreachable !== b.unreachable) {
    return a.unreachable - b.unreachable;
  }
  if (a.hops !== b.hops) {
    return a.hops - b.hops;
  }
  return a.distanceMpc - b.distanceMpc;
}

function addCost(a: IntegerLegCost, b: IntegerLegCost): IntegerLegCost {
  return {
    unreachable: a.unreachable + b.unreachable,
    hops: a.hops + b.hops,
    distanceMpc: a.distanceMpc + b.distanceMpc,
  };
}

function compareLex(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) {
      return a[i]! - b[i]!;
    }
  }
  return a.length - b.length;
}

function evaluateTour(
  tour: readonly number[],
  fromOrigin: readonly IntegerLegCost[],
  toOrigin: readonly IntegerLegCost[],
  matrix: readonly (readonly IntegerLegCost[])[],
  crossWeights: readonly (readonly number[])[],
): { cost: IntegerLegCost; satisfied: number } {
  let cost = fromOrigin[tour[0]!]!;
  for (let i = 1; i < tour.length; i++) {
    cost = addCost(cost, matrix[tour[i - 1]!]![tour[i]!]!);
  }
  cost = addCost(cost, toOrigin[tour[tour.length - 1]!]!);
  let satisfied = 0;
  for (let i = 0; i < tour.length; i++) {
    const row = crossWeights[tour[i]!]!;
    for (let j = i + 1; j < tour.length; j++) {
      satisfied += row[tour[j]!]!;
    }
  }
  return { cost, satisfied };
}

function isBetterTour(
  aTour: readonly number[],
  aEval: { cost: IntegerLegCost; satisfied: number },
  bTour: readonly number[],
  bEval: { cost: IntegerLegCost; satisfied: number },
): boolean {
  const cmp = compareCost(aEval.cost, bEval.cost);
  if (cmp !== 0) {
    return cmp < 0;
  }
  if (aEval.satisfied !== bEval.satisfied) {
    return aEval.satisfied > bEval.satisfied;
  }
  return compareLex(aTour, bTour) < 0;
}

// Exact Held-Karp DP minimizing (unreachable, hops, distanceMpc, -satisfiedEdges, firstStop).
// Optional precedence masks restrict tours to linear extensions (same-system chain order).
function solveExactTour(
  k: number,
  fromOrigin: readonly IntegerLegCost[],
  toOrigin: readonly IntegerLegCost[],
  matrix: readonly (readonly IntegerLegCost[])[],
  crossWeights: readonly (readonly number[])[],
  precMasks?: readonly number[],
): number[] {
  const states = 1 << k;
  const size = states * k;
  const dpUnreach = new Int32Array(size).fill(-1);
  const dpHops = new Int32Array(size);
  const dpDist = new Float64Array(size);
  const dpSat = new Int32Array(size);
  const dpFirst = new Int32Array(size);
  const dpParent = new Int32Array(size).fill(-1);

  for (let i = 0; i < k; i++) {
    if (precMasks !== undefined && precMasks[i] !== 0) {
      continue;
    }
    const idx = (1 << i) * k + i;
    const c = fromOrigin[i]!;
    dpUnreach[idx] = c.unreachable;
    dpHops[idx] = c.hops;
    dpDist[idx] = c.distanceMpc;
    dpSat[idx] = 0;
    dpFirst[idx] = i;
  }

  for (let mask = 1; mask < states; mask++) {
    for (let last = 0; last < k; last++) {
      if ((mask & (1 << last)) === 0) {
        continue;
      }
      const curIdx = mask * k + last;
      const curUnreach = dpUnreach[curIdx]!;
      if (curUnreach < 0) {
        continue;
      }
      const curHops = dpHops[curIdx]!;
      const curDist = dpDist[curIdx]!;
      const curSat = dpSat[curIdx]!;
      const curFirst = dpFirst[curIdx]!;
      const legRow = matrix[last]!;

      for (let next = 0; next < k; next++) {
        if ((mask & (1 << next)) !== 0) {
          continue;
        }
        if (precMasks !== undefined && (precMasks[next]! & ~mask) !== 0) {
          continue;
        }
        const leg = legRow[next]!;
        const nextUnreach = curUnreach + leg.unreachable;
        const nextHops = curHops + leg.hops;
        const nextDist = curDist + leg.distanceMpc;
        let addedSat = 0;
        for (let u = 0; u < k; u++) {
          if ((mask & (1 << u)) !== 0) {
            addedSat += crossWeights[u]![next]!;
          }
        }
        const nextSat = curSat + addedSat;
        const nextMask = mask | (1 << next);
        const nextIdx = nextMask * k + next;
        const prevUnreach = dpUnreach[nextIdx]!;
        const better =
          prevUnreach < 0 ||
          nextUnreach < prevUnreach ||
          (nextUnreach === prevUnreach &&
            (nextHops < dpHops[nextIdx]! ||
              (nextHops === dpHops[nextIdx]! &&
                (nextDist < dpDist[nextIdx]! ||
                  (nextDist === dpDist[nextIdx]! &&
                    (nextSat > dpSat[nextIdx]! ||
                      (nextSat === dpSat[nextIdx]! && curFirst < dpFirst[nextIdx]!)))))));
        if (better) {
          dpUnreach[nextIdx] = nextUnreach;
          dpHops[nextIdx] = nextHops;
          dpDist[nextIdx] = nextDist;
          dpSat[nextIdx] = nextSat;
          dpFirst[nextIdx] = curFirst;
          dpParent[nextIdx] = last;
        }
      }
    }
  }

  const fullMask = states - 1;
  let bestTour: number[] | undefined;
  let bestEval: { cost: IntegerLegCost; satisfied: number } | undefined;

  for (let last = 0; last < k; last++) {
    const idx = fullMask * k + last;
    if (dpUnreach[idx]! < 0) {
      continue;
    }
    const tour = new Array<number>(k);
    let mask = fullMask;
    let cur = last;
    for (let pos = k - 1; pos >= 0; pos--) {
      tour[pos] = cur;
      const prev = dpParent[mask * k + cur]!;
      mask ^= 1 << cur;
      cur = prev;
    }
    const tourEval = evaluateTour(tour, fromOrigin, toOrigin, matrix, crossWeights);
    if (
      bestTour === undefined ||
      bestEval === undefined ||
      isBetterTour(tour, tourEval, bestTour, bestEval)
    ) {
      bestTour = tour;
      bestEval = tourEval;
    }
    const reversed = [...tour].reverse();
    if (precMasks === undefined || satisfiesPrecedenceMasks(reversed, precMasks)) {
      const revEval = evaluateTour(reversed, fromOrigin, toOrigin, matrix, crossWeights);
      if (isBetterTour(reversed, revEval, bestTour, bestEval)) {
        bestTour = reversed;
        bestEval = revEval;
      }
    }
  }

  return bestTour ?? Array.from({ length: k }, (_, i) => i);
}

// Nearest-neighbor + 2-opt fallback for large groups (> 12 distinct star systems).
function solveHeuristicTour(
  k: number,
  fromOrigin: readonly IntegerLegCost[],
  toOrigin: readonly IntegerLegCost[],
  matrix: readonly (readonly IntegerLegCost[])[],
  crossWeights: readonly (readonly number[])[],
  predLists?: readonly (readonly number[])[],
): number[] {
  const remaining = new Set<number>(Array.from({ length: k }, (_, i) => i));
  const visited = new Array<boolean>(k).fill(false);
  const tour: number[] = [];
  let first = -1;
  for (let i = 0; i < k; i++) {
    if (predLists !== undefined && predLists[i]!.length > 0) {
      continue;
    }
    if (first < 0 || compareCost(fromOrigin[i]!, fromOrigin[first]!) < 0) {
      first = i;
    }
  }
  if (first < 0) {
    first = 0;
  }
  tour.push(first);
  remaining.delete(first);
  visited[first] = true;

  while (remaining.size > 0) {
    const prev = tour[tour.length - 1]!;
    let bestNext = -1;
    let bestCost: IntegerLegCost | undefined;
    for (const candidate of remaining) {
      if (predLists !== undefined && !predLists[candidate]!.every(pred => visited[pred])) {
        continue;
      }
      const c = matrix[prev]![candidate]!;
      if (bestCost === undefined || compareCost(c, bestCost) < 0) {
        bestCost = c;
        bestNext = candidate;
      }
    }
    if (bestNext < 0) {
      // Only reachable for cyclic precedences; fall back to the remaining minimum.
      bestNext = remaining.values().next().value!;
    }
    tour.push(bestNext);
    remaining.delete(bestNext);
    visited[bestNext] = true;
  }

  let currentEval = evaluateTour(tour, fromOrigin, toOrigin, matrix, crossWeights);
  const allows = (candidate: readonly number[]) =>
    predLists === undefined || isValidPrecedenceOrder(candidate, predLists);
  let improved = true;
  while (improved) {
    improved = false;
    for (let i = 0; i < k - 1; i++) {
      for (let j = i + 1; j < k; j++) {
        const candidate = [
          ...tour.slice(0, i),
          ...tour.slice(i, j + 1).reverse(),
          ...tour.slice(j + 1),
        ];
        if (!allows(candidate)) {
          continue;
        }
        const candidateEval = evaluateTour(candidate, fromOrigin, toOrigin, matrix, crossWeights);
        if (isBetterTour(candidate, candidateEval, tour, currentEval)) {
          tour.splice(0, k, ...candidate);
          currentEval = candidateEval;
          improved = true;
        }
      }
    }
    // Single-node relocate handles directed/asymmetric leg durations without reversing subpaths.
    for (let i = 0; i < k; i++) {
      const node = tour[i]!;
      const without = [...tour.slice(0, i), ...tour.slice(i + 1)];
      for (let j = 0; j < k; j++) {
        if (j === i) {
          continue;
        }
        const candidate = [...without.slice(0, j), node, ...without.slice(j)];
        if (!allows(candidate)) {
          continue;
        }
        const candidateEval = evaluateTour(candidate, fromOrigin, toOrigin, matrix, crossWeights);
        if (isBetterTour(candidate, candidateEval, tour, currentEval)) {
          tour.splice(0, k, ...candidate);
          currentEval = candidateEval;
          improved = true;
          break;
        }
      }
    }
  }

  const reversed = [...tour].reverse();
  if (allows(reversed)) {
    const revEval = evaluateTour(reversed, fromOrigin, toOrigin, matrix, crossWeights);
    if (isBetterTour(reversed, revEval, tour, currentEval)) {
      return reversed;
    }
  }
  return tour;
}

function orderIntraSystemCluster(
  members: readonly string[],
  anchorOriginId: string | undefined,
  bodyPositions: Readonly<Record<string, BodyPosition3D>> | undefined,
  edges: readonly Pick<ChainFlow, 'from' | 'to'>[],
  comparePlanets: (a: string, b: string) => number,
): string[] {
  if (members.length <= 1 || bodyPositions === undefined) {
    return topologicalOrder(members, edges, comparePlanets).order;
  }
  const posOf = (id: string) => bodyPositions[id.toUpperCase()] ?? bodyPositions[id];
  if (!members.every(id => posOf(id) !== undefined)) {
    return topologicalOrder(members, edges, comparePlanets).order;
  }
  const anchorPos = anchorOriginId !== undefined ? posOf(anchorOriginId) : undefined;
  const zeroCost: IntegerLegCost = { unreachable: 0, hops: 0, distanceMpc: 0 };
  const distCost = (
    a: BodyPosition3D | undefined,
    b: BodyPosition3D | undefined,
  ): IntegerLegCost => {
    if (a === undefined || b === undefined) {
      return zeroCost;
    }
    const km = Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
    if (!Number.isFinite(km)) {
      return { unreachable: 1, hops: 0, distanceMpc: 0 };
    }
    return { unreachable: 0, hops: 0, distanceMpc: Math.round(km) };
  };

  // Pre-sort members by distance from anchor (if present) then planet order.
  const orderedMembers = [...members].sort((a, b) => {
    if (anchorPos !== undefined) {
      const cmp = compareCost(distCost(anchorPos, posOf(a)), distCost(anchorPos, posOf(b)));
      if (cmp !== 0) {
        return cmp;
      }
    }
    return comparePlanets(a, b);
  });

  const k = orderedMembers.length;
  const idxMap = new Map(orderedMembers.map((id, i) => [id, i] as const));
  const fromOrigin = orderedMembers.map(id => distCost(anchorPos, posOf(id)));
  const toOrigin = orderedMembers.map(id => distCost(posOf(id), anchorPos));
  const matrix = orderedMembers.map(a => orderedMembers.map(b => distCost(posOf(a), posOf(b))));
  const intraWeights = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  for (const edge of edges) {
    if (edge.from === edge.to) {
      continue;
    }
    const fi = idxMap.get(edge.from);
    const ti = idxMap.get(edge.to);
    if (fi !== undefined && ti !== undefined) {
      intraWeights[fi]![ti] = intraWeights[fi]![ti]! + 1;
    }
  }

  const tour =
    k <= EXACT_SYSTEM_LIMIT
      ? solveExactTour(k, fromOrigin, toOrigin, matrix, intraWeights)
      : solveHeuristicTour(k, fromOrigin, toOrigin, matrix, intraWeights);
  return tour.map(idx => orderedMembers[idx]!);
}

// Orders waypoints to minimize closed-loop travel cost (origin -> stops -> origin).
// Bases in the same star system stay grouped and optimize intra-system orbital distance when known
// (falling back to intra-system chain order when positions are absent or tied).
// Equal-distance tours break ties by maximizing forward chain edges, then closer first stop.
export function orderWaypointsByDistance(input: DistanceOrderInput): string[] {
  const {
    ids,
    originNaturalId,
    originSystem,
    baseSystems,
    routeCosts,
    bodyPositions,
    edges,
    comparePlanets,
  } = input;
  if (ids.length <= 1) {
    return [...ids];
  }

  const bySystem = new Map<string, string[]>();
  const unknown: string[] = [];
  for (const id of ids) {
    const sys = baseSystems[id];
    if (sys === undefined || sys === '') {
      unknown.push(id);
      continue;
    }
    const list = bySystem.get(sys) ?? [];
    list.push(id);
    bySystem.set(sys, list);
  }

  const orderedUnknown = topologicalOrder(unknown, edges, comparePlanets).order;
  if (bySystem.size === 0) {
    return orderedUnknown;
  }

  // Order bases within each system by current orbital distance when positions are available,
  // breaking ties (and falling back when positions are absent) by intra-system chain order.
  const clusterBases = new Map<string, string[]>();
  for (const [sys, members] of bySystem) {
    const anchor = sys === originSystem ? originNaturalId : undefined;
    clusterBases.set(
      sys,
      orderIntraSystemCluster(members, anchor, bodyPositions, edges, comparePlanets),
    );
  }

  const zeroCost: IntegerLegCost = { unreachable: 0, hops: 0, distanceMpc: 0 };
  const legCost = (a: string | undefined, b: string | undefined): IntegerLegCost => {
    if (a === undefined || a === '' || b === undefined || b === '') {
      return zeroCost;
    }
    if (a === b) {
      return zeroCost;
    }
    return toIntegerCost(routeCosts[a]?.[b]);
  };

  // Pre-sort systems by distance from origin then planet order so lower indices prefer closer stops.
  const systems = [...clusterBases.keys()].sort((a, b) => {
    if (originSystem !== undefined && originSystem !== '') {
      const cmp = compareCost(legCost(originSystem, a), legCost(originSystem, b));
      if (cmp !== 0) {
        return cmp;
      }
    }
    return comparePlanets(clusterBases.get(a)![0]!, clusterBases.get(b)![0]!);
  });

  if (systems.length === 1) {
    return [...clusterBases.get(systems[0]!)!, ...orderedUnknown];
  }

  const idSet = new Set(ids);
  const k = systems.length;
  const sysIndex = new Map(systems.map((sys, i) => [sys, i] as const));
  const fromOrigin = systems.map(sys => legCost(originSystem, sys));
  const toOrigin = systems.map(sys => legCost(sys, originSystem));
  const matrix = systems.map(from => systems.map(to => legCost(from, to)));
  const crossWeights = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  for (const edge of edges) {
    if (!idSet.has(edge.from) || !idSet.has(edge.to) || edge.from === edge.to) {
      continue;
    }
    const fromSys = baseSystems[edge.from];
    const toSys = baseSystems[edge.to];
    if (fromSys === undefined || toSys === undefined || fromSys === toSys) {
      continue;
    }
    const fi = sysIndex.get(fromSys);
    const ti = sysIndex.get(toSys);
    if (fi !== undefined && ti !== undefined) {
      crossWeights[fi]![ti] = crossWeights[fi]![ti]! + 1;
    }
  }

  const tour =
    k <= EXACT_SYSTEM_LIMIT
      ? solveExactTour(k, fromOrigin, toOrigin, matrix, crossWeights)
      : solveHeuristicTour(k, fromOrigin, toOrigin, matrix, crossWeights);

  const result: string[] = [];
  for (const idx of tour) {
    result.push(...clusterBases.get(systems[idx]!)!);
  }
  result.push(...orderedUnknown);
  return result;
}

// Orders waypoints to minimize directed closed-loop flight time (origin -> stops -> origin).
// Evaluates individual bases directly (including intra-system STL legs and asymmetric durations).
// Bases in the same star system must keep their supply-chain direction (hard precedence);
// equal-time tours break ties by maximizing forward chain edges, then faster first stop.
export function orderWaypointsByFlightTime(input: FlightTimeOrderInput): string[] {
  const { ids, originNaturalId, legHours, edges, comparePlanets, baseSystems } = input;
  if (ids.length <= 1) {
    return [...ids];
  }

  const zeroCost: IntegerLegCost = { unreachable: 0, hops: 0, distanceMpc: 0 };
  const originKey =
    originNaturalId !== undefined && originNaturalId.trim() !== ''
      ? originNaturalId.trim().toUpperCase()
      : undefined;
  const legCost = (a: string | undefined, b: string | undefined): IntegerLegCost => {
    if (a === undefined || b === undefined) {
      return zeroCost;
    }
    const ka = a.toUpperCase();
    const kb = b.toUpperCase();
    if (ka === kb) {
      return zeroCost;
    }
    return toIntegerHoursCost(legHours[ka]?.[kb]);
  };

  // Pre-sort by flight time from origin then planet order so lower indices prefer faster first stops.
  const orderedIds = [...ids].sort((a, b) => {
    if (originKey !== undefined) {
      const cmp = compareCost(legCost(originKey, a), legCost(originKey, b));
      if (cmp !== 0) {
        return cmp;
      }
    }
    return comparePlanets(a, b);
  });
  // NOTE: intraSystemChainPrecedences keeps only forward edges of each system's topological
  // order, so the precedence graph is acyclic and at least one source node always exists.

  const k = orderedIds.length;
  const idIndex = new Map(orderedIds.map((id, i) => [id, i] as const));
  const fromOrigin = orderedIds.map(id => legCost(originKey, id));
  const toOrigin = orderedIds.map(id => legCost(id, originKey));
  const matrix = orderedIds.map(from => orderedIds.map(to => legCost(from, to)));
  const edgeWeights = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  for (const edge of edges) {
    if (edge.from === edge.to) {
      continue;
    }
    const fi = idIndex.get(edge.from);
    const ti = idIndex.get(edge.to);
    if (fi !== undefined && ti !== undefined) {
      edgeWeights[fi]![ti] = edgeWeights[fi]![ti]! + 1;
    }
  }
  const precedences = intraSystemChainPrecedences(ids, baseSystems, edges, comparePlanets);
  const predLists = buildPredecessorLists(orderedIds, precedences);
  const precMasks = toPredecessorMasks(predLists);

  const tour =
    k <= EXACT_SYSTEM_LIMIT
      ? solveExactTour(k, fromOrigin, toOrigin, matrix, edgeWeights, precMasks)
      : solveHeuristicTour(k, fromOrigin, toOrigin, matrix, edgeWeights, predLists);

  return tour.map(idx => orderedIds[idx]!);
}

export function flightTimeOrderCandidates(
  ids: readonly string[],
  preferredOrder: readonly string[],
  fallbackOrder: readonly string[],
  limit = 12,
  extraOrders: readonly (readonly string[])[] = [],
): string[][] {
  const allowed = new Set(ids);
  const normalize = (order: readonly string[]) => {
    const seen = new Set<string>();
    const result = order.filter(id => {
      if (!allowed.has(id) || seen.has(id)) {
        return false;
      }
      seen.add(id);
      return true;
    });
    result.push(...ids.filter(id => !seen.has(id)));
    return result;
  };
  const candidates: string[][] = [];
  const seen = new Set<string>();
  const add = (order: readonly string[]) => {
    if (candidates.length >= limit) {
      return;
    }
    const normalized = normalize(order);
    const key = normalized.join('\u0000');
    if (!seen.has(key)) {
      candidates.push(normalized);
      seen.add(key);
    }
  };

  const preferred = normalize(preferredOrder);
  const seeds = [fallbackOrder, ...extraOrders].map(normalize);
  add(preferred);
  add([...preferred].reverse());
  for (const seed of seeds) {
    add(seed);
    add([...seed].reverse());
  }
  for (let i = 0; i < preferred.length - 1 && candidates.length < limit; i++) {
    const swapped = [...preferred];
    [swapped[i], swapped[i + 1]] = [swapped[i + 1]!, swapped[i]!];
    add(swapped);
  }
  for (let i = 1; i < preferred.length && candidates.length < limit; i++) {
    add([...preferred.slice(i), ...preferred.slice(0, i)]);
  }
  return candidates;
}

interface TdTourEval {
  order: number[];
  unreachable: number;
  totalHours: number;
  satisfied: number;
  firstLegHours: number;
}

function isBetterTdTour(a: TdTourEval, b: TdTourEval): boolean {
  if (a.unreachable !== b.unreachable) {
    return a.unreachable < b.unreachable;
  }
  const secA = Math.round(a.totalHours * 3600);
  const secB = Math.round(b.totalHours * 3600);
  if (secA !== secB) {
    return secA < secB;
  }
  if (a.satisfied !== b.satisfied) {
    return a.satisfied > b.satisfied;
  }
  const firstA = Math.round(a.firstLegHours * 3600);
  const firstB = Math.round(b.firstLegHours * 3600);
  if (firstA !== firstB) {
    return firstA < firstB;
  }
  return compareLex(a.order, b.order) < 0;
}

// Time-dependent shortest-time closed-loop optimizer (accounts for moving planets along orbits).
// Advances departure timestamp `departAtMs` leg-by-leg as the ship progresses through the route:
// - k <= 5: exact prefix-tree DFS with branch-and-bound pruning (handles non-FIFO orbital motion).
// - k >= 6: static-TSP + time-dependent nearest-neighbor seeds refined by time-dependent local search.
export async function solveTimeDependentFlightOrder(
  input: TimeDependentOrderInput,
): Promise<TimeDependentOrderResult> {
  const { ids, originNaturalId, startAtMs, edges, comparePlanets, evaluateLeg, signal } = input;
  const staticLegHours: Record<string, Record<string, number>> = {};
  if (ids.length === 0) {
    return { ok: true, order: [], totalHours: 0, staticLegHours };
  }

  const sortedIds = [...ids].sort(comparePlanets);
  const k = sortedIds.length;
  const idIndex = new Map(sortedIds.map((id, i) => [id, i] as const));
  const edgeWeights = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  for (const edge of edges) {
    if (edge.from === edge.to) {
      continue;
    }
    const fi = idIndex.get(edge.from);
    const ti = idIndex.get(edge.to);
    if (fi !== undefined && ti !== undefined) {
      edgeWeights[fi]![ti] = edgeWeights[fi]![ti]! + 1;
    }
  }

  const countSatisfied = (order: readonly number[]) => {
    let sat = 0;
    for (let i = 0; i < order.length; i++) {
      const row = edgeWeights[order[i]!]!;
      for (let j = i + 1; j < order.length; j++) {
        sat += row[order[j]!]!;
      }
    }
    return sat;
  };

  const precedences = intraSystemChainPrecedences(ids, input.baseSystems, edges, comparePlanets);
  const predLists = buildPredecessorLists(sortedIds, precedences);
  const precMasks = k <= TD_EXACT_DFS_LIMIT ? toPredecessorMasks(predLists) : undefined;

  let aborted = false;
  const recordStatic = (from: string, to: string, hours: number) => {
    const fk = from.toUpperCase();
    const tk = to.toUpperCase();
    let row = staticLegHours[fk];
    if (row === undefined) {
      row = {};
      staticLegHours[fk] = row;
    }
    row[tk] = hours;
  };

  const evalHours = async (
    from: string,
    to: string,
    departAtMs: number,
  ): Promise<number | undefined> => {
    if (aborted || signal?.aborted) {
      aborted = true;
      return undefined;
    }
    if (from.toUpperCase() === to.toUpperCase()) {
      return 0;
    }
    const raw = evaluateLeg(from, to, departAtMs);
    const res = raw instanceof Promise ? await raw : raw;
    if (signal?.aborted || res.fatal === true) {
      aborted = true;
      return undefined;
    }
    const valid =
      res.hours !== undefined && Number.isFinite(res.hours) && res.hours >= 0
        ? res.hours
        : undefined;
    if (valid !== undefined && departAtMs === startAtMs) {
      recordStatic(from, to, valid);
    }
    return valid;
  };

  const evaluateTour = async (
    order: readonly number[],
    bound?: TdTourEval,
  ): Promise<TdTourEval | undefined> => {
    if (!isValidPrecedenceOrder(order, predLists)) {
      return undefined;
    }
    let elapsed = 0;
    let unreachable = 0;
    let firstLegHours = 0;
    let prev = originNaturalId;
    const boundSec = bound !== undefined ? Math.round(bound.totalHours * 3600) : Infinity;
    for (let i = 0; i < order.length; i++) {
      const next = sortedIds[order[i]!]!;
      const h = await evalHours(prev, next, startAtMs + elapsed * 3600000);
      if (aborted) {
        return undefined;
      }
      if (h === undefined) {
        unreachable++;
        if (i === 0) {
          firstLegHours = Number.MAX_SAFE_INTEGER / 3600;
        }
      } else {
        if (i === 0) {
          firstLegHours = h;
        }
        elapsed += h;
      }
      if (
        bound !== undefined &&
        (unreachable > bound.unreachable ||
          (unreachable === bound.unreachable && Math.round(elapsed * 3600) > boundSec))
      ) {
        return undefined;
      }
      prev = next;
    }
    const ret = await evalHours(prev, originNaturalId, startAtMs + elapsed * 3600000);
    if (aborted) {
      return undefined;
    }
    if (ret === undefined) {
      unreachable++;
    } else {
      elapsed += ret;
    }
    return {
      order: [...order],
      unreachable,
      totalHours: elapsed,
      satisfied: countSatisfied(order),
      firstLegHours,
    };
  };

  if (k === 1) {
    const single = await evaluateTour([0]);
    if (aborted || single === undefined) {
      return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
    }
    return {
      ok: single.unreachable === 0,
      order: sortedIds,
      totalHours: single.totalHours,
      staticLegHours,
    };
  }

  let best: TdTourEval | undefined;
  const consider = (candidate: TdTourEval) => {
    if (best === undefined || isBetterTdTour(candidate, best)) {
      best = candidate;
    }
  };

  if (k <= TD_EXACT_DFS_LIMIT) {
    // Tier 1: Exact prefix-tree DFS with live cumulative departAtMs.
    // Pre-evaluate origin -> i once and visit closer first stops first for tighter B&B pruning.
    const firstLegs: { idx: number; hours: number | undefined }[] = [];
    for (let i = 0; i < k; i++) {
      const h = await evalHours(originNaturalId, sortedIds[i]!, startAtMs);
      if (aborted) {
        return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
      }
      firstLegs.push({ idx: i, hours: h });
    }
    firstLegs.sort((a, b) => {
      const ha = a.hours ?? Number.MAX_SAFE_INTEGER;
      const hb = b.hours ?? Number.MAX_SAFE_INTEGER;
      return ha !== hb ? ha - hb : a.idx - b.idx;
    });

    // Seed an initial complete tour via one greedy TD-NN rollout for tight exact B&B pruning.
    const seedRem = new Set<number>(Array.from({ length: k }, (_, i) => i));
    const seedFirst = firstLegs.find(entry => predLists[entry.idx]!.length === 0) ?? firstLegs[0]!;
    seedRem.delete(seedFirst.idx);
    const seedVisited = new Array<boolean>(k).fill(false);
    seedVisited[seedFirst.idx] = true;
    const seedOrder: number[] = [seedFirst.idx];
    let seedCur = sortedIds[seedFirst.idx]!;
    let seedElapsed = seedFirst.hours ?? 0;
    let seedUnreach = seedFirst.hours === undefined ? 1 : 0;
    while (seedRem.size > 0) {
      let bestNext = -1;
      let bestH: number | undefined;
      for (const cand of seedRem) {
        if (!predLists[cand]!.every(pred => seedVisited[pred])) {
          continue;
        }
        const h = await evalHours(seedCur, sortedIds[cand]!, startAtMs + seedElapsed * 3600000);
        if (aborted) {
          return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
        }
        if (bestNext < 0 || (h !== undefined && (bestH === undefined || h < bestH))) {
          bestNext = cand;
          bestH = h;
        }
      }
      if (bestNext < 0) {
        bestNext = seedRem.values().next().value!;
      }
      seedOrder.push(bestNext);
      seedRem.delete(bestNext);
      seedVisited[bestNext] = true;
      seedCur = sortedIds[bestNext]!;
      if (bestH === undefined) {
        seedUnreach++;
      } else {
        seedElapsed += bestH;
      }
    }
    const seedRet = await evalHours(seedCur, originNaturalId, startAtMs + seedElapsed * 3600000);
    if (aborted) {
      return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
    }
    consider({
      order: seedOrder,
      unreachable: seedUnreach + (seedRet === undefined ? 1 : 0),
      totalHours: seedElapsed + (seedRet ?? 0),
      satisfied: countSatisfied(seedOrder),
      firstLegHours: seedFirst.hours ?? Number.MAX_SAFE_INTEGER / 3600,
    });

    const fullMask = (1 << k) - 1;
    const path: number[] = [];
    const dfs = async (
      mask: number,
      prev: string,
      elapsed: number,
      unreachable: number,
      firstLegHours: number,
    ): Promise<void> => {
      if (aborted) {
        return;
      }
      if (mask === fullMask) {
        const ret = await evalHours(prev, originNaturalId, startAtMs + elapsed * 3600000);
        if (aborted) {
          return;
        }
        const totalUnreach = unreachable + (ret === undefined ? 1 : 0);
        const totalHours = elapsed + (ret ?? 0);
        consider({
          order: [...path],
          unreachable: totalUnreach,
          totalHours,
          satisfied: countSatisfied(path),
          firstLegHours,
        });
        return;
      }
      for (const entry of firstLegs) {
        const i = entry.idx;
        if ((mask & (1 << i)) !== 0) {
          continue;
        }
        if (precMasks !== undefined && (precMasks[i]! & ~mask) !== 0) {
          continue;
        }
        const next = sortedIds[i]!;
        const h = await evalHours(prev, next, startAtMs + elapsed * 3600000);
        if (aborted) {
          return;
        }
        const nextUnreach = unreachable + (h === undefined ? 1 : 0);
        const nextElapsed = elapsed + (h ?? 0);
        // Future leg durations are non-negative even under non-FIFO orbital motion, so pruning
        // branches that already exceed the incumbent total time is exact.
        if (
          best !== undefined &&
          (nextUnreach > best.unreachable ||
            (nextUnreach === best.unreachable &&
              Math.round(nextElapsed * 3600) > Math.round(best.totalHours * 3600)))
        ) {
          continue;
        }
        path.push(i);
        await dfs(mask | (1 << i), next, nextElapsed, nextUnreach, firstLegHours);
        path.pop();
        if (aborted) {
          return;
        }
      }
    };

    for (const entry of firstLegs) {
      if (precMasks !== undefined && precMasks[entry.idx] !== 0) {
        continue;
      }
      const h = entry.hours;
      const unreach = h === undefined ? 1 : 0;
      const elapsed = h ?? 0;
      const firstH = h === undefined ? Number.MAX_SAFE_INTEGER / 3600 : h;
      if (
        best !== undefined &&
        (unreach > best.unreachable ||
          (unreach === best.unreachable &&
            Math.round(elapsed * 3600) > Math.round(best.totalHours * 3600)))
      ) {
        continue;
      }
      path.push(entry.idx);
      await dfs(1 << entry.idx, sortedIds[entry.idx]!, elapsed, unreach, firstH);
      path.pop();
      if (aborted) {
        return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
      }
    }
  } else {
    // Tier 2 (k >= 6): Static TSP + time-dependent nearest-neighbor seeds, then TD local search.
    const nodes = [originNaturalId, ...sortedIds];
    for (const from of nodes) {
      for (const to of nodes) {
        if (from.toUpperCase() === to.toUpperCase()) {
          continue;
        }
        await evalHours(from, to, startAtMs);
        if (aborted) {
          return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
        }
      }
    }

    const staticOrderIds = orderWaypointsByFlightTime({
      ids: sortedIds,
      originNaturalId,
      legHours: staticLegHours,
      edges,
      comparePlanets,
      baseSystems: input.baseSystems,
    });
    const staticOrder = staticOrderIds.map(id => idIndex.get(id)!);

    // Time-dependent nearest-neighbor rollout advancing departAtMs at every leg.
    const remaining = new Set<number>(Array.from({ length: k }, (_, i) => i));
    const tdVisited = new Array<boolean>(k).fill(false);
    const tdNn: number[] = [];
    let curNode = originNaturalId;
    let elapsed = 0;
    while (remaining.size > 0) {
      let bestNext = -1;
      let bestH: number | undefined;
      for (const candidate of remaining) {
        if (!predLists[candidate]!.every(pred => tdVisited[pred])) {
          continue;
        }
        const h = await evalHours(curNode, sortedIds[candidate]!, startAtMs + elapsed * 3600000);
        if (aborted) {
          return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
        }
        if (bestNext < 0 || (h !== undefined && (bestH === undefined || h < bestH))) {
          bestNext = candidate;
          bestH = h;
        }
      }
      if (bestNext < 0) {
        bestNext = remaining.values().next().value!;
      }
      tdNn.push(bestNext);
      remaining.delete(bestNext);
      tdVisited[bestNext] = true;
      curNode = sortedIds[bestNext]!;
      elapsed += bestH ?? 0;
    }

    const seeds = [staticOrder, [...staticOrder].reverse(), tdNn, [...tdNn].reverse()];
    for (const seed of seeds) {
      const evaluated = await evaluateTour(seed);
      if (aborted) {
        return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
      }
      if (evaluated !== undefined) {
        consider(evaluated);
      }
    }

    // Bounded time-dependent local search (relocate + 2-opt) with live departAtMs.
    for (let pass = 0; pass < TD_LOCAL_SEARCH_MAX_PASSES && best !== undefined; pass++) {
      let improved = false;
      const base = [...best.order];
      for (let i = 0; i < k; i++) {
        const node = base[i]!;
        const without = [...base.slice(0, i), ...base.slice(i + 1)];
        for (let j = 0; j < k; j++) {
          if (j === i) {
            continue;
          }
          const candidate = [...without.slice(0, j), node, ...without.slice(j)];
          const ev = await evaluateTour(candidate, best);
          if (aborted) {
            return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
          }
          if (ev !== undefined && isBetterTdTour(ev, best)) {
            best = ev;
            improved = true;
          }
        }
      }
      if (!improved) {
        const cur = [...best.order];
        for (let i = 0; i < k - 1; i++) {
          for (let j = i + 1; j < k; j++) {
            const candidate = [
              ...cur.slice(0, i),
              ...cur.slice(i, j + 1).reverse(),
              ...cur.slice(j + 1),
            ];
            const ev = await evaluateTour(candidate, best);
            if (aborted) {
              return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
            }
            if (ev !== undefined && isBetterTdTour(ev, best)) {
              best = ev;
              improved = true;
            }
          }
        }
      }
      if (!improved) {
        break;
      }
    }
  }

  if (aborted || best === undefined) {
    return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
  }
  return {
    ok: best.unreachable === 0,
    order: best.order.map(idx => sortedIds[idx]!),
    totalHours: best.totalHours,
    staticLegHours,
  };
}

// Synchronous variant of solveTimeDependentFlightOrder for preloaded batch evaluators.
// Eliminates per-leg Promise/microtask overhead in DFS, Held-Karp DP, and local search.
export function solveTimeDependentFlightOrderSync(
  input: SyncTimeDependentOrderInput,
): TimeDependentOrderResult {
  const { ids, originNaturalId, startAtMs, edges, comparePlanets, evaluateLeg, signal } = input;
  const staticLegHours: Record<string, Record<string, number>> = {};
  if (ids.length === 0) {
    return { ok: true, order: [], totalHours: 0, staticLegHours };
  }

  const sortedIds = [...ids].sort(comparePlanets);
  const k = sortedIds.length;
  const idIndex = new Map(sortedIds.map((id, i) => [id, i] as const));
  const edgeWeights = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  for (const edge of edges) {
    if (edge.from === edge.to) {
      continue;
    }
    const fi = idIndex.get(edge.from);
    const ti = idIndex.get(edge.to);
    if (fi !== undefined && ti !== undefined) {
      edgeWeights[fi]![ti] = edgeWeights[fi]![ti]! + 1;
    }
  }

  const countSatisfied = (order: readonly number[]) => {
    let sat = 0;
    for (let i = 0; i < order.length; i++) {
      const row = edgeWeights[order[i]!]!;
      for (let j = i + 1; j < order.length; j++) {
        sat += row[order[j]!]!;
      }
    }
    return sat;
  };

  const precedences = intraSystemChainPrecedences(ids, input.baseSystems, edges, comparePlanets);
  const predLists = buildPredecessorLists(sortedIds, precedences);
  const precMasks = k <= TD_EXACT_DFS_LIMIT ? toPredecessorMasks(predLists) : undefined;

  let aborted = false;
  const recordStatic = (from: string, to: string, hours: number) => {
    const fk = from.toUpperCase();
    const tk = to.toUpperCase();
    let row = staticLegHours[fk];
    if (row === undefined) {
      row = {};
      staticLegHours[fk] = row;
    }
    row[tk] = hours;
  };

  const evalHours = (from: string, to: string, departAtMs: number): number | undefined => {
    if (aborted || signal?.aborted) {
      aborted = true;
      return undefined;
    }
    if (from.toUpperCase() === to.toUpperCase()) {
      return 0;
    }
    const res = evaluateLeg(from, to, departAtMs);
    if (signal?.aborted || res.fatal === true) {
      aborted = true;
      return undefined;
    }
    const valid =
      res.hours !== undefined && Number.isFinite(res.hours) && res.hours >= 0
        ? res.hours
        : undefined;
    if (valid !== undefined && departAtMs === startAtMs) {
      recordStatic(from, to, valid);
    }
    return valid;
  };

  const evaluateTour = (order: readonly number[], bound?: TdTourEval): TdTourEval | undefined => {
    if (!isValidPrecedenceOrder(order, predLists)) {
      return undefined;
    }
    let elapsed = 0;
    let unreachable = 0;
    let firstLegHours = 0;
    let prev = originNaturalId;
    const boundSec = bound !== undefined ? Math.round(bound.totalHours * 3600) : Infinity;
    for (let i = 0; i < order.length; i++) {
      const next = sortedIds[order[i]!]!;
      const h = evalHours(prev, next, startAtMs + elapsed * 3600000);
      if (aborted) {
        return undefined;
      }
      if (h === undefined) {
        unreachable++;
        if (i === 0) {
          firstLegHours = Number.MAX_SAFE_INTEGER / 3600;
        }
      } else {
        if (i === 0) {
          firstLegHours = h;
        }
        elapsed += h;
      }
      if (
        bound !== undefined &&
        (unreachable > bound.unreachable ||
          (unreachable === bound.unreachable && Math.round(elapsed * 3600) > boundSec))
      ) {
        return undefined;
      }
      prev = next;
    }
    const ret = evalHours(prev, originNaturalId, startAtMs + elapsed * 3600000);
    if (aborted) {
      return undefined;
    }
    if (ret === undefined) {
      unreachable++;
    } else {
      elapsed += ret;
    }
    return {
      order: [...order],
      unreachable,
      totalHours: elapsed,
      satisfied: countSatisfied(order),
      firstLegHours,
    };
  };

  if (k === 1) {
    const single = evaluateTour([0]);
    if (aborted || single === undefined) {
      return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
    }
    return {
      ok: single.unreachable === 0,
      order: sortedIds,
      totalHours: single.totalHours,
      staticLegHours,
    };
  }

  let best: TdTourEval | undefined;
  const consider = (candidate: TdTourEval) => {
    if (best === undefined || isBetterTdTour(candidate, best)) {
      best = candidate;
    }
  };

  const seedGreedy = (firstIdx: number, firstHours: number | undefined) => {
    const rem = new Set<number>(Array.from({ length: k }, (_, i) => i));
    rem.delete(firstIdx);
    const visited = new Array<boolean>(k).fill(false);
    visited[firstIdx] = true;
    const seedOrder: number[] = [firstIdx];
    let cur = sortedIds[firstIdx]!;
    let elapsed = firstHours ?? 0;
    let unreach = firstHours === undefined ? 1 : 0;
    while (rem.size > 0) {
      let bestNext = -1;
      let bestH: number | undefined;
      for (const cand of rem) {
        if (!predLists[cand]!.every(pred => visited[pred])) {
          continue;
        }
        const h = evalHours(cur, sortedIds[cand]!, startAtMs + elapsed * 3600000);
        if (aborted) {
          return;
        }
        if (bestNext < 0 || (h !== undefined && (bestH === undefined || h < bestH))) {
          bestNext = cand;
          bestH = h;
        }
      }
      if (bestNext < 0) {
        bestNext = rem.values().next().value!;
      }
      seedOrder.push(bestNext);
      rem.delete(bestNext);
      visited[bestNext] = true;
      cur = sortedIds[bestNext]!;
      if (bestH === undefined) {
        unreach++;
      } else {
        elapsed += bestH;
      }
    }
    const ret = evalHours(cur, originNaturalId, startAtMs + elapsed * 3600000);
    if (aborted) {
      return;
    }
    consider({
      order: seedOrder,
      unreachable: unreach + (ret === undefined ? 1 : 0),
      totalHours: elapsed + (ret ?? 0),
      satisfied: countSatisfied(seedOrder),
      firstLegHours: firstHours ?? Number.MAX_SAFE_INTEGER / 3600,
    });
  };

  if (k <= TD_EXACT_DFS_LIMIT) {
    const firstLegs: { idx: number; hours: number | undefined }[] = [];
    for (let i = 0; i < k; i++) {
      const h = evalHours(originNaturalId, sortedIds[i]!, startAtMs);
      if (aborted) {
        return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
      }
      firstLegs.push({ idx: i, hours: h });
    }
    firstLegs.sort((a, b) => {
      const ha = a.hours ?? Number.MAX_SAFE_INTEGER;
      const hb = b.hours ?? Number.MAX_SAFE_INTEGER;
      return ha !== hb ? ha - hb : a.idx - b.idx;
    });
    const seedFirst = firstLegs.find(entry => predLists[entry.idx]!.length === 0) ?? firstLegs[0]!;
    seedGreedy(seedFirst.idx, seedFirst.hours);
    if (aborted) {
      return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
    }

    const fullMask = (1 << k) - 1;
    const path: number[] = [];
    const dfs = (
      mask: number,
      prev: string,
      elapsed: number,
      unreachable: number,
      firstLegHours: number,
    ): void => {
      if (aborted) {
        return;
      }
      if (mask === fullMask) {
        const ret = evalHours(prev, originNaturalId, startAtMs + elapsed * 3600000);
        if (aborted) {
          return;
        }
        consider({
          order: [...path],
          unreachable: unreachable + (ret === undefined ? 1 : 0),
          totalHours: elapsed + (ret ?? 0),
          satisfied: countSatisfied(path),
          firstLegHours,
        });
        return;
      }
      for (let eIdx = 0; eIdx < firstLegs.length; eIdx++) {
        const i = firstLegs[eIdx]!.idx;
        if ((mask & (1 << i)) !== 0) {
          continue;
        }
        if (precMasks !== undefined && (precMasks[i]! & ~mask) !== 0) {
          continue;
        }
        const next = sortedIds[i]!;
        const h = evalHours(prev, next, startAtMs + elapsed * 3600000);
        if (aborted) {
          return;
        }
        const nextUnreach = unreachable + (h === undefined ? 1 : 0);
        const nextElapsed = elapsed + (h ?? 0);
        if (
          best !== undefined &&
          (nextUnreach > best.unreachable ||
            (nextUnreach === best.unreachable &&
              Math.round(nextElapsed * 3600) > Math.round(best.totalHours * 3600)))
        ) {
          continue;
        }
        path.push(i);
        dfs(mask | (1 << i), next, nextElapsed, nextUnreach, firstLegHours);
        path.pop();
        if (aborted) {
          return;
        }
      }
    };

    for (const entry of firstLegs) {
      if (precMasks !== undefined && precMasks[entry.idx] !== 0) {
        continue;
      }
      const h = entry.hours;
      const unreach = h === undefined ? 1 : 0;
      const elapsed = h ?? 0;
      const firstH = h === undefined ? Number.MAX_SAFE_INTEGER / 3600 : h;
      if (
        best !== undefined &&
        (unreach > best.unreachable ||
          (unreach === best.unreachable &&
            Math.round(elapsed * 3600) > Math.round(best.totalHours * 3600)))
      ) {
        continue;
      }
      path.push(entry.idx);
      dfs(1 << entry.idx, sortedIds[entry.idx]!, elapsed, unreach, firstH);
      path.pop();
      if (aborted) {
        return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
      }
    }
  } else {
    const nodes = [originNaturalId, ...sortedIds];
    for (const from of nodes) {
      for (const to of nodes) {
        if (from.toUpperCase() === to.toUpperCase()) {
          continue;
        }
        evalHours(from, to, startAtMs);
        if (aborted) {
          return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
        }
      }
    }

    const staticOrderIds = orderWaypointsByFlightTime({
      ids: sortedIds,
      originNaturalId,
      legHours: staticLegHours,
      edges,
      comparePlanets,
      baseSystems: input.baseSystems,
    });
    const staticOrder = staticOrderIds.map(id => idIndex.get(id)!);

    const remaining = new Set<number>(Array.from({ length: k }, (_, i) => i));
    const tdVisited = new Array<boolean>(k).fill(false);
    const tdNn: number[] = [];
    let curNode = originNaturalId;
    let elapsed = 0;
    while (remaining.size > 0) {
      let bestNext = -1;
      let bestH: number | undefined;
      for (const candidate of remaining) {
        if (!predLists[candidate]!.every(pred => tdVisited[pred])) {
          continue;
        }
        const h = evalHours(curNode, sortedIds[candidate]!, startAtMs + elapsed * 3600000);
        if (aborted) {
          return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
        }
        if (bestNext < 0 || (h !== undefined && (bestH === undefined || h < bestH))) {
          bestNext = candidate;
          bestH = h;
        }
      }
      if (bestNext < 0) {
        bestNext = remaining.values().next().value!;
      }
      tdNn.push(bestNext);
      remaining.delete(bestNext);
      tdVisited[bestNext] = true;
      curNode = sortedIds[bestNext]!;
      elapsed += bestH ?? 0;
    }

    const seeds = [staticOrder, [...staticOrder].reverse(), tdNn, [...tdNn].reverse()];
    for (const seed of seeds) {
      const evaluated = evaluateTour(seed);
      if (aborted) {
        return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
      }
      if (evaluated !== undefined) {
        consider(evaluated);
      }
    }

    for (let pass = 0; pass < TD_LOCAL_SEARCH_MAX_PASSES && best !== undefined; pass++) {
      let improved = false;
      const base = [...best.order];
      for (let i = 0; i < k; i++) {
        const node = base[i]!;
        const without = [...base.slice(0, i), ...base.slice(i + 1)];
        for (let j = 0; j < k; j++) {
          if (j === i) {
            continue;
          }
          const candidate = [...without.slice(0, j), node, ...without.slice(j)];
          const ev = evaluateTour(candidate, best);
          if (aborted) {
            return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
          }
          if (ev !== undefined && isBetterTdTour(ev, best)) {
            best = ev;
            improved = true;
          }
        }
      }
      if (!improved) {
        const cur = [...best.order];
        for (let i = 0; i < k - 1; i++) {
          for (let j = i + 1; j < k; j++) {
            const candidate = [
              ...cur.slice(0, i),
              ...cur.slice(i, j + 1).reverse(),
              ...cur.slice(j + 1),
            ];
            const ev = evaluateTour(candidate, best);
            if (aborted) {
              return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
            }
            if (ev !== undefined && isBetterTdTour(ev, best)) {
              best = ev;
              improved = true;
            }
          }
        }
      }
      if (!improved) {
        break;
      }
    }
  }

  if (aborted || best === undefined) {
    return { ok: false, order: sortedIds, totalHours: 0, staticLegHours };
  }
  return {
    ok: best.unreachable === 0,
    order: best.order.map(idx => sortedIds[idx]!),
    totalHours: best.totalHours,
    staticLegHours,
  };
}
