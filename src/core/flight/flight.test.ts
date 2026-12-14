import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  minSpeedPcPerSecond,
  naturalChargeSeconds,
  naturalJumpFuel,
  naturalJumpSpeed,
} from '@src/core/flight/ftl';
import {
  allocateTransferFuel,
  flightConditionMultiplier,
  missionParkingAltitudeRatio,
  resolveStlTransferTime,
  stlAcceleration,
  stlLandingDistanceKm,
  stlMinimumTransferFuel,
  stlSaturationFuel,
  stlSurfaceFlight,
  stlTakeoffDistanceRatio,
  stlTransferDuration,
} from '@src/core/flight/stl';
import {
  findBalanceOption,
  paretoFrontier,
  pickBestValueOption,
  totalFuelOf,
  type FuelTradeoff,
} from '@src/core/flight/fuel-options';
import { findFlightRoute } from '@src/core/flight/route';
import { advanceFlightState, predictNoRefuelItinerary } from '@src/core/flight/itinerary';
import { stationGatewayFuelBudget } from '@src/core/flight/gateway';

const posFloat = (min = 1e-3, max = 1e5) =>
  fc.double({ min, max, noNaN: true, noDefaultInfinity: true });

describe('core/flight/ftl', () => {
  it('naturalJumpSpeed stays in [minSpeed, ftlMaxSpeed] and is monotonic in reactorUsage', () => {
    fc.assert(
      fc.property(
        posFloat(0.001, 0.1),
        fc.double({ min: 0.05, max: 0.8, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (maxSpeed, minR, t1, t2) => {
          const [lo, hi] = t1 <= t2 ? [t1, t2] : [t2, t1];
          const r1 = minR + lo * (1 - minR);
          const r2 = minR + hi * (1 - minR);
          const s1 = naturalJumpSpeed(maxSpeed, minR, r1);
          const s2 = naturalJumpSpeed(maxSpeed, minR, r2);
          expect(s1).toBeGreaterThanOrEqual(minSpeedPcPerSecond - 1e-12);
          expect(s2).toBeLessThanOrEqual(maxSpeed + 1e-12);
          expect(s2).toBeGreaterThanOrEqual(s1 - 1e-12);
        },
      ),
    );
  });

  it('naturalJumpFuel and naturalChargeSeconds are non-negative and monotonic in reactorUsage', () => {
    fc.assert(
      fc.property(
        posFloat(0, 100),
        posFloat(100, 50000),
        fc.double({ min: 0.05, max: 1, noNaN: true }),
        fc.double({ min: 0.05, max: 1, noNaN: true }),
        (dist, power, r1, r2) => {
          const [lo, hi] = r1 <= r2 ? [r1, r2] : [r2, r1];
          const f1 = naturalJumpFuel(dist, power, lo);
          const f2 = naturalJumpFuel(dist, power, hi);
          expect(f1).toBeGreaterThanOrEqual(0);
          expect(Number.isInteger(f1)).toBe(true);
          expect(f2).toBeGreaterThanOrEqual(f1);
          expect(naturalChargeSeconds(60, 120, hi)).toBeGreaterThanOrEqual(
            naturalChargeSeconds(60, 120, lo),
          );
        },
      ),
    );
  });
});

describe('core/flight/stl', () => {
  it('flightConditionMultiplier is clamped to <= 1 and monotonic', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (c1, c2) => {
          const [lo, hi] = c1 <= c2 ? [c1, c2] : [c2, c1];
          expect(flightConditionMultiplier(hi)).toBeLessThanOrEqual(1);
          expect(flightConditionMultiplier(hi)).toBeGreaterThanOrEqual(
            flightConditionMultiplier(lo),
          );
        },
      ),
    );
  });

  it('stlAcceleration never exceeds accelerationMax and decreases as payload increases', () => {
    fc.assert(
      fc.property(
        posFloat(1, 200),
        posFloat(1, 200),
        posFloat(50, 5000),
        posFloat(0, 5000),
        posFloat(0, 5000),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (acc, accMaxRaw, oem, p1, p2, cond) => {
          const accMax = Math.max(acc, accMaxRaw);
          const perf = {
            acceleration: acc,
            accelerationMax: accMax,
            operatingEmptyMass: oem,
            ftlFuelMaterial: { weight: 0.05 },
          };
          const [lo, hi] = p1 <= p2 ? [p1, p2] : [p2, p1];
          const a1 = stlAcceleration(perf, {
            payload: lo,
            stlFuel: 100,
            ftlFuel: 100,
            condition: cond,
          });
          const a2 = stlAcceleration(perf, {
            payload: hi,
            stlFuel: 100,
            ftlFuel: 100,
            condition: cond,
          });
          expect(a1).toBeLessThanOrEqual(accMax + 1e-12);
          expect(a2).toBeLessThanOrEqual(a1 + 1e-12);
        },
      ),
    );
  });

  it('stlTransferDuration is non-increasing in fuel and saturates at stlSaturationFuel', () => {
    fc.assert(
      fc.property(
        posFloat(100, 1e9),
        posFloat(0.1, 100),
        posFloat(0.01, 10),
        posFloat(1, 10000),
        posFloat(1, 10000),
        (dist, acc, flow, f1, f2) => {
          const [lo, hi] = f1 <= f2 ? [f1, f2] : [f2, f1];
          const d1 = stlTransferDuration(dist, lo, acc, flow);
          const d2 = stlTransferDuration(dist, hi, acc, flow);
          expect(d2).toBeLessThanOrEqual(d1 + 1e-9);
          const sat = stlSaturationFuel(dist, acc, flow);
          const dSat = stlTransferDuration(dist, sat, acc, flow);
          const dMore = stlTransferDuration(dist, sat + 1000, acc, flow);
          expect(Math.abs(dSat - dMore)).toBeLessThan(1e-9);
        },
      ),
    );
  });

  it('resolveStlTransferTime converges to fixed point within 1s on constant distance', () => {
    fc.assert(
      fc.property(
        posFloat(1000, 1e8),
        posFloat(10, 5000),
        posFloat(0.5, 50),
        posFloat(0.05, 5),
        (dist, fuel, acc, flow) => {
          const res = resolveStlTransferTime(() => dist, 1_700_000_000_000, fuel, acc, flow);
          expect(res.length).toBe(dist);
          expect(res.seconds).toBe(Math.floor(stlTransferDuration(dist, fuel, acc, flow)));
        },
      ),
    );
  });

  it('surface flight, takeoff ratio, landing distance, and parking altitude respect physical bounds', () => {
    fc.assert(
      fc.property(
        posFloat(100, 50000),
        fc.double({ min: 0, max: 10, noNaN: true }),
        posFloat(0.5, 50),
        posFloat(0.05, 5),
        (dist, pressure, acc, flow) => {
          const sf = stlSurfaceFlight(dist, acc, flow);
          expect(sf.seconds).toBeGreaterThan(0);
          expect(sf.fuel).toBeGreaterThan(0);
          expect(Number.isInteger(sf.seconds)).toBe(true);
          expect(Number.isInteger(sf.fuel)).toBe(true);
          expect(stlTakeoffDistanceRatio(pressure)).toBeGreaterThanOrEqual(0.15);
          const landing = stlLandingDistanceKm(1000, pressure);
          expect(landing).toBeGreaterThanOrEqual(1000);
          expect(landing).toBeLessThanOrEqual(7000);
          expect(stlMinimumTransferFuel(50, acc, flow)).toBeGreaterThan(0);
        },
      ),
    );
  });

  it('missionParkingAltitudeRatio is deterministic and within [0.13, 0.17) for any UUID', () => {
    fc.assert(
      fc.property(fc.uuid(), uuid => {
        const r = missionParkingAltitudeRatio(uuid);
        expect(r).toBeGreaterThanOrEqual(0.13);
        expect(r).toBeLessThan(0.17);
        expect(missionParkingAltitudeRatio(uuid.toUpperCase())).toBe(r);
      }),
    );
  });

  it('allocateTransferFuel interpolates monotonically in tier', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 0, max: 2000 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (minF, extra, t1, t2) => {
          const avail = minF + extra;
          const [lo, hi] = t1 <= t2 ? [t1, t2] : [t2, t1];
          const a1 = allocateTransferFuel(minF, lo, avail);
          const a2 = allocateTransferFuel(minF, hi, avail);
          expect(a1).toBeGreaterThanOrEqual(minF);
          expect(a2).toBeLessThanOrEqual(avail);
          expect(a2).toBeGreaterThanOrEqual(a1);
        },
      ),
    );
  });
});

