import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  cycleDelivery,
  cycleNetAmount,
  fuelPerRound,
  fullLoadUsableDays,
  loopEligibility,
  loopRecurringBill,
  loopStockingBill,
  loopStockingRounds,
  loopSupplyDays,
  MIN_LOOP_SUPPLY_DAYS,
  netDailyBundle,
  roundBill,
  stockingRoundsMax,
  sustainRounds,
} from '@src/features/XIT/FLEET/native-route-loop';

describe('XIT/FLEET/native-route-loop', () => {
  // Regression ef1c5b2a: loop supply days round up to whole days with floor MIN_LOOP_SUPPLY_DAYS.
  it('loopSupplyDays is always an integer >= MIN_LOOP_SUPPLY_DAYS and covers flightHours', () => {
    fc.assert(
      fc.property(fc.double({ min: 0, max: 1000, noNaN: true, noDefaultInfinity: true }), hours => {
        const days = loopSupplyDays(hours);
        expect(Number.isInteger(days)).toBe(true);
        expect(days).toBeGreaterThanOrEqual(MIN_LOOP_SUPPLY_DAYS);
        expect(days * 24).toBeGreaterThanOrEqual(hours - 1e-9);
      }),
    );
  });

  // Regression d8eb4d28: self-sufficient bases (output >= input + workforce) never report a shortfall.
  it('cycleDelivery is 0 whenever output >= input + workforce', () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 500, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 500, noNaN: true, noDefaultInfinity: true }),
        fc.double({ min: 0, max: 500, noNaN: true, noDefaultInfinity: true }),
        fc.integer({ min: 1, max: 30 }),
        (input, workforce, extraOut, days) => {
          const output = input + workforce + extraOut;
          expect(cycleNetAmount({ input, workforce, output }, days)).toBeLessThanOrEqual(1e-9);
          expect(cycleDelivery({ input, workforce, output }, days)).toBe(0);
        },
      ),
    );
  });

  // Regression c7c7d498: missing material dimensions yields undefined rather than under-counting.
  it('netDailyBundle returns undefined when any net-consumed material lacks dimensions', () => {
    const bundle = netDailyBundle({ RAT: { input: 10, workforce: 5, output: 0 } }, () => undefined);
    expect(bundle).toBeUndefined();
    const selfSufficient = netDailyBundle(
      { RAT: { input: 10, workforce: 5, output: 20 } },
      () => undefined,
    );
    expect(selfSufficient).toEqual({ weight: 0, volume: 0 });
  });

  it('stockingRoundsMax ensures N rounds fit in capacity when first round fits', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 5000 }),
        fc.integer({ min: 100, max: 5000 }),
        fc.integer({ min: 1, max: 500 }),
        fc.integer({ min: 1, max: 500 }),
        (capW, capV, cycW, cycV) => {
          const cap = { weight: capW, volume: capV };
          const cyc = { weight: cycW, volume: cycV };
          const n = stockingRoundsMax(cap, cyc, cyc);
          expect(n).toBeGreaterThanOrEqual(1);
          if (cycW <= capW && cycV <= capV) {
            expect(n * cycW).toBeLessThanOrEqual(capW);
            expect(n * cycV).toBeLessThanOrEqual(capV);
            expect((n + 1) * cycW > capW || (n + 1) * cycV > capV).toBe(true);
          }
        },
      ),
    );
  });

  it('loopStockingRounds is consistent with loopStockingBill', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 100 }),
        fc.integer({ min: 0, max: 100 }),
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 1, max: 10 }),
        (cargoRat, retRat, stl, ftl, rounds) => {
          const cargo = { RAT: cargoRat };
          const returned = { RAT: retRat };
          const fuel = { stl, ftl };
          const stock = loopStockingBill(cargo, returned, fuel, fuel, rounds);
          const firstBill = roundBill(cargo, fuel);
          const recurring = loopRecurringBill(cargo, returned, fuel);
          expect(loopStockingRounds(firstBill, recurring, stock)).toBeGreaterThanOrEqual(rounds);
        },
      ),
    );
  });

  it('fuelPerRound falls back to tank capacity if any leg lacks finite fuel', () => {
    expect(fuelPerRound([], { stlCap: 500, ftlCap: 400 })).toEqual({ stl: 500, ftl: 400 });
    expect(
      fuelPerRound([{ stlUsed: 50, ftlUsed: undefined }], { stlCap: 500, ftlCap: 400 }),
    ).toEqual({ stl: 50, ftl: 400 });
  });

  it('fullLoadUsableDays, sustainRounds, and loopEligibility obey boundary invariants', () => {
    expect(
      fullLoadUsableDays({ weight: 500, volume: 500 }, [{ weight: 0, volume: 0 }]),
    ).toBeUndefined();
    expect(sustainRounds({}, {})).toBe(Infinity);
    expect(
      loopEligibility({ shipCount: 1, baseCount: 1, distinctDestinations: 2, estimateOk: true }).ok,
    ).toBe(true);
    expect(
      loopEligibility({ shipCount: 2, baseCount: 1, distinctDestinations: 2, estimateOk: true }).ok,
    ).toBe(false);
  });
});
