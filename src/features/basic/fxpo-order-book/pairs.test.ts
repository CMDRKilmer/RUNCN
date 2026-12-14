import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { PAIRS, resolvePair, splitPair } from '@src/features/basic/fxpo-order-book/pairs';

describe('fxpo-order-book/pairs', () => {
  // Regression 53f900e7: base currency must always sort lexicographically after quote currency.
  it('every canonical pair has base > quote lexicographically', () => {
    for (const pair of PAIRS) {
      const { base, quote } = splitPair(pair);
      expect(base > quote).toBe(true);
    }
  });

  // Regression 5a31e57d: resolvePair always returns a valid canonical Pair and is idempotent.
  it('resolvePair always returns a canonical Pair and is idempotent', () => {
    fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 10 }), { maxLength: 4 }), params => {
        const resolved = resolvePair(params);
        expect(PAIRS).toContain(resolved);
        expect(resolvePair([resolved])).toBe(resolved);
        expect(resolvePair(resolved.split('/'))).toBe(resolved);
      }),
    );
  });

  it('resolvePair maps legacy reversed pairs to their canonical direction', () => {
    expect(resolvePair(['ICA', 'NCC'])).toBe('NCC/ICA');
    expect(resolvePair(['ICA/NCC'])).toBe('NCC/ICA');
    expect(resolvePair(['aic/cis'])).toBe('CIS/AIC');
  });

  it('single valid currency resolves to a pair containing that currency, preferring base', () => {
    for (const code of ['NCC', 'ICA', 'CIS', 'AIC']) {
      const pair = resolvePair([code]);
      const { base, quote } = splitPair(pair);
      expect([base, quote]).toContain(code);
      if (PAIRS.some(p => splitPair(p).base === code)) {
        expect(base).toBe(code);
      }
    }
  });
});
