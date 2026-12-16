import type { ChainFlow, RouteLegCost } from './chain-types';

export interface DistanceOrderInput {
  ids: readonly string[];
  originSystem?: string;
  baseSystems: Readonly<Record<string, string>>;
  routeCosts: Readonly<Record<string, Readonly<Record<string, RouteLegCost>>>>;
  edges: readonly Pick<ChainFlow, 'from' | 'to'>[];
  comparePlanets: (a: string, b: string) => number;
}

interface IntegerLegCost {
  unreachable: number;
  hops: number;
  distanceMpc: number;
}

const EXACT_SYSTEM_LIMIT = 12;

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
function solveExactTour(
  k: number,
  fromOrigin: readonly IntegerLegCost[],
  toOrigin: readonly IntegerLegCost[],
  matrix: readonly (readonly IntegerLegCost[])[],
  crossWeights: readonly (readonly number[])[],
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
    const revEval = evaluateTour(reversed, fromOrigin, toOrigin, matrix, crossWeights);
    if (isBetterTour(reversed, revEval, bestTour, bestEval)) {
      bestTour = reversed;
      bestEval = revEval;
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
): number[] {
  const remaining = new Set<number>(Array.from({ length: k }, (_, i) => i));
  const tour: number[] = [];
  let first = 0;
  for (let i = 1; i < k; i++) {
    if (compareCost(fromOrigin[i]!, fromOrigin[first]!) < 0) {
      first = i;
    }
  }
  tour.push(first);
  remaining.delete(first);

  while (remaining.size > 0) {
    const prev = tour[tour.length - 1]!;
    let bestNext = -1;
    let bestCost: IntegerLegCost | undefined;
    for (const candidate of remaining) {
      const c = matrix[prev]![candidate]!;
      if (bestCost === undefined || compareCost(c, bestCost) < 0) {
        bestCost = c;
        bestNext = candidate;
      }
    }
    tour.push(bestNext);
    remaining.delete(bestNext);
  }

  let currentEval = evaluateTour(tour, fromOrigin, toOrigin, matrix, crossWeights);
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
        const candidateEval = evaluateTour(candidate, fromOrigin, toOrigin, matrix, crossWeights);
        if (isBetterTour(candidate, candidateEval, tour, currentEval)) {
          tour.splice(0, k, ...candidate);
          currentEval = candidateEval;
          improved = true;
        }
      }
    }
  }

  const reversed = [...tour].reverse();
  const revEval = evaluateTour(reversed, fromOrigin, toOrigin, matrix, crossWeights);
  if (isBetterTour(reversed, revEval, tour, currentEval)) {
    return reversed;
  }
  return tour;
}

// Orders waypoints to minimize closed-loop travel cost (origin -> stops -> origin).
// Bases in the same star system stay grouped and follow intra-system chain order.
// Equal-distance tours break ties by maximizing forward chain edges, then closer first stop.
export function orderWaypointsByDistance(input: DistanceOrderInput): string[] {
  const { ids, originSystem, baseSystems, routeCosts, edges, comparePlanets } = input;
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

  // Sort bases within each system by intra-system chain order.
  const clusterBases = new Map<string, string[]>();
  for (const [sys, members] of bySystem) {
    clusterBases.set(sys, topologicalOrder(members, edges, comparePlanets).order);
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
