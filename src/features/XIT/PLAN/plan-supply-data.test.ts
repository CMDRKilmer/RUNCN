import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from './fio-buildings';
import type { PlanetEnvironment } from './plan-planet';

const {
  loadPlanetEnvironmentMock,
  getPlanAddedPermitsMock,
  mockFioBuildingsStore,
  mockWorkforceNeedsStore,
} = vi.hoisted(() => ({
  loadPlanetEnvironmentMock: vi.fn(),
  getPlanAddedPermitsMock: vi.fn<(planet: string, permits: number) => number>(() => 1),
  mockFioBuildingsStore: {
    buildings: undefined as FioBuilding[] | undefined,
    loading: false,
    error: false,
  },
  mockWorkforceNeedsStore: {
    needs: [
      {
        WorkforceType: 'PIONEER',
        Needs: [{ MaterialTicker: 'RAT', Amount: 4 }],
      },
    ],
    fetched: true,
    loading: false,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/company', () => ({
  companyStore: { value: undefined },
}));

vi.mock('@src/infrastructure/prun-api/data/addresses', () => ({
  getEntityNaturalIdFromAddress: () => undefined,
}));

vi.mock('@src/infrastructure/prun-api/data/planets', () => ({
  planetsStore: {
    find: (input: string) => {
      const normalized = input.trim().toUpperCase();
      return normalized === 'LS-014A' ? { naturalId: 'LS-014a' } : undefined;
    },
  },
}));

vi.mock('./fio-buildings', () => ({
  fioBuildingsStore: mockFioBuildingsStore,
  loadFioBuildings: vi.fn(),
}));

vi.mock('./workforce-needs', () => ({
  workforceNeedsStore: mockWorkforceNeedsStore,
  loadWorkforceNeeds: vi.fn(),
}));

vi.mock('./plan-planet', async importOriginal => {
  const actual = await importOriginal<typeof import('./plan-planet')>();
  return {
    ...actual,
    loadPlanetEnvironment: (...args: unknown[]) => loadPlanetEnvironmentMock(...args),
  };
});

vi.mock('./use-plan-hq', () => ({
  getPlanAddedPermits: (planet: string, permits: number) =>
    getPlanAddedPermitsMock(planet, permits),
}));

import { calculatePlanSupplyData } from './plan-supply-data';

const fpBuilding: FioBuilding = {
  Ticker: 'FP',
  Name: 'Food Processor',
  AreaCost: 12,
  Expertise: 'FOOD_INDUSTRIES',
  Pioneers: 40,
  Settlers: 0,
  Technicians: 0,
  Engineers: 0,
  Scientists: 0,
  BuildingCosts: [],
  Recipes: [
    {
      RecipeName: '1xH2O=>2xDW',
      DurationMs: 43_200_000,
      Inputs: [{ CommodityTicker: 'H2O', Amount: 1 }],
      Outputs: [{ CommodityTicker: 'DW', Amount: 2 }],
    },
  ],
};

const extBuilding: FioBuilding = {
  Ticker: 'EXT',
  Name: 'Extractor',
  AreaCost: 25,
  Expertise: 'RESOURCE_EXTRACTION',
  Pioneers: 60,
  Settlers: 0,
  Technicians: 0,
  Engineers: 0,
  Scientists: 0,
  BuildingCosts: [],
  Recipes: [],
};

const frmBuilding: FioBuilding = {
  Ticker: 'FRM',
  Name: 'Farm',
  AreaCost: 30,
  Expertise: 'AGRICULTURE',
  Pioneers: 50,
  Settlers: 0,
  Technicians: 0,
  Engineers: 0,
  Scientists: 0,
  BuildingCosts: [],
  Recipes: [
    {
      RecipeName: '2xH2O=>4xGRA',
      DurationMs: 86_400_000,
      Inputs: [{ CommodityTicker: 'H2O', Amount: 2 }],
      Outputs: [{ CommodityTicker: 'GRA', Amount: 4 }],
    },
  ],
};

function makePlan(overrides: Partial<UserData.BasePlan> = {}): UserData.BasePlan {
  return {
    id: 'plan-1',
    name: 'Supply Plan',
    planet: ' ls-014A ',
    exchange: 'IC1',
    permits: 1,
    buildings: [],
    experts: {},
    cogcIndustry: '',
    ...overrides,
  } as UserData.BasePlan;
}

describe('calculatePlanSupplyData', () => {
  beforeEach(() => {
    loadPlanetEnvironmentMock.mockReset();
    getPlanAddedPermitsMock.mockReset();
    getPlanAddedPermitsMock.mockReturnValue(1);
    mockFioBuildingsStore.buildings = [fpBuilding, extBuilding, frmBuilding];
    mockFioBuildingsStore.loading = false;
    mockWorkforceNeedsStore.fetched = true;
    mockWorkforceNeedsStore.loading = false;
  });

  it('normalizes planet ID before loading environment and forwards refresh option', async () => {
    const env: PlanetEnvironment = {
      gravity: 1,
      temperature: 20,
      pressure: 1,
      surface: true,
      resources: [{ ticker: 'FE', type: 'MINERAL', factor: 0.5 }],
    };
    loadPlanetEnvironmentMock.mockResolvedValue(env);

    const plan = makePlan({
      planet: ' ls-014A ',
      buildings: [{ ticker: 'EXT', count: 1, recipes: [{ recipeIdx: 0, count: 1 }] }],
    });

    const data = await calculatePlanSupplyData(plan, { refreshPlanetEnv: true });
    expect(loadPlanetEnvironmentMock).toHaveBeenCalledWith('LS-014a', true);
    expect(getPlanAddedPermitsMock).toHaveBeenCalledWith('LS-014a', 1);
    expect(data?.planetEnvMissing).toBe(false);
    expect(data?.productionOutputs.FE).toBeGreaterThan(0);
  });

  it('flags planetEnvMissing when extractor or farm plans fail to load planet environment', async () => {
    loadPlanetEnvironmentMock.mockResolvedValue(undefined);

    const extPlan = makePlan({
      planet: 'LS-014a',
      buildings: [{ ticker: 'EXT', count: 1, recipes: [{ recipeIdx: 0, count: 1 }] }],
    });
    const frmPlan = makePlan({
      planet: 'LS-014a',
      buildings: [{ ticker: 'FRM', count: 1, recipes: [{ recipeIdx: 0, count: 1 }] }],
    });
    const fpPlan = makePlan({
      planet: 'LS-014a',
      buildings: [{ ticker: 'FP', count: 1, recipes: [{ recipeIdx: 0, count: 1 }] }],
    });
    const noPlanetExtPlan = makePlan({
      planet: '   ',
      buildings: [{ ticker: 'EXT', count: 1, recipes: [{ recipeIdx: 0, count: 1 }] }],
    });

    expect((await calculatePlanSupplyData(extPlan))?.planetEnvMissing).toBe(true);
    expect((await calculatePlanSupplyData(frmPlan))?.planetEnvMissing).toBe(true);
    expect((await calculatePlanSupplyData(fpPlan))?.planetEnvMissing).toBe(false);
    expect((await calculatePlanSupplyData(noPlanetExtPlan))?.planetEnvMissing).toBe(false);
  });

  it('falls back to summing recipe counts when saved building count is 0', async () => {
    loadPlanetEnvironmentMock.mockResolvedValue(undefined);

    const plan = makePlan({
      planet: '',
      buildings: [{ ticker: 'FP', count: 0, recipes: [{ recipeIdx: 0, count: 2 }] }],
    });

    const data = await calculatePlanSupplyData(plan);
    expect(data).toBeDefined();
    expect(data?.productionInputs.H2O).toBeCloseTo(4, 6);
    expect(data?.productionOutputs.DW).toBeCloseTo(8, 6);
    expect(data?.hasWorkforceNeed).toBe(true);
    expect(data?.workforceInputs.RAT).toBeCloseTo(3.2, 6);
  });
});
