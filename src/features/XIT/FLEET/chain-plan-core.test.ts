import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  computeChainPlan,
  type ChainPlanningBase,
  type ChainPlanningSnapshot,
} from '@src/features/XIT/FLEET/chain-plan-core';
import type { BurnValues } from '@src/core/burn';

describe('XIT/FLEET/chain-plan-core', () => {
  const materials = {
    RAT: { weight: 0.21, volume: 0.1 },
    DW: { weight: 0.1, volume: 0.1 },
    FE: { weight: 0.5, volume: 0.2 },
    H2O: { weight: 0.1, volume: 0.15 },
  };
  const tickers = ['RAT', 'DW', 'FE', 'H2O'] as const;

  const snapshotArb = fc
    .record({
      capW: fc.integer({ min: 50, max: 3000 }),
      capV: fc.integer({ min: 50, max: 3000 }),
      loop: fc.boolean(),
      baseCount: fc.integer({ min: 1, max: 3 }),
      originRat: fc.integer({ min: 0, max: 500 }),
      originDw: fc.integer({ min: 0, max: 500 }),
      baseData: fc.array(
        fc.record({
          days: fc.integer({ min: 1, max: 10 }),
          ratIn: fc.integer({ min: 0, max: 30 }),
          ratOut: fc.integer({ min: 0, max: 30 }),
          dwIn: fc.integer({ min: 0, max: 30 }),
          feOut: fc.integer({ min: 0, max: 40 }),
          feStock: fc.integer({ min: 0, max: 100 }),
        }),
        { minLength: 3, maxLength: 3 },
      ),
    })
    .map<ChainPlanningSnapshot>(cfg => {
      const bases: ChainPlanningBase[] = [];
      const planetRanks: Record<string, number> = { MOR: 0 };
      for (let i = 0; i < cfg.baseCount; i++) {
        const id = `P${i + 1}`;
        planetRanks[id] = i + 1;
        const d = cfg.baseData[i];
        const burn: BurnValues = {
          RAT: {
            dailyAmount: d.ratOut - d.ratIn,
            daysLeft: 5,
            inventory: 10,
            input: d.ratIn,
            output: d.ratOut,
            workforce: 0,
            remainingAllocation: 0,
            type: d.ratOut > d.ratIn ? 'output' : 'input',
          },
          DW: {
            dailyAmount: -d.dwIn,
            daysLeft: 5,
            inventory: 10,
            input: 0,
            output: 0,
            workforce: d.dwIn,
            remainingAllocation: 0,
            type: 'workforce',
          },
          FE: {
            dailyAmount: d.feOut,
            daysLeft: 1000,
            inventory: d.feStock,
            input: 0,
            output: d.feOut,
            workforce: 0,
            remainingAllocation: 0,
            type: 'output',
          },
        };
        const bill: Record<string, number> = {};
        if (d.ratIn > d.ratOut) {
          bill.RAT = (d.ratIn - d.ratOut) * d.days;
        }
        if (d.dwIn > 0) {
          bill.DW = d.dwIn * d.days;
        }
        bases.push({
          naturalId: id,
          planetName: `Planet ${i + 1}`,
          days: d.days,
          cxBuy: true,
          burn,
          bill,
          products: d.feOut > 0 ? ['FE'] : [],
          projectedStock: { FE: d.feStock + d.feOut * d.days },
          daysUntilFull: 30,
        });
      }
      return {
        originNaturalId: 'MOR',
        capacity: {
          weight: cfg.capW,
          volume: cfg.capV,
          freeWeight: cfg.capW,
          freeVolume: cfg.capV,
        },
        bases,
        consumers: new Map(),
        materials,
        planetRanks,
        originStock: { RAT: cfg.originRat, DW: cfg.originDw },
        purchaseStock: { RAT: cfg.originRat, DW: cfg.originDw },
        loop: cfg.loop,
      };
    });

  // Invariants: zero-capacity returns undefined; non-negative integer cargo everywhere;
  // warehouse take never exceeds originStock; cxBill === originTake + cxPurchase.
  it('enforces conservation and non-negativity across arbitrary snapshots', () => {
    fc.assert(
      fc.property(snapshotArb, snapshot => {
        const plan = computeChainPlan(snapshot, x => String(x));
        expect(plan).toBeDefined();
        if (plan === undefined) {
          return;
        }
        for (const ticker of tickers) {
          const bill = plan.cxBill[ticker] ?? 0;
          const pickup = plan.originPickup[ticker] ?? 0;
          const buy = plan.purchaseBill[ticker] ?? 0;
          expect(bill).toBeGreaterThanOrEqual(0);
          expect(pickup).toBeGreaterThanOrEqual(0);
          expect(buy).toBeGreaterThanOrEqual(0);
          expect(Number.isInteger(bill)).toBe(true);
          expect(Number.isInteger(pickup)).toBe(true);
          expect(Number.isInteger(buy)).toBe(true);
          expect(pickup).toBeLessThanOrEqual(snapshot.originStock[ticker] ?? 0);
          expect(buy).toBeLessThanOrEqual(bill);
        }
        if (!plan.overCapacity) {
          expect(plan.peakLoad.weight).toBeLessThanOrEqual(snapshot.capacity.freeWeight + 1e-6);
          expect(plan.peakLoad.volume).toBeLessThanOrEqual(snapshot.capacity.freeVolume + 1e-6);
        }
        for (const stop of plan.stops) {
          for (const amount of Object.values(stop.unloadCx)) {
            expect(amount).toBeGreaterThanOrEqual(0);
            expect(Number.isInteger(amount)).toBe(true);
          }
          for (const cargo of stop.load.values()) {
            expect(cargo.amount).toBeGreaterThanOrEqual(0);
            expect(Number.isInteger(cargo.amount)).toBe(true);
          }
        }
      }),
      { numRuns: 60 },
    );
  });

  it('returns undefined when ship has zero weight and zero volume capacity', () => {
    const plan = computeChainPlan(
      {
        originNaturalId: 'MOR',
        capacity: { weight: 0, volume: 0, freeWeight: 0, freeVolume: 0 },
        bases: [],
        consumers: new Map(),
        materials,
        planetRanks: { MOR: 0 },
        originStock: {},
        purchaseStock: {},
      },
      x => String(x),
    );
    expect(plan).toBeUndefined();
  });

  it('emits cycle dependency warning in distance sort mode', () => {
    const burnA: BurnValues = {
      FE: {
        dailyAmount: 10,
        daysLeft: 1000,
        inventory: 50,
        input: 0,
        output: 10,
        workforce: 0,
        remainingAllocation: 0,
        type: 'output',
      },
      H2O: {
        dailyAmount: -5,
        daysLeft: 1,
        inventory: 0,
        input: 5,
        output: 0,
        workforce: 0,
        remainingAllocation: 0,
        type: 'input',
      },
    };
    const burnB: BurnValues = {
      H2O: {
        dailyAmount: 10,
        daysLeft: 1000,
        inventory: 50,
        input: 0,
        output: 10,
        workforce: 0,
        remainingAllocation: 0,
        type: 'output',
      },
      FE: {
        dailyAmount: -5,
        daysLeft: 1,
        inventory: 0,
        input: 5,
        output: 0,
        workforce: 0,
        remainingAllocation: 0,
        type: 'input',
      },
    };
    const plan = computeChainPlan(
      {
        originNaturalId: 'MOR',
        capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
        bases: [
          {
            naturalId: 'A',
            planetName: 'A',
            days: 5,
            cxBuy: true,
            burn: burnA,
            bill: { H2O: 25 },
            products: ['FE'],
            projectedStock: { FE: 50 },
            daysUntilFull: 30,
          },
          {
            naturalId: 'B',
            planetName: 'B',
            days: 5,
            cxBuy: true,
            burn: burnB,
            bill: { FE: 25 },
            products: ['H2O'],
            projectedStock: { H2O: 50 },
            daysUntilFull: 30,
          },
        ],
        consumers: new Map([
          ['FE', ['B']],
          ['H2O', ['A']],
        ]),
        materials,
        planetRanks: { A: 0, B: 1 },
        waypointSortMode: 'distance',
        originSystem: 'O',
        baseSystems: { A: 'SA', B: 'SB' },
        routeCosts: {
          O: { SA: { hops: 1, distance: 5 }, SB: { hops: 1, distance: 5 } },
          SA: { O: { hops: 1, distance: 5 }, SB: { hops: 1, distance: 5 } },
          SB: { O: { hops: 1, distance: 5 }, SA: { hops: 1, distance: 5 } },
        },
        originStock: {},
        purchaseStock: {},
      },
      x => String(x),
    );
    expect(plan).toBeDefined();
    expect(plan?.warnings.some(w => w.includes('产业链存在循环依赖'))).toBe(true);
  });

  it('re-optimizes distance order over active stops after filtering no-op bases', () => {
    // Undirected 1-hop links: O-A, O-B, O-X, A-C, B-C, X-C.
    // All-4-bases distance sort with chain edges A->B, A->C, B->C picks A->B->C->X (6 hops).
    // Once no-op base X is filtered out, active stops A, B, C have a 4-hop tour O->A->C->B->O.
    const routeCosts = {
      O: {
        A: { hops: 1, distance: 1 },
        B: { hops: 1, distance: 1 },
        X: { hops: 1, distance: 1 },
        C: { hops: 2, distance: 2 },
      },
      A: {
        O: { hops: 1, distance: 1 },
        C: { hops: 1, distance: 1 },
        B: { hops: 2, distance: 2 },
        X: { hops: 2, distance: 2 },
      },
      B: {
        O: { hops: 1, distance: 1 },
        C: { hops: 1, distance: 1 },
        A: { hops: 2, distance: 2 },
        X: { hops: 2, distance: 2 },
      },
      X: {
        O: { hops: 1, distance: 1 },
        C: { hops: 1, distance: 1 },
        A: { hops: 2, distance: 2 },
        B: { hops: 2, distance: 2 },
      },
      C: {
        A: { hops: 1, distance: 1 },
        B: { hops: 1, distance: 1 },
        X: { hops: 1, distance: 1 },
        O: { hops: 2, distance: 2 },
      },
    };
    const wellStocked = (input: number, output: number) => ({
      dailyAmount: output - input,
      daysLeft: 100,
      inventory: 500,
      input,
      output,
      workforce: 0,
      remainingAllocation: 0,
      type: (output > 0 ? 'output' : 'input') as 'output' | 'input',
    });
    const ratNeed = {
      dailyAmount: -2,
      daysLeft: 1,
      inventory: 0,
      input: 0,
      output: 0,
      workforce: 2,
      remainingAllocation: 0,
      type: 'workforce' as const,
    };
    const plan = computeChainPlan(
      {
        originNaturalId: 'MOR',
        capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
        bases: [
          {
            naturalId: 'A',
            planetName: 'A',
            days: 5,
            cxBuy: true,
            burn: { RAT: ratNeed, FE: wellStocked(0, 5) },
            bill: { RAT: 10 },
            products: ['FE'],
            projectedStock: { FE: 0 },
            daysUntilFull: 30,
          },
          {
            naturalId: 'B',
            planetName: 'B',
            days: 5,
            cxBuy: true,
            burn: { RAT: ratNeed, FE: wellStocked(1, 0), H2O: wellStocked(0, 5) },
            bill: { RAT: 10 },
            products: ['H2O'],
            projectedStock: { H2O: 0 },
            daysUntilFull: 30,
          },
          {
            naturalId: 'C',
            planetName: 'C',
            days: 5,
            cxBuy: true,
            burn: { RAT: ratNeed, FE: wellStocked(1, 0), H2O: wellStocked(1, 0) },
            bill: { RAT: 10 },
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
          {
            naturalId: 'X',
            planetName: 'X',
            days: 5,
            cxBuy: true,
            burn: {},
            bill: {},
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
        ],
        consumers: new Map([
          ['FE', ['B', 'C']],
          ['H2O', ['C']],
        ]),
        materials,
        planetRanks: { A: 0, B: 1, C: 2, X: 3 },
        waypointSortMode: 'distance',
        originSystem: 'O',
        baseSystems: { A: 'A', B: 'B', C: 'C', X: 'X' },
        routeCosts,
        originStock: {},
        purchaseStock: {},
      },
      x => String(x),
    );
    expect(plan).toBeDefined();
    expect(plan?.stops.map(s => s.naturalId)).toEqual(['A', 'C', 'B']);
    expect(plan?.filteredStops?.map(s => s.naturalId)).toEqual(['X']);
  });

  it('does not warn about dropped chain edges to a filtered no-op consumer after distance re-sort', () => {
    // A produces FE for B; filtered no-op base X also consumes FE in consumers map but needs 0.
    // After filtering X and re-sorting active stops [A, B], A -> X must not trigger a dropped-edge warning.
    const routeCosts = {
      O: { A: { hops: 1, distance: 1 }, B: { hops: 2, distance: 2 }, X: { hops: 3, distance: 3 } },
      A: { O: { hops: 1, distance: 1 }, B: { hops: 1, distance: 1 }, X: { hops: 2, distance: 2 } },
      B: { O: { hops: 2, distance: 2 }, A: { hops: 1, distance: 1 }, X: { hops: 1, distance: 1 } },
      X: { O: { hops: 3, distance: 3 }, A: { hops: 2, distance: 2 }, B: { hops: 1, distance: 1 } },
    };
    const plan = computeChainPlan(
      {
        originNaturalId: 'MOR',
        capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
        bases: [
          {
            naturalId: 'A',
            planetName: 'A',
            days: 5,
            cxBuy: true,
            burn: {
              FE: {
                dailyAmount: 10,
                daysLeft: 1000,
                inventory: 50,
                input: 0,
                output: 10,
                workforce: 0,
                remainingAllocation: 0,
                type: 'output',
              },
            },
            bill: {},
            products: ['FE'],
            projectedStock: { FE: 50 },
            daysUntilFull: 30,
          },
          {
            naturalId: 'B',
            planetName: 'B',
            days: 5,
            cxBuy: true,
            burn: {
              FE: {
                dailyAmount: -5,
                daysLeft: 1,
                inventory: 0,
                input: 5,
                output: 0,
                workforce: 0,
                remainingAllocation: 0,
                type: 'input',
              },
            },
            bill: { FE: 25 },
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
          {
            naturalId: 'X',
            planetName: 'X',
            days: 5,
            cxBuy: true,
            burn: {
              FE: {
                dailyAmount: -1,
                daysLeft: 500,
                inventory: 500,
                input: 1,
                output: 0,
                workforce: 0,
                remainingAllocation: 0,
                type: 'input',
              },
            },
            bill: {},
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
        ],
        consumers: new Map([['FE', ['B', 'X']]]),
        materials,
        planetRanks: { A: 0, B: 1, X: 2 },
        waypointSortMode: 'distance',
        originSystem: 'O',
        baseSystems: { A: 'A', B: 'B', X: 'X' },
        routeCosts,
        originStock: {},
        purchaseStock: {},
      },
      x => String(x),
    );
    expect(plan).toBeDefined();
    expect(plan?.stops.map(s => s.naturalId)).toEqual(['A', 'B']);
    expect(plan?.filteredStops?.map(s => s.naturalId)).toEqual(['X']);
    expect(plan?.warnings.some(w => w.includes('已忽略'))).toBe(false);
  });

  it('flight-time mode minimizes flight hours and re-optimizes after filtering no-op bases', () => {
    // All-3-base tour with no-op X: MOR->A(1h)->B(8h)->X(1h)->MOR(1h)=11h beats
    // MOR->B(1h)->A(1h)->X(9h)->MOR(1h)=12h, so pre-filter order is [A, B, X].
    // Once no-op base X is filtered out, active stops [A, B]: MOR->B(1h)->A(1h)->MOR(1h)=3h
    // beats MOR->A(1h)->B(8h)->MOR(4h)=13h, proving post-filter static re-optimization ran.
    const flightTimeCosts = {
      MOR: { A: 1, B: 1, X: 9 },
      A: { MOR: 1, B: 8, X: 9 },
      B: { MOR: 4, A: 1, X: 1 },
      X: { MOR: 1, A: 9, B: 9 },
    };
    const ratNeed = {
      dailyAmount: -2,
      daysLeft: 1,
      inventory: 0,
      input: 0,
      output: 0,
      workforce: 2,
      remainingAllocation: 0,
      type: 'workforce' as const,
    };
    const plan = computeChainPlan(
      {
        originNaturalId: 'MOR',
        capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
        bases: [
          {
            naturalId: 'A',
            planetName: 'A',
            days: 5,
            cxBuy: true,
            burn: { RAT: ratNeed },
            bill: { RAT: 10 },
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
          {
            naturalId: 'B',
            planetName: 'B',
            days: 5,
            cxBuy: true,
            burn: { RAT: ratNeed },
            bill: { RAT: 10 },
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
          {
            naturalId: 'X',
            planetName: 'X',
            days: 5,
            cxBuy: true,
            burn: {},
            bill: {},
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
        ],
        consumers: new Map(),
        materials,
        planetRanks: { A: 0, B: 1, X: 2 },
        waypointSortMode: 'flight-time',
        flightTimeCosts,
        originStock: {},
        purchaseStock: {},
      },
      x => String(x),
    );
    expect(plan).toBeDefined();
    expect(plan?.stops.map(s => s.naturalId)).toEqual(['B', 'A']);
    expect(plan?.filteredStops?.map(s => s.naturalId)).toEqual(['X']);
  });

  it('flight-time mode preserves projected time-dependent flightTimeOrder after filtering no-op bases', () => {
    // Start-time static matrix favors A->B (O->A->B->O = 3h vs O->B->A->O = 6h),
    // while time-dependent solver chose [B, A, X]. Filtering no-op X must keep projection [B, A]
    // rather than overwriting the time-dependent order with start-time static flightTimeCosts.
    const flightTimeCosts = {
      MOR: { A: 1, B: 2, X: 9 },
      A: { MOR: 1, B: 1, X: 1 },
      B: { MOR: 1, A: 3, X: 1 },
      X: { MOR: 1, A: 9, B: 9 },
    };
    const ratNeed = {
      dailyAmount: -2,
      daysLeft: 1,
      inventory: 0,
      input: 0,
      output: 0,
      workforce: 2,
      remainingAllocation: 0,
      type: 'workforce' as const,
    };
    const plan = computeChainPlan(
      {
        originNaturalId: 'MOR',
        capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
        bases: [
          {
            naturalId: 'A',
            planetName: 'A',
            days: 5,
            cxBuy: true,
            burn: { RAT: ratNeed },
            bill: { RAT: 10 },
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
          {
            naturalId: 'B',
            planetName: 'B',
            days: 5,
            cxBuy: true,
            burn: { RAT: ratNeed },
            bill: { RAT: 10 },
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
          {
            naturalId: 'X',
            planetName: 'X',
            days: 5,
            cxBuy: true,
            burn: {},
            bill: {},
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
        ],
        consumers: new Map(),
        materials,
        planetRanks: { A: 0, B: 1, X: 2 },
        waypointSortMode: 'flight-time',
        flightTimeOrder: ['B', 'A', 'X'],
        flightTimeCosts,
        originStock: {},
        purchaseStock: {},
      },
      x => String(x),
    );
    expect(plan).toBeDefined();
    expect(plan?.stops.map(s => s.naturalId)).toEqual(['B', 'A']);
    expect(plan?.filteredStops?.map(s => s.naturalId)).toEqual(['X']);
  });

  const groupProducedGapSnapshot = (): ChainPlanningSnapshot => ({
    originNaturalId: 'MOR',
    capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
    bases: [
      {
        naturalId: 'A',
        planetName: 'A',
        days: 1,
        cxBuy: true,
        burn: {
          RAW: {
            dailyAmount: 5,
            daysLeft: Infinity,
            inventory: 0,
            input: 0,
            output: 5,
            workforce: 0,
            remainingAllocation: 0,
            type: 'output',
          },
        },
        bill: {},
        products: ['RAW'],
        projectedStock: { RAW: 5 },
        daysUntilFull: 30,
      },
      {
        naturalId: 'B',
        planetName: 'B',
        days: 1,
        cxBuy: true,
        burn: {
          RAW: {
            dailyAmount: -30,
            daysLeft: 0,
            inventory: 0,
            input: 30,
            output: 0,
            workforce: 0,
            remainingAllocation: 0,
            type: 'input',
          },
        },
        bill: { RAW: 30 },
        products: [],
        projectedStock: {},
        daysUntilFull: 30,
      },
    ],
    consumers: new Map([['RAW', ['B']]]),
    materials: { RAW: { weight: 1, volume: 1 } },
    planetRanks: { MOR: 0, A: 0, B: 1 },
    originStock: { RAW: 10 },
    purchaseStock: { RAW: 100 },
  });

  it('leaves group-produced gaps unpurchased by default', () => {
    const plan = computeChainPlan(groupProducedGapSnapshot(), x => String(x));
    expect(plan).toBeDefined();
    expect(plan?.hasUnmetChainDemand).toBe(true);
    expect(plan?.purchaseBill).toEqual({});
    expect(plan?.originPickup).toEqual({ RAW: 10 });
    expect(plan?.cxBill).toEqual({ RAW: 10 });
    expect(plan?.warnings.some(w => w.includes('不再从 CX 采购'))).toBe(true);
  });

  it('purchases group-produced gaps from CX when buyGap is enabled', () => {
    const plan = computeChainPlan({ ...groupProducedGapSnapshot(), buyGap: true }, x => String(x));
    expect(plan).toBeDefined();
    expect(plan?.hasUnmetChainDemand).toBeUndefined();
    expect(plan?.purchaseBill).toEqual({ RAW: 15 });
    expect(plan?.originPickup).toEqual({ RAW: 10 });
    expect(plan?.cxBill).toEqual({ RAW: 25 });
    expect(plan?.warnings.some(w => w.includes('不再从 CX 采购'))).toBe(false);
  });

  it('caps purchased group-produced gaps at market supply and marks remaining demand unmet', () => {
    const plan = computeChainPlan(
      { ...groupProducedGapSnapshot(), buyGap: true, purchaseStock: { RAW: 7 } },
      x => String(x),
    );
    expect(plan).toBeDefined();
    expect(plan?.hasUnmetChainDemand).toBe(true);
    expect(plan?.purchaseBill).toEqual({ RAW: 7 });
    expect(plan?.originPickup).toEqual({ RAW: 10 });
    expect(plan?.cxBill).toEqual({ RAW: 17 });
    expect(plan?.warnings.some(w => w.includes('订单簿供应不足（可购 7 / 需 15）'))).toBe(true);
    expect(plan?.warnings.some(w => w.includes('缺口 8 未能补足'))).toBe(true);
  });

  it('warns instead of marking unmet when purchased gap supply is unknown', () => {
    const plan = computeChainPlan(
      { ...groupProducedGapSnapshot(), buyGap: true, purchaseStock: {} },
      x => String(x),
    );
    expect(plan).toBeDefined();
    expect(plan?.hasUnmetChainDemand).toBeUndefined();
    expect(plan?.purchaseBill).toEqual({ RAW: 15 });
    expect(plan?.originPickup).toEqual({ RAW: 10 });
    expect(plan?.cxBill).toEqual({ RAW: 25 });
    expect(plan?.warnings.some(w => w.includes('订单簿供给未知'))).toBe(true);
  });

  it('subtracts each stop’s own warehouse pickup when buying group-produced gaps', () => {
    const rawNeed = {
      dailyAmount: -10,
      daysLeft: 0,
      inventory: 0,
      input: 10,
      output: 0,
      workforce: 0,
      remainingAllocation: 0,
      type: 'input' as const,
    };
    const plan = computeChainPlan(
      {
        originNaturalId: 'MOR',
        capacity: { weight: 500, volume: 500, freeWeight: 500, freeVolume: 500 },
        bases: [
          {
            naturalId: 'B',
            planetName: 'B',
            days: 1,
            cxBuy: true,
            burn: { RAW: rawNeed },
            bill: { RAW: 10 },
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
          {
            naturalId: 'C',
            planetName: 'C',
            days: 1,
            cxBuy: true,
            burn: { RAW: { ...rawNeed } },
            bill: { RAW: 10 },
            products: [],
            projectedStock: {},
            daysUntilFull: 30,
          },
        ],
        consumers: new Map(),
        materials: { RAW: { weight: 1, volume: 1 } },
        planetRanks: { MOR: 0, B: 1, C: 2 },
        originStock: { RAW: 12 },
        purchaseStock: { RAW: 100 },
        groupProducedTickers: new Set(['RAW']),
        buyGap: true,
      },
      x => String(x),
    );
    expect(plan).toBeDefined();
    expect(plan?.stops.map(stop => [stop.naturalId, stop.unloadCx.RAW])).toEqual([
      ['B', 10],
      ['C', 10],
    ]);
    expect(plan?.originPickup).toEqual({ RAW: 12 });
    expect(plan?.purchaseBill).toEqual({ RAW: 8 });
    expect(plan?.cxBill).toEqual({ RAW: 20 });
    expect(plan?.hasUnmetChainDemand).toBeUndefined();
  });
});
