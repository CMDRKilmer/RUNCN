import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import {
  DEFAULT_BASE_STORAGE,
  DEFAULT_CHAIN_QUEUE_SLOTS,
  DEFAULT_MIN_AVG_BASE_PROFIT,
  DEFAULT_MIN_STORAGE_DAYS,
  type ChainConfig,
  type ChainEconomics,
  type ExtractableResourceType,
} from '../domain/types';

export const MOCK_ROUTE_GRAPH: Record<string, string[]> = {
  'VH-331': ['AA-001', 'BB-002'],
  'AA-001': ['VH-331', 'BB-002'],
  'BB-002': ['VH-331', 'AA-001'],
  'ZV-307': ['VH-331'],
  'UV-351': ['VH-331'],
  'OT-580': ['VH-331'],
};

export const HOUR_MS = 3_600_000;

export function makeBuilding(
  partial: Partial<FioBuilding> & Pick<FioBuilding, 'Ticker' | 'AreaCost'>,
): FioBuilding {
  return {
    Name: partial.Ticker,
    Expertise: null,
    Pioneers: 0,
    Settlers: 0,
    Technicians: 0,
    Engineers: 0,
    Scientists: 0,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 4 }],
    Recipes: [],
    ...partial,
  };
}

export const TEST_CATALOG: FioBuilding[] = [
  makeBuilding({
    Ticker: 'CM',
    AreaCost: 25,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
  }),
  makeBuilding({
    Ticker: 'HB1',
    AreaCost: 10,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 4 }],
  }),
  makeBuilding({
    Ticker: 'HB2',
    AreaCost: 12,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 6 }],
  }),
  makeBuilding({
    Ticker: 'HBB',
    AreaCost: 12,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 8 }],
  }),
  makeBuilding({
    Ticker: 'STO',
    AreaCost: 25,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 6 }],
  }),
  makeBuilding({
    Ticker: 'EXT',
    AreaCost: 25,
    Expertise: 'RESOURCE_EXTRACTION',
    Pioneers: 60,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
    Recipes: [],
  }),
  makeBuilding({
    Ticker: 'FRM',
    AreaCost: 30,
    Expertise: 'AGRICULTURE',
    Pioneers: 50,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 6 }],
    Recipes: [
      {
        RecipeName: '=>12xGRN',
        DurationMs: 12 * HOUR_MS,
        Inputs: [{ CommodityTicker: 'H2O', Amount: 4 }],
        Outputs: [{ CommodityTicker: 'GRN', Amount: 12 }],
      },
    ],
  }),
  makeBuilding({
    Ticker: 'SME',
    AreaCost: 30,
    Expertise: 'METALLURGY',
    Pioneers: 50,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
    Recipes: [
      {
        RecipeName: '6xFEO=>3xFE',
        DurationMs: 6 * HOUR_MS,
        Inputs: [{ CommodityTicker: 'FEO', Amount: 6 }],
        Outputs: [{ CommodityTicker: 'FE', Amount: 3 }],
      },
      {
        RecipeName: '2xFE=>2xSTL',
        DurationMs: 6 * HOUR_MS,
        Inputs: [{ CommodityTicker: 'FE', Amount: 2 }],
        Outputs: [{ CommodityTicker: 'STL', Amount: 2 }],
      },
    ],
  }),
  makeBuilding({
    Ticker: 'ELP',
    AreaCost: 25,
    Expertise: 'ELECTRONICS',
    Settlers: 50,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 12 }],
    Recipes: [
      // 高利润配方（产量稍低）
      {
        RecipeName: '2xSTL=>2xGAD',
        DurationMs: 6 * HOUR_MS,
        Inputs: [{ CommodityTicker: 'STL', Amount: 2 }],
        Outputs: [{ CommodityTicker: 'GAD', Amount: 2 }],
      },
      // 高产量配方（利润更低）
      {
        RecipeName: '6xFE=>5xGAD',
        DurationMs: 6 * HOUR_MS,
        Inputs: [{ CommodityTicker: 'FE', Amount: 6 }],
        Outputs: [{ CommodityTicker: 'GAD', Amount: 5 }],
      },
    ],
  }),
  makeBuilding({
    Ticker: 'CHP',
    AreaCost: 25,
    Expertise: 'CHEMISTRY',
    Pioneers: 50,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 8 }],
    Recipes: [
      {
        RecipeName: '1xBAD=>1xCHM',
        DurationMs: 12 * HOUR_MS,
        Inputs: [{ CommodityTicker: 'BAD', Amount: 1 }],
        Outputs: [{ CommodityTicker: 'CHM', Amount: 1 }],
      },
      // 循环配方用于测试环路保护：A <-> B
      {
        RecipeName: '1xCYC_B=>1xCYC_A',
        DurationMs: 6 * HOUR_MS,
        Inputs: [{ CommodityTicker: 'CYC_B', Amount: 1 }],
        Outputs: [{ CommodityTicker: 'CYC_A', Amount: 1 }],
      },
      {
        RecipeName: '1xCYC_A=>1xCYC_B',
        DurationMs: 6 * HOUR_MS,
        Inputs: [{ CommodityTicker: 'CYC_A', Amount: 1 }],
        Outputs: [{ CommodityTicker: 'CYC_B', Amount: 1 }],
      },
    ],
  }),
  makeBuilding({
    Ticker: 'WPL',
    AreaCost: 25,
    Expertise: 'MANUFACTURING',
    Pioneers: 50,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 8 }],
    Recipes: [
      {
        RecipeName: '1xCHM+1xGRN=>1xFIN',
        DurationMs: 6 * HOUR_MS,
        Inputs: [
          { CommodityTicker: 'CHM', Amount: 1 },
          { CommodityTicker: 'GRN', Amount: 1 },
        ],
        Outputs: [{ CommodityTicker: 'FIN', Amount: 1 }],
      },
    ],
  }),
];

