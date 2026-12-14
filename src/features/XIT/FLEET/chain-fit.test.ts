import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  pushItemsPrioritised,
  pushItemsProportional,
  type CargoItem,
  type CargoState,
} from '@src/features/XIT/FLEET/chain-fit';

describe('XIT/FLEET/chain-fit', () => {
  const matTable: Record<string, { weight: number; volume: number }> = {
    RAT: { weight: 0.21, volume: 0.1 },
    DW: { weight: 0.1, volume: 0.1 },
    FE: { weight: 0.5, volume: 0.2 },
    H2O: { weight: 0.1, volume: 0.15 },
    C: { weight: 0.12, volume: 0.3 },
  };
  const getWV = (ticker: string, amount: number) => ({
    weight: matTable[ticker].weight * amount,
    volume: matTable[ticker].volume * amount,
  });

  const itemArb = fc.record<CargoItem>({
    ticker: fc.constantFrom('RAT', 'DW', 'FE', 'H2O', 'C'),
    amount: fc.integer({ min: 1, max: 200 }),
    dest: fc.constantFrom('B1', 'B2', 'B3', 'B4'),
  });

  // Invariant: neither strategy ever exceeds ship weight or volume capacity.
  it('pushItemsProportional never exceeds capacity and preserves integer non-negative amounts', () => {
    fc.assert(
      fc.property(
        fc.array(itemArb, { maxLength: 15 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 500 }),
        (rawItems, freeW, freeV) => {
          const items = rawItems.map(x => ({ ...x }));
          const origAmounts = rawItems.map(x => x.amount);
          const state: CargoState = {
            weight: 0,
            volume: 0,
            free: { weight: freeW, volume: freeV },
            cargo: [],
          };
          const clipped = pushItemsProportional(items, state, getWV);
          expect(state.weight).toBeLessThanOrEqual(freeW + 1e-9);
          expect(state.volume).toBeLessThanOrEqual(freeV + 1e-9);
          for (let i = 0; i < items.length; i++) {
            expect(Number.isInteger(items[i].amount)).toBe(true);
            expect(items[i].amount).toBeGreaterThanOrEqual(0);
            expect(items[i].amount).toBeLessThanOrEqual(origAmounts[i]);
          }
          if (!clipped) {
            expect(items.map(x => x.amount)).toEqual(origAmounts);
          }
        },
      ),
    );
  });

  // Regression 140b4ca4: prioritised loading fills higher-priority destinations before lower-priority ones.
  it('pushItemsPrioritised never exceeds capacity and loads in priority order', () => {
    fc.assert(
      fc.property(
        fc.array(itemArb, { maxLength: 15 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 500 }),
        (rawItems, freeW, freeV) => {
          const items = rawItems.map(x => ({ ...x }));
          const state: CargoState = {
            weight: 0,
            volume: 0,
            free: { weight: freeW, volume: freeV },
            cargo: [],
          };
          const priority = { B1: 0, B2: 1, B3: 2, B4: 3 };
          pushItemsPrioritised(items, state, getWV, priority);
          expect(state.weight).toBeLessThanOrEqual(freeW + 1e-9);
          expect(state.volume).toBeLessThanOrEqual(freeV + 1e-9);
          for (let i = 1; i < state.cargo.length; i++) {
            const pPrev = priority[state.cargo[i - 1].dest as keyof typeof priority];
            const pCurr = priority[state.cargo[i].dest as keyof typeof priority];
            expect(pCurr).toBeGreaterThanOrEqual(pPrev);
          }
          for (const loaded of state.cargo) {
            expect(loaded.amount).toBeGreaterThan(0);
            expect(Number.isInteger(loaded.amount)).toBe(true);
          }
        },
      ),
    );
  });
});