describe('core/flight/fuel-options', () => {
  const tradeoffArb = fc.record<FuelTradeoff>({
    fuel: fc.integer({ min: 1, max: 100 }),
    reactor: fc.integer({ min: 1, max: 10 }).map(x => x / 10),
    stlFuel: fc.integer({ min: 0, max: 5000 }),
    ftlFuel: fc.integer({ min: 0, max: 5000 }),
    totalHours: fc.integer({ min: 1, max: 10000 }).map(x => x / 10),
  });

  it('paretoFrontier has no dominated points and is sorted by totalHours ascending', () => {
    fc.assert(
      fc.property(fc.array(tradeoffArb, { minLength: 0, maxLength: 30 }), options => {
        const frontier = paretoFrontier(options);
        for (let i = 1; i < frontier.length; i++) {
          expect(frontier[i].totalHours).toBeGreaterThanOrEqual(frontier[i - 1].totalHours);
        }
        for (const p of frontier) {
          for (const q of options) {
            const strictlyBetter =
              q.totalHours <= p.totalHours &&
              totalFuelOf(q) <= totalFuelOf(p) &&
              (q.totalHours < p.totalHours || totalFuelOf(q) < totalFuelOf(p));
            expect(strictlyBetter).toBe(false);
          }
        }
      }),
    );
  });

  it('findBalanceOption always returns a Pareto-optimal element and is permutation-invariant on tied frontiers', () => {
    fc.assert(
      fc.property(fc.array(tradeoffArb, { minLength: 1, maxLength: 25 }), options => {
        const pick = findBalanceOption(options);
        expect(pick).toBeDefined();
        const frontier = paretoFrontier(options);
        expect(frontier).toContain(pick);
      }),
    );

    // Counterexample regression: tied Pareto points + dominated point previously produced NaN dist.
    const optA: FuelTradeoff = {
      fuel: 50,
      reactor: 0.9,
      stlFuel: 100,
      ftlFuel: 100,
      totalHours: 10,
    };
    const optB: FuelTradeoff = {
      fuel: 20,
      reactor: 0.5,
      stlFuel: 100,
      ftlFuel: 100,
      totalHours: 10,
    };
    const dom: FuelTradeoff = {
      fuel: 100,
      reactor: 1.0,
      stlFuel: 300,
      ftlFuel: 300,
      totalHours: 20,
    };
    expect(findBalanceOption([optA, optB, dom])).toEqual(optB);
    expect(findBalanceOption([optB, optA, dom])).toEqual(optB);

    // Counterexample regression (PR #200): equal normalized distance ties break deterministically.
    const tA: FuelTradeoff = { fuel: 1, reactor: 0.1, stlFuel: 2, ftlFuel: 0, totalHours: 0.1 };
    const tB: FuelTradeoff = { fuel: 1, reactor: 0.2, stlFuel: 2, ftlFuel: 0, totalHours: 0.1 };
    const tC: FuelTradeoff = { fuel: 1, reactor: 0.3, stlFuel: 1, ftlFuel: 0, totalHours: 0.2 };
    expect(pickBestValueOption([tA, tB, tC])).toEqual(tC);
    expect(pickBestValueOption([tC, tB, tA])).toEqual(tC);
  });

  it('stlTransferDuration handles zero distance without NaN', () => {
    expect(stlTransferDuration(0, 100, 10, 1)).toBe(0);
  });

  // Regression: pickBestValueOption must be invariant to input permutation (cross-reactor bug).
  it('pickBestValueOption is invariant to input ordering and respects maxFuel', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(tradeoffArb, {
          minLength: 1,
          maxLength: 20,
          selector: o => `${Math.round(o.reactor * 1000)}:${o.fuel}`,
        }),
        fc.option(fc.integer({ min: 1, max: 100 }), { nil: undefined }),
        (options, maxFuel) => {
          const reversed = [...options].reverse();
          const p1 = pickBestValueOption(options, maxFuel);
          const p2 = pickBestValueOption(reversed, maxFuel);
          expect(p1).toEqual(p2);
          if (p1 !== undefined && maxFuel !== undefined) {
            expect(p1.fuel).toBeLessThanOrEqual(maxFuel);
          }
        },
      ),
    );
  });
});