export const TEST_WORKFORCE_NEEDS: WorkforceNeed[] = [
  {
    WorkforceType: 'PIONEER',
    Needs: [{ MaterialTicker: 'RAT', Amount: 4 }],
  },
  {
    WorkforceType: 'SETTLER',
    Needs: [{ MaterialTicker: 'RAT', Amount: 6 }],
  },
];

export const TEST_RESOURCES = new Map<string, ExtractableResourceType>([
  ['FEO', 'MINERAL'],
  ['H2O', 'LIQUID'],
]);

export function makeEconomics(
  prices: Record<string, number>,
  masses: Record<string, { weight: number; volume: number }> = {},
): ChainEconomics {
  return {
    getBuyPrice: ticker => prices[ticker],
    getSellPrice: ticker => prices[ticker],
    getMaterialMass: ticker => masses[ticker] ?? { weight: 0.5, volume: 0.5 },
  };
}

export function makeConfig(overrides: Partial<ChainConfig> = {}): ChainConfig {
  return {
    targetTicker: 'GAD',
    mode: 'profit',
    minAvgBaseProfit: DEFAULT_MIN_AVG_BASE_PROFIT,
    baseStorageWeight: DEFAULT_BASE_STORAGE.weight,
    baseStorageVolume: DEFAULT_BASE_STORAGE.volume,
    minStorageDays: DEFAULT_MIN_STORAGE_DAYS,
    fillLeftoverWithSto: true,
    extractionFactor: 0.5,
    defaultExperts: 0,
    allowMiningMerge: true,
    queueSlots: DEFAULT_CHAIN_QUEUE_SLOTS,
    overrides: {},
    stoOverrides: {},
    ...overrides,
  };
}

export const zeroWorkforce = () => ({
  Pioneers: 0,
  Settlers: 0,
  Technicians: 0,
  Engineers: 0,
  Scientists: 0,
});

export function makeSearchPlanet(id: string, overrides: Partial<SearchPlanet> = {}): SearchPlanet {
  return {
    id,
    name: id,
    surface: true,
    gravity: 'NORMAL',
    pressure: 'NORMAL',
    temperature: 'NORMAL',
    fertility: -1,
    cogcStatus: null,
    cogcPrograms: [],
    hasLocalMarket: false,
    hasCogc: false,
    hasWarehouse: false,
    hasAdm: false,
    hasShipyard: false,
    plotsTotal: 50,
    plotsUsed: 5,
    ghostSites: 0,
    resources: [],
    ...overrides,
  };
}

export function makePlatform(params: {
  id: string;
  type: string;
  ticker: string;
  area: number;
  condition: number;
  reclaim?: readonly [string, number][];
}): PrunApi.Platform {
  return {
    siteId: 'site',
    id: params.id,
    module: {
      id: `${params.id}-module`,
      platformId: params.id,
      reactorId: `${params.id}-reactor`,
      reactorName: params.ticker,
      reactorTicker: params.ticker,
      type: params.type,
    },
    area: params.area,
    creationTime: { timestamp: 0 },
    reclaimableMaterials: (params.reclaim ?? []).map(([ticker, amount]) => ({
      material: { ticker, name: ticker },
      amount,
    })),
    repairMaterials: [],
    repairMaterials24: [],
    repairMaterials48: [],
    bookValue: { amount: 0, currency: 'NCC' },
    condition: params.condition,
    lastRepair: null,
  } as unknown as PrunApi.Platform;
}

export function makeSite(params: {
  planetId: string;
  area?: number;
  investedPermits?: number;
  maximumPermits?: number;
  platforms: PrunApi.Platform[];
}): PrunApi.Site {
  const systemId = params.planetId.slice(0, 6);
  return {
    siteId: `site-${params.planetId}`,
    address: {
      lines: [
        { type: 'SYSTEM', entity: { id: systemId, naturalId: systemId, name: systemId } },
        {
          type: 'PLANET',
          entity: { id: `planet-${params.planetId}`, naturalId: params.planetId, name: 'Alpha' },
        },
      ],
    },
    platforms: params.platforms,
    buildOptions: { options: [] },
    area: params.area ?? 500,
    investedPermits: params.investedPermits ?? 1,
    maximumPermits: params.maximumPermits ?? 3,
  } as unknown as PrunApi.Site;
}

export function activeCogcEnv(
  code: string,
  extra: Partial<PlanetEnvironment> = {},
): PlanetEnvironment {
  const now = Date.now();
  return {
    surface: true,
    gravity: 1,
    pressure: 1,
    temperature: 20,
    resources: [],
    cogcPrograms: [
      {
        ProgramType: `ADVERTISING_${code}`,
        StartEpochMs: now - 60_000,
        EndEpochMs: now + 60_000,
      },
    ],
    ...extra,
  };
}
