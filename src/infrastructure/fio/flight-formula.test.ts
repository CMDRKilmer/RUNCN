import { describe, expect, it } from 'vitest';
import { minSpeedPcPerSecond } from '@src/core/flight/ftl';
import {
  compileFastFlightPair,
  predictFormulaFlight,
  type FlightBlueprint,
  type FlightInputs,
  type FlightRequest,
} from './flight-formula';

function makeBlueprint(overrides?: Partial<FlightBlueprint['performance']>): FlightBlueprint {
  return {
    performance: {
      acceleration: 5,
      accelerationMax: 10,
      operatingEmptyMass: 200,
      stlFuelCapacity: 2000,
      ftlFuelCapacity: 2000,
      ftlFuelMaterial: { weight: 0.01 },
      ftlMaxSpeed: minSpeedPcPerSecond,
      minReactorUsage: 0,
      emitterChargeTime: 200,
      maxOverchargeTime: 0,
      storeCapacityWeight: 500,
      totalVolume: 500,
      ...overrides,
    },
    selections: [
      {
        type: 'STL_ENGINE',
        option: 'STD',
        amount: 1,
        modifiers: [{ type: 'STL_USAGE', value: 0.002 }],
      },
      {
        type: 'FTL_REACTOR',
        option: 'STD',
        amount: 1,
        modifiers: [{ type: 'FTL_POWER', value: 100 }],
      },
    ],
  };
}

describe('compileFastFlightPair', () => {
  it('uses minReactorUsage lower bound when ftlMaxSpeed === minSpeedPcPerSecond across multi-jump routes', () => {
    const bp = makeBlueprint({
      ftlMaxSpeed: minSpeedPcPerSecond,
      minReactorUsage: 0,
      emitterChargeTime: 3600,
    });
    const input: FlightInputs = {
      orbit: {
        motionFactor: 20,
        simulationIntervalS: 86400,
        endpoints: [
          {
            naturalId: 'S1a',
            systemId: 'S1',
            orbit: {
              semiMajorAxis: 1e10,
              eccentricity: 0,
              inclination: 0,
              rightAscension: 0,
              periapsis: 0,
              mass: 5e24,
            },
            parentMassKg: 2e30,
          },
          {
            naturalId: 'S3a',
            systemId: 'S3',
            orbit: {
              semiMajorAxis: 1e10,
              eccentricity: 0,
              inclination: 0,
              rightAscension: 0,
              periapsis: 0,
              mass: 5e24,
            },
            parentMassKg: 2e30,
          },
        ],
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
    const req: FlightRequest = {
      origin: 'SYS,S1|PLA,S1a',
      destination: 'SYS,S3|PLA,S3a',
      landing: true,
      preferences: { useGateways: false, ftlPreference: 'LEAST_JUMPS' },
      payload: 0,
      stlFuel: 2000,
      ftlFuel: 2000,
      condition: 1,
      fuelUsageFactor: 0.5,
      reactorUsageFactor: 0,
    };

    const compiled = compileFastFlightPair(req, bp, input);
    const exactMinReactor = predictFormulaFlight(req, bp, input, 1_700_000_000_000);
    const exactFullReactor = predictFormulaFlight(
      { ...req, reactorUsageFactor: 1 },
      bp,
      input,
      1_700_000_000_000,
    );

    expect(exactMinReactor.seconds).toBeLessThan(exactFullReactor.seconds);
    expect(compiled.minPossibleHours * 3600).toBeLessThanOrEqual(exactMinReactor.seconds);
  });
});
