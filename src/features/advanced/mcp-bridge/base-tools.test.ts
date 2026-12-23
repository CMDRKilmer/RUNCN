import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BurnValues } from '@src/core/burn';
import type { BaseStorageAnalysis } from '@src/core/storage-analysis';

const mockData = {
  sites: [] as PrunApi.Site[],
  stores: undefined as PrunApi.Store[] | undefined,
  production: undefined as PrunApi.ProductionLine[] | undefined,
  workforce: undefined as { workforces: PrunApi.Workforce[] } | undefined,
  planetBurn: undefined as { burn: BurnValues } | undefined,
  minDaysLeft: 1000,
  storageAnalysis: undefined as BaseStorageAnalysis | undefined,
  alarm: undefined as { level: string; reason?: string; days?: number } | undefined,
};

vi.mock('@src/infrastructure/shell/config', () => ({
  default: { version: 'test' },
}));
vi.mock('@src/infrastructure/mcp/bridge', () => ({
  mcpBridge: { listRegisteredTools: () => [] },
  McpBridgeError: class McpBridgeError extends Error {},
}));
vi.mock('@src/infrastructure/prun-api/data/company', () => ({
  companyStore: { value: undefined },
}));
vi.mock('@src/infrastructure/prun-api/data/sites', () => ({
  sitesStore: {
    fetched: { value: true },
    all: {
      get value() {
        return mockData.sites;
      },
    },
  },
}));
vi.mock('@src/infrastructure/prun-api/data/storage', () => ({
  storagesStore: {
    fetched: { value: true },
    all: { value: [] },
    getByAddressableId: () => mockData.stores,
  },
}));
vi.mock('@src/infrastructure/prun-api/data/ships', () => ({
  shipsStore: { fetched: { value: true }, all: { value: [] } },
}));
vi.mock('@src/infrastructure/prun-api/data/flights', () => ({
  flightsStore: { fetched: { value: true }, all: { value: [] } },
}));
vi.mock('@src/infrastructure/prun-api/data/production', () => ({
  productionStore: {
    fetched: { value: true },
    all: { value: [] },
    getBySiteId: () => mockData.production,
  },
}));
vi.mock('@src/infrastructure/prun-api/data/workforces', () => ({
  workforcesStore: {
    fetched: { value: true },
    all: { value: [] },
    getById: () => mockData.workforce,
  },
}));
vi.mock('@src/infrastructure/prun-api/data/warehouses', () => ({
  warehousesStore: { fetched: { value: true }, all: { value: [] } },
}));
vi.mock('@src/infrastructure/prun-api/data/materials', () => ({
  materialsStore: { fetched: { value: true }, all: { value: [] } },
}));
vi.mock('@src/infrastructure/prun-api/data/planets', () => ({
  planetsStore: { fetched: { value: true }, all: { value: [] } },
}));
vi.mock('@src/infrastructure/prun-api/data/contracts', () => ({
  contractsStore: { fetched: { value: false }, all: { value: undefined } },
}));
vi.mock('@src/infrastructure/prun-api/data/contract-drafts', () => ({
  contractDraftsStore: { fetched: { value: true }, all: { value: [{ id: 'd-1' }] } },
}));
vi.mock('@src/infrastructure/prun-api/data/addresses', () => ({
  getEntityNameFromAddress: () => 'Montem',
  getEntityNaturalIdFromAddress: () => 'OT-580b',
  getLocationLineFromAddress: () => ({ entity: { id: 42 } }),
}));
vi.mock('@src/core/burn', () => ({
  getPlanetBurn: () => mockData.planetBurn,
  getMinDaysLeft: () => mockData.minDaysLeft,
  getResupplyDays: () => 16,
}));
vi.mock('@src/core/storage-analysis', () => ({
  getBaseStorageAnalysis: () => mockData.storageAnalysis,
  getStorageAlarmLevel: () => mockData.alarm,
}));
vi.mock('@src/core/base-products', () => ({
  getBaseProducts: () => ['BCO'],
}));
vi.mock('@src/core/base-groups', () => ({
  getBaseGroups: () => ['Group A'],
}));
vi.mock('@src/core/base-aliases', () => ({
  getBaseAlias: () => 'MTM',
}));
vi.mock('@src/store/user-data', () => ({
  userData: { settings: { burn: { red: 3, yellow: 7, resupply: 16, planetResupply: {} } } },
}));

import { createBaseTools } from './base-tools';

function material(ticker: string) {
  return { ticker } as unknown as PrunApi.Material;
}

