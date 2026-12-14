import { describe, expect, it, vi } from 'vitest';
import fc from 'fast-check';

const mockState = {
  stlCap: 500,
  ftlCap: 400,
  stlRemaining: 500,
  ftlRemaining: 400,
  legCalls: [] as { stlFuel?: number; ftlFuel?: number }[],
  legUses: [] as { stlFuel: number; ftlFuel: number }[],
};

vi.mock('@src/features/XIT/FTC/ftc-compute', () => ({
  blueprintInfoFor: () => ({ stlFuelCapacity: mockState.stlCap }),
  shipFuelRemainingFor: () => ({
    stlCap: mockState.stlCap,
    ftlCap: mockState.ftlCap,
    stlRemaining: mockState.stlRemaining,
    ftlRemaining: mockState.ftlRemaining,
  }),
}));

vi.mock('@src/features/XIT/FTC/formula-plan', () => ({
  planFormulaFlight: async (req: { stlFuel?: number; ftlFuel?: number }) => {
    const idx = mockState.legCalls.length;
    mockState.legCalls.push({ stlFuel: req.stlFuel, ftlFuel: req.ftlFuel });
    const use = mockState.legUses[idx] ?? { stlFuel: 50, ftlFuel: 20 };
    return {
      ok: true,
      best: {
        fuel: 0.25,
        reactor: 0.5,
        reactorRelevant: true,
        totalHours: 10,
        stlFuel: use.stlFuel,
        ftlFuel: use.ftlFuel,
        extrapolatedRoute: false,
      },
    };
  },
}));

vi.mock('@src/features/XIT/FLEET/native-route-btf', () => ({
  measureNativeRouteFuel: async () => undefined,
}));

import { computeNativeRouteFuel } from '@src/features/XIT/FLEET/native-route-fuel';
import {
  DEFAULT_WAYPOINT_FUEL_PERCENT,
  type NativeWaypoint,
} from '@src/features/XIT/FLEET/native-route-plan';
import type { ShipChainPlan } from '@src/features/XIT/FLEET/chain-allocation';

describe('XIT/FLEET/native-route-fuel', () => {
  // Regressions 1d735836, bc4899a4: fuel propagates leg-by-leg and resets to capacity only on refuel steps.
  it('propagates STL and FTL remaining fuel across legs and resets on refuel steps', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 200, max: 1000 }),
        fc.integer({ min: 200, max: 1000 }),
        fc.array(
          fc.record({
            stlFuel: fc.integer({ min: 10, max: 120 }),
            ftlFuel: fc.integer({ min: 0, max: 120 }),
            refuelBefore: fc.boolean(),
          }),
          { minLength: 2, maxLength: 5 },
        ),
        async (stlCap, ftlCap, legSpecs) => {
          mockState.stlCap = stlCap;
          mockState.ftlCap = ftlCap;
          mockState.stlRemaining = Math.floor(stlCap / 2);
          mockState.ftlRemaining = Math.floor(ftlCap / 2);
          mockState.legCalls = [];
          mockState.legUses = legSpecs.map(l => ({ stlFuel: l.stlFuel, ftlFuel: l.ftlFuel }));

          const waypoints: NativeWaypoint[] = [
            {
              location: 'W0',
              steps: legSpecs[0].refuelBefore
                ? [
                    { kind: 'refuel', tank: 'STL' },
                    { kind: 'refuel', tank: 'FTL' },
                  ]
                : [],
            },
            ...legSpecs.map((spec, i) => ({
              location: `W${i + 1}`,
              steps:
                i + 1 < legSpecs.length && legSpecs[i + 1].refuelBefore
                  ? [
                      { kind: 'refuel' as const, tank: 'STL' as const },
                      { kind: 'refuel' as const, tank: 'FTL' as const },
                    ]
                  : [],
            })),
          ];

          const candidate = {
            ship: { ship: { registration: 'TST-01' } },
            plan: {
              stops: [],
              cxBill: {},
              finalUnload: {},
              loadOnDeparture: { weight: 0, volume: 0 },
              loadOnReturn: { weight: 0, volume: 0 },
            },
          } as unknown as ShipChainPlan;

          const res = await computeNativeRouteFuel(
            candidate,
            waypoints,
            new AbortController().signal,
            () => {},
          );

          expect(res.legs).toHaveLength(waypoints.length);
          expect(res.legs[0]).toEqual({ fuelPercent: DEFAULT_WAYPOINT_FUEL_PERCENT });

          let expectedStl = mockState.stlRemaining;
          let expectedFtl = mockState.ftlRemaining;
          for (let i = 0; i < legSpecs.length; i++) {
            if (legSpecs[i].refuelBefore) {
              expectedStl = stlCap;
              expectedFtl = ftlCap;
            }
            expect(mockState.legCalls[i]).toEqual({ stlFuel: expectedStl, ftlFuel: expectedFtl });
            expectedStl = Math.max(0, expectedStl - legSpecs[i].stlFuel);
            expectedFtl = Math.max(0, expectedFtl - legSpecs[i].ftlFuel);
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});
