import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  applyCapping,
  computeHappiness,
  computeNeeded,
  HAPPINESS_WEIGHTS,
  LEVELS,
  NEEDS,
  type Need,
  type WorkforceLevel,
} from '@src/features/XIT/GOVH/govh-model';

describe('XIT/GOVH/govh-model', () => {
  it('HAPPINESS_WEIGHTS rows sum to 1 for every workforce level', () => {
    for (const level of LEVELS) {
      const total = NEEDS.reduce((s, n) => s + HAPPINESS_WEIGHTS[level][n], 0);
      expect(total).toBeCloseTo(1, 10);
    }
  });

  // Invariant: applyCapping enforces 4-tier hierarchy, never increases values, and is idempotent.
  it('applyCapping is idempotent, non-increasing, and enforces tier hierarchy', () => {
    const rawArb = fc.record<Record<Need, number>>({
      LIFE_SUPPORT: fc.double({ min: 0, max: 1.5, noNaN: true }),
      SAFETY: fc.double({ min: 0, max: 1.5, noNaN: true }),
      HEALTH: fc.double({ min: 0, max: 1.5, noNaN: true }),
      COMFORT: fc.double({ min: 0, max: 1.5, noNaN: true }),
      CULTURE: fc.double({ min: 0, max: 1.5, noNaN: true }),
      EDUCATION: fc.double({ min: 0, max: 1.5, noNaN: true }),
    });

    fc.assert(
      fc.property(rawArb, raw => {
        const once = applyCapping(raw).fulfillment;
        const twice = applyCapping(once).fulfillment;
        for (const need of NEEDS) {
          expect(once[need]).toBeLessThanOrEqual(raw[need] + 1e-12);
          expect(once[need]).toBeGreaterThanOrEqual(0);
          expect(twice[need]).toBeCloseTo(once[need], 12);
        }
        const happy = computeHappiness(once);
        for (const level of LEVELS) {
          expect(happy[level]).toBeGreaterThanOrEqual(0);
          expect(happy[level]).toBeLessThanOrEqual(1);
        }
        expect(once.SAFETY).toBeLessThanOrEqual(once.LIFE_SUPPORT + 1e-12);
        expect(once.HEALTH).toBeLessThanOrEqual(once.LIFE_SUPPORT + 1e-12);
        const tier1Min = Math.min(once.SAFETY, once.HEALTH);
        expect(once.COMFORT).toBeLessThanOrEqual(tier1Min + 1e-12);
        expect(once.CULTURE).toBeLessThanOrEqual(tier1Min + 1e-12);
        const tier2Min = Math.min(once.COMFORT, once.CULTURE);
        expect(once.EDUCATION).toBeLessThanOrEqual(tier2Min + 1e-12);
      }),
    );
  });

  it('computeNeeded is non-negative and additive in population', () => {
    const popArb = fc.record<Record<WorkforceLevel, number>>({
      PIONEER: fc.integer({ min: 0, max: 2000 }),
      SETTLER: fc.integer({ min: 0, max: 2000 }),
      TECHNICIAN: fc.integer({ min: 0, max: 2000 }),
      ENGINEER: fc.integer({ min: 0, max: 2000 }),
      SCIENTIST: fc.integer({ min: 0, max: 2000 }),
    });

    fc.assert(
      fc.property(popArb, popArb, (p1, p2) => {
        const sumPop = Object.fromEntries(LEVELS.map(l => [l, p1[l] + p2[l]])) as Record<
          WorkforceLevel,
          number
        >;
        const n1 = computeNeeded(p1);
        const n2 = computeNeeded(p2);
        const nSum = computeNeeded(sumPop);
        for (const need of NEEDS) {
          expect(n1[need]).toBeGreaterThanOrEqual(0);
          expect(nSum[need]).toBeCloseTo(n1[need] + n2[need], 9);
        }
      }),
    );
  });
});