function makeSite(): PrunApi.Site {
  return {
    siteId: 'site-1',
    address: { lines: [] },
    area: 500,
    investedPermits: 1,
    maximumPermits: 3,
    platforms: [
      {
        id: 'plat-1',
        module: { reactorTicker: 'FS', reactorName: 'fineSmithy', type: 'PRODUCTION' },
        condition: 0.9,
        area: 25,
        reclaimableMaterials: [
          { material: material('MCG'), amount: 70 },
          { material: material('TRU'), amount: 2 },
        ],
      },
      {
        id: 'plat-2',
        module: { reactorTicker: 'FS', reactorName: 'fineSmithy', type: 'PRODUCTION' },
        condition: 0.8,
        area: 25,
        reclaimableMaterials: [{ material: material('MCG'), amount: 60 }],
      },
      {
        id: 'plat-3',
        module: { reactorTicker: 'SME', reactorName: 'smelter', type: 'PRODUCTION' },
        condition: 0.5,
        area: 17,
        reclaimableMaterials: [],
      },
    ],
  } as unknown as PrunApi.Site;
}

function makeStore(): PrunApi.Store {
  return {
    id: 'store-1',
    type: 'STORE',
    weightLoad: 10.25,
    weightCapacity: 100,
    volumeLoad: 5.5,
    volumeCapacity: 80,
    items: [
      {
        quantity: { material: material('O'), amount: 50 },
        weight: 50,
        volume: 50,
        type: 'INVENTORY',
      },
      { quantity: null, weight: 0, volume: 0, type: 'INVENTORY' },
    ],
  } as unknown as PrunApi.Store;
}

function order(overrides: Record<string, unknown>) {
  return {
    id: 'ord',
    recurring: true,
    started: null,
    completion: null,
    duration: { millis: 5000 },
    completed: 0,
    halted: false,
    inputs: [{ material: material('O'), amount: 10 }],
    outputs: [{ material: material('CU'), amount: 3 }],
    ...overrides,
  };
}

function makeProduction(): PrunApi.ProductionLine[] {
  return [
    {
      id: 'line-1',
      type: 'smelter',
      capacity: 10,
      slots: 20,
      efficiency: 1.566598110641428,
      condition: 0.9760816552798421,
      orders: [
        order({
          id: 'ord-1',
          started: { timestamp: 1000 },
          completion: { timestamp: 3000 },
        }),
        order({
          id: 'ord-2',
          started: { timestamp: 900 },
          completion: { timestamp: 2000 },
        }),
        order({ id: 'ord-3' }),
        order({
          id: 'ord-4',
          started: { timestamp: 1100 },
          completion: { timestamp: 1500 },
          duration: { millis: 4000 },
          inputs: [{ material: material('AUO'), amount: 3 }],
          outputs: [{ material: material('AU'), amount: 2 }],
        }),
      ],
    },
  ] as unknown as PrunApi.ProductionLine[];
}

function makeWorkforce() {
  return {
    workforces: [
      {
        level: 'PIONEER',
        population: 500,
        reserve: 0,
        capacity: 500,
        required: 500,
        satisfaction: 1,
        needs: [
          {
            category: 'FOOD',
            essential: true,
            material: material('RAT'),
            satisfaction: 1,
            unitsPerInterval: 20,
            remainingAllocation: 0.277,
          },
          {
            category: 'WATER',
            essential: true,
            material: material('DW'),
            satisfaction: 0.5,
            unitsPerInterval: 2.5,
            remainingAllocation: 0,
          },
          {
            category: 'WATER',
            essential: false,
            material: material('COF'),
            satisfaction: 1,
            unitsPerInterval: 0,
            remainingAllocation: 0,
          },
        ],
      },
      {
        level: 'SCIENTIST',
        population: 0,
        reserve: 0,
        capacity: 0,
        required: 0,
        satisfaction: 0,
        needs: [
          {
            category: 'FOOD',
            essential: true,
            material: material('RAT'),
            satisfaction: 0,
            unitsPerInterval: 0,
            remainingAllocation: 0,
          },
        ],
      },
    ],
  } as unknown as { workforces: PrunApi.Workforce[] };
}

function makePlanetBurn(): { burn: BurnValues } {
  const burn = {
    O: {
      input: 10,
      output: 0,
      workforce: 0,
      dailyAmount: -10,
      remainingAllocation: 0,
      inventory: 23,
      daysLeft: 2.345,
      type: 'input',
    },
    C: {
      input: 0,
      output: 0,
      workforce: 1,
      dailyAmount: -1,
      remainingAllocation: 0,
      inventory: 20,
      daysLeft: 20,
      type: 'workforce',
    },
    FE: {
      input: 0,
      output: 5,
      workforce: 0,
      dailyAmount: 5,
      remainingAllocation: 0,
      inventory: 100,
      daysLeft: Number.POSITIVE_INFINITY,
      type: 'output',
    },
  } as BurnValues;
  return { burn };
}

