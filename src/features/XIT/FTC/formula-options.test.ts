import { describe, expect, it } from 'vitest';
import {
  type FlightBlueprint,
  type FlightInputs,
  type FlightRequest,
} from '@src/infrastructure/fio/flight-formula';
import {
  calculateFormulaOptions,
  clampReactorUsage,
  segmentReactorUsage,
} from '@src/features/XIT/FTC/formula-options';

const TIME_MS = 1_700_000_000_000;

function makeBlueprint(overrides?: Partial<FlightBlueprint['performance']>): FlightBlueprint {
  return {
    performance: {
      acceleration: 5,
      accelerationMax: 10,
      operatingEmptyMass: 200,
      stlFuelCapacity: 2000,
      ftlFuelCapacity: 2000,
      ftlFuelMaterial: { weight: 0.01 },
      ftlMaxSpeed: 0.0012,
      minReactorUsage: 0.3,
      emitterChargeTime: 200,
      maxOverchargeTime: 100,
      storeCapacityWeight: 500,
      totalVolume: 500,
      ...overrides,
    },
    selections: [
      {
        type: 'STL_ENGINE',
        option: 'STL_ENGINE_STANDARD',
        amount: 1,
        modifiers: [{ type: 'STL_USAGE', value: 0.015 }],
      },
      {
        type: 'FTL_REACTOR',
        option: 'STD',
        amount: 1,
        modifiers: [{ type: 'FTL_POWER', value: 1200 }],
      },
    ],
  };
}

function makeEndpoint(naturalId: string, systemId: string, semiMajorAxis: number) {
  return {
    naturalId,
    systemId,
    orbit: {
      semiMajorAxis,
      eccentricity: 0,
      inclination: 0,
      rightAscension: 0,
      periapsis: 0,
      mass: 5e24,
    },
    parentMassKg: 2e30,
  };
}

function makeInputs(crossSystem: boolean): FlightInputs {
  return {
    orbit: {
      motionFactor: 20,
      simulationIntervalS: 86400,
      endpoints: crossSystem
        ? [makeEndpoint('S1a', 'S1', 1e10), makeEndpoint('S3a', 'S3', 1e10)]
        : [makeEndpoint('S1a', 'S1', 1e10), makeEndpoint('S1b', 'S1', 2e10)],
    },
    environment: [
      { env: { radiusKm: 6000, pressure: 1 } },
      { env: { radiusKm: 6000, pressure: 1 } },
    ],
    stars: [
      { naturalId: 'S1', systemId: 'S1', position: { x: 0, y: 0, z: 0 }, connections: ['S2'] },
      {
        naturalId: 'S2',
        systemId: 'S2',
        position: { x: 24, y: 0, z: 0 },
        connections: ['S1', 'S3'],
      },
      { naturalId: 'S3', systemId: 'S3', position: { x: 48, y: 0, z: 0 }, connections: ['S2'] },
    ],
    gateways: [],
    gatewayConnections: [],
    gatewayEndpoints: {},
  };
}

function makeRequest(crossSystem: boolean, overrides?: Partial<FlightRequest>): FlightRequest {
  return {
    origin: 'SYS,S1|PLA,S1a',
    destination: crossSystem ? 'SYS,S3|PLA,S3a' : 'SYS,S1|PLA,S1b',
    landing: true,
    preferences: { useGateways: false, ftlPreference: 'LEAST_JUMPS' },
    payload: 0,
    stlFuel: 2000,
    ftlFuel: 2000,
    condition: 1,
    fuelUsageFactor: 0.2,
    reactorUsageFactor: 0.5,
    ...overrides,
  };
}

