import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { clamp } from '@src/utils/clamp';
import { sum } from '@src/utils/sum';
import { sumBy } from '@src/utils/sum-by';
import { diffDays, diffHours } from '@src/utils/time-diff';

describe('utils/math-and-time', () => {
  it('clamp always lies within [min, max] and is idempotent', () => {
    fc.assert(
      fc.property(
        fc.double({ min: -1e6, max: 1e6, noNaN: true }),
        fc.double({ min: -1e6, max: 1e6, noNaN: true }),
        fc.double({ min: -1e6, max: 1e6, noNaN: true }),
        (val, a, b) => {
          const [min, max] = a <= b ? [a, b] : [b, a];
          const c = clamp(val, min, max);
          expect(c).toBeGreaterThanOrEqual(min);
          expect(c).toBeLessThanOrEqual(max);
          expect(clamp(c, min, max)).toBe(c);
        },
      ),
    );
  });

  it('sum and sumBy propagate undefined and otherwise sum accurately', () => {
    fc.assert(
      fc.property(
        fc.array(fc.option(fc.integer({ min: -1000, max: 1000 }), { nil: undefined })),
        arr => {
          const hasUndef = arr.some(x => x === undefined);
          const s = sum(...arr);
          const sb = sumBy(arr, x => x);
          if (hasUndef) {
            expect(s).toBeUndefined();
            expect(sb).toBeUndefined();
          } else {
            const expected = (arr as number[]).reduce((a, b) => a + b, 0);
            expect(s).toBe(expected);
            expect(sb).toBe(expected);
          }
        },
      ),
    );
  });

  it('diffDays and diffHours are antisymmetric under swap (from, to)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1e12 }),
        fc.integer({ min: 0, max: 1e12 }),
        (from, to) => {
          expect(diffDays(from, to, false) + diffDays(to, from, false)).toBe(0);
          expect(diffHours(from, to, false) + diffHours(to, from, false)).toBe(0);
        },
      ),
    );
  });
});