function makeStorageAnalysis(): BaseStorageAnalysis {
  return {
    siteId: 'site-1',
    storeId: 'store-1',
    planetName: 'Montem',
    naturalId: 'OT-580b',
    weightCapacity: 100,
    weightLoad: 10.25,
    volumeCapacity: 80,
    volumeLoad: 5.5,
    importWeight: 5,
    importVolume: 2,
    exportWeight: 1,
    exportVolume: 1,
    fillPercentWeight: 0.1025,
    fillPercentVolume: 0.06875,
    fillPercentWeightNoInf: 0.1,
    fillPercentVolumeNoInf: 0.06,
    needFillPercentWeight: 0.5,
    needFillPercentVolume: 0.4,
    needFillRatio: 0.5,
    availableAfterShipOutWeight: 89.75,
    availableAfterShipOutVolume: 74.5,
    daysOfSuppliesFit: 10,
    suppliesReserveFraction: 0.2,
    suppliesCapDays: 4.5678,
    daysUntilFull: Number.POSITIVE_INFINITY,
    bindingLimit: 't',
  };
}

function resetMockData() {
  mockData.sites = [makeSite()];
  mockData.stores = [makeStore()];
  mockData.production = makeProduction();
  mockData.workforce = makeWorkforce();
  mockData.planetBurn = makePlanetBurn();
  mockData.minDaysLeft = 2.345;
  mockData.storageAnalysis = makeStorageAnalysis();
  mockData.alarm = { level: 'yellow', reason: 'test alarm', days: 2 };
}

interface BaseSummary {
  siteId: string;
  planetNaturalId: string | null;
  planetName: string | null;
  alias: string | null;
  groups: string[];
  area: number;
  buildings?: Record<string, unknown>[];
  workforce?: Record<string, unknown>[] | null;
  production?: { orders: Record<string, unknown>[] }[];
  storage?: {
    items: { ticker: string; amount: number }[];
    analysis: Record<string, unknown> | null;
    alarm: Record<string, unknown> | null;
  };
  burn?: {
    minDaysLeft: number | null;
    lowMaterials: { ticker: string; dailyAmount: number; inventory: number; daysLeft: number }[];
    materials?: Record<string, Record<string, unknown>>;
  };
}

async function queryBases(params: Record<string, unknown> = {}) {
  const tool = createBaseTools().find(x => x.name === 'prun_get_bases');
  if (tool === undefined) {
    throw new Error('prun_get_bases tool not found');
  }
  const result = await tool.handler(params, { allowWrite: false });
  return JSON.parse(JSON.stringify(result)) as { count: number; bases: BaseSummary[] };
}

