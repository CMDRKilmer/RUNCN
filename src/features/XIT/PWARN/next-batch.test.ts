import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { findNextBatchShortages } from '@src/features/XIT/PWARN/next-batch';

describe('XIT/PWARN/next-batch', () => {
  const makeLine = (
    id: string,
    capacity: number,
    orders: Partial<PrunApi.ProductionOrder>[],
  ): PrunApi.ProductionLine =>
    ({
      id,
      capacity,
      orders: orders.map(o => ({
        started: null,
        halted: false,
        recurring: false,
        completion: null,
        duration: null,
        inputs: [],
        outputs: [],
        ...o,
      })),
    }) as unknown as PrunApi.ProductionLine;

  // Regression 4af4791d: missing amounts are strictly positive and never exceed needed.
  it('shortage missing amounts are in (0, needed] and zero when stock covers all inputs', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 500 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 0, max: 500 }),
        (stockAmt, neededAmt, outputAmt) => {
          const line = makeLine('L1', 1, [
            {
              started: { timestamp: 1000 },
              completion: { timestamp: 2000 },
              outputs: [
                {
                  material: { ticker: 'RAT' } as PrunApi.Material,
                  amount: outputAmt,
                  value: { amount: 0, currency: 'CIS' },
                },
              ],
              inputs: [],
            },
            {
              started: null,
              inputs: [
                {
                  material: { ticker: 'RAT' } as PrunApi.Material,
                  amount: neededAmt,
                  value: { amount: 0, currency: 'CIS' },
                },
              ],
              outputs: [],
            },
          ]);
          const shortages = findNextBatchShortages([line], new Map([['RAT', stockAmt]]), 1500);
          if (stockAmt + outputAmt >= neededAmt) {
            expect(shortages).toEqual([]);
          } else {
            expect(shortages).toHaveLength(1);
            const item = shortages[0].materials[0];
            expect(item.needed).toBe(neededAmt);
            expect(item.missing).toBe(neededAmt - stockAmt - outputAmt);
            expect(item.missing).toBeGreaterThan(0);
            expect(item.missing).toBeLessThanOrEqual(item.needed);
          }
        },
      ),
    );
  });
});
