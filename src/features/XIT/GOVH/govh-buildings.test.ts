import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  BUILDING_MAX_LEVEL,
  computeBuildMaterials,
  levelCost,
  SCALABLE_BUILDINGS,
  WAREHOUSE_MAX_LEVEL,
  warehouseFactor,
} from '@src/features/XIT/GOVH/govh-buildings';

function powBigInt(base: bigint, exp: number): bigint {
  let result = BigInt(1);
  for (let i = 0; i < exp; i++) {
    result *= base;
  }
  return result;
}

describe('XIT/GOVH/govh-buildings', () => {
  // Regression 2e57e745: exact integer decimal rounding matches BigInt exact arithmetic,
  // and level-by-level cost is strictly additive across intermediate levels.
  it('levelCost is additive across split upgrades and matches exact BigInt half-up rounding', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 0, max: BUILDING_MAX_LEVEL }),
        fc.integer({ min: 0, max: BUILDING_MAX_LEVEL }),
        fc.integer({ min: 0, max: BUILDING_MAX_LEVEL }),
        (base, x, y, z) => {
          const [a, b, c] = [x, y, z].sort((u, v) => u - v);
          expect(levelCost(base, a, c)).toBe(levelCost(base, a, b) + levelCost(base, b, c));
          expect(levelCost(base, a, a)).toBe(0);

          let exact = BigInt(0);
          for (let lvl = a + 1; lvl <= c; lvl++) {
            const num = BigInt(base) * powBigInt(BigInt(23), lvl - 1);
            const den = powBigInt(BigInt(20), lvl - 1);
            exact += (BigInt(2) * num + den) / (BigInt(2) * den);
          }
          expect(levelCost(base, a, c)).toBe(Number(exact));
        },
      ),
    );
  });

  it('warehouseFactor is additive across split upgrades', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: WAREHOUSE_MAX_LEVEL }),
        fc.integer({ min: 0, max: WAREHOUSE_MAX_LEVEL }),
        fc.integer({ min: 0, max: WAREHOUSE_MAX_LEVEL }),
        (x, y, z) => {
          const [a, b, c] = [x, y, z].sort((u, v) => u - v);
          expect(warehouseFactor(a, c)).toBe(warehouseFactor(a, b) + warehouseFactor(b, c));
        },
      ),
    );
  });

  it('computeBuildMaterials returns empty when startLevels >= levels and no projects selected', () => {
    const levels = Object.fromEntries(SCALABLE_BUILDINGS.map(b => [b.code, 5]));
    expect(
      computeBuildMaterials({
        projects: [],
        levels,
        startLevels: levels,
        warehouseLevel: 4,
        startWarehouseLevel: 4,
      }),
    ).toEqual({});
  });
});
