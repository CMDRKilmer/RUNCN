import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  calcItemsEstimatedTotal,
  computeUnitPrice,
  isValidDraftRow,
  resolveImportedTemplate,
  splitTotalPrice,
  type DraftItem,
} from '@src/features/XIT/CONTGEN/draft-pricing';

describe('XIT/CONTGEN/draft-pricing', () => {
  const rowArb = fc.record<DraftItem>({
    ticker: fc.oneof(
      fc.constant(''),
      fc.constant('   '),
      fc.constantFrom('RAT', 'DW', 'FE', 'H2O'),
    ),
    amount: fc.oneof(fc.integer({ min: -5, max: 500 }), fc.constant(0), fc.constant(NaN)),
    price: fc.option(fc.double({ min: -10, max: 1000, noNaN: true, noDefaultInfinity: true }), {
      nil: undefined,
    }),
  });

  // Regression f2536e64: invalid rows never affect estimated total or get mutated by splitTotalPrice.
  it('splitTotalPrice never mutates invalid rows and never mutates any row on failure', () => {
    fc.assert(
      fc.property(
        fc.array(rowArb, { maxLength: 10 }),
        fc.double({ min: -100, max: 1e6, noNaN: true, noDefaultInfinity: true }),
        (items, total) => {
          const snapshot = items.map(x => ({ ...x }));
          const res = splitTotalPrice(items, total);
          if (!res.ok) {
            expect(items).toEqual(snapshot);
            return;
          }
          expect(res.unit).toBeGreaterThan(0);
          expect(res.validCount).toBe(items.filter(isValidDraftRow).length);
          expect(res.sum).toBeCloseTo(calcItemsEstimatedTotal(items), 9);
          for (let i = 0; i < items.length; i++) {
            if (!isValidDraftRow(snapshot[i])) {
              expect(items[i]).toEqual(snapshot[i]);
            }
          }
        },
      ),
    );
  });

  it('computeUnitPrice rounds to 2 decimals and handles non-positive amounts safely', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1e7, noNaN: true, noDefaultInfinity: true }),
        fc.integer({ min: -10, max: 10000 }),
        (total, amount) => {
          const unit = computeUnitPrice(total, amount);
          expect(Number.isFinite(unit)).toBe(true);
          expect(unit).toBeGreaterThanOrEqual(0);
          const tol = Math.max(1e-7, Number.EPSILON * Math.abs(unit * 100) * 4);
          expect(Math.abs(unit * 100 - Math.round(unit * 100))).toBeLessThan(tol);
        },
      ),
    );
  });

  it('resolveImportedTemplate only returns BUY/SELL/SHIP when allowTemplateSwitch is true', () => {
    fc.assert(
      fc.property(fc.anything(), fc.boolean(), (raw, allow) => {
        const res = resolveImportedTemplate(raw, allow);
        if (!allow) {
          expect(res).toBeUndefined();
        } else if (res !== undefined) {
          expect(['BUY', 'SELL', 'SHIP']).toContain(res);
        }
      }),
    );
  });
});