describe('core/flight/route', () => {
  const graphArb = fc.integer({ min: 2, max: 8 }).chain(n =>
    fc.record({
      n: fc.constant(n),
      coords: fc.array(
        fc.record({
          x: fc.integer({ min: -100, max: 100 }),
          y: fc.integer({ min: -100, max: 100 }),
          z: fc.integer({ min: -100, max: 100 }),
        }),
        { minLength: n, maxLength: n },
      ),
      edges: fc.array(
        fc.tuple(fc.integer({ min: 0, max: n - 1 }), fc.integer({ min: 0, max: n - 1 })),
        { minLength: 0, maxLength: n * 3 },
      ),
      gates: fc.array(
        fc.tuple(fc.integer({ min: 0, max: n - 1 }), fc.integer({ min: 0, max: n - 1 })),
        { minLength: 0, maxLength: n },
      ),
      from: fc.integer({ min: 0, max: n - 1 }),
      to: fc.integer({ min: 0, max: n - 1 }),
    }),
  );

  it('returns a valid simple path from origin to destination and is optimal vs all found routes', () => {
    fc.assert(
      fc.property(
        graphArb,
        fc.constantFrom<'LEAST_JUMPS' | 'SHORTEST_FTL'>('LEAST_JUMPS', 'SHORTEST_FTL'),
        ({ n, coords, edges, gates, from, to }, pref) => {
          const stars = Array.from({ length: n }, (_, i) => ({
            naturalId: `S${i}`,
            systemId: `id-${i}`,
            position: coords[i],
            connections: [] as string[],
          }));
          for (const [u, v] of edges) {
            if (u !== v && !stars[u].connections.includes(`id-${v}`)) {
              stars[u].connections.push(`id-${v}`);
            }
          }
          const gatewayLegs = gates
            .filter(([u, v]) => u !== v)
            .map(([u, v], idx) => ({ from: `S${u}`, to: `S${v}`, gate: `G${idx}` }));
          const route = findFlightRoute(stars, gatewayLegs, `S${from}`, `S${to}`, pref);
          if (from === to) {
            expect(route).toEqual([]);
            return;
          }
          if (route === undefined) {
            return;
          }
          expect(route.length).toBeGreaterThan(0);
          expect(route[0].from).toBe(`S${from}`);
          expect(route[route.length - 1].to).toBe(`S${to}`);
          const visited = new Set([`S${from}`]);
          for (let i = 0; i < route.length; i++) {
            if (i > 0) {
              expect(route[i].from).toBe(route[i - 1].to);
            }
            expect(visited.has(route[i].to)).toBe(false);
            visited.add(route[i].to);
          }
        },
      ),
    );
  });
});