describe('mcp-bridge/base-tools prun_get_bases', () => {
  it('prun_status reports contracts and contractDrafts store readiness', async () => {
    const statusTool = createBaseTools().find(x => x.name === 'prun_status');
    if (statusTool === undefined) {
      throw new Error('prun_status tool not found');
    }
    const result = (await statusTool.handler({}, { allowWrite: false })) as {
      stores: {
        contracts: { fetched: boolean; count: number };
        contractDrafts: { fetched: boolean; count: number };
      };
    };
    expect(result.stores.contracts).toEqual({ fetched: false, count: 0 });
    expect(result.stores.contractDrafts).toEqual({ fetched: true, count: 1 });
  });
  beforeEach(() => {
    resetMockData();
  });

  it('summarizes buildings per ticker and omits reclaimable materials by default', async () => {
    const base = (await queryBases()).bases[0];
    expect(base).toMatchObject({
      siteId: 'site-1',
      planetId: 42,
      planetNaturalId: 'OT-580b',
      planetName: 'Montem',
      alias: 'MTM',
      groups: ['Group A'],
      area: 500,
    });
    expect('buildingCount' in base).toBe(false);
    expect(base.buildings).toEqual([
      { ticker: 'FS', count: 2, area: 50, minCondition: 0.8, maxCondition: 0.9 },
      { ticker: 'SME', count: 1, area: 17, minCondition: 0.5, maxCondition: 0.5 },
    ]);
    expect(JSON.stringify(base.buildings)).not.toContain('reclaimableMaterials');
  });

  it('supports detailed buildings and summed reclaimable materials', async () => {
    const detailed = (await queryBases({ detailedBuildings: true })).bases[0].buildings;
    expect(detailed).toEqual([
      {
        id: 'plat-1',
        ticker: 'FS',
        name: 'fineSmithy',
        type: 'PRODUCTION',
        condition: 0.9,
        area: 25,
      },
      {
        id: 'plat-2',
        ticker: 'FS',
        name: 'fineSmithy',
        type: 'PRODUCTION',
        condition: 0.8,
        area: 25,
      },
      {
        id: 'plat-3',
        ticker: 'SME',
        name: 'smelter',
        type: 'PRODUCTION',
        condition: 0.5,
        area: 17,
      },
    ]);

    const withReclaimable = (await queryBases({ includeReclaimable: true })).bases[0].buildings;
    expect(withReclaimable?.[0].reclaimableMaterials).toEqual([
      { ticker: 'MCG', amount: 130 },
      { ticker: 'TRU', amount: 2 },
    ]);
  });

  it('can omit buildings', async () => {
    const base = (await queryBases({ includeBuildings: false })).bases[0];
    expect('buildings' in base).toBe(false);
  });

  it('aggregates identical production orders by recipe by default', async () => {
    const line = (await queryBases()).bases[0].production?.[0];
    expect(line).toMatchObject({
      id: 'line-1',
      type: 'smelter',
      capacity: 10,
      slots: 20,
      efficiency: 1.567,
      condition: 0.976,
    });
    expect(line?.orders).toEqual([
      {
        inputs: [{ ticker: 'O', amount: 10 }],
        outputs: [{ ticker: 'CU', amount: 3 }],
        durationMs: 5000,
        recurring: true,
        halted: false,
        count: 3,
        active: 2,
        nextCompletion: 2000,
      },
      {
        inputs: [{ ticker: 'AUO', amount: 3 }],
        outputs: [{ ticker: 'AU', amount: 2 }],
        durationMs: 4000,
        recurring: true,
        halted: false,
        count: 1,
        active: 1,
        nextCompletion: 1500,
      },
    ]);
  });

  it('excludes halted orders from active count and nextCompletion', async () => {
    mockData.production = [
      {
        id: 'line-2',
        type: 'smelter',
        capacity: 10,
        slots: 20,
        efficiency: 1,
        condition: 1,
        orders: [
          order({
            id: 'halted-1',
            started: { timestamp: 100 },
            completion: { timestamp: 200 },
            halted: true,
          }),
          order({
            id: 'active-1',
            started: { timestamp: 300 },
            completion: { timestamp: 400 },
          }),
        ],
      },
    ] as unknown as PrunApi.ProductionLine[];

    const orders = (await queryBases()).bases[0].production?.[0].orders;
    expect(orders).toEqual([
      {
        inputs: [{ ticker: 'O', amount: 10 }],
        outputs: [{ ticker: 'CU', amount: 3 }],
        durationMs: 5000,
        recurring: true,
        halted: true,
        count: 1,
        active: 0,
        nextCompletion: null,
      },
      {
        inputs: [{ ticker: 'O', amount: 10 }],
        outputs: [{ ticker: 'CU', amount: 3 }],
        durationMs: 5000,
        recurring: true,
        halted: false,
        count: 1,
        active: 1,
        nextCompletion: 400,
      },
    ]);
  });

  it('returns raw production orders when aggregateOrders is false', async () => {
    const orders = (await queryBases({ aggregateOrders: false })).bases[0].production?.[0].orders;
    expect(orders).toHaveLength(4);
    expect(orders?.[0]).toEqual({
      id: 'ord-1',
      recurring: true,
      started: 1000,
      completion: 3000,
      durationMs: 5000,
      completed: 0,
      halted: false,
      inputs: [{ ticker: 'O', amount: 10 }],
      outputs: [{ ticker: 'CU', amount: 3 }],
    });
  });

  it('keeps only populated workforce tiers and consumed needs', async () => {
    const workforce = (await queryBases()).bases[0].workforce;
    expect(workforce).toEqual([
      {
        level: 'PIONEER',
        population: 500,
        reserve: 0,
        capacity: 500,
        required: 500,
        satisfaction: 1,
        needs: [
          { ticker: 'RAT', essential: true, unitsPerInterval: 20 },
          { ticker: 'DW', essential: true, unitsPerInterval: 2.5, satisfaction: 0.5 },
        ],
      },
    ]);
  });

  it('returns all workforce tiers and full needs when includeWorkforceDetails is true', async () => {
    const workforce = (await queryBases({ includeWorkforceDetails: true })).bases[0].workforce;
    expect(workforce).toEqual([
      {
        level: 'PIONEER',
        population: 500,
        reserve: 0,
        capacity: 500,
        required: 500,
        satisfaction: 1,
        needs: [
          {
            category: 'FOOD',
            essential: true,
            ticker: 'RAT',
            satisfaction: 1,
            unitsPerInterval: 20,
            remainingAllocation: 0.277,
          },
          {
            category: 'WATER',
            essential: true,
            ticker: 'DW',
            satisfaction: 0.5,
            unitsPerInterval: 2.5,
            remainingAllocation: 0,
          },
          {
            category: 'WATER',
            essential: false,
            ticker: 'COF',
            satisfaction: 1,
            unitsPerInterval: 0,
            remainingAllocation: 0,
          },
        ],
      },
      {
        level: 'SCIENTIST',
        population: 0,
        reserve: 0,
        capacity: 0,
        required: 0,
        satisfaction: 0,
        needs: [
          {
            category: 'FOOD',
            essential: true,
            ticker: 'RAT',
            satisfaction: 0,
            unitsPerInterval: 0,
            remainingAllocation: 0,
          },
        ],
      },
    ]);
  });

  it('slims storage items and analysis while keeping storeId', async () => {
    const storage = (await queryBases()).bases[0].storage;
    expect(storage).toEqual({
      storeId: 'store-1',
      weightLoad: 10.25,
      weightCapacity: 100,
      volumeLoad: 5.5,
      volumeCapacity: 80,
      itemCount: 1,
      items: [{ ticker: 'O', amount: 50 }],
      analysis: {
        fillPercentWeight: 0.103,
        fillPercentVolume: 0.069,
        needFillRatio: 0.5,
        daysUntilFull: null,
        suppliesCapDays: 4.6,
        bindingLimit: 't',
      },
      alarm: { level: 'yellow', reason: 'test alarm', days: 2 },
    });
  });

  it('includes item weight/volume and full analysis when includeStorageDetails is true', async () => {
    const storage = (await queryBases({ includeStorageDetails: true })).bases[0].storage;
    expect(storage?.items).toEqual([{ ticker: 'O', amount: 50, weight: 50, volume: 50 }]);
    expect(storage?.analysis).toMatchObject({
      importWeight: 5,
      importVolume: 2,
      exportWeight: 1,
      exportVolume: 1,
      fillPercentWeightNoInf: 0.1,
      fillPercentVolumeNoInf: 0.06,
      needFillPercentWeight: 0.5,
      needFillPercentVolume: 0.4,
      availableAfterShipOutWeight: 89.75,
      availableAfterShipOutVolume: 74.5,
      daysOfSuppliesFit: 10,
      suppliesReserveFraction: 0.2,
      daysUntilFull: null,
    });
  });

  it('returns the BURN summary and only low materials by default', async () => {
    const burn = (await queryBases()).bases[0].burn;
    expect(burn).toEqual({
      loaded: true,
      resupplyDays: 16,
      configuredProducts: ['BCO'],
      minDaysLeft: 2.3,
      lowMaterials: [{ ticker: 'O', dailyAmount: -10, inventory: 23, daysLeft: 2.3 }],
    });
  });

  it('returns an empty full burn materials map when burn data is not loaded', async () => {
    mockData.planetBurn = undefined;

    const burn = (await queryBases({ includeBurnMaterials: true })).bases[0].burn;
    expect(burn).toEqual({
      loaded: false,
      resupplyDays: 16,
      configuredProducts: ['BCO'],
      minDaysLeft: null,
      lowMaterials: [],
      materials: {},
    });

    const defaultBurn = (await queryBases()).bases[0].burn;
    expect('materials' in (defaultBurn ?? {})).toBe(false);
  });

  it('includes the full burn materials map when requested', async () => {
    const burn = (await queryBases({ includeBurnMaterials: true })).bases[0].burn;
    expect(burn?.materials).toEqual({
      O: {
        dailyAmount: -10,
        inventory: 23,
        daysLeft: 2.3,
        input: 10,
        output: 0,
        workforce: 0,
        remainingAllocation: 0,
        type: 'input',
      },
      C: {
        dailyAmount: -1,
        inventory: 20,
        daysLeft: 20,
        input: 0,
        output: 0,
        workforce: 1,
        remainingAllocation: 0,
        type: 'workforce',
      },
      FE: {
        dailyAmount: 5,
        inventory: 100,
        daysLeft: null,
        input: 0,
        output: 5,
        workforce: 0,
        remainingAllocation: 0,
        type: 'output',
      },
    });
  });
});
