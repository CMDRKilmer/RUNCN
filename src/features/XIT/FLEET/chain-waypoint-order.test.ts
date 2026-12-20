import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  orderWaypointsByDistance,
  orderWaypointsByFlightTime,
  flightTimeOrderCandidates,
  intraSystemChainPrecedences,
  respectsChainPrecedences,
  solveTimeDependentFlightOrder,
  solveTimeDependentFlightOrderSync,
  topologicalOrder,
} from '@src/features/XIT/FLEET/chain-waypoint-order';
import type { RouteLegCost } from '@src/features/XIT/FLEET/chain-types';

const cmp = (a: string, b: string) => a.localeCompare(b);

function buildCostTable(
  entries: [string, string, RouteLegCost][],
): Record<string, Record<string, RouteLegCost>> {
  const table: Record<string, Record<string, RouteLegCost>> = {};
  for (const [a, b, cost] of entries) {
    table[a] ??= {};
    table[b] ??= {};
    table[a][b] = cost;
    table[b][a] = cost;
  }
  return table;
}

describe('XIT/FLEET/chain-waypoint-order', () => {
  it('minimizes closed-loop hops instead of naive origin-distance zigzag', () => {
    // Origin O sits between west branch W (2 hops) and east branch E1 (2 hops) -> E2 (3 hops).
    // Naive origin-distance sorts E1(2), W(2), E2(3) -> 2 + 4 + 5 + 3 = 14 hops.
    // Optimal loop visits E1 -> E2 -> W -> O (or reverse) = 2 + 1 + 5 + 2 = 10 hops.
    const routeCosts = buildCostTable([
      ['O', 'W', { hops: 2, distance: 10 }],
      ['O', 'E1', { hops: 2, distance: 10 }],
      ['O', 'E2', { hops: 3, distance: 15 }],
      ['E1', 'E2', { hops: 1, distance: 5 }],
      ['W', 'E1', { hops: 4, distance: 20 }],
      ['W', 'E2', { hops: 5, distance: 25 }],
    ]);
    const order = orderWaypointsByDistance({
      ids: ['W1', 'E1a', 'E2a'],
      originSystem: 'O',
      baseSystems: { W1: 'W', E1a: 'E1', E2a: 'E2' },
      routeCosts,
      edges: [],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['E1a', 'E2a', 'W1']);
  });

  it('breaks symmetric loop ties by satisfying more chain edges', () => {
    // Symmetric ring O - A - B - O: forward and reverse both cost 3 hops / 15 pc.
    const routeCosts = buildCostTable([
      ['O', 'A', { hops: 1, distance: 5 }],
      ['A', 'B', { hops: 1, distance: 5 }],
      ['B', 'O', { hops: 1, distance: 5 }],
    ]);
    // B produces for A -> must pick B -> A.
    const order = orderWaypointsByDistance({
      ids: ['Aa', 'Ba'],
      originSystem: 'O',
      baseSystems: { Aa: 'A', Ba: 'B' },
      routeCosts,
      edges: [{ from: 'Ba', to: 'Aa' }],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['Ba', 'Aa']);
  });

  it('clusters same-system bases consecutively and preserves intra-system chain order', () => {
    const routeCosts = buildCostTable([
      ['O', 'S1', { hops: 1, distance: 4 }],
      ['S1', 'S2', { hops: 1, distance: 4 }],
      ['S2', 'O', { hops: 2, distance: 8 }],
    ]);
    // S1 has two bases where S1b feeds S1a; S2 has one base.
    const order = orderWaypointsByDistance({
      ids: ['S1a', 'S2a', 'S1b'],
      originSystem: 'O',
      baseSystems: { S1a: 'S1', S1b: 'S1', S2a: 'S2' },
      routeCosts,
      edges: [{ from: 'S1b', to: 'S1a' }],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['S1b', 'S1a', 'S2a']);
  });

  it('places origin-system base at start or end according to chain direction', () => {
    const routeCosts = buildCostTable([['O', 'FAR', { hops: 3, distance: 12 }]]);
    const upstreamLocal = orderWaypointsByDistance({
      ids: ['LOCAL', 'REMOTE'],
      originSystem: 'O',
      baseSystems: { LOCAL: 'O', REMOTE: 'FAR' },
      routeCosts,
      edges: [{ from: 'LOCAL', to: 'REMOTE' }],
      comparePlanets: cmp,
    });
    expect(upstreamLocal).toEqual(['LOCAL', 'REMOTE']);

    const downstreamLocal = orderWaypointsByDistance({
      ids: ['LOCAL', 'REMOTE'],
      originSystem: 'O',
      baseSystems: { LOCAL: 'O', REMOTE: 'FAR' },
      routeCosts,
      edges: [{ from: 'REMOTE', to: 'LOCAL' }],
      comparePlanets: cmp,
    });
    expect(downstreamLocal).toEqual(['REMOTE', 'LOCAL']);
  });

  it('uses parsec distance when hop counts tie', () => {
    const routeCosts = buildCostTable([
      ['O', 'A', { hops: 1, distance: 2 }],
      ['O', 'B', { hops: 1, distance: 8 }],
      ['O', 'C', { hops: 1, distance: 9 }],
      ['A', 'B', { hops: 1, distance: 2 }],
      ['A', 'C', { hops: 1, distance: 10 }],
      ['B', 'C', { hops: 1, distance: 2 }],
    ]);
    // O -> A(2) -> B(2) -> C(2) -> O(9) = 15 pc (4 hops) vs O -> A -> C -> B -> O = 22 pc (4 hops).
    const order = orderWaypointsByDistance({
      ids: ['Aa', 'Ba', 'Ca'],
      originSystem: 'O',
      baseSystems: { Aa: 'A', Ba: 'B', Ca: 'C' },
      routeCosts,
      edges: [],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['Aa', 'Ba', 'Ca']);
  });

  it('keeps reachable systems optimized and appends unknown-system bases deterministically', () => {
    const routeCosts = buildCostTable([
      ['O', 'S1', { hops: 1, distance: 3 }],
      ['S1', 'S2', { hops: 1, distance: 3 }],
      ['S2', 'O', { hops: 2, distance: 6 }],
    ]);
    const order = orderWaypointsByDistance({
      ids: ['UNK', 'B2', 'B1'],
      originSystem: 'O',
      baseSystems: { B1: 'S1', B2: 'S2' },
      routeCosts,
      edges: [],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['B1', 'B2', 'UNK']);
  });

  it('always returns a permutation of input ids matching optimal cost for small instances', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 2, max: 5 }).chain(n =>
          fc.record({
            n: fc.constant(n),
            coords: fc.array(
              fc.record({
                x: fc.integer({ min: -50, max: 50 }),
                y: fc.integer({ min: -50, max: 50 }),
              }),
              { minLength: n + 1, maxLength: n + 1 },
            ),
          }),
        ),
        ({ n, coords }) => {
          const names = Array.from({ length: n + 1 }, (_, i) => (i === 0 ? 'O' : `S${i}`));
          const entries: [string, string, RouteLegCost][] = [];
          for (let i = 0; i <= n; i++) {
            for (let j = i + 1; j <= n; j++) {
              const d = Math.hypot(coords[i].x - coords[j].x, coords[i].y - coords[j].y);
              entries.push([names[i], names[j], { hops: Math.ceil(d / 10), distance: d }]);
            }
          }
          const routeCosts = buildCostTable(entries);
          const ids = names.slice(1);
          const baseSystems = Object.fromEntries(ids.map(x => [x, x]));
          const result = orderWaypointsByDistance({
            ids,
            originSystem: 'O',
            baseSystems,
            routeCosts,
            edges: [],
            comparePlanets: cmp,
          });
          expect([...result].sort()).toEqual([...ids].sort());

          const tourHops = (seq: string[]) => {
            let hops = routeCosts.O[seq[0]].hops;
            for (let i = 1; i < seq.length; i++) {
              hops += routeCosts[seq[i - 1]][seq[i]].hops;
            }
            return hops + routeCosts[seq[seq.length - 1]].O.hops;
          };
          const permute = (arr: string[]): string[][] => {
            if (arr.length <= 1) {
              return [arr];
            }
            const out: string[][] = [];
            for (let i = 0; i < arr.length; i++) {
              const rest = [...arr.slice(0, i), ...arr.slice(i + 1)];
              for (const tail of permute(rest)) {
                out.push([arr[i], ...tail]);
              }
            }
            return out;
          };
          const minHops = Math.min(...permute(ids).map(tourHops));
          expect(tourHops(result)).toBe(minHops);
        },
      ),
      { numRuns: 40 },
    );
  });

  it('handles heuristic solver for > 12 systems', () => {
    const count = 14;
    const ids = Array.from({ length: count }, (_, i) => `B${String(i + 1).padStart(2, '0')}`);
    const baseSystems = Object.fromEntries(ids.map((id, i) => [id, `S${i + 1}`]));
    const entries: [string, string, RouteLegCost][] = [];
    // Line layout: O at 0, S1..S14 at 1..14.
    const pos = (name: string) => (name === 'O' ? 0 : Number(name.slice(1)));
    const all = ['O', ...Object.values(baseSystems)];
    for (let i = 0; i < all.length; i++) {
      for (let j = i + 1; j < all.length; j++) {
        const d = Math.abs(pos(all[i]) - pos(all[j]));
        entries.push([all[i], all[j], { hops: d, distance: d * 2 }]);
      }
    }
    const shuffled = [...ids].reverse();
    const result = orderWaypointsByDistance({
      ids: shuffled,
      originSystem: 'O',
      baseSystems,
      routeCosts: buildCostTable(entries),
      edges: [],
      comparePlanets: cmp,
    });
    expect(result).toHaveLength(count);
    expect([...result].sort()).toEqual([...ids].sort());
    // Optimal round-trip on line 0..14 is 28 hops.
    const table = buildCostTable(entries);
    let totalHops = table.O[baseSystems[result[0]]].hops;
    for (let i = 1; i < result.length; i++) {
      totalHops += table[baseSystems[result[i - 1]]][baseSystems[result[i]]].hops;
    }
    totalHops += table[baseSystems[result[result.length - 1]]].O.hops;
    expect(totalHops).toBe(28);
  });

  it('topologicalOrder detects cycles and preserves deterministic order', () => {
    const res = topologicalOrder(
      ['C', 'A', 'B'],
      [
        { from: 'B', to: 'C' },
        { from: 'C', to: 'B' },
      ],
      cmp,
    );
    expect(res.hasCycle).toBe(true);
    expect(res.order).toEqual(['A', 'B', 'C']);
  });

  it('preserves the closer first stop on equal-cost, equal-chain-score DP transitions', () => {
    // Graph edges (1 hop, 1 pc): O-S4, S1-S2, S1-S3, S2-S3, S2-S4.
    // Shortest pairwise costs: O-S4=1, O-S2=2, O-S1=3, O-S3=3, S4-S1=2, S4-S3=2, others=1.
    // Both S1->S3->S2->S4 and S2->S1->S3->S4 cost 7 hops / 7 pc and satisfy 3 chain edges,
    // but S2->S1->S3->S4 starts with O->S2 (2 hops) instead of O->S1 (3 hops).
    const routeCosts = buildCostTable([
      ['O', 'S4', { hops: 1, distance: 1 }],
      ['O', 'S2', { hops: 2, distance: 2 }],
      ['O', 'S1', { hops: 3, distance: 3 }],
      ['O', 'S3', { hops: 3, distance: 3 }],
      ['S1', 'S2', { hops: 1, distance: 1 }],
      ['S1', 'S3', { hops: 1, distance: 1 }],
      ['S2', 'S3', { hops: 1, distance: 1 }],
      ['S2', 'S4', { hops: 1, distance: 1 }],
      ['S1', 'S4', { hops: 2, distance: 2 }],
      ['S3', 'S4', { hops: 2, distance: 2 }],
    ]);
    const order = orderWaypointsByDistance({
      ids: ['S1', 'S2', 'S3', 'S4'],
      originSystem: 'O',
      baseSystems: { S1: 'S1', S2: 'S2', S3: 'S3', S4: 'S4' },
      routeCosts,
      edges: [
        { from: 'S1', to: 'S3' },
        { from: 'S2', to: 'S4' },
        { from: 'S3', to: 'S4' },
        { from: 'S4', to: 'S1' },
      ],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['S2', 'S1', 'S3', 'S4']);
  });

  it('ignores edges whose endpoints are not in ids when scoring cross-system ties', () => {
    // Symmetric ring O - A - B - O; default tie-break visits Aa before Ba.
    // Phantom edge Ba -> X (where X shares system A in baseSystems but is not in ids)
    // must NOT flip the tie-break to Ba -> Aa.
    const routeCosts = buildCostTable([
      ['O', 'A', { hops: 1, distance: 5 }],
      ['A', 'B', { hops: 1, distance: 5 }],
      ['B', 'O', { hops: 1, distance: 5 }],
    ]);
    const order = orderWaypointsByDistance({
      ids: ['Aa', 'Ba'],
      originSystem: 'O',
      baseSystems: { Aa: 'A', Ba: 'B', X: 'A' },
      routeCosts,
      edges: [{ from: 'Ba', to: 'X' }],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['Aa', 'Ba']);
  });

  it('orderWaypointsByFlightTime minimizes directed asymmetric loop duration', () => {
    // O -> A(2h) -> B(2h) -> O(2h) = 6h vs O -> B(5h) -> A(6h) -> O(2h) = 13h.
    const legHours = {
      O: { A: 2, B: 5 },
      A: { O: 2, B: 2 },
      B: { O: 2, A: 6 },
    };
    const order = orderWaypointsByFlightTime({
      ids: ['B', 'A'],
      originNaturalId: 'O',
      legHours,
      edges: [],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['A', 'B']);
  });

  it('orderWaypointsByFlightTime breaks equal-time ties by chain edges and ignores external edges', () => {
    // Both O -> A -> B -> O and O -> B -> A -> O take 9h.
    const legHours = {
      O: { A: 3, B: 3 },
      A: { O: 3, B: 3 },
      B: { O: 3, A: 3 },
    };
    expect(
      orderWaypointsByFlightTime({
        ids: ['A', 'B'],
        originNaturalId: 'O',
        legHours,
        edges: [{ from: 'B', to: 'A' }],
        comparePlanets: cmp,
      }),
    ).toEqual(['B', 'A']);

    // External edge B -> X (X not in ids) must not affect tie-break.
    expect(
      orderWaypointsByFlightTime({
        ids: ['A', 'B'],
        originNaturalId: 'O',
        legHours,
        edges: [{ from: 'B', to: 'X' }],
        comparePlanets: cmp,
      }),
    ).toEqual(['A', 'B']);
  });

  it('orderWaypointsByFlightTime handles intra-system bases with distinct STL durations', () => {
    // Same-system planets P1, P2, P3 have real non-zero STL flight times:
    // O->P3(1h)->P1(1h)->P2(1h)->O(1h) = 4h vs O->P1(4h)->P2(4h)->P3(4h)->O(1h) = 13h.
    const legHours = {
      O: { P1: 4, P2: 4, P3: 1 },
      P1: { O: 4, P2: 1, P3: 4 },
      P2: { O: 1, P1: 4, P3: 4 },
      P3: { O: 4, P1: 1, P2: 4 },
    };
    const order = orderWaypointsByFlightTime({
      ids: ['P1', 'P2', 'P3'],
      originNaturalId: 'O',
      legHours,
      edges: [],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['P3', 'P1', 'P2']);
  });

  it('orderWaypointsByFlightTime keeps same-system chain order even when time favors reverse', () => {
    // Same system S: P1 feeds P2. Reverse loop is 3h vs forward 5h, but chain order is required.
    const legHours = {
      O: { P1: 3, P2: 1 },
      P1: { O: 1, P2: 1 },
      P2: { O: 1, P1: 1 },
    };
    const order = orderWaypointsByFlightTime({
      ids: ['P1', 'P2'],
      originNaturalId: 'O',
      legHours,
      edges: [{ from: 'P1', to: 'P2' }],
      baseSystems: { P1: 'S', P2: 'S' },
      comparePlanets: cmp,
    });
    expect(order).toEqual(['P1', 'P2']);
  });

  it('orderWaypointsByFlightTime does not force cross-system chain order', () => {
    const legHours = {
      O: { P1: 3, P2: 1 },
      P1: { O: 1, P2: 1 },
      P2: { O: 1, P1: 1 },
    };
    const order = orderWaypointsByFlightTime({
      ids: ['P1', 'P2'],
      originNaturalId: 'O',
      legHours,
      edges: [{ from: 'P1', to: 'P2' }],
      baseSystems: { P1: 'S1', P2: 'S2' },
      comparePlanets: cmp,
    });
    expect(order).toEqual(['P2', 'P1']);
  });

  it('solveTimeDependentFlightOrder keeps same-system chain order for async and sync solvers', async () => {
    const t0 = 1_000_000;
    const evaluateLeg = (from: string, to: string) => {
      if (from === to) {
        return { hours: 0 };
      }
      if (from === 'O' && to === 'P2') {
        return { hours: 1 };
      }
      if (from === 'P2' && to === 'P1') {
        return { hours: 1 };
      }
      if (from === 'P1' && to === 'O') {
        return { hours: 1 };
      }
      return { hours: 5 };
    };
    const input = {
      ids: ['P1', 'P2'],
      originNaturalId: 'O',
      startAtMs: t0,
      edges: [{ from: 'P1', to: 'P2' }],
      baseSystems: { P1: 'S', P2: 'S' },
      comparePlanets: cmp,
      evaluateLeg,
    };
    const asyncResult = await solveTimeDependentFlightOrder(input);
    expect(asyncResult.ok).toBe(true);
    expect(asyncResult.order).toEqual(['P1', 'P2']);
    const syncResult = solveTimeDependentFlightOrderSync(input);
    expect(syncResult.ok).toBe(true);
    expect(syncResult.order).toEqual(['P1', 'P2']);
  });

  it('solveTimeDependentFlightOrder exact DFS still explores downstream precedenced nodes', async () => {
    const t0 = 1_000_000;
    const legs: Record<string, Record<string, number>> = {
      O: { X: 1, P1: 2, P2: 1 },
      X: { O: 1, P1: 10, P2: 1 },
      P1: { O: 1, X: 1, P2: 1 },
      P2: { O: 1, X: 1, P1: 1 },
    };
    const evaluateLeg = (from: string, to: string) => ({ hours: legs[from]?.[to] ?? 20 });
    const input = {
      ids: ['P1', 'P2', 'X'],
      originNaturalId: 'O',
      startAtMs: t0,
      edges: [{ from: 'P1', to: 'P2' }],
      baseSystems: { P1: 'S', P2: 'S', X: 'T' },
      comparePlanets: cmp,
      evaluateLeg,
    };
    const asyncResult = await solveTimeDependentFlightOrder(input);
    expect(asyncResult.ok).toBe(true);
    expect(asyncResult.order).toEqual(['P1', 'P2', 'X']);
    expect(asyncResult.totalHours).toBe(5);
    const syncResult = solveTimeDependentFlightOrderSync(input);
    expect(syncResult.ok).toBe(true);
    expect(syncResult.order).toEqual(['P1', 'P2', 'X']);
    expect(syncResult.totalHours).toBe(5);
  });

  it('keeps same-system precedences acyclic and satisfiable when chain edges form a cycle', async () => {
    const ids = ['A', 'B', 'C'];
    const edges = [
      { from: 'A', to: 'B' },
      { from: 'B', to: 'A' },
      { from: 'B', to: 'C' },
    ];
    const baseSystems = { A: 'S', B: 'S', C: 'S' };
    const precedences = intraSystemChainPrecedences(ids, baseSystems, edges, cmp);
    expect(precedences.length).toBeGreaterThan(0);
    expect(topologicalOrder(ids, precedences, cmp).hasCycle).toBe(false);

    const legHours = {
      O: { A: 1, B: 5, C: 5 },
      A: { O: 1, B: 1, C: 1 },
      B: { O: 1, A: 1, C: 1 },
      C: { O: 1, A: 1, B: 1 },
    };
    const order = orderWaypointsByFlightTime({
      ids,
      originNaturalId: 'O',
      legHours,
      edges,
      baseSystems,
      comparePlanets: cmp,
    });
    expect([...order].sort()).toEqual([...ids].sort());
    expect(respectsChainPrecedences(order, precedences)).toBe(true);

    const solverInput = {
      ids,
      originNaturalId: 'O',
      startAtMs: 1_000_000,
      edges,
      baseSystems,
      comparePlanets: cmp,
      evaluateLeg: (from: string, to: string) => ({ hours: legHours[from]?.[to] ?? 10 }),
    };
    const asyncSolved = await solveTimeDependentFlightOrder(solverInput);
    expect(asyncSolved.ok).toBe(true);
    expect([...asyncSolved.order].sort()).toEqual([...ids].sort());
    expect(respectsChainPrecedences(asyncSolved.order, precedences)).toBe(true);
    const syncSolved = solveTimeDependentFlightOrderSync(solverInput);
    expect(syncSolved.ok).toBe(true);
    expect([...syncSolved.order].sort()).toEqual([...ids].sort());
    expect(respectsChainPrecedences(syncSolved.order, precedences)).toBe(true);
  });

  it('solveTimeDependentFlightOrderSync keeps same-system chain order in heuristic mode', () => {
    const ids = Array.from({ length: 14 }, (_, i) => `P${String(i + 1).padStart(2, '0')}`);
    const t0 = 1_000_000;
    const order = ['O', ...ids];
    const legIndex = new Map(order.map((id, i) => [id, i] as const));
    const baseSystems = Object.fromEntries(ids.map(id => [id, 'S']));
    const result = solveTimeDependentFlightOrderSync({
      ids: [...ids].reverse(),
      originNaturalId: 'O',
      startAtMs: t0,
      edges: [{ from: 'P14', to: 'P13' }],
      baseSystems,
      comparePlanets: cmp,
      evaluateLeg: (from, to) => {
        const fi = legIndex.get(from);
        const ti = legIndex.get(to);
        if (fi === undefined || ti === undefined || fi === ti) {
          return { hours: 0 };
        }
        const forward = ti === (fi + 1) % order.length;
        return { hours: forward ? 1 : 10 };
      },
    });
    expect(result.ok).toBe(true);
    expect([...result.order].sort()).toEqual([...ids].sort());
    expect(result.order.indexOf('P14')).toBeLessThan(result.order.indexOf('P13'));
  });

  it('builds bounded complete candidate orders for actual-load flight-time checks', () => {
    const ids = ['A', 'B', 'C', 'D'];
    const candidates = flightTimeOrderCandidates(
      ids,
      ['C', 'A', 'B', 'D'],
      ['A', 'B', 'C', 'D'],
      8,
      [['A', 'C', 'B', 'D']],
    );

    expect(candidates).toHaveLength(8);
    expect(candidates[0]).toEqual(['C', 'A', 'B', 'D']);
    expect(candidates[1]).toEqual(['D', 'B', 'A', 'C']);
    expect(candidates[2]).toEqual(['A', 'B', 'C', 'D']);
    expect(candidates[3]).toEqual(['D', 'C', 'B', 'A']);
    expect(candidates[4]).toEqual(['A', 'C', 'B', 'D']);
    expect(candidates[5]).toEqual(['D', 'B', 'C', 'A']);
    for (const candidate of candidates) {
      expect([...candidate].sort()).toEqual([...ids].sort());
    }
    expect(new Set(candidates.map(candidate => candidate.join('|'))).size).toBe(candidates.length);
  });

  it('orderWaypointsByFlightTime heuristic handles > 12 bases with asymmetric legs', () => {
    const count = 14;
    const ids = Array.from({ length: count }, (_, i) => `P${String(i + 1).padStart(2, '0')}`);
    const legHours: Record<string, Record<string, number>> = { O: {} };
    const ring = ['O', ...ids];
    for (let i = 0; i < ring.length; i++) {
      const from = ring[i];
      legHours[from] = {};
      for (let j = 0; j < ring.length; j++) {
        if (i === j) {
          continue;
        }
        const to = ring[j];
        // Directed cycle O -> P01 -> P02 -> ... -> P14 -> O costs 1h per step (15h total);
        // every other edge costs 10h.
        legHours[from][to] = j === (i + 1) % ring.length ? 1 : 10;
      }
    }
    const result = orderWaypointsByFlightTime({
      ids: [...ids].reverse(),
      originNaturalId: 'O',
      legHours,
      edges: [],
      comparePlanets: cmp,
    });
    expect(result).toHaveLength(count);
    expect([...result].sort()).toEqual([...ids].sort());
    let total = legHours.O[result[0]];
    for (let i = 1; i < result.length; i++) {
      total += legHours[result[i - 1]][result[i]];
    }
    total += legHours[result[result.length - 1]].O;
    expect(total).toBe(15);
  });

  it('orderWaypointsByDistance optimizes intra-system orbital distance when bodyPositions are provided', () => {
    // Origin HRT and three planets all in system VH-331:
    // HRT(0,0,0), P1(100,0,0), P2(5,0,0), P3(50,0,0).
    // Optimal closed loop is HRT -> P2(5) -> P3(50) -> P1(100) -> HRT = 200 km (or reverse),
    // vs alphabetical P1 -> P2 -> P3 = 100 + 95 + 45 + 50 = 290 km.
    const order = orderWaypointsByDistance({
      ids: ['P1', 'P2', 'P3'],
      originNaturalId: 'HRT',
      originSystem: 'VH-331',
      baseSystems: { P1: 'VH-331', P2: 'VH-331', P3: 'VH-331' },
      routeCosts: {},
      bodyPositions: {
        HRT: { x: 0, y: 0, z: 0 },
        P1: { x: 100, y: 0, z: 0 },
        P2: { x: 5, y: 0, z: 0 },
        P3: { x: 50, y: 0, z: 0 },
      },
      edges: [],
      comparePlanets: cmp,
    });
    expect(order).toEqual(['P2', 'P3', 'P1']);
  });

  it('solveTimeDependentFlightOrder accounts for moving planets at live departAtMs', async () => {
    const t0 = 1_000_000;
    // At t=0: A->B looks fast (1h) and B->A looks slow (10h), so a static matrix picks A->B.
    // By t=2h (after flying O->A or O->B), planets have orbited so B->A is 1h and A->B is 12h.
    // True shortest moving-planet loop: O->B(2h)->A(1h at t+2h)->O(2h at t+3h) = 5h vs 16h.
    const res = await solveTimeDependentFlightOrder({
      ids: ['A', 'B'],
      originNaturalId: 'O',
      startAtMs: t0,
      edges: [],
      comparePlanets: cmp,
      evaluateLeg: async (from, to, departAtMs) => {
        const elapsedH = (departAtMs - t0) / 3600000;
        if (from === 'O' || to === 'O') {
          return { hours: 2 };
        }
        if (from === 'A' && to === 'B') {
          return { hours: elapsedH < 1 ? 1 : 12 };
        }
        if (from === 'B' && to === 'A') {
          return { hours: elapsedH < 1 ? 10 : 1 };
        }
        return { hours: 5 };
      },
    });
    expect(res.ok).toBe(true);
    expect(res.order).toEqual(['B', 'A']);
    expect(res.totalHours).toBe(5);
  });

  it('solveTimeDependentFlightOrder exact k=5 (including non-FIFO) and k=6 pick moving-planet optimum', async () => {
    const t0 = 1_000_000;
    // 5-stop non-FIFO counterexample:
    // O->A->B->C reaches C at t=3h (earlier), O->B->A->C reaches C at t=4h (later).
    // C->D takes 20h if departed before t=4h, and 1h from t=4h onward.
    // Optimal closed loop is O->B(2)->A(1)->C(1)->D(1)->E(1)->O(1) = 7h (NOT 25h).
    const evalNonFifo = (from: string, to: string, departAtMs: number) => {
      const elapsedH = (departAtMs - t0) / 3600000;
      const key = `${from}>${to}`;
      if (
        key === 'O>A' ||
        key === 'A>B' ||
        key === 'A>C' ||
        key === 'B>A' ||
        key === 'B>C' ||
        key === 'D>E' ||
        key === 'E>O'
      ) {
        return { hours: 1 };
      }
      if (key === 'O>B') {
        return { hours: 2 };
      }
      if (key === 'C>D') {
        return { hours: elapsedH < 4 - 1e-9 ? 20 : 1 };
      }
      return { hours: 20 };
    };
    const resNonFifoAsync = await solveTimeDependentFlightOrder({
      ids: ['A', 'B', 'C', 'D', 'E'],
      originNaturalId: 'O',
      startAtMs: t0,
      edges: [],
      comparePlanets: cmp,
      evaluateLeg: evalNonFifo,
    });
    expect(resNonFifoAsync.ok).toBe(true);
    expect(resNonFifoAsync.order).toEqual(['B', 'A', 'C', 'D', 'E']);
    expect(resNonFifoAsync.totalHours).toBe(7);

    const resNonFifoSync = solveTimeDependentFlightOrderSync({
      ids: ['A', 'B', 'C', 'D', 'E'],
      originNaturalId: 'O',
      startAtMs: t0,
      edges: [],
      comparePlanets: cmp,
      evaluateLeg: evalNonFifo,
    });
    expect(resNonFifoSync.ok).toBe(true);
    expect(resNonFifoSync.order).toEqual(['B', 'A', 'C', 'D', 'E']);
    expect(resNonFifoSync.totalHours).toBe(7);

    // 5-stop moving planet scenario where O->P5->P4->P3->P2->P1->O costs 1h per leg ONLY when
    // departed at the matching cumulative time (otherwise 10h).
    const fiveIds = ['P1', 'P2', 'P3', 'P4', 'P5'];
    const seq5 = ['O', 'P5', 'P4', 'P3', 'P2', 'P1', 'O'];
    const res5 = await solveTimeDependentFlightOrder({
      ids: fiveIds,
      originNaturalId: 'O',
      startAtMs: t0,
      edges: [],
      comparePlanets: cmp,
      evaluateLeg: async (from, to, departAtMs) => {
        const elapsedH = Math.round((departAtMs - t0) / 3600000);
        const step = seq5.findIndex(
          (node, idx) => idx < seq5.length - 1 && node === from && seq5[idx + 1] === to,
        );
        return { hours: step >= 0 && elapsedH === step ? 1 : 10 };
      },
    });
    expect(res5.ok).toBe(true);
    expect(res5.order).toEqual(['P5', 'P4', 'P3', 'P2', 'P1']);
    expect(res5.totalHours).toBe(6);

    // 6-stop scenario (Tier 2: TD-NN + TD local search) with time-dependent optimal path.
    const sixIds = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6'];
    const seq6 = ['O', 'P6', 'P5', 'P4', 'P3', 'P2', 'P1', 'O'];
    const res6 = await solveTimeDependentFlightOrder({
      ids: sixIds,
      originNaturalId: 'O',
      startAtMs: t0,
      edges: [],
      comparePlanets: cmp,
      evaluateLeg: async (from, to, departAtMs) => {
        const elapsedH = Math.round((departAtMs - t0) / 3600000);
        const step = seq6.findIndex(
          (node, idx) => idx < seq6.length - 1 && node === from && seq6[idx + 1] === to,
        );
        return { hours: step >= 0 && elapsedH === step ? 1 : 10 };
      },
    });
    expect(res6.ok).toBe(true);
    expect(res6.order).toEqual(['P6', 'P5', 'P4', 'P3', 'P2', 'P1']);
    expect(res6.totalHours).toBe(7);
  });
});