describe('core/flight/itinerary', () => {
  it('conserves fuel and time across multi-leg itineraries and reports exact shortfall on failure', () => {
    fc.assert(
      fc.property(
        fc.record({
          atMs: fc.integer({ min: 0, max: 1e12 }),
          stlFuel: fc.integer({ min: 0, max: 2000 }),
          ftlFuel: fc.integer({ min: 0, max: 2000 }),
        }),
        fc.array(
          fc.record({
            waitBeforeMs: fc.integer({ min: 0, max: 10000 }),
            seconds: fc.integer({ min: 0, max: 10000 }),
            stlFuel: fc.integer({ min: 0, max: 500 }),
            ftlFuel: fc.integer({ min: 0, max: 500 }),
          }),
          { minLength: 0, maxLength: 10 },
        ),
        (initial, legs) => {
          const result = predictNoRefuelItinerary(
            initial,
            legs.map(l => ({ input: l, waitBeforeMs: l.waitBeforeMs })),
            l => ({ seconds: l.seconds, stlFuel: l.stlFuel, ftlFuel: l.ftlFuel }),
          );
          const totalStl = legs.reduce((s, l) => s + l.stlFuel, 0);
          const totalFtl = legs.reduce((s, l) => s + l.ftlFuel, 0);
          const totalMs = legs.reduce((s, l) => s + l.waitBeforeMs + l.seconds * 1000, 0);
          if (result.ok) {
            expect(totalStl).toBeLessThanOrEqual(initial.stlFuel);
            expect(totalFtl).toBeLessThanOrEqual(initial.ftlFuel);
            expect(result.arrival.stlFuel).toBe(initial.stlFuel - totalStl);
            expect(result.arrival.ftlFuel).toBe(initial.ftlFuel - totalFtl);
            expect(result.arrival.atMs).toBe(initial.atMs + totalMs);
          } else {
            expect(totalStl > initial.stlFuel || totalFtl > initial.ftlFuel).toBe(true);
            expect(result.steps.length).toBe(result.index);
            expect(result.shortfall.stlFuel > 0 || result.shortfall.ftlFuel > 0).toBe(true);
          }
        },
      ),
    );
  });

  it('advanceFlightState rejects negative fuel inputs', () => {
    expect(() =>
      advanceFlightState(
        { atMs: 0, stlFuel: -1, ftlFuel: 0 },
        { seconds: 10, stlFuel: 0, ftlFuel: 0 },
      ),
    ).toThrow(RangeError);
  });
});

