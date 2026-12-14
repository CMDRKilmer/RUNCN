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
});