describe('XIT/FTC/formula-options', () => {
  it('clampReactorUsage clamps values into [minReactorUsage, 1] and defaults missing inputs', () => {
    expect(clampReactorUsage(undefined, 0.3)).toBe(0.5);
    expect(clampReactorUsage(undefined, 0.65)).toBe(0.65);
    expect(clampReactorUsage(Number.NaN, 0.4)).toBe(0.5);
    expect(clampReactorUsage(Number.POSITIVE_INFINITY, 0.4)).toBe(0.5);
    expect(clampReactorUsage(-0.5, -0.2)).toBe(0);
    expect(clampReactorUsage(0.2, 1.5)).toBe(1);
    expect(clampReactorUsage(undefined, 1.5)).toBe(1);
    expect(clampReactorUsage(0.2, 0.35)).toBe(0.35);
    expect(clampReactorUsage(0.75, 0.35)).toBe(0.75);
    expect(clampReactorUsage(1.2, 0.35)).toBe(1);
    expect(clampReactorUsage(0.6, undefined)).toBe(0.6);
    expect(clampReactorUsage(undefined, undefined)).toBe(0.5);
    expect(clampReactorUsage(Number.NaN, undefined)).toBe(0.5);
    expect(clampReactorUsage(Number.POSITIVE_INFINITY, Number.NaN)).toBe(0.5);
    expect(clampReactorUsage(-0.3, undefined)).toBe(0);
    expect(clampReactorUsage(1.4, Number.NaN)).toBe(1);
  });

  it('segmentReactorUsage marks only natural FTL segments and segments carrying FTL fuel', () => {
    const natural = { reactor: 0.625, reactorRelevant: true };
    expect(segmentReactorUsage(natural, { type: 'JUMP', ftlFuel: 0 })).toBe(0.625);
    expect(segmentReactorUsage(natural, { type: 'CHARGE', ftlFuel: 10 })).toBe(0.625);
    expect(segmentReactorUsage(natural, { type: 'DEPARTURE', ftlFuel: 10 })).toBe(0.625);
    expect(segmentReactorUsage(natural, { type: 'DEPARTURE', ftlFuel: 0 })).toBeUndefined();
    expect(segmentReactorUsage(natural, { type: 'TAKE_OFF', ftlFuel: 0 })).toBeUndefined();
    expect(segmentReactorUsage(natural, { type: 'APPROACH', ftlFuel: 0 })).toBeUndefined();
    expect(segmentReactorUsage(natural, { type: 'LANDING', ftlFuel: 0 })).toBeUndefined();
    expect(segmentReactorUsage(natural, { type: 'JUMP_GATEWAY', ftlFuel: 0 })).toBeUndefined();

    const nonNatural = { reactor: 0.625, reactorRelevant: false };
    expect(segmentReactorUsage(nonNatural, { type: 'JUMP', ftlFuel: 10 })).toBeUndefined();
    expect(segmentReactorUsage(nonNatural, { type: 'TRANSIT', ftlFuel: 0 })).toBeUndefined();
  });

  it('wires reactorUsageFactor into natural FTL manual calculation and optimize scan', () => {
    const bp = makeBlueprint();
    const input = makeInputs(true);

    const low = calculateFormulaOptions(
      makeRequest(true, { reactorUsageFactor: 0.35 }),
      bp,
      input,
      TIME_MS,
      { stl: 10, ftl: 50, time: 0 },
      false,
    );
    const high = calculateFormulaOptions(
      makeRequest(true, { reactorUsageFactor: 0.9 }),
      bp,
      input,
      TIME_MS,
      { stl: 10, ftl: 50, time: 0 },
      false,
    );
    expect(low.best.reactorRelevant).toBe(true);
    expect(low.best.reactor).toBe(0.35);
    expect(high.best.reactor).toBe(0.9);
    expect(high.best.ftlFuel).toBeGreaterThan(low.best.ftlFuel);
    expect(high.best.seconds).toBeLessThan(low.best.seconds);

    const lowCharge = low.best.segments.find(x => x.type === 'CHARGE')!;
    const highCharge = high.best.segments.find(x => x.type === 'CHARGE')!;
    expect(highCharge.seconds).toBeGreaterThan(lowCharge.seconds);

    expect(() =>
      calculateFormulaOptions(
        makeRequest(true, { reactorUsageFactor: 0.25 }),
        bp,
        input,
        TIME_MS,
        { time: 0 },
        false,
      ),
    ).toThrow(/反应堆档位/);

    const scanned = calculateFormulaOptions(
      makeRequest(true),
      bp,
      input,
      TIME_MS,
      { stl: 10, ftl: 50, time: 5000 },
      true,
    );
    const reactors = [...new Set(scanned.options.map(x => x.reactor))];
    expect(reactors.length).toBeGreaterThan(1);
    expect(reactors).toContain(0.3);
    expect(reactors).toContain(scanned.best.reactor);
    expect(scanned.options.filter(x => x.reactor === scanned.best.reactor)).toHaveLength(96);
  });

  it('ignores reactorUsageFactor on same-system routes', () => {
    const bp = makeBlueprint();
    const input = makeInputs(false);

    const low = calculateFormulaOptions(
      makeRequest(false, { reactorUsageFactor: 0.3 }),
      bp,
      input,
      TIME_MS,
      { time: 0 },
      false,
    );
    const high = calculateFormulaOptions(
      makeRequest(false, { reactorUsageFactor: 1 }),
      bp,
      input,
      TIME_MS,
      { time: 0 },
      false,
    );
    expect(low.best.reactorRelevant).toBe(false);
    expect(low.best.seconds).toBe(high.best.seconds);
    expect(low.best.stlFuel).toBe(high.best.stlFuel);
    expect(low.best.ftlFuel).toBe(0);
  });
});