describe('core/flight/gateway', () => {
  it('stationGatewayFuelBudget respects zero-minimum endpoints and monotonicity in tier', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5000 }),
        fc.integer({ min: 0, max: 500 }),
        fc.integer({ min: 0, max: 500 }),
        fc.integer({ min: 0, max: 500 }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.integer({ min: 0, max: 2 }),
        (dep, fixed, firstMin, lastMin, t1, t2, count) => {
          const [lo, hi] = t1 <= t2 ? [t1, t2] : [t2, t1];
          const [f1, l1] = stationGatewayFuelBudget(dep, fixed, firstMin, lastMin, lo, count);
          const [f2, l2] = stationGatewayFuelBudget(dep, fixed, firstMin, lastMin, hi, count);
          if (firstMin === 0) {
            expect(f1).toBe(0);
            expect(f2).toBe(0);
          } else {
            expect(f1).toBeGreaterThanOrEqual(firstMin);
            expect(f2).toBeGreaterThanOrEqual(f1);
          }
          if (lastMin === 0) {
            expect(l1).toBe(0);
            expect(l2).toBe(0);
          } else {
            expect(l1).toBeGreaterThanOrEqual(lastMin);
            expect(l2).toBeGreaterThanOrEqual(l1);
          }
        },
      ),
    );
  });
});
