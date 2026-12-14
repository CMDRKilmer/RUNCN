import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

const mockData = {
  lines: [] as PrunApi.ProductionLine[],
  workforce: undefined as PrunApi.Workforce | undefined,
  prices: {} as Record<string, number>,
};

vi.mock('@src/infrastructure/prun-api/data/production', () => ({
  productionStore: { getBySiteId: () => mockData.lines },
}));
vi.mock('@src/infrastructure/prun-api/data/workforces', () => ({
  workforcesStore: { getById: () => mockData.workforce },
}));
vi.mock('@src/infrastructure/fio/cx', () => ({
  getPrice: (ticker: string) => mockData.prices[ticker],
  sumMaterialAmountPrice: (amounts: PrunApi.MaterialAmount[]) =>
    amounts.reduce((s, a) => s + a.amount * (mockData.prices[a.material.ticker] ?? 0), 0),
}));
vi.mock('@src/core/buildings', () => ({
  calcBuildingCondition: () => 1,
  calcBuildingMarketValue: () => 0,
  getBuildingBuildMaterials: () => [],
  isRepairableBuilding: () => false,
}));
vi.mock('@src/infrastructure/prun-api/data/sites', () => ({
  getBuildingLastRepair: () => 0,
}));
vi.mock('@src/utils/dayjs', () => ({
  timestampEachMinute: { value: 1_700_000_000_000 },
}));

import { calculateSiteProfitabilityDetail } from '@src/core/profitability';

describe('core/profitability', () => {
  // Accounting identities: profit === revenue - cost, cost === workforceCost + materialCost + repairs,
  // and margin === profit / revenue when revenue > 0.
  it('satisfies core accounting identities for arbitrary recurring production orders', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 24 }),
        (inAmt, outAmt, inPrice, outPrice, hours) => {
          mockData.prices = { FE: inPrice, AL: outPrice };
          mockData.workforce = {
            siteId: 'S1',
            workforces: [],
          } as unknown as PrunApi.Workforce;
          mockData.lines = [
            {
              id: 'L1',
              type: 'SME',
              capacity: 1,
              efficiency: 1,
              condition: 1,
              productionFee: { amount: 0, currency: 'CIS' },
              orders: [
                {
                  id: 'O1',
                  recurring: true,
                  started: null,
                  halted: false,
                  duration: { millis: hours * 3_600_000 },
                  inputs: [{ material: { ticker: 'FE' }, amount: inAmt }],
                  outputs: [{ material: { ticker: 'AL' }, amount: outAmt }],
                  productionFee: { amount: 0, currency: 'CIS' },
                },
              ],
            } as unknown as PrunApi.ProductionLine,
          ];

          const site = {
            siteId: 'S1',
            address: { lines: [{ entity: { naturalId: 'OT-580b', name: 'Montem' } }] },
            platforms: [],
          } as unknown as PrunApi.Site;

          const detail = calculateSiteProfitabilityDetail(site);
          expect(detail).toBeDefined();
          if (detail === undefined) {
            return;
          }
          expect(detail.cost).toBeCloseTo(
            detail.workforceCost + detail.materialCost + detail.repairs,
            6,
          );
          expect(detail.profit).toBeCloseTo(detail.revenue - detail.cost, 6);
          if (detail.revenue > 0) {
            expect(detail.margin).toBeCloseTo(detail.profit / detail.revenue, 6);
          }
          const runsPerDay = 24 / hours;
          expect(detail.revenue).toBeCloseTo(outAmt * outPrice * runsPerDay, 6);
          expect(detail.materialCost).toBeCloseTo(inAmt * inPrice * runsPerDay, 6);
        },
      ),
      { numRuns: 50 },
    );
  });
});
