import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

vi.mock('@src/features/XIT/CART/cbuy-inventory', () => ({
  getExchangeWarehouseInventory: () => ({}),
  isCbuyInventoryReady: () => true,
}));

import {
  applyCxDeduction,
  collectCxTransfers,
  deductCxInventory,
  type CxTransferRequest,
} from '@src/features/XIT/BPC/bp-inventory';

describe('XIT/BPC/bp-inventory', () => {
  const tickerArb = fc.constantFrom('RAT', 'DW', 'FE', 'H2O', 'AL');
  const exchanges = ['AI1', 'CI1', 'IC1', 'NC1'] as const;

  // Regression d43c0571, 7b87d648: conservation law gross === deducted + remaining,
  // and deducted never exceeds available stock across all exchanges.
  it('conserves gross = deducted + remaining and never over-deducts any exchange', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.record({ ticker: tickerArb, amount: fc.integer({ min: 0, max: 500 }) }), {
          selector: x => x.ticker,
        }),
        fc.record({
          AI1: fc.dictionary(tickerArb, fc.integer({ min: 0, max: 300 })),
          CI1: fc.dictionary(tickerArb, fc.integer({ min: 0, max: 300 })),
          IC1: fc.dictionary(tickerArb, fc.integer({ min: 0, max: 300 })),
          NC1: fc.dictionary(tickerArb, fc.integer({ min: 0, max: 300 })),
        }),
        (needs, inventories) => {
          const deductions = deductCxInventory(needs, inventories);
          for (const need of needs) {
            const d = deductions.get(need.ticker)!;
            expect(d.gross).toBe(need.amount);
            expect(d.deducted + d.remaining).toBe(d.gross);
            const sumEx = d.byExchange.reduce((s, e) => s + e.amount, 0);
            expect(sumEx).toBe(d.deducted);
            for (const e of d.byExchange) {
              expect(e.amount).toBeGreaterThan(0);
              expect(e.amount).toBeLessThanOrEqual(
                inventories[e.code as keyof typeof inventories][need.ticker] ?? 0,
              );
            }
          }
          const applied = applyCxDeduction(needs, deductions);
          for (const item of applied) {
            expect(item.amount).toBeGreaterThan(0);
            expect(item.amount).toBe(deductions.get(item.ticker)!.remaining);
          }
        },
      ),
    );
  });

  // Regression f28a4936: duplicate transfer requests for the same ticker only count stock deduction once.
  it('collectCxTransfers counts stock deduction at most once per ticker across split requests', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 10, max: 200 }),
        fc.integer({ min: 1, max: 150 }),
        fc.integer({ min: 1, max: 5 }),
        (gross, stock, splits) => {
          const inventories = { AI1: { RAT: stock } };
          const deductions = deductCxInventory([{ ticker: 'RAT', amount: gross }], inventories);
          const d = deductions.get('RAT')!;
          const perSplit = Math.floor(d.remaining / splits);
          const extra = d.remaining - perSplit * splits;
          const requests: CxTransferRequest[] = Array.from({ length: splits }, (_, i) => ({
            ticker: 'RAT',
            remaining: perSplit + (i === 0 ? extra : 0),
            buyExchange: exchanges[i % exchanges.length],
          }));
          const transfers = collectCxTransfers(requests, deductions);
          let totalMoved = 0;
          for (const bucket of transfers.values()) {
            totalMoved += bucket.RAT ?? 0;
          }
          expect(totalMoved).toBe(gross);
        },
      ),
    );
  });
});
