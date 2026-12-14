import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { binarySearch } from '@src/utils/binary-search';

describe('binarySearch', () => {
  // Invariant: returns the lower bound — the first index whose key is >= value.
  it('returns the lower bound of a sorted array', () => {
    fc.assert(
      fc.property(fc.array(fc.integer()), fc.integer(), (raw, value) => {
        const items = [...raw].sort((a, b) => a - b);
        const index = binarySearch(value, items, x => x);
        expect(index).toBeGreaterThanOrEqual(0);
        expect(index).toBeLessThanOrEqual(items.length);
        for (let i = 0; i < index; i++) {
          expect(items[i]).toBeLessThan(value);
        }
        for (let i = index; i < items.length; i++) {
          expect(items[i]).toBeGreaterThanOrEqual(value);
        }
      }),
    );
  });
});
