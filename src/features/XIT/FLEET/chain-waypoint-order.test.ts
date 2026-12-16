import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  orderWaypointsByDistance,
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
});
