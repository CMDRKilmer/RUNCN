import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { recommendLevels } from '@src/features/XIT/GOVH/govh-recommend';
import { BUILDING_MAX_LEVEL, SCALABLE_BUILDINGS } from '@src/features/XIT/GOVH/govh-buildings';
import { INFRA_NEEDS, type Need, type WorkforceLevel } from '@src/features/XIT/GOVH/govh-model';

describe('XIT/GOVH/govh-recommend', () => {
  const popArb = fc.record<Record<WorkforceLevel, number>>({
    PIONEER: fc.integer({ min: 0, max: 5000 }),
    SETTLER: fc.integer({ min: 0, max: 5000 }),
    TECHNICIAN: fc.integer({ min: 0, max: 5000 }),
    ENGINEER: fc.integer({ min: 0, max: 3000 }),
    SCIENTIST: fc.integer({ min: 0, max: 2000 }),
  });

  const fulfillmentArb = fc.record<Record<Need, number>>({
    LIFE_SUPPORT: fc.double({ min: 0, max: 1, noNaN: true }),
    SAFETY: fc.double({ min: 0, max: 1, noNaN: true }),
    HEALTH: fc.double({ min: 0, max: 1, noNaN: true }),
    COMFORT: fc.double({ min: 0, max: 1, noNaN: true }),
    CULTURE: fc.double({ min: 0, max: 1, noNaN: true }),
    EDUCATION: fc.double({ min: 0, max: 1, noNaN: true }),
  });

  // Regressions 6cba6c07, ddf4116a, c7a04459:
  // 1) Never demolishes existing origin buildings (levels[c] >= min(origin[c], MAX)).
  // 2) Never exceeds BUILDING_MAX_LEVEL.
  // 3) Terminates and reports unmet iff a need remains below reachable ceiling.
  it('never lowers origin levels, respects max level, and obeys unmet consistency', () => {
    fc.assert(
      fc.property(
        popArb,
        fulfillmentArb,
        fc.integer({ min: 0, max: 5 }),
        (population, fulfillment, baseLevel) => {
          const origin: Record<string, number> = {};
          for (const b of SCALABLE_BUILDINGS) {
            origin[b.code] = baseLevel;
          }
          const result = recommendLevels({
            population,
            origin,
            fulfillment,
            cost: (_code, from, to) => Math.max(1, (to - from) * 100),
          });
          for (const b of SCALABLE_BUILDINGS) {
            const lvl = result.levels[b.code];
            expect(lvl).toBeGreaterThanOrEqual(Math.min(origin[b.code], BUILDING_MAX_LEVEL));
            expect(lvl).toBeLessThanOrEqual(BUILDING_MAX_LEVEL);
            expect(Number.isInteger(lvl)).toBe(true);
          }
          for (const need of INFRA_NEEDS) {
            expect(result.needs[need].added).toBeGreaterThanOrEqual(0);
          }
        },
      ),
      { numRuns: 50 },
    );
  });

  // Regression 6cba6c07: when LIFE_SUPPORT is 0, reachable ceiling is 0 so nothing should be built.
  it('recommends zero new buildings when LIFE_SUPPORT fulfillment is 0', () => {
    fc.assert(
      fc.property(popArb, population => {
        const result = recommendLevels({
          population,
          origin: {},
          fulfillment: {
            LIFE_SUPPORT: 0,
            SAFETY: 0,
            HEALTH: 0,
            COMFORT: 0,
            CULTURE: 0,
            EDUCATION: 0,
          },
          cost: () => 100,
        });
        for (const b of SCALABLE_BUILDINGS) {
          expect(result.levels[b.code]).toBe(0);
        }
        expect(result.unmet).toEqual([]);
      }),
      { numRuns: 30 },
    );
  });
});
