import { describe, expect, it, vi } from 'vitest';
import type { FlightBlueprint, FlightInputs } from '@src/infrastructure/fio/flight-formula';

const mockBlueprint: FlightBlueprint = {
  performance: {
    acceleration: 5,
    accelerationMax: 10,
    operatingEmptyMass: 200,
    stlFuelCapacity: 2000,
    ftlFuelCapacity: 2000,
    ftlFuelMaterial: { weight: 0.01 },
    ftlMaxSpeed: 0.0012,
    minReactorUsage: 0.85,
    emitterChargeTime: 200,
    maxOverchargeTime: 100,
    storeCapacityWeight: 500,
    totalVolume: 500,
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

const mockInputs: FlightInputs = {
  orbit: {
    motionFactor: 20,
    simulationIntervalS: 86400,
    endpoints: [makeEndpoint('S1a', 'S1', 1e10), makeEndpoint('S2a', 'S2', 1e10)],
  },
  environment: [{ env: { radiusKm: 6000, pressure: 1 } }, { env: { radiusKm: 6000, pressure: 1 } }],
  stars: [
    { naturalId: 'S1', systemId: 'S1', position: { x: 0, y: 0, z: 0 }, connections: ['S2'] },
    { naturalId: 'S2', systemId: 'S2', position: { x: 24, y: 0, z: 0 }, connections: ['S1'] },
  ],
  gateways: [],
  gatewayConnections: [],
  gatewayEndpoints: {},
};

vi.mock('@src/infrastructure/prun-api/data/blueprints', () => ({
  blueprintsStore: {
    getByNaturalId: () => mockBlueprint,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/ships', () => ({
  shipsStore: {
    getByRegistration: () => undefined,
  },
}));

vi.mock('@src/infrastructure/fio/orbit', () => ({
  gameNow: () => 1_700_000_000_000,
}));

vi.mock('@src/features/XIT/FTC/formula-inputs', () => ({
  loadFormulaInputs: async () => ({
    input: mockInputs,
    origin: 'SYS,S1|PLA,S1a',
    destination: 'SYS,S2|PLA,S2a',
  }),
  loadFormulaBatchInputs: async () => ({
    motionFactor: 20,
    simulationIntervalS: 86400,
    endpoints: new Map(),
    environments: new Map(),
    errors: new Map(),
    stars: mockInputs.stars,
    starPositions: new Map(),
    gateways: [],
    gatewayConnections: [],
    gatewayEndpoints: {},
  }),
  pairInputsFromBatch: () => ({
    input: mockInputs,
    origin: 'SYS,S1|PLA,S1a',
    destination: 'SYS,S2|PLA,S2a',
  }),
}));

vi.mock('@src/features/XIT/FTC/ship-fuel', () => ({
  shipFuelRemainingFor: () => ({
    stlRemaining: 2000,
    ftlRemaining: 2000,
    stlCap: 2000,
    ftlCap: 2000,
  }),
}));

import { planFormulaFlight } from '@src/features/XIT/FTC/formula-plan';

describe('XIT/FTC/formula-plan', () => {
  it('defaults fuelUsageFactor to 0.5 independently of minReactorUsage while clamping reactorUsageFactor', async () => {
    const plan = await planFormulaFlight({
      ship: {
        blueprintNaturalId: 'BP-TEST',
        condition: 1,
        mass: 200,
        operatingEmptyMass: 200,
      } as PrunApi.Ship,
      from: 'S1a',
      to: 'S2a',
      useGateway: false,
      payload: 0,
      stlFuel: 2000,
      ftlFuel: 2000,
    });
    expect(plan.ok).toBe(true);
    expect(plan.request?.fuelUsageFactor).toBe(0.5);
    expect(plan.request?.reactorUsageFactor).toBe(0.85);
    expect(plan.reactorRelevant).toBe(true);
  });
});
