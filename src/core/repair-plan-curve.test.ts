import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  OPTIMAL_DAY_CAP,
  pickAltDay,
  pickOptimalDay,
  type ProfitPoint,
} from '@src/core/repair-plan-curve';

describe('core/repair-plan-curve', () => {
  const curveArb = fc
    .array(fc.double({ min: -1e6, max: 1e6, noNaN: true, noDefaultInfinity: true }), {
      minLength: 1,
      maxLength: 181,
    })
    .map<ProfitPoint[]>(profits => profits.map((profit, day) => ({ day, profit })));

  // Regression 1e5371f8: optimal and alt days never exceed OPTIMAL_DAY_CAP.
  it('pickOptimalDay respects OPTIMAL_DAY_CAP and maximizes finite profit within cap', () => {
    fc.assert(
      fc.property(curveArb, curve => {
        const best = pickOptimalDay(curve);
        expect(best).toBeDefined();
        expect(best!.day).toBeLessThanOrEqual(OPTIMAL_DAY_CAP);
        for (const p of curve) {
          if (p.day <= OPTIMAL_DAY_CAP && Number.isFinite(p.profit)) {
            expect(best!.profit).toBeGreaterThanOrEqual(p.profit);
          }
        }
      }),
    );
  });

  it('pickAltDay returns first local peak strictly after bestDay within OPTIMAL_DAY_CAP', () => {
    fc.assert(
      fc.property(curveArb, curve => {
        const best = pickOptimalDay(curve);
        if (best === undefined) {
          return;
        }
        const alt = pickAltDay(curve, best.day);
        if (alt === undefined) {
          return;
        }
        expect(alt).toBeGreaterThan(best.day);
        expect(alt).toBeLessThanOrEqual(OPTIMAL_DAY_CAP);
        const point = curve[alt];
        expect(point.profit).toBeGreaterThanOrEqual(curve[alt - 1].profit);
        expect(point.profit).toBeGreaterThanOrEqual(curve[alt + 1].profit);
      }),
    );
  });
});
