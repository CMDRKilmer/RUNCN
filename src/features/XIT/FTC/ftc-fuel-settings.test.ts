import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

vi.mock('@src/utils/persisted-ref', () => ({
  persistedRef: <T>(_key: string, initial: T) => ({ value: initial }),
}));

import { ftcRouteKey } from '@src/features/XIT/FTC/ftc-fuel-settings';

describe('XIT/FTC/ftc-fuel-settings', () => {
  const idArb = fc.stringMatching(/^[A-Za-z0-9-]{2,10}$/);

  // Regression 4477b72e: route keys normalize endpoint case/whitespace and isolate
  // different ships, endpoints, and gateway modes.
  it('ftcRouteKey is case/whitespace invariant on endpoints and injective across route fields', () => {
    fc.assert(
      fc.property(idArb, idArb, idArb, fc.boolean(), (ship, from, to, useGw) => {
        const k1 = ftcRouteKey(ship, from, to, useGw);
        const k2 = ftcRouteKey(ship, `  ${from.toLowerCase()} `, ` ${to.toUpperCase()}  `, useGw);
        expect(k1).toBe(k2);
        expect(ftcRouteKey(ship, from, to, !useGw)).not.toBe(k1);
      }),
    );
  });
});
