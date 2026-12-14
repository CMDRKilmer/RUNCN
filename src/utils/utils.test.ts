import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { clamp } from '@src/utils/clamp';
import { sum } from '@src/utils/sum';
import { sumBy } from '@src/utils/sum-by';
import { diffDays, diffHours } from '@src/utils/time-diff';
import {
  SHIP_CONDITION_DANGER_BELOW,
  SHIP_CONDITION_WARN_MAX,
  shipConditionLevel,
} from '@src/utils/ship-condition';
import { findWithQuery } from '@src/utils/find-with-query';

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

  it('shipConditionLevel partitions [0, 1] monotonically into danger / warn / ok', () => {
    const rank = { danger: 0, warn: 1, ok: 2 };
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        (c1, c2) => {
          const [lo, hi] = c1 <= c2 ? [c1, c2] : [c2, c1];
          expect(rank[shipConditionLevel(hi)]).toBeGreaterThanOrEqual(rank[shipConditionLevel(lo)]);
        },
      ),
    );
    expect(shipConditionLevel(SHIP_CONDITION_DANGER_BELOW - 0.001)).toBe('danger');
    expect(shipConditionLevel(SHIP_CONDITION_DANGER_BELOW)).toBe('warn');
    expect(shipConditionLevel(SHIP_CONDITION_WARN_MAX)).toBe('warn');
    expect(shipConditionLevel(SHIP_CONDITION_WARN_MAX + 0.001)).toBe('ok');
  });

  it('findWithQuery keeps include and exclude disjoint with no duplicates in include', () => {
    const dict: Record<string, string> = {
      rat: 'RAT',
      dw: 'DW',
      fe: 'FE',
      'lom palanka': 'LP',
    };
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom('rat', 'dw', 'fe', 'lom', 'palanka', 'not', 'unknown'), {
          maxLength: 10,
        }),
        tokens => {
          const res = findWithQuery(tokens.join(' '), term => dict[term]);
          expect(new Set(res.include).size).toBe(res.include.length);
          for (const item of res.include) {
            expect(res.exclude.has(item)).toBe(false);
          }
        },
      ),
    );
  });
});
