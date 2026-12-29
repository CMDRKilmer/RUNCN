import { describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import {
  calcPermitsArea,
  calcRequiredPermits,
  planEfficiencyBreakdown,
} from '@src/features/XIT/PLAN/plan-production';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import {
  adaptBaseToExistingRetrofitSite,
  applyManualBaseEdit,
  calcChainEfficiencyBreakdown,
  computeGroupRecipeRatios,
  createPackerContext,
  hasManualBaseEdit,
  isCorporateHqPlanet,
  packGroupIntoBases,
  type PackingTask,
} from './chain-packer';
import {
  buildBasePlanForExport,
  buildIndexedPlanetPool,
  buildManualPlanetCandidate,
  createPlanetConstraints,
  evaluateBaseOnPlanet,
  getPlanetActiveCogcProgramTypes,
  pickRecommendedAgriculturePlanet,
  planChainWithPlanets,
  recommendChainPlanets,
} from './chain-planets';
import { planIndustrialChain } from './chain-planner';
import { createExtractionRecipeOption, inferExtractableResourceTypes } from './chain-recipes';
import {
  calcRetrofitNetMaterialCost,
  computeBaseRetrofitPlan,
  getChangedRetrofitBuildings,
  normalizeExistingSite,
  summarizeRetrofitPlans,
} from './chain-retrofit';
import type { ChainExistingSite } from './chain-types';
import {
  buildCogcCounts,
  buildKpiCards,
  buildProdRows,
  buildProfitView,
  cogcOptionsFor,
  computeLandedTotals,
  createChainEconomics,
  fmtPlanetOpt,
  fmtProfit,
} from './chain-ui-helpers';
import { computeBaseStorage } from './chain-storage';
import {
  DEFAULT_BASE_STORAGE,
  DEFAULT_CHAIN_QUEUE_SLOTS,
  DEFAULT_EXPERTS,
  DEFAULT_MIN_AVG_BASE_PROFIT,
  DEFAULT_MIN_STORAGE_DAYS,
  MAX_BASE_AREA,
  type ChainConfig,
  type ChainEconomics,
  type ChainMarketLiquidity,
  type ChainPlannedBase,
  type ExtractableResourceType,
} from './chain-types';

const mockGraph: Record<string, string[]> = {
  'VH-331': ['AA-001', 'BB-002'],
  'AA-001': ['VH-331', 'BB-002'],
  'BB-002': ['VH-331', 'AA-001'],
  'ZV-307': ['VH-331'],
  'UV-351': ['VH-331'],
  'OT-580': ['VH-331'],
};

vi.mock('@src/infrastructure/fio/routes', () => ({
  routesStore: {
    version: 1,
    getNeighbors: (systemId: string) => mockGraph[systemId.toUpperCase()] ?? [],
  },
}));

vi.mock('@src/utils/format', () => ({
  fixed0: (v?: number) => (v === undefined ? '' : Math.round(v).toLocaleString('en-US')),
  fixed1: (v?: number) => (v === undefined ? '' : v.toFixed(1)),
  percent0: (v?: number) => (v === undefined ? '' : `${Math.round(v * 100)}%`),
  percent1: (v?: number) => (v === undefined ? '' : `${(v * 100).toFixed(1)}%`),
}));

const HOUR_MS = 3_600_000;

function makeBuilding(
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

const TEST_CATALOG: FioBuilding[] = [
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

const TEST_WORKFORCE_NEEDS: WorkforceNeed[] = [
  {
    WorkforceType: 'PIONEER',
    Needs: [{ MaterialTicker: 'RAT', Amount: 4 }],
  },
  {
    WorkforceType: 'SETTLER',
    Needs: [{ MaterialTicker: 'RAT', Amount: 6 }],
  },
];

const TEST_RESOURCES = new Map<string, ExtractableResourceType>([
  ['FEO', 'MINERAL'],
  ['H2O', 'LIQUID'],
]);

function makeEconomics(
  prices: Record<string, number>,
  masses: Record<string, { weight: number; volume: number }> = {},
): ChainEconomics {
  return {
    getBuyPrice: ticker => prices[ticker],
    getSellPrice: ticker => prices[ticker],
    getMaterialMass: ticker => masses[ticker] ?? { weight: 0.5, volume: 0.5 },
  };
}

function makeConfig(overrides: Partial<ChainConfig> = {}): ChainConfig {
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

const zeroWorkforce = () => ({
  Pioneers: 0,
  Settlers: 0,
  Technicians: 0,
  Engineers: 0,
  Scientists: 0,
});

function makeSearchPlanet(id: string, overrides: Partial<SearchPlanet> = {}): SearchPlanet {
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

function makePlatform(params: {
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

function makeSite(params: {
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

function activeCogcEnv(code: string, extra: Partial<PlanetEnvironment> = {}): PlanetEnvironment {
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

describe('XIT CHAIN planner core', () => {
  it('enforces <= 500 area (1 permit), fills bases, and respects profit vs output mode', () => {
    // 设 FEO 价格偏高使上游 SME/EXT 均不盈利（全部外购），纯对比 GAD 的两个配方：
    // 配方 1：2xSTL (3200) -> 2xGAD (6000) => 每批毛利 2800（高利润、低产量）
    // 配方 2：6xFE (12900) -> 5xGAD (15000) => 每批毛利 2100（低利润、2.5 倍高产量）
    const econMode = makeEconomics({
      BSE: 500,
      RAT: 100,
      FEO: 2000,
      FE: 2150,
      STL: 1600,
      GAD: 3000,
    });

    const profitPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econMode,
      config: makeConfig({ targetTicker: 'GAD', mode: 'profit', minAvgBaseProfit: 100_000 }),
    });

    const outputPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econMode,
      config: makeConfig({ targetTicker: 'GAD', mode: 'output', minAvgBaseProfit: 100_000 }),
    });

    expect(profitPlan.bases.length).toBeGreaterThan(0);
    expect(outputPlan.bases.length).toBeGreaterThan(0);
    for (const base of [...profitPlan.bases, ...outputPlan.bases]) {
      expect(base.area).toBeLessThanOrEqual(MAX_BASE_AREA);
      expect(base.area).toBeGreaterThanOrEqual(420);
    }

    expect(profitPlan.totalDailyProfit).toBeGreaterThan(outputPlan.totalDailyProfit);
    expect(outputPlan.targetDailyOutput).toBeGreaterThan(profitPlan.targetDailyOutput);
  });

  it('merges extraction with ore-processing into 1 hybrid base when merging outperforms split & buy', () => {
    // SME 单炼仅 ~55k/基（不足 10 万），EXT 单采 ~145k/基；
    // 拆分 2 基均利 ~100k 边缘，若设均利门槛 110k：
    //   - 买矿只炼：55k < 110k ❌
    //   - 拆分 2 基：(55k + 145k) / 2 = 100k < 110k ❌
    //   - 合并 1 混合基地（SME + EXT 塞满 500 面积）：单基 > 120k >= 110k ✅
    const economics = makeEconomics({
      BSE: 500,
      RAT: 80,
      FEO: 270,
      FE: 740,
    });

    const mergedPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'FE',
        allowMiningMerge: true,
        minAvgBaseProfit: 110_000,
      }),
    });

    const splitPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'FE',
        allowMiningMerge: false,
        minAvgBaseProfit: 110_000,
      }),
    });

    expect(mergedPlan.bases.length).toBe(1);
    expect(mergedPlan.bases[0].isHybridMining).toBe(true);
    expect(mergedPlan.meetsProfitThreshold).toBe(true);
    expect(mergedPlan.avgBaseProfit).toBeGreaterThanOrEqual(110_000);
    expect(splitPlan.bases.every(b => !b.isHybridMining)).toBe(true);
    expect(splitPlan.meetsProfitThreshold).toBe(false);
    for (const b of mergedPlan.bases) {
      expect(b.area).toBeLessThanOrEqual(MAX_BASE_AREA);
    }
  });

  it('prunes negative-profit and low-profit upstreams to enforce global average >= 100k', () => {
    // FIN 极高利（单基地 > 220k），GRN 微利（~30k，仍拉高总利润但保留后均利 > 100k），
    // CHM 严重亏损（必须被剪枝为 bought_negative）。
    const economics = makeEconomics({
      BSE: 500,
      RAT: 100,
      H2O: 50,
      GRN: 160, // FRM 12h 产 12 GRN，满编约 +30k~+40k/天
      BAD: 5000,
      CHM: 1000, // CHP 严重亏损
      FIN: 5000, // WPL 高利润
    });

    const plan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'FIN',
        minAvgBaseProfit: 100_000,
      }),
    });

    expect(plan.meetsProfitThreshold).toBe(true);
    expect(plan.avgBaseProfit).toBeGreaterThanOrEqual(100_000);

    const chmNode = plan.nodes.find(n => n.ticker === 'CHM');
    expect(chmNode?.status).toBe('bought_negative');

    // 当门槛提高到 180k 时，GRN 虽为正利但拉低全局均值，应被裁剪为 bought_low_profit
    const strictPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'FIN',
        minAvgBaseProfit: 180_000,
      }),
    });
    expect(strictPlan.meetsProfitThreshold).toBe(true);
    expect(strictPlan.avgBaseProfit).toBeGreaterThanOrEqual(180_000);
    const grnStrict = strictPlan.nodes.find(n => n.ticker === 'GRN');
    expect(grnStrict?.status).toBe('bought_low_profit');
  });

  it('handles recipe graph cycles safely without infinite recursion', () => {
    const economics = makeEconomics({
      BSE: 500,
      RAT: 100,
      CYC_A: 1000,
      CYC_B: 500,
    });

    const plan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({ targetTicker: 'CYC_A', minAvgBaseProfit: 0 }),
    });

    expect(plan.cyclesDetected.length).toBeGreaterThan(0);
    expect(plan.bases.length).toBeGreaterThan(0);
  });

  it('computes storage cycle with 1500t/m3 base storage and adds STO automatically for bulky bases', () => {
    // 验证纯仓储计算口径
    const summary = computeBaseStorage(
      new Map([['FEO', 1000]]), // 每天产出 1000 单位
      0,
      DEFAULT_BASE_STORAGE,
      () => ({ weight: 1, volume: 0.5 }),
      7,
    );
    expect(summary.capacityWeight).toBe(1500);
    expect(summary.cycleDays).toBeCloseTo(1.5, 5);
    expect(summary.cycleLimiting).toBe('t');
    expect(summary.meetsTargetCycle).toBe(false);

    // 重货高产基地应自动配置 STO 仓库以拉高库存周期至 >= 7 天
    const heavyEconomics = makeEconomics(
      {
        BSE: 500,
        RAT: 100,
        FEO: 800,
      },
      {
        FEO: { weight: 4.5, volume: 2.0 },
        RAT: { weight: 0.2, volume: 0.2 },
      },
    );
    const heavyPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: heavyEconomics,
      config: makeConfig({
        targetTicker: 'FEO',
        minStorageDays: 7,
        minAvgBaseProfit: 0,
      }),
    });

    expect(heavyPlan.bases.length).toBe(1);
    const mineBase = heavyPlan.bases[0];
    expect(mineBase.stoCount).toBeGreaterThan(0);
    expect(mineBase.area).toBeLessThanOrEqual(MAX_BASE_AREA);
    expect(mineBase.storage.cycleDays).toBeGreaterThanOrEqual(7);
  });

  it('recommends non-overlapping optimal planets and evaluates real planet env costs & exports BPLAN', () => {
    const planets: SearchPlanet[] = [
      {
        id: 'AA-001a',
        name: 'Iron Prime',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_METALLURGY'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: true,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 10,
        ghostSites: 0,
        resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 42, maxDaily: 56 }],
      },
      {
        id: 'AA-001b',
        name: 'Tech Haven',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: 0.3,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_ELECTRONICS'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: false,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [],
      },
      {
        id: 'BB-002a',
        name: 'Cold Harsh',
        surface: true,
        gravity: 'HIGH',
        pressure: 'LOW',
        temperature: 'LOW',
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_ELECTRONICS'],
        hasLocalMarket: false,
        hasCogc: true,
        hasWarehouse: false,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 40,
        ghostSites: 0,
        resources: [],
      },
    ];

    const economics = makeEconomics({
      BSE: 500,
      MCG: 10,
      SEA: 200,
      INS: 50,
      BL: 1000,
      RAT: 80,
      FEO: 200,
      FE: 1200,
      STL: 2600,
      GAD: 6500,
    });
    const config = makeConfig({
      targetTicker: 'GAD',
      minAvgBaseProfit: 100_000,
    });
    const plan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config,
    });

    const rec = recommendChainPlanets({
      bases: plan.bases,
      planets,
      details: {
        'AA-001a': {
          factors: { FEO: 0.6 },
          facilities: {
            hasLocalMarket: true,
            hasCogc: true,
            hasWarehouse: true,
            hasAdm: false,
            hasShipyard: false,
          },
          savedAt: Date.now(),
        },
      },
      popr: {},
      options: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: false,
      },
    });

    // 每个基地不应分配到重复星球，且电子基地优先选三正常的 AA-001b 而非恶劣环境的 BB-002a
    const assignedIds = [...rec.selectedByBase.values()]
      .map(c => c?.planet.id)
      .filter((x): x is string => x !== undefined);
    expect(new Set(assignedIds).size).toBe(assignedIds.length);

    const elecBase = plan.bases.find(b => b.cogcIndustry === 'ELECTRONICS');
    expect(elecBase).toBeDefined();
    expect(rec.selectedByBase.get(elecBase!.key)?.planet.id).toBe('AA-001b');

    // 验证恶劣环境星球的环境建造成本显著高于三正常星
    const buildingMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const normalEval = evaluateBaseOnPlanet({
      base: elecBase!,
      planet: planets[1],
      buildingByTicker: buildingMap,
      economics,
      config,
      includeRealFertility: false,
    });
    const harshEval = evaluateBaseOnPlanet({
      base: elecBase!,
      planet: planets[2],
      buildingByTicker: buildingMap,
      economics,
      config,
      includeRealFertility: false,
    });
    expect(harshEval.buildCost).toBeGreaterThan(normalEval.buildCost);

    // 验证导出到 XIT BPLAN / JH 的结构
    const exported = buildBasePlanForExport({
      base: elecBase!,
      planName: '测试基地',
      exchange: 'IC1',
      planetId: 'AA-001b',
    });
    expect(exported.permits).toBe(1);
    expect(exported.planet).toBe('AA-001b');
    expect(exported.cogcIndustry).toBe('ELECTRONICS');
    expect((exported.buildings as { ticker: string }[])[0].ticker).toBe('CM');
  });

  it('uses recommended planet fertility for agriculture planning without double-applying on landing', () => {
    const planets: SearchPlanet[] = [
      {
        id: 'AA-001a',
        name: 'Fertile Haven',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: 0.66, // 1 + 0.66 * 10 / 33 = 1.20 (120%)
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_AGRICULTURE'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: true,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [],
      },
      {
        id: 'AA-001b',
        name: 'Low Fert',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: 0.0, // 100%
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_AGRICULTURE'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: false,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [],
      },
    ];

    const picked = pickRecommendedAgriculturePlanet({
      planets,
      details: {},
      popr: {},
      options: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
      },
    });
    expect(picked?.planet.id).toBe('AA-001a');
    expect(picked?.fertilityPercent).toBe(120);

    const economics = makeEconomics({
      BSE: 500,
      MCG: 0, // 令三正常星环境建材成本为 0，便于精确检验不重复乘肥力
      RAT: 100,
      H2O: 50,
      GRN: 400,
    });

    const basePlan100 = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({ targetTicker: 'GRN', minAvgBaseProfit: 0, minStorageDays: 0 }),
    });
    const fertilePlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'GRN',
        minAvgBaseProfit: 0,
        minStorageDays: 0,
        agricultureFertility: picked?.planet.fertility,
      }),
    });

    // 按推荐星 120% 肥力规划，产出与利润显著高于 100% 基准
    expect(fertilePlan.targetDailyOutput).toBeGreaterThan(basePlan100.targetDailyOutput * 1.15);
    expect(fertilePlan.totalDailyProfit).toBeGreaterThan(basePlan100.totalDailyProfit);
    expect(fertilePlan.bases[0].production[0].fertilityFactor).toBeCloseTo(1.2, 5);

    // 落地回算到同一颗推荐星 AA-001a 时，不应把 1.20 肥力再乘一次
    const buildingMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const samePlanetEval = evaluateBaseOnPlanet({
      base: fertilePlan.bases[0],
      planet: planets[0],
      buildingByTicker: buildingMap,
      economics,
      config: makeConfig({
        targetTicker: 'GRN',
        minAvgBaseProfit: 0,
        minStorageDays: 0,
        agricultureFertility: picked?.planet.fertility,
      }),
      includeRealFertility: true,
    });
    expect(samePlanetEval.dailyProfit).toBeCloseTo(fertilePlan.bases[0].dailyProfit, 2);

    // 切换到 100% 肥力星 AA-001b 时，落地利润准确下降
    const lowerFertEval = evaluateBaseOnPlanet({
      base: fertilePlan.bases[0],
      planet: planets[1],
      buildingByTicker: buildingMap,
      economics,
      config: makeConfig({
        targetTicker: 'GRN',
        minAvgBaseProfit: 0,
        minStorageDays: 0,
        agricultureFertility: picked?.planet.fertility,
      }),
      includeRealFertility: true,
    });
    expect(lowerFertEval.dailyProfit).toBeLessThan(samePlanetEval.dailyProfit);
  });

  it('completes deep 5-tier multi-recipe chains + 4576-planet UNIVERSE recommendation within 500ms without freezing', () => {
    // 构造模拟真实 PrUn 终局产物的 5 层、5 阶人口、多配方分支重度图 + 4576 颗全宇宙星球
    const deepCatalog: FioBuilding[] = [
      makeBuilding({ Ticker: 'CM', AreaCost: 25 }),
      makeBuilding({ Ticker: 'HB1', AreaCost: 10 }),
      makeBuilding({ Ticker: 'HB2', AreaCost: 12 }),
      makeBuilding({ Ticker: 'HB3', AreaCost: 14 }),
      makeBuilding({ Ticker: 'HB4', AreaCost: 16 }),
      makeBuilding({ Ticker: 'HB5', AreaCost: 18 }),
      makeBuilding({ Ticker: 'HBB', AreaCost: 12 }),
      makeBuilding({ Ticker: 'HBC', AreaCost: 14 }),
      makeBuilding({ Ticker: 'HBM', AreaCost: 16 }),
      makeBuilding({ Ticker: 'HBL', AreaCost: 18 }),
      makeBuilding({ Ticker: 'STO', AreaCost: 25 }),
      makeBuilding({ Ticker: 'EXT', AreaCost: 25, Expertise: 'RESOURCE_EXTRACTION', Pioneers: 60 }),
      makeBuilding({ Ticker: 'RIG', AreaCost: 10, Expertise: 'RESOURCE_EXTRACTION', Pioneers: 30 }),
      makeBuilding({ Ticker: 'COL', AreaCost: 15, Expertise: 'RESOURCE_EXTRACTION', Pioneers: 50 }),
    ];

    const industries = [
      'METALLURGY',
      'CHEMISTRY',
      'CONSTRUCTION',
      'MANUFACTURING',
      'ELECTRONICS',
      'FOOD_INDUSTRIES',
      'FUEL_REFINING',
    ];
    const resources = ['FEO', 'ALO', 'SIO', 'LST', 'H2O', 'O', 'H', 'AMM'];
    const prices: Record<string, number> = { BSE: 500, RAT: 90, DW: 60 };
    for (const r of resources) {
      prices[r] = 150;
    }

    // 4 层 × 每层 6 种物料 × 每种 2~3 个备选配方（含 5 阶混合人口建筑）
    for (let layer = 1; layer <= 4; layer++) {
      for (let idx = 0; idx < 6; idx++) {
        const outTicker = layer === 4 && idx === 0 ? 'ENDGAME' : `M${layer}_${idx}`;
        const prevTickers =
          layer === 1
            ? [resources[idx % resources.length], resources[(idx + 1) % resources.length]]
            : [`M${layer - 1}_${idx}`, `M${layer - 1}_${(idx + 1) % 6}`];
        prices[outTicker] = 400 * Math.pow(3, layer) + idx * 100;

        for (let alt = 0; alt < 2; alt++) {
          const ind = industries[(layer + idx + alt) % industries.length];
          deepCatalog.push(
            makeBuilding({
              Ticker: `B${layer}_${idx}_${alt}`,
              AreaCost: 20 + layer * 4,
              Expertise: ind,
              Pioneers: layer <= 2 ? 40 : 10,
              Settlers: layer >= 2 ? 30 : 0,
              Technicians: layer >= 3 ? 25 : 0,
              Engineers: layer >= 3 ? 20 : 0,
              Scientists: layer >= 4 ? 15 : 0,
              Recipes: [
                {
                  RecipeName: `R${alt}=>${outTicker}`,
                  DurationMs: (6 + alt * 2) * HOUR_MS,
                  Inputs: [
                    { CommodityTicker: prevTickers[0], Amount: 2 + alt },
                    { CommodityTicker: prevTickers[1], Amount: 1 + alt },
                  ],
                  Outputs: [{ CommodityTicker: outTicker, Amount: 2 + alt }],
                },
              ],
            }),
          );
        }
      }
    }

    const deepResources = new Map<string, ExtractableResourceType>([
      ['FEO', 'MINERAL'],
      ['ALO', 'MINERAL'],
      ['SIO', 'MINERAL'],
      ['LST', 'MINERAL'],
      ['H2O', 'LIQUID'],
      ['O', 'GASEOUS'],
      ['H', 'GASEOUS'],
      ['AMM', 'GASEOUS'],
    ]);

    const deepWfNeeds: WorkforceNeed[] = [
      { WorkforceType: 'PIONEER', Needs: [{ MaterialTicker: 'RAT', Amount: 4 }] },
      {
        WorkforceType: 'SETTLER',
        Needs: [
          { MaterialTicker: 'RAT', Amount: 4 },
          { MaterialTicker: 'DW', Amount: 5 },
        ],
      },
      {
        WorkforceType: 'TECHNICIAN',
        Needs: [
          { MaterialTicker: 'RAT', Amount: 4 },
          { MaterialTicker: 'DW', Amount: 7 },
        ],
      },
      {
        WorkforceType: 'ENGINEER',
        Needs: [
          { MaterialTicker: 'RAT', Amount: 4 },
          { MaterialTicker: 'DW', Amount: 7 },
        ],
      },
      {
        WorkforceType: 'SCIENTIST',
        Needs: [
          { MaterialTicker: 'RAT', Amount: 4 },
          { MaterialTicker: 'DW', Amount: 7 },
        ],
      },
    ];

    // 生成 4576 颗模拟全宇宙星球
    const allPrograms = industries.map(i => `ADVERTISING_${i}`);
    allPrograms.push('ADVERTISING_RESOURCE_EXTRACTION', 'ADVERTISING_AGRICULTURE');
    const systems = ['VH-331', 'AA-001', 'BB-002', 'ZV-307', 'UV-351', 'OT-580'];
    const bigPlanets: SearchPlanet[] = [];
    for (let i = 0; i < 4576; i++) {
      const sys = systems[i % systems.length];
      bigPlanets.push({
        id: `${sys}${String.fromCharCode(97 + (i % 6))}${i}`,
        name: `Planet-${i}`,
        surface: i % 10 !== 0,
        gravity: i % 5 === 0 ? 'HIGH' : 'NORMAL',
        pressure: i % 7 === 0 ? 'LOW' : 'NORMAL',
        temperature: i % 9 === 0 ? 'LOW' : 'NORMAL',
        fertility: i % 12 === 0 ? 0.5 : -1,
        cogcStatus: i % 4 === 0 ? 'ACTIVE' : null,
        cogcPrograms: i % 4 === 0 ? [allPrograms[i % allPrograms.length]] : [],
        hasLocalMarket: i % 8 === 0,
        hasCogc: i % 4 === 0,
        hasWarehouse: i % 10 === 0,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 10,
        ghostSites: 0,
        resources:
          i % 3 === 0
            ? [
                {
                  ticker: resources[i % resources.length],
                  type: deepResources.get(resources[i % resources.length])!,
                  daily: 35,
                  maxDaily: 50,
                },
              ]
            : [],
      });
    }

    const t0 = Date.now();
    const plan = planIndustrialChain({
      catalog: deepCatalog,
      workforceNeeds: deepWfNeeds,
      extractableResources: deepResources,
      economics: makeEconomics(prices),
      config: makeConfig({
        targetTicker: 'ENDGAME',
        defaultExperts: 5,
        minAvgBaseProfit: 100_000,
      }),
    });
    const rec = recommendChainPlanets({
      bases: plan.bases,
      planets: bigPlanets,
      details: {},
      popr: {},
      options: {
        anchorExchange: 'UNIVERSE',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
      },
    });
    const elapsed = Date.now() - t0;

    expect(plan.bases.length).toBeGreaterThan(0);
    expect(rec.selectedByBase.size).toBe(plan.bases.length);
    // 5 层多配方重度图 + 4576 颗星 UNIVERSE 全星域推荐必须在极短时间内完成，绝不卡死网页
    expect(elapsed).toBeLessThan(600);
  });

  it('prunes incinerator-style deeply losing branches (e.g. 40 INC->C trash recipes) without graph explosion', () => {
    const incRecipes = [
      {
        RecipeName: '4xGRN=>4xC',
        DurationMs: 4 * HOUR_MS,
        Inputs: [{ CommodityTicker: 'GRN', Amount: 4 }],
        Outputs: [{ CommodityTicker: 'C', Amount: 4 }],
      },
    ];
    const extraBuildings: FioBuilding[] = [];
    const prices: Record<string, number> = {
      BSE: 500,
      RAT: 80,
      FEO: 150,
      H2O: 50,
      GRN: 100,
      C: 200,
      FE: 1500,
    };

    // 模拟真实游戏里 INC 用 40 种昂贵成品烧碳，每种成品还有自己独立的上游产线
    for (let i = 0; i < 40; i++) {
      const lux = `LUX_${i}`;
      const sub = `SUB_${i}`;
      prices[lux] = 5000 + i * 200;
      prices[sub] = 2000 + i * 100;
      incRecipes.push({
        RecipeName: `1x${lux}=>4xC`,
        DurationMs: 4 * HOUR_MS,
        Inputs: [{ CommodityTicker: lux, Amount: 1 }],
        Outputs: [{ CommodityTicker: 'C', Amount: 4 }],
      });
      extraBuildings.push(
        makeBuilding({
          Ticker: `LXF_${i}`,
          AreaCost: 25,
          Expertise: 'FOOD_INDUSTRIES',
          Pioneers: 40,
          Recipes: [
            {
              RecipeName: `2x${sub}=>1x${lux}`,
              DurationMs: 8 * HOUR_MS,
              Inputs: [{ CommodityTicker: sub, Amount: 2 }],
              Outputs: [{ CommodityTicker: lux, Amount: 1 }],
            },
          ],
        }),
      );
    }

    const incCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'INC',
        AreaCost: 12,
        Expertise: 'RESOURCE_EXTRACTION',
        Pioneers: 40,
        Recipes: incRecipes,
      }),
      makeBuilding({
        Ticker: 'SME_C',
        AreaCost: 30,
        Expertise: 'METALLURGY',
        Pioneers: 50,
        Recipes: [
          {
            RecipeName: '6xFEO+1xC=>3xFE',
            DurationMs: 6 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'FEO', Amount: 6 },
              { CommodityTicker: 'C', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'FE', Amount: 3 }],
          },
        ],
      }),
      ...extraBuildings,
    ];

    const t0 = Date.now();
    const plan = planIndustrialChain({
      catalog: incCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeEconomics(prices),
      config: makeConfig({ targetTicker: 'FE', minAvgBaseProfit: 100_000 }),
    });
    const elapsed = Date.now() - t0;

    expect(plan.bases.length).toBeGreaterThan(0);
    // 绝不把 40 种 LUX_i 昂贵成品拖进产业链
    expect(plan.nodes.some(n => n.ticker.startsWith('LUX_'))).toBe(false);
    expect(elapsed).toBeLessThan(100);
  });

  it('reconciles consolidated daily net profit with external net cashflow, excludes unpriced inputs, and deducts planet fees & missing CoGC', () => {
    // 1) ASK_BID 存在买卖价差时，全链日总净利润严格等于 净销售 - 净采购 - 人口 - 日折旧（不重复扣链内价差）
    const spreadEconomics: ChainEconomics = {
      getBuyPrice: ticker =>
        ({
          BSE: 500,
          MCG: 10,
          RAT: 80,
          FEO: 200,
          FE: 1300,
          STL: 2800,
          GAD: 7000,
        })[ticker],
      getSellPrice: ticker =>
        ({
          BSE: 450,
          MCG: 8,
          RAT: 75,
          FEO: 180,
          FE: 1100,
          STL: 2400,
          GAD: 6500,
        })[ticker],
      getMaterialMass: () => ({ weight: 0.5, volume: 0.5 }),
    };

    const plan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: spreadEconomics,
      config: makeConfig({
        targetTicker: 'GAD',
        minAvgBaseProfit: 100_000,
        companyHq: { faction: 'AI', usedPermits: 1, totalPermits: 4 },
      }),
    });

    const sales = plan.netSales.reduce((s, x) => s + x.dailyValue, 0);
    const rawBuy = plan.netPurchases.reduce((s, x) => s + x.dailyValue, 0);
    const wfBuy = plan.workforcePurchases.reduce((s, x) => s + x.dailyValue, 0);
    const repairs = plan.bases.reduce((s, b) => s + b.dailyRepairs, 0);
    expect(plan.totalDailyProfit).toBeCloseTo(sales - rawBuy - wfBuy - repairs, 2);

    // 2) 缺价原料配方不得按 0 元原料白嫖出虚高利润
    const missingInputEcon = makeEconomics({
      BSE: 500,
      RAT: 80,
      // STL 缺价（undefined），只有 FE 有价：不得选 STL->GAD 假装原料免费
      FEO: 200,
      FE: 1800,
      GAD: 3000,
    });
    const pricedPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: missingInputEcon,
      config: makeConfig({ targetTicker: 'GAD', minAvgBaseProfit: 0 }),
    });
    const gadNode = pricedPlan.nodes.find(n => n.ticker === 'GAD');
    expect(gadNode?.selectedRecipeName).toBe('6xFE=>5xGAD');

    // 3) 推荐星含生产税且缺少 CoGC 时：与 XIT FIN 统一口径，落地日利润仅反映缺少 CoGC 的效率差额，不扣除本地生产费（生产费仅作参考明细）
    const elecBase = plan.bases.find(b => b.cogcIndustry === 'ELECTRONICS')!;
    const noCogcPlanet: SearchPlanet = {
      id: 'AA-001z',
      name: 'Taxed Planet',
      surface: true,
      gravity: 'NORMAL',
      pressure: 'NORMAL',
      temperature: 'NORMAL',
      fertility: -1,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_METALLURGY'], // 与 ELECTRONICS 不匹配
      hasLocalMarket: true,
      hasCogc: true,
      hasWarehouse: false,
      hasAdm: true,
      hasShipyard: false,
      plotsTotal: 50,
      plotsUsed: 10,
      ghostSites: 0,
      resources: [],
    };
    const buildingMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const ev = evaluateBaseOnPlanet({
      base: elecBase,
      planet: noCogcPlanet,
      planetEnv: {
        surface: true,
        gravity: 1.0,
        pressure: 1.0,
        temperature: 20,
        resources: [],
        productionFees: [
          {
            Category: 'ELECTRONICS',
            WorkforceLevel: 'SETTLER',
            FeeAmount: 500,
            FeeCurrency: 'ICA',
          },
        ],
      },
      marketCurrency: 'ICA',
      buildingByTicker: buildingMap,
      economics: spreadEconomics,
      config: makeConfig({ targetTicker: 'GAD' }),
      includeRealFertility: true,
    });
    expect(ev.cogcMatched).toBe(false);
    expect(ev.dailyProductionFee).toBeGreaterThan(0);
    expect(ev.productionFees).toHaveLength(1);
    expect(ev.productionFees[0].currency).toBe('ICA');
    expect(ev.dailyProfit).toBeCloseTo(
      ev.revenue - ev.materialCost - ev.workforceCost - ev.dailyRepairs,
      6,
    );
    expect(ev.dailyProfit).toBeLessThan(elecBase.dailyProfit);
    const elecLine = elecBase.production[0].lines[0];
    expect(ev.lineOutputs?.[elecLine.option.id]).toBeDefined();
    expect(ev.lineOutputs![elecLine.option.id]).toBeLessThan(elecLine.dailyNetOutput);
    // 同为三正常岩质星，不应重复累加 MCG 建造成本
    expect(ev.buildCostDelta).toBeCloseTo(0, 5);
  });

  it('strictly follows planet fertility (including -1 < fertility < 0) and planet resource factors, and enforces deposits on all extraction bases except Carbon (INC)', () => {
    const incAndRigCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'RIG',
        AreaCost: 10,
        Expertise: 'RESOURCE_EXTRACTION',
        Pioneers: 30,
      }),
      makeBuilding({
        Ticker: 'INC',
        AreaCost: 12,
        Expertise: 'RESOURCE_EXTRACTION',
        Pioneers: 40,
        Recipes: [
          {
            RecipeName: '4xGRN=>4xC',
            DurationMs: 4 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'GRN', Amount: 4 }],
            Outputs: [{ CommodityTicker: 'C', Amount: 4 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SME_C',
        AreaCost: 30,
        Expertise: 'METALLURGY',
        Pioneers: 50,
        Recipes: [
          {
            RecipeName: '6xFEO+2xC=>4xSTL_C',
            DurationMs: 6 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'FEO', Amount: 6 },
              { CommodityTicker: 'C', Amount: 2 },
            ],
            Outputs: [{ CommodityTicker: 'STL_C', Amount: 4 }],
          },
        ],
      }),
    ];

    // 构造星球：
    // - AA-001a：仅含高丰度 FEO（80%），无 H2O，贫瘠
    // - AA-001b：仅含低丰度 FEO（25%），无 H2O，贫瘠
    // - AA-001c：仅含 H2O（90%），无 FEO，贫瘠
    // - BB-002a：负肥力可耕星（fertility = -0.33 => 90% 肥力），无任何矿藏
    // - BB-002b：无矿贫瘠工业星（供 INC 烧碳使用，碳不依赖矿藏）
    const planets: SearchPlanet[] = [
      {
        id: 'AA-001a',
        name: 'Rich Iron',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: true,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 56, maxDaily: 70 }],
      },
      {
        id: 'AA-001b',
        name: 'Poor Iron',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: false,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 17.5, maxDaily: 25 }],
      },
      {
        id: 'AA-001c',
        name: 'Water World',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: false,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [{ ticker: 'H2O', type: 'LIQUID', daily: 63, maxDaily: 75 }],
      },
      {
        id: 'BB-002a',
        name: 'Sub100 Farm',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: -0.33, // 1 + (-0.33 * 10 / 33) = 0.90 (90%)
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_AGRICULTURE'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: false,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [],
      },
      {
        id: 'BB-002b',
        name: 'Barren Hub',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION', 'ADVERTISING_METALLURGY'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: true,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [],
      },
    ];

    const details = {
      'AA-001a': {
        factors: { FEO: 0.8 },
        facilities: {
          hasLocalMarket: true,
          hasCogc: true,
          hasWarehouse: true,
          hasAdm: false,
          hasShipyard: false,
        },
        savedAt: Date.now(),
      },
      'AA-001b': {
        factors: { FEO: 0.25 },
        facilities: {
          hasLocalMarket: true,
          hasCogc: true,
          hasWarehouse: false,
          hasAdm: false,
          hasShipyard: false,
        },
        savedAt: Date.now(),
      },
      'AA-001c': {
        factors: { H2O: 0.9 },
        facilities: {
          hasLocalMarket: true,
          hasCogc: true,
          hasWarehouse: false,
          hasAdm: false,
          hasShipyard: false,
        },
        savedAt: Date.now(),
      },
    };

    const planetOptions = {
      anchorExchange: 'IC1' as const,
      normalEnvOnly: false,
      allowGasPlanets: false,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    };

    // 1) 矿产丰度必须跟随星球真实丰度（而非硬编码 50%），且切换选星后产能同步更新
    const feoEcon = makeEconomics({ BSE: 500, RAT: 80, FEO: 400 });
    const richFeo = planChainWithPlanets({
      catalog: incAndRigCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: feoEcon,
      config: makeConfig({ targetTicker: 'FEO', extractionFactor: 0.5, minAvgBaseProfit: 0 }),
      planets,
      details,
      planetOptions,
    });
    expect(richFeo.plan.bases.length).toBe(1);
    const feoBaseKey = richFeo.plan.bases[0].key;
    expect(richFeo.recommendation.selectedByBase.get(feoBaseKey)?.planet.id).toBe('AA-001a');
    expect(richFeo.plan.bases[0].plannedResourceFactors.FEO).toBeCloseTo(0.8, 5);

    const poorFeo = planChainWithPlanets({
      catalog: incAndRigCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: feoEcon,
      config: makeConfig({ targetTicker: 'FEO', extractionFactor: 0.5, minAvgBaseProfit: 0 }),
      planets,
      details,
      planetOptions,
      manualSelections: { [feoBaseKey]: 'AA-001b' },
    });
    expect(poorFeo.recommendation.selectedByBase.get(feoBaseKey)?.planet.id).toBe('AA-001b');
    expect(poorFeo.plan.bases[0].plannedResourceFactors.FEO).toBeCloseTo(0.25, 5);
    expect(poorFeo.plan.targetDailyOutput).toBeLessThan(richFeo.plan.targetDailyOutput * 0.4);

    // 2) 负肥力可耕星（-1 < fertility < 0）必须被正确识别，且规划肥力跟随该星 90%
    const grnEcon = makeEconomics({ BSE: 500, RAT: 80, H2O: 40, GRN: 400 });
    const sub100Farm = planChainWithPlanets({
      catalog: incAndRigCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: grnEcon,
      config: makeConfig({ targetTicker: 'GRN', minAvgBaseProfit: 0 }),
      planets,
      details,
      planetOptions,
    });
    const farmBase = sub100Farm.plan.bases.find(b => b.hasFarming);
    expect(farmBase).toBeDefined();
    expect(farmBase!.plannedFertility).toBeCloseTo(-0.33, 5);
    expect(farmBase!.production[0].fertilityFactor).toBeCloseTo(0.9, 5);
    const pickedFarm = sub100Farm.recommendation.selectedByBase.get(farmBase!.key);
    expect(pickedFarm?.planet.id).toBe('BB-002a');
    expect(pickedFarm?.fertilityPercent).toBe(90);
    // 由于 BB-002a 无 H2O，FRM 与 H2O 不得强行合并进同一基地；若自产 H2O 则必须独立落到含 H2O 的 AA-001c
    for (const b of sub100Farm.plan.bases) {
      const p = sub100Farm.recommendation.selectedByBase.get(b.key);
      expect(p).toBeDefined();
      expect(p!.missingResources).toEqual([]);
    }

    // 3) 碳 (C) 由 INC 生产，即使全星池没有任何矿藏也不受「必须含矿」限制
    const barrenOnlyPlanets = [planets[4]]; // BB-002b：无矿、贫瘠、含 RESOURCE_EXTRACTION CoGC
    const carbonEcon = makeEconomics({ BSE: 500, RAT: 80, GRN: 50, C: 600 });
    const carbonPlan = planChainWithPlanets({
      catalog: incAndRigCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: carbonEcon,
      config: makeConfig({ targetTicker: 'C', minAvgBaseProfit: 0 }),
      planets: barrenOnlyPlanets,
      details: {},
      planetOptions,
    });
    expect(carbonPlan.plan.bases.length).toBe(1);
    expect(carbonPlan.plan.bases[0].extractsResources).toEqual([]);
    expect(
      carbonPlan.recommendation.selectedByBase.get(carbonPlan.plan.bases[0].key)?.planet.id,
    ).toBe('BB-002b');

    // 4) INC (碳) 与真实开采 (FEO) 共存时，两者 base.key 不得冲突，且开采基地必落含 FEO 星球
    const stlCEcon = makeEconomics({
      BSE: 500,
      RAT: 80,
      GRN: 50,
      C: 500,
      FEO: 250,
      STL_C: 2400,
    });
    const stlCPlan = planChainWithPlanets({
      catalog: incAndRigCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: stlCEcon,
      config: makeConfig({ targetTicker: 'STL_C', allowMiningMerge: false, minAvgBaseProfit: 0 }),
      planets,
      details,
      planetOptions,
    });
    const keys = stlCPlan.plan.bases.map(b => b.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const b of stlCPlan.plan.bases) {
      const picked = stlCPlan.recommendation.selectedByBase.get(b.key);
      expect(picked).toBeDefined();
      expect(picked!.missingResources).toEqual([]);
    }

    // 5) 若全星池不含目标矿藏（如仅贫瘠星），严禁规划无矿开采基地，节点标为 bought_no_planet
    const noOrePlan = planChainWithPlanets({
      catalog: incAndRigCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeEconomics({ BSE: 500, RAT: 80, FEO: 200, FE: 1500 }),
      config: makeConfig({ targetTicker: 'FE', minAvgBaseProfit: 0 }),
      planets: barrenOnlyPlanets,
      details: {},
      planetOptions,
    });
    expect(noOrePlan.plan.bases.every(b => b.extractsResources.length === 0)).toBe(true);
    const feoNode = noOrePlan.plan.nodes.find(n => n.ticker === 'FEO');
    expect(feoNode?.status).toBe('bought_no_planet');
  });

  it('handles manual STO overrides on cloned full bases, clamps excessive STO, and ignores stale manual planet selections', () => {
    // 1) 超大目标日产量拆出多座满编基地时，对 #1 的手动 STO 覆盖必须生效；超 500 面积时向下钳制而非删库
    const econ = makeEconomics(
      { BSE: 500, RAT: 80, FEO: 600 },
      { FEO: { weight: 1, volume: 1 }, RAT: { weight: 0.2, volume: 0.2 } },
    );
    const baseRun = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'FEO',
        targetDailyOutput: 1500,
        minAvgBaseProfit: 0,
        minStorageDays: 1,
        fillLeftoverWithSto: false,
      }),
    });
    expect(baseRun.bases.length).toBeGreaterThanOrEqual(2);
    const firstKey = baseRun.bases[0].key;

    const overriddenRun = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'FEO',
        targetDailyOutput: 1500,
        minAvgBaseProfit: 0,
        minStorageDays: 1,
        fillLeftoverWithSto: false,
        stoOverrides: { [firstKey]: 3 },
      }),
    });
    expect(overriddenRun.bases.find(b => b.key === firstKey)?.stoCount).toBe(3);

    // 极端手动 STO（如 19 座，475 面积）也不得导致单基地链整个消失
    const extremeStoRun = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'FEO',
        minAvgBaseProfit: 0,
        stoOverrides: { 'ext:RESOURCE_EXTRACTION#1': 19 },
      }),
    });
    expect(extremeStoRun.bases.length).toBeGreaterThan(0);
    expect(extremeStoRun.bases[0].area).toBeLessThanOrEqual(MAX_BASE_AREA);

    // 2) 残留的无效 manualSelections key 不得把星球从现存基地的黑名单中永久排除
    const onlyPlanet: SearchPlanet = {
      id: 'AA-001a',
      name: 'Only Ore',
      surface: true,
      gravity: 'NORMAL',
      pressure: 'NORMAL',
      temperature: 'NORMAL',
      fertility: -1,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
      hasLocalMarket: true,
      hasCogc: true,
      hasWarehouse: false,
      hasAdm: false,
      hasShipyard: false,
      plotsTotal: 50,
      plotsUsed: 5,
      ghostSites: 0,
      resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 35, maxDaily: 50 }],
    };
    const recWithStale = recommendChainPlanets({
      bases: [extremeStoRun.bases[0]],
      planets: [onlyPlanet],
      details: {},
      popr: {},
      options: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
      },
      manualSelections: { 'stale:REMOVED_BASE#1': 'AA-001a' },
    });
    expect(recWithStale.selectedByBase.get(extremeStoRun.bases[0].key)?.planet.id).toBe('AA-001a');
  });

  it('distinguishes primary vs byproduct in multi-output recipes and never attributes main product profit to byproducts', () => {
    const multiCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'COL',
        AreaCost: 15,
        Expertise: 'RESOURCE_EXTRACTION',
        Pioneers: 50,
      }),
      makeBuilding({
        Ticker: 'AL_SME',
        AreaCost: 30,
        Expertise: 'METALLURGY',
        Pioneers: 50,
        Recipes: [
          // 主产物 AL (单批产值 10,000) + 副产物 BYP_O (单批产值 100)，整基利润极高
          {
            RecipeName: '2xALO=>2xAL+2xBYP_O',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'ALO', Amount: 2 }],
            Outputs: [
              { CommodityTicker: 'AL', Amount: 2 },
              { CommodityTicker: 'BYP_O', Amount: 2 },
            ],
          },
          // 主产物 AL2 (单批产值 10,000) + 仅能作为副产获得的 ONLY_BYP (单批产值 100)
          {
            RecipeName: '2xALO=>2xAL2+2xONLY_BYP',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'ALO', Amount: 2 }],
            Outputs: [
              { CommodityTicker: 'AL2', Amount: 2 },
              { CommodityTicker: 'ONLY_BYP', Amount: 2 },
            ],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'USER_FAC',
        AreaCost: 25,
        Expertise: 'CHEMISTRY',
        Pioneers: 50,
        Recipes: [
          {
            RecipeName: '2xBYP_O=>1xUSE_O',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'BYP_O', Amount: 2 }],
            Outputs: [{ CommodityTicker: 'USE_O', Amount: 1 }],
          },
          {
            RecipeName: '2xONLY_BYP=>1xUSE_ONLY_BYP',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'ONLY_BYP', Amount: 2 }],
            Outputs: [{ CommodityTicker: 'USE_ONLY_BYP', Amount: 1 }],
          },
        ],
      }),
    ];

    const multiResources = new Map<string, ExtractableResourceType>([
      ...TEST_RESOURCES,
      ['BYP_O', 'GASEOUS'],
    ]);

    const econ = makeEconomics({
      BSE: 500,
      RAT: 80,
      ALO: 500,
      AL: 5000, // 主产物极高价值
      AL2: 5000,
      BYP_O: 150, // 副产物低价值；但 COL 专采仍可稳定盈利
      ONLY_BYP: 50,
      USE_O: 3000,
      USE_ONLY_BYP: 3000,
    });

    // 1) 上游 BYP_O 有专采配方 (COL) 时，绝不能因为 AL_SME 的主产物 AL 利润极高而误选 AL_SME
    const useOPlan = planIndustrialChain({
      catalog: multiCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: multiResources,
      economics: econ,
      config: makeConfig({
        targetTicker: 'USE_O',
        minAvgBaseProfit: 0,
        minSelfProduceFullBaseShare: 0,
      }),
    });
    const bypONode = useOPlan.nodes.find(n => n.ticker === 'BYP_O');
    expect(bypONode?.selectedBuilding).toBe('COL');
    expect(useOPlan.bases.some(b => b.producedTickers.includes('AL'))).toBe(false);

    // 2) 上游 ONLY_BYP 没有任何非副产配方时，默认外购，绝不为拿副产物而强建 AL2 主产工厂
    const useOnlyBypPlan = planIndustrialChain({
      catalog: multiCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: multiResources,
      economics: econ,
      config: makeConfig({ targetTicker: 'USE_ONLY_BYP', minAvgBaseProfit: 0 }),
    });
    const onlyBypNode = useOnlyBypPlan.nodes.find(n => n.ticker === 'ONLY_BYP');
    expect(onlyBypNode?.status).not.toBe('produced');
    expect(useOnlyBypPlan.bases.some(b => b.producedTickers.includes('AL2'))).toBe(false);

    // 3) 直接以 ONLY_BYP 为目标时，其候选归属利润按产值占比分摊，远低于主产物 AL2 的整基利润
    const directByp = planIndustrialChain({
      catalog: multiCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: multiResources,
      economics: econ,
      config: makeConfig({ targetTicker: 'ONLY_BYP', minAvgBaseProfit: 0 }),
    });
    const directNode = directByp.nodes.find(n => n.ticker === 'ONLY_BYP');
    expect(directNode?.candidates.length).toBe(1);
    const bypCand = directNode!.candidates[0];
    expect(bypCand.option.isByproduct).toBe(true);
    expect(bypCand.option.primaryOutputTicker).toBe('AL2');
    expect(bypCand.attributedDailyProfit).toBeLessThan(bypCand.fullBaseDailyProfit * 0.05);
  });

  it('defaults to 5 experts and computes GCD-reduced recipe ratios within queue slots', () => {
    expect(DEFAULT_EXPERTS).toBe(5);

    const econ = makeEconomics({ BSE: 500, RAT: 80, FEO: 200, FE: 1000, STL: 2600 });
    const planWith5Experts = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'STL',
        defaultExperts: DEFAULT_EXPERTS,
        allowMiningMerge: false,
        minAvgBaseProfit: 0,
      }),
    });
    const metBase = planWith5Experts.bases.find(b => b.cogcIndustry === 'METALLURGY');
    expect(metBase).toBeDefined();
    expect(metBase!.experts.METALLURGY).toBe(5);

    // 验证多配方整数队列配比（约去 GCD 且总和 <= 20）
    const fakeLine = (dailyBatches: number) =>
      ({
        dailyBatches,
        dailyNetOutput: dailyBatches,
        requiredDailyOutput: dailyBatches,
        orderShare: 0.5,
      }) as never;

    expect(computeGroupRecipeRatios([fakeLine(10), fakeLine(20)])).toEqual([1, 2]);
    expect(computeGroupRecipeRatios([fakeLine(12), fakeLine(12)])).toEqual([1, 1]);
    expect(computeGroupRecipeRatios([fakeLine(3), fakeLine(7)])).toEqual([3, 7]);
    const extreme = computeGroupRecipeRatios([fakeLine(1), fakeLine(50)], 20);
    expect(extreme).toEqual([1, 19]);
    expect(extreme.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(20);
  });

  it('recalculates chain after manual base edits without overwriting edited fields or pruning edited bases', () => {
    const econ = makeEconomics({
      BSE: 500,
      RAT: 80,
      FEO: 200,
      FE: 1100,
      STL: 2400,
    });

    const initial = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'STL',
        targetDailyOutput: 60,
        defaultExperts: 5,
        allowMiningMerge: false,
        minAvgBaseProfit: 50_000,
      }),
    });

    const metBase = initial.bases.find(b => b.cogcIndustry === 'METALLURGY')!;
    const extBase = initial.bases.find(b => b.cogcIndustry === 'RESOURCE_EXTRACTION')!;
    expect(metBase).toBeDefined();
    expect(extBase).toBeDefined();
    const autoSmeCount = metBase.production[0].count;
    expect(autoSmeCount).toBeGreaterThan(6);

    const feLine = metBase.production[0].lines.find(l => l.option.outputTicker === 'FE')!;
    const stlLine = metBase.production[0].lines.find(l => l.option.outputTicker === 'STL')!;
    expect(feLine).toBeDefined();
    expect(stlLine).toBeDefined();

    // 手动编辑冶金基地：建筑数改为 6、配方比例 FE:STL = 3:1、关闭 CoGC、专家改为 3、STO 改为 2、手动住房 HB1=3
    // 同时变更全局参数 corporateHq 与 minAvgBaseProfit，验证重算绝不覆盖任何手动编辑项、也不误剪已编辑基地
    const edited = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'STL',
        targetDailyOutput: 60,
        defaultExperts: 5,
        allowMiningMerge: false,
        minAvgBaseProfit: 100_000,
        corporateHq: true,
        baseEdits: {
          [metBase.key]: {
            buildingCounts: { SME: 6 },
            recipeRatios: {
              [feLine.option.id]: 3,
              [stlLine.option.id]: 1,
            },
            cogcIndustry: '',
            experts: { METALLURGY: 3 },
            stoCount: 2,
            housingCounts: { HB1: 3 },
          },
        },
      }),
      selectedRouteId: initial.selectedRouteId,
      onlyRouteId: initial.selectedRouteId,
    });

    const editedMet = edited.bases.find(b => b.key === metBase.key)!;
    expect(editedMet).toBeDefined();
    expect(editedMet.isManuallyEdited).toBe(true);
    expect(editedMet.production[0].count).toBe(6);
    expect(editedMet.cogcIndustry).toBe('');
    expect(editedMet.experts.METALLURGY).toBe(3);
    expect(editedMet.stoCount).toBe(2);
    expect(editedMet.housing).toEqual([{ ticker: 'HB1', count: 3, area: 30 }]);
    const newFe = editedMet.production[0].lines.find(l => l.option.outputTicker === 'FE')!;
    const newStl = editedMet.production[0].lines.find(l => l.option.outputTicker === 'STL')!;
    expect(newFe.dailyBatches / newStl.dailyBatches).toBeCloseTo(3, 4);

    // 仅编辑建筑数（不手动锁住房）时，住房应随建筑数自动重算缩减
    const autoHousingEdited = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'STL',
        targetDailyOutput: 60,
        defaultExperts: 5,
        allowMiningMerge: false,
        minAvgBaseProfit: 50_000,
        baseEdits: {
          [metBase.key]: { buildingCounts: { SME: 4 } },
        },
      }),
      selectedRouteId: initial.selectedRouteId,
      onlyRouteId: initial.selectedRouteId,
    });
    const shrunkMet = autoHousingEdited.bases.find(b => b.key === metBase.key)!;
    expect(shrunkMet.production[0].count).toBe(4);
    expect(shrunkMet.area).toBeLessThan(metBase.area);

    // 即使手动调到超 500 面积，也不得静默丢弃基地，而是给出 editWarnings
    const overflowed = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'STL',
        targetDailyOutput: 60,
        defaultExperts: 5,
        allowMiningMerge: false,
        minAvgBaseProfit: 0,
        baseEdits: {
          [metBase.key]: { buildingCounts: { SME: 20 } },
        },
      }),
      selectedRouteId: initial.selectedRouteId,
      onlyRouteId: initial.selectedRouteId,
    });
    const overMet = overflowed.bases.find(b => b.key === metBase.key)!;
    expect(overMet).toBeDefined();
    expect(overMet.production[0].count).toBe(20);
    expect(overMet.area).toBeGreaterThan(MAX_BASE_AREA);
    expect(overMet.editWarnings?.some(w => w.includes('面积超限'))).toBe(true);
  });

  it('enforces per-base minSingleBaseProfit even when global average already meets minAvgBaseProfit', () => {
    // FIN 极高利（单基地 > 220k），GRN 微利（~30k~40k）；
    // 当均利底线=100k 且不限单基最低利时，两座基地均利 > 125k >= 100k，会保留 GRN 基地；
    // 当设置单基最低利=60k 时，GRN 基地因自身低于 60k 必须被裁剪为外购！
    const economics = makeEconomics({
      BSE: 500,
      RAT: 100,
      H2O: 50,
      GRN: 160,
      BAD: 5000,
      CHM: 1000,
      FIN: 5000,
    });

    const withoutSingleLimit = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'FIN',
        minAvgBaseProfit: 100_000,
        minSingleBaseProfit: 0,
      }),
    });
    expect(withoutSingleLimit.meetsProfitThreshold).toBe(true);
    expect(withoutSingleLimit.nodes.find(n => n.ticker === 'GRN')?.status).toBe('produced');
    expect(withoutSingleLimit.minBaseProfit).toBeLessThan(60_000);

    const withSingleLimit = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'FIN',
        minAvgBaseProfit: 100_000,
        minSingleBaseProfit: 60_000,
      }),
    });
    expect(withSingleLimit.meetsProfitThreshold).toBe(true);
    expect(withSingleLimit.meetsSingleBaseProfitThreshold).toBe(true);
    expect(withSingleLimit.minBaseProfit).toBeGreaterThanOrEqual(60_000);
    expect(withSingleLimit.bases.every(b => b.dailyProfit >= 60_000)).toBe(true);
    expect(withSingleLimit.nodes.find(n => n.ticker === 'GRN')?.status).toBe('bought_low_profit');
  });

  it('supports adding/changing/removing production buildings in baseEdits and includes gas planets in planning', () => {
    const gasCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'COL',
        AreaCost: 15,
        Expertise: 'RESOURCE_EXTRACTION',
        Pioneers: 50,
      }),
    ];
    const gasResources = new Map<string, ExtractableResourceType>([
      ...TEST_RESOURCES,
      ['HE3', 'GASEOUS'],
    ]);
    const gasPlanets: SearchPlanet[] = [
      {
        id: 'AA-001g',
        name: 'Helium Giant',
        surface: false, // 气态巨星
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: true,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 50,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [{ ticker: 'HE3', type: 'GASEOUS', daily: 48, maxDaily: 60 }],
      },
    ];
    const gasDetails = {
      'AA-001g': {
        factors: { HE3: 0.8 },
        facilities: {
          hasLocalMarket: true,
          hasCogc: true,
          hasWarehouse: true,
          hasAdm: false,
          hasShipyard: false,
        },
        savedAt: Date.now(),
      },
    };
    const gasEcon = makeEconomics({
      BSE: 500,
      MCG: 10,
      AEF: 400,
      RAT: 80,
      HE3: 900,
      FEO: 200,
      FE: 1200,
      STL: 2600,
    });

    // 1) 气态星球参与计算：仅存在于气态巨星的 HE3 能够按 80% 真实丰度正常规划并落到 AA-001g，且落地成本计入 AEF
    const gasPlan = planChainWithPlanets({
      catalog: gasCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: gasResources,
      economics: gasEcon,
      config: makeConfig({ targetTicker: 'HE3', minAvgBaseProfit: 0 }),
      planets: gasPlanets,
      details: gasDetails,
      planetOptions: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: true,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
      },
    });
    expect(gasPlan.plan.bases.length).toBe(1);
    const colBase = gasPlan.plan.bases[0];
    expect(colBase.plannedResourceFactors.HE3).toBeCloseTo(0.8, 5);
    expect(gasPlan.recommendation.selectedByBase.get(colBase.key)?.planet.id).toBe('AA-001g');

    const buildingMap = new Map(gasCatalog.map(b => [b.Ticker, b]));
    const gasLanding = evaluateBaseOnPlanet({
      base: colBase,
      planet: gasPlanets[0],
      detail: gasDetails['AA-001g'],
      buildingByTicker: buildingMap,
      economics: gasEcon,
      config: makeConfig({ targetTicker: 'HE3', minAvgBaseProfit: 0 }),
      includeRealFertility: true,
    });
    // 气态星用 AEF(400) 替代 MCG(10)，落地建造成本高于标准岩质星
    expect(gasLanding.buildCost).toBeGreaterThan(colBase.buildCost);

    // 2) 编辑配置中支持增删改生产建筑与配方（如把 COL 基地额外加上 2 栋 SME 炼 FE，重算后保留全部手动生产建筑）
    const editedGas = planChainWithPlanets({
      catalog: gasCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: gasResources,
      economics: gasEcon,
      config: makeConfig({
        targetTicker: 'HE3',
        minAvgBaseProfit: 0,
        baseEdits: {
          [colBase.key]: {
            productionGroups: [
              {
                buildingTicker: 'COL',
                count: 8,
                lines: [{ optionId: 'COL#EXT:HE3', ratio: 1 }],
              },
              {
                buildingTicker: 'SME',
                count: 2,
                lines: [
                  { optionId: 'SME#0:FE', ratio: 2 },
                  { optionId: 'SME#1:STL', ratio: 1 },
                ],
              },
            ],
          },
        },
      }),
      planets: gasPlanets,
      details: gasDetails,
      planetOptions: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: true,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
      },
      selectedRouteId: gasPlan.plan.selectedRouteId,
    });
    const editedCol = editedGas.plan.bases.find(b => b.key === colBase.key)!;
    expect(editedCol.isManuallyEdited).toBe(true);
    expect(editedCol.production.map(g => `${g.building.Ticker}x${g.count}`)).toEqual([
      'COLx8',
      'SMEx2',
    ]);
    expect(editedCol.producedTickers).toEqual(expect.arrayContaining(['HE3', 'FE', 'STL']));
    const smeGroup = editedCol.production.find(g => g.building.Ticker === 'SME')!;
    expect(smeGroup.lines[0].dailyBatches / smeGroup.lines[1].dailyBatches).toBeCloseTo(2, 4);
  });

  it('plans unlimited manual terminal product bases with shared upstream consolidation and multi-base counts', () => {
    const economics = makeEconomics({
      BSE: 500,
      RAT: 80,
      FEO: 200,
      FE: 1200,
      STL: 2600,
      GAD: 6500,
      H2O: 40,
      GRN: 300,
      CHM: 1200,
      FIN: 5000,
    });

    // 手动设置 3 个不同终端产物（其中 GAD 设 2 座满编基地），共享上游供应并合并核算
    const multiPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'GAD',
        targets: [
          { ticker: 'GAD', baseCount: 2 },
          { ticker: 'FIN', baseCount: 1 },
          { ticker: 'STL', baseCount: 1 },
        ],
        allowMiningMerge: false,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });

    expect(multiPlan.targetTickers).toEqual(['GAD', 'FIN', 'STL']);
    expect(multiPlan.targetDailyOutputs.GAD).toBeGreaterThan(0);
    expect(multiPlan.targetDailyOutputs.FIN).toBeGreaterThan(0);
    expect(multiPlan.targetDailyOutputs.STL).toBeGreaterThan(0);

    // 校验 GAD 2 座满编基地确实比 1 座满编基地产出翻倍
    const singleGad = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'GAD',
        targets: [{ ticker: 'GAD', baseCount: 1 }],
        allowMiningMerge: false,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    expect(multiPlan.targetDailyOutputs.GAD).toBeCloseTo(singleGad.targetDailyOutputs.GAD * 2, 1);

    // 终端基地全部标记 isTerminal，且全部 L0 节点 depth === 0
    const terminalBases = multiPlan.bases.filter(b => b.isTerminal);
    expect(terminalBases.length).toBeGreaterThanOrEqual(4);
    for (const t of ['GAD', 'FIN', 'STL']) {
      expect(multiPlan.nodes.find(n => n.ticker === t)?.depth).toBe(0);
    }

    // 合并净现金流严格对账
    const sales = multiPlan.netSales.reduce((s, x) => s + x.dailyValue, 0);
    const rawBuy = multiPlan.netPurchases.reduce((s, x) => s + x.dailyValue, 0);
    const wfBuy = multiPlan.workforcePurchases.reduce((s, x) => s + x.dailyValue, 0);
    const repairs = multiPlan.bases.reduce((s, b) => s + b.dailyRepairs, 0);
    expect(multiPlan.totalDailyProfit).toBeCloseTo(sales - rawBuy - wfBuy - repairs, 2);
  });

  it('directly prunes all upstream bases below minSingleBaseProfit across many terminals without leaving low-profit bases behind', () => {
    // 构造 8 个独立终端（不限制数量），每个终端各有 1 个独立微利上游（约 20k~35k/天，超过旧 6 候选上限），
    // 且终端自身利润极高（> 300k/天），使全局均利远超 100k。
    // 设定 minSingleBaseProfit = 80_000 时，8 个低利润上游基地必须全部被直接剪枝掉！
    const buildings: FioBuilding[] = [...TEST_CATALOG];
    const prices: Record<string, number> = {
      BSE: 500,
      RAT: 80,
    };
    const targets: { ticker: string; baseCount: number }[] = [];

    for (let i = 0; i < 8; i++) {
      const upTicker = `LOW_${i}`;
      const termTicker = `TOP_${i}`;
      const rawTicker = `RAW_${i}`;
      prices[rawTicker] = 100;
      prices[upTicker] = 180; // 净利微薄（约 20k~30k/基·天）
      prices[termTicker] = 1800; // 终端高利（> 300k/基·天）

      buildings.push(
        makeBuilding({
          Ticker: `UPF_${i}`,
          AreaCost: 30,
          Expertise: `UP_IND_${i}`,
          Pioneers: 40,
          Recipes: [
            {
              RecipeName: `1x${rawTicker}=>1x${upTicker}`,
              DurationMs: 6 * HOUR_MS,
              Inputs: [{ CommodityTicker: rawTicker, Amount: 1 }],
              Outputs: [{ CommodityTicker: upTicker, Amount: 1 }],
            },
          ],
        }),
        makeBuilding({
          Ticker: `TPF_${i}`,
          AreaCost: 30,
          Expertise: `TOP_IND_${i}`,
          Pioneers: 40,
          Recipes: [
            {
              RecipeName: `1x${upTicker}=>1x${termTicker}`,
              DurationMs: 6 * HOUR_MS,
              Inputs: [{ CommodityTicker: upTicker, Amount: 1 }],
              Outputs: [{ CommodityTicker: termTicker, Amount: 1 }],
            },
          ],
        }),
      );
      targets.push({ ticker: termTicker, baseCount: 1 });
    }

    const econ = makeEconomics(prices);

    // 不设单基最低利时，8 个微利上游全被保留
    const unpruned = planIndustrialChain({
      catalog: buildings,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'TOP_0',
        targets,
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 0,
      }),
    });
    expect(unpruned.targetTickers).toHaveLength(8);
    expect(unpruned.bases.length).toBe(16);
    expect(unpruned.bases.filter(b => !b.isTerminal && b.dailyProfit < 80_000).length).toBe(8);

    // 设单基最低利 = 80,000 后，8 个低利润上游基地全部被直接剪枝掉，仅保留 8 个终端基地
    const pruned = planIndustrialChain({
      catalog: buildings,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'TOP_0',
        targets,
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 80_000,
      }),
    });
    expect(pruned.targetTickers).toHaveLength(8);
    expect(pruned.bases.length).toBe(8);
    expect(pruned.bases.every(b => b.isTerminal)).toBe(true);
    expect(pruned.bases.every(b => b.dailyProfit >= 80_000)).toBe(true);
    expect(pruned.meetsSingleBaseProfitThreshold).toBe(true);
    for (let i = 0; i < 8; i++) {
      expect(pruned.nodes.find(n => n.ticker === `LOW_${i}`)?.status).toBe('bought_low_profit');
    }
  });

  it('bills exact required workforce with fractional consumables (no empty-bed or ceil inflation) and zero ASK_BID spread on intra-base self-consumption', () => {
    // 复现用户实测 DRS×12（需 480 技工 + 240 工程师；住房 HB3×2+HBM×4 提供 500 技工 + 300 工程师）
    // 以及同基地内部自产自销 DRF -> DCH -> CCD 在 ASK_BID 价差下的利润核算
    const drsCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'HB3',
        AreaCost: 10,
        Expertise: null,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 6 }],
      }),
      makeBuilding({
        Ticker: 'HBM',
        AreaCost: 12,
        Expertise: null,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 8 }],
      }),
      makeBuilding({
        Ticker: 'DRS',
        AreaCost: 35,
        Expertise: 'ELECTRONICS',
        Technicians: 40,
        Engineers: 20,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 100 }],
        Recipes: [
          {
            RecipeName: '50xNFI 1xDCS=>1xDRF',
            DurationMs: 4.8 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'NFI', Amount: 50 },
              { CommodityTicker: 'DCS', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'DRF', Amount: 1 }],
          },
          {
            RecipeName: '1xMPC 1xPOW 1xSOL 1xDRF=>1xDCH',
            DurationMs: 7.0 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'MPC', Amount: 1 },
              { CommodityTicker: 'POW', Amount: 1 },
              { CommodityTicker: 'SOL', Amount: 1 },
              { CommodityTicker: 'DRF', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'DCH', Amount: 1 }],
          },
          {
            RecipeName: '1xBSC 1xDCH=>1xCCD',
            DurationMs: 12.2 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'BSC', Amount: 1 },
              { CommodityTicker: 'DCH', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'CCD', Amount: 1 }],
          },
        ],
      }),
    ];

    const drsWfNeeds: WorkforceNeed[] = [
      {
        WorkforceType: 'TECHNICIAN',
        Needs: [
          { MaterialTicker: 'DW', Amount: 7.5 },
          { MaterialTicker: 'RAT', Amount: 7 },
          { MaterialTicker: 'ALE', Amount: 1 },
          { MaterialTicker: 'HMS', Amount: 0.5 },
        ],
      },
      {
        WorkforceType: 'ENGINEER',
        Needs: [
          { MaterialTicker: 'DW', Amount: 10 },
          { MaterialTicker: 'FIM', Amount: 7 },
          { MaterialTicker: 'GIN', Amount: 1 },
          { MaterialTicker: 'HSS', Amount: 0.2 },
          { MaterialTicker: 'PDA', Amount: 0.1 },
        ],
      },
    ];

    // 刻意设置较大的买卖价差（尤其对基地内自产自销的 DCH 与 DRF）
    const spreadEcon: ChainEconomics = {
      getBuyPrice: t =>
        ({
          BSE: 500,
          MCG: 10,
          DW: 142.25,
          RAT: 230.1,
          ALE: 1815.81,
          HMS: 2145.81,
          FIM: 3151.1,
          GIN: 2240.69,
          HSS: 3223.19,
          PDA: 4000,
          NFI: 18.62,
          DCS: 2149.29,
          MPC: 2429.27,
          POW: 9493.22,
          SOL: 1279.96,
          BSC: 52741.67,
          DRF: 9000, // 买价高出卖价 2000，若错误计价会虚扣价差
          DCH: 28000, // 买价高出卖价 5000，若错误计价会虚扣价差
          CCD: 82000,
        })[t],
      getSellPrice: t =>
        ({
          BSE: 500,
          MCG: 10,
          DW: 142.25,
          RAT: 230.1,
          ALE: 1815.81,
          HMS: 2145.81,
          FIM: 3151.1,
          GIN: 2240.69,
          HSS: 3223.19,
          PDA: 4000,
          NFI: 18.62,
          DCS: 2149.29,
          MPC: 2429.27,
          POW: 9493.22,
          SOL: 1279.96,
          BSC: 52741.67,
          DRF: 7000,
          DCH: 23000,
          CCD: 80081.45,
        })[t],
      getMaterialMass: () => ({ weight: 0.5, volume: 0.5 }),
    };

    const plan = planIndustrialChain({
      catalog: drsCatalog,
      workforceNeeds: drsWfNeeds,
      extractableResources: TEST_RESOURCES,
      economics: spreadEcon,
      config: makeConfig({
        targetTicker: 'CCD',
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        baseEdits: {
          'ind:ELECTRONICS#1': {
            productionGroups: [
              {
                buildingTicker: 'DRS',
                count: 12,
                lines: [
                  { optionId: 'DRS#0:DRF', ratio: 1 },
                  { optionId: 'DRS#1:DCH', ratio: 1 },
                  { optionId: 'DRS#2:CCD', ratio: 1 },
                ],
              },
            ],
            housingCounts: { HB3: 2, HBM: 4 },
            stoCount: 0,
            cogcIndustry: 'ELECTRONICS',
            experts: { ELECTRONICS: 5 },
          },
        },
      }),
    });

    const drsBase = plan.bases.find(b => b.key === 'ind:ELECTRONICS#1')!;
    expect(drsBase).toBeDefined();
    // 1) 住房容量是 500 技工 / 300 工程师，但实际在岗计费人口必须是 480 / 240（空床位不计消耗）
    expect(drsBase.providedWorkforce.Technicians).toBe(500);
    expect(drsBase.providedWorkforce.Engineers).toBe(300);
    expect(drsBase.billedWorkforce.TECHNICIAN).toBe(480);
    expect(drsBase.billedWorkforce.ENGINEER).toBe(240);

    // 2) 日消耗品必须是精确小数，不做日级 Math.ceil 向上取整
    expect(drsBase.workforceConsumption.FIM).toBeCloseTo(16.8, 6);
    expect(drsBase.workforceConsumption.ALE).toBeCloseTo(4.8, 6);
    expect(drsBase.workforceConsumption.DW).toBeCloseTo(60, 6);
    expect(drsBase.workforceConsumption.RAT).toBeCloseTo(33.6, 6);
    expect(drsBase.workforceConsumption.GIN).toBeCloseTo(2.4, 6);
    expect(drsBase.workforceConsumption.HMS).toBeCloseTo(2.4, 6);
    expect(drsBase.workforceConsumption.HSS).toBeCloseTo(0.48, 6);
    expect(drsBase.workforceConsumption.PDA).toBeCloseTo(0.24, 6);

    // 3) 单基地日净利严格等于对外净现金流 - 日折旧（自产自销的 DRF/DCH 不扣 ASK_BID 买卖价差）
    let netCashflow = -drsBase.dailyRepairs;
    for (const [ticker, amt] of drsBase.netFlows) {
      if (amt > 0) {
        netCashflow += amt * (spreadEcon.getSellPrice(ticker) ?? 0);
      } else {
        netCashflow += amt * (spreadEcon.getBuyPrice(ticker) ?? 0);
      }
    }
    expect(drsBase.dailyProfit).toBeCloseTo(netCashflow, 2);
    expect(
      drsBase.revenue - drsBase.materialCost - drsBase.workforceCost - drsBase.dailyRepairs,
    ).toBeCloseTo(drsBase.dailyProfit, 2);

    // 4) 编辑生产建筑但未手动锁 STO 时，不得沿用旧自动 STO 撑爆 500 面积，应随剩余空间自动重算 STO
    const unpinnedStoPlan = planIndustrialChain({
      catalog: drsCatalog,
      workforceNeeds: drsWfNeeds,
      extractableResources: TEST_RESOURCES,
      economics: spreadEcon,
      config: makeConfig({
        targetTicker: 'CCD',
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        fillLeftoverWithSto: true,
        baseEdits: {
          'ind:ELECTRONICS#1': {
            productionGroups: [
              {
                buildingTicker: 'DRS',
                count: 11, // 11*35=385 + CM(25) + HB3*2(20) + HBM*4(48) = 478，剩余 22 < STO(25)
                lines: [
                  { optionId: 'DRS#0:DRF', ratio: 1 },
                  { optionId: 'DRS#1:DCH', ratio: 1 },
                  { optionId: 'DRS#2:CCD', ratio: 1 },
                ],
              },
            ],
            cogcIndustry: 'ELECTRONICS',
            experts: { ELECTRONICS: 5 },
          },
        },
      }),
    });
    const autoStoBase = unpinnedStoPlan.bases.find(b => b.key === 'ind:ELECTRONICS#1')!;
    expect(autoStoBase).toBeDefined();
    expect(autoStoBase.stoCount).toBe(0);
    expect(autoStoBase.area).toBeLessThanOrEqual(MAX_BASE_AREA);
    expect(autoStoBase.editWarnings).toBeUndefined();
  });

  it('strictly matches extraction building to per-planet resource state (e.g. MINERAL ice H2O uses EXT, LIQUID H2O uses RIG, never RIG on mineral H2O)', () => {
    const extRigCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'RIG',
        AreaCost: 10,
        Expertise: 'RESOURCE_EXTRACTION',
        Pioneers: 30,
      }),
    ];

    // 复现 VH-043a Phantasm：低温冰星，H2O 为岩态 MINERAL（67%），必须用 EXT 而非 RIG
    const mineralH2oPlanet: SearchPlanet = {
      id: 'AA-001a',
      name: 'Phantasm Ice',
      surface: true,
      gravity: 'NORMAL',
      pressure: 'NORMAL',
      temperature: 'LOW',
      fertility: -1,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
      hasLocalMarket: true,
      hasCogc: true,
      hasWarehouse: true,
      hasAdm: true,
      hasShipyard: false,
      plotsTotal: 375,
      plotsUsed: 49,
      ghostSites: 0,
      resources: [{ ticker: 'H2O', type: 'MINERAL', daily: 47, maxDaily: 70 }],
    };

    const liquidH2oPlanet: SearchPlanet = {
      id: 'BB-002a',
      name: 'Ocean World',
      surface: true,
      gravity: 'NORMAL',
      pressure: 'NORMAL',
      temperature: 'NORMAL',
      fertility: -1,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
      hasLocalMarket: true,
      hasCogc: true,
      hasWarehouse: true,
      hasAdm: true,
      hasShipyard: false,
      plotsTotal: 300,
      plotsUsed: 20,
      ghostSites: 0,
      resources: [{ ticker: 'H2O', type: 'LIQUID', daily: 35, maxDaily: 50 }],
    };

    const econ = makeEconomics({ BSE: 500, RAT: 80, H2O: 80 });
    const planetOptions = {
      anchorExchange: 'IC1' as const,
      normalEnvOnly: false,
      allowGasPlanets: true,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    };

    // 1) 当星池中只有岩态 H2O 星球时，必须规划 EXT 采集器，严禁规划 RIG 钻机
    const iceOnlyTypes = inferExtractableResourceTypes([mineralH2oPlanet]);
    expect(iceOnlyTypes.get('H2O')).toEqual(['MINERAL']);
    const iceOnly = planChainWithPlanets({
      catalog: extRigCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: iceOnlyTypes,
      economics: econ,
      config: makeConfig({ targetTicker: 'H2O', minAvgBaseProfit: 0 }),
      planets: [mineralH2oPlanet],
      planetOptions,
    });
    expect(iceOnly.plan.bases.length).toBe(1);
    expect(iceOnly.plan.bases[0].production[0].building.Ticker).toBe('EXT');
    expect(iceOnly.plan.bases[0].extractResourceTypes?.H2O).toBe('MINERAL');
    expect(iceOnly.recommendation.selectedByBase.get(iceOnly.plan.bases[0].key)?.planet.id).toBe(
      'AA-001a',
    );

    // 2) 当星池同时存在岩态 H2O（AA-001a）与液态 H2O（BB-002a）时：
    //    - 选 RIG（液态）必须严格落到液态星 BB-002a，绝不能错落到高丰度岩态星 AA-001a；
    //    - 选 EXT（岩态）必须严格落到岩态星 AA-001a，绝不能错落到液态星 BB-002a。
    const bothTypes = inferExtractableResourceTypes([mineralH2oPlanet, liquidH2oPlanet]);
    expect(bothTypes.get('H2O')).toEqual(expect.arrayContaining(['MINERAL', 'LIQUID']));

    const rigPlan = planChainWithPlanets({
      catalog: extRigCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: bothTypes,
      economics: econ,
      config: makeConfig({
        targetTicker: 'H2O',
        minAvgBaseProfit: 0,
        overrides: { H2O: { mode: 'produce', recipeId: 'RIG#EXT:H2O' } },
      }),
      planets: [mineralH2oPlanet, liquidH2oPlanet],
      planetOptions,
    });
    expect(rigPlan.plan.bases[0].production[0].building.Ticker).toBe('RIG');
    expect(rigPlan.recommendation.selectedByBase.get(rigPlan.plan.bases[0].key)?.planet.id).toBe(
      'BB-002a',
    );

    const extPlan = planChainWithPlanets({
      catalog: extRigCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: bothTypes,
      economics: econ,
      config: makeConfig({
        targetTicker: 'H2O',
        minAvgBaseProfit: 0,
        overrides: { H2O: { mode: 'produce', recipeId: 'EXT#EXT:H2O' } },
      }),
      planets: [mineralH2oPlanet, liquidH2oPlanet],
      planetOptions,
    });
    expect(extPlan.plan.bases[0].production[0].building.Ticker).toBe('EXT');
    expect(extPlan.recommendation.selectedByBase.get(extPlan.plan.bases[0].key)?.planet.id).toBe(
      'AA-001a',
    );
  });

  it('constrains dual-industry base CoGC strictly to the planet existing CoGC (never fabricates missing CoGC)', () => {
    const econ = makeEconomics({
      BSE: 500,
      RAT: 80,
      FEO: 270,
      FE: 740,
    });
    const planetOptions = {
      anchorExchange: 'IC1' as const,
      normalEnvOnly: false,
      allowGasPlanets: true,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    };

    // 场景 1：唯一含 FEO 星球只有 RESOURCE_EXTRACTION CoGC（没有 METALLURGY CoGC）
    const extCogcOnlyPlanet: SearchPlanet = {
      id: 'AA-001a',
      name: 'Ext Cogc Iron',
      surface: true,
      gravity: 'NORMAL',
      pressure: 'NORMAL',
      temperature: 'NORMAL',
      fertility: -1,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
      hasLocalMarket: true,
      hasCogc: true,
      hasWarehouse: true,
      hasAdm: true,
      hasShipyard: false,
      plotsTotal: 100,
      plotsUsed: 5,
      ghostSites: 0,
      resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 56, maxDaily: 70 }],
    };

    const res1 = planChainWithPlanets({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: inferExtractableResourceTypes([extCogcOnlyPlanet]),
      economics: econ,
      config: makeConfig({
        targetTicker: 'FE',
        allowMiningMerge: true,
        minAvgBaseProfit: 160_000,
        minSingleBaseProfit: 0,
      }),
      planets: [extCogcOnlyPlanet],
      planetOptions,
    });
    const hybrid1 = res1.plan.bases.find(b => b.isHybridMining);
    expect(hybrid1).toBeDefined();
    expect(hybrid1!.cogcIndustry).toBe('RESOURCE_EXTRACTION');

    // 场景 2：唯一含 FEO 星球无任何 CoGC -> 双行业合并基地 CoGC 必须为 ''（无加成）
    const noCogcPlanet: SearchPlanet = {
      ...extCogcOnlyPlanet,
      id: 'BB-002a',
      name: 'No Cogc Iron',
      cogcStatus: null,
      cogcPrograms: [],
      hasCogc: false,
    };

    const res2 = planChainWithPlanets({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: inferExtractableResourceTypes([noCogcPlanet]),
      economics: econ,
      config: makeConfig({
        targetTicker: 'FE',
        allowMiningMerge: true,
        minAvgBaseProfit: 160_000,
        minSingleBaseProfit: 0,
      }),
      planets: [noCogcPlanet],
      planetOptions,
    });
    const hybrid2 = res2.plan.bases.find(b => b.isHybridMining);
    expect(hybrid2).toBeDefined();
    expect(hybrid2!.cogcIndustry).toBe('');

    // 场景 3：手动编辑为双行业基地（SME + EXT）并尝试设不存在的 METALLURGY CoGC，仍按该星现有 CoGC 计算
    const res3 = planChainWithPlanets({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: inferExtractableResourceTypes([extCogcOnlyPlanet]),
      economics: econ,
      config: makeConfig({
        targetTicker: 'FE',
        allowMiningMerge: true,
        minAvgBaseProfit: 160_000,
        minSingleBaseProfit: 0,
        baseEdits: {
          [hybrid1!.key]: {
            cogcIndustry: 'METALLURGY',
          },
        },
      }),
      planets: [extCogcOnlyPlanet],
      planetOptions,
      selectedRouteId: res1.plan.selectedRouteId,
    });
    const editedHybrid = res3.plan.bases.find(b => b.key === hybrid1!.key)!;
    expect(editedHybrid.cogcIndustry).toBe('RESOURCE_EXTRACTION');

    // 场景 4：星球存在按工作人口的 CoGC（WORKFORCE_PIONEERS 教育活动 +10%）：
    // 双行业基地（SME 与 EXT 均雇佣先驱者）应识别 WORKFORCE_PIONEERS 并同时对两个行业生效 +10%
    const wfCogcPlanet: SearchPlanet = {
      ...extCogcOnlyPlanet,
      id: 'CC-003a',
      name: 'Pioneer Edu Iron',
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['WORKFORCE_PIONEERS'],
    };
    const res4 = planChainWithPlanets({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: inferExtractableResourceTypes([wfCogcPlanet]),
      economics: econ,
      config: makeConfig({
        targetTicker: 'FE',
        allowMiningMerge: true,
        minAvgBaseProfit: 160_000,
        minSingleBaseProfit: 0,
      }),
      planets: [wfCogcPlanet],
      planetOptions,
    });
    const hybrid4 = res4.plan.bases.find(b => b.isHybridMining);
    expect(hybrid4).toBeDefined();
    expect(hybrid4!.cogcIndustry).toBe('WORKFORCE_PIONEERS');
    // 与无 CoGC 的 res2 相比，WORKFORCE_PIONEERS 为 SME 与 EXT 均带来 +10% 效率，利润与效率都更高
    expect(hybrid4!.dailyProfit).toBeGreaterThan(hybrid2!.dailyProfit);
    for (const g of hybrid4!.production) {
      const refGroup = hybrid2!.production.find(x => x.building.Ticker === g.building.Ticker);
      if (refGroup !== undefined) {
        expect(g.efficiency).toBeCloseTo(refGroup.efficiency * 1.1, 4);
      }
    }
  });

  it('preserves all other terminal bases in the same industry when manually editing terminal base #1', () => {
    const econ = makeEconomics({
      BSE: 500,
      RAT: 80,
      FEO: 200,
      FE: 1200,
      STL: 2600,
      GAD: 6500,
    });

    // 场景 1：同一终端产物设 2 座满编基地（电子 #1、电子 #2），手动编辑 #1 后 #2 不得消失
    const twoSameInitial = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'GAD',
        targets: [{ ticker: 'GAD', baseCount: 2 }],
        allowMiningMerge: false,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    const elecBasesBefore = twoSameInitial.bases.filter(b => b.industry === 'ELECTRONICS');
    expect(elecBasesBefore.length).toBe(2);
    const elec1 = elecBasesBefore[0];
    const elec2 = elecBasesBefore[1];

    const twoSameEdited = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'GAD',
        targets: [{ ticker: 'GAD', baseCount: 2 }],
        allowMiningMerge: false,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        baseEdits: {
          [elec1.key]: {
            productionGroups: [
              {
                buildingTicker: elec1.production[0].building.Ticker,
                count: 5,
                lines: [{ optionId: elec1.production[0].lines[0].option.id, ratio: 1 }],
              },
            ],
          },
        },
      }),
      selectedRouteId: twoSameInitial.selectedRouteId,
      onlyRouteId: twoSameInitial.selectedRouteId,
    });
    const elecBasesAfter = twoSameEdited.bases.filter(b => b.industry === 'ELECTRONICS');
    expect(elecBasesAfter.length).toBe(2);
    expect(elecBasesAfter.find(b => b.key === elec1.key)?.production[0].count).toBe(5);
    expect(elecBasesAfter.find(b => b.key === elec2.key)).toBeDefined();
    expect(elecBasesAfter.find(b => b.key === elec2.key)?.isManuallyEdited).toBeFalsy();

    // 场景 2：同行业 2 个不同终端产物（FE + STL 都在 METALLURGY），手动编辑 #1 后 #2 不得消失
    const twoDiffInitial = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'FE',
        targets: [
          { ticker: 'FE', baseCount: 1 },
          { ticker: 'STL', baseCount: 1 },
        ],
        allowMiningMerge: false,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    const metBasesBefore = twoDiffInitial.bases.filter(b => b.industry === 'METALLURGY');
    expect(metBasesBefore.length).toBeGreaterThanOrEqual(2);
    const met1 = metBasesBefore[0];
    const met2 = metBasesBefore[1];

    const twoDiffEdited = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'FE',
        targets: [
          { ticker: 'FE', baseCount: 1 },
          { ticker: 'STL', baseCount: 1 },
        ],
        allowMiningMerge: false,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        baseEdits: {
          [met1.key]: {
            productionGroups: [
              {
                buildingTicker: met1.production[0].building.Ticker,
                count: 6,
                lines: met1.production[0].lines.map(l => ({ optionId: l.option.id, ratio: 1 })),
              },
            ],
          },
        },
      }),
      selectedRouteId: twoDiffInitial.selectedRouteId,
      onlyRouteId: twoDiffInitial.selectedRouteId,
    });
    const metBasesAfter = twoDiffEdited.bases.filter(b => b.industry === 'METALLURGY');
    expect(metBasesAfter.length).toBe(metBasesBefore.length);
    expect(metBasesAfter.find(b => b.key === met1.key)?.production[0].count).toBe(6);
    expect(metBasesAfter.find(b => b.key === met2.key)).toBeDefined();
  });

  it('builds self-contained vertical production lines for same-building terminal intermediates (e.g. DRS: DRF -> DCH -> CCD)', () => {
    const drsCatalog: FioBuilding[] = [
      makeBuilding({ Ticker: 'CM', AreaCost: 25 }),
      makeBuilding({ Ticker: 'HB1', AreaCost: 10 }),
      makeBuilding({ Ticker: 'HB2', AreaCost: 12 }),
      makeBuilding({ Ticker: 'HB3', AreaCost: 14 }),
      makeBuilding({ Ticker: 'HBM', AreaCost: 16 }),
      makeBuilding({ Ticker: 'STO', AreaCost: 25 }),
      makeBuilding({
        Ticker: 'DRS',
        AreaCost: 30,
        Expertise: 'ELECTRONICS',
        Technicians: 40,
        Engineers: 20,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 20 }],
        Recipes: [
          {
            RecipeName: '1xBSC 1xDCH=>1xCCD',
            DurationMs: 12 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'BSC', Amount: 1 },
              { CommodityTicker: 'DCH', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'CCD', Amount: 1 }],
          },
          {
            RecipeName: '1xMPC 1xPOW 1xSOL 1xDRF=>1xDCH',
            DurationMs: 7 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'MPC', Amount: 1 },
              { CommodityTicker: 'POW', Amount: 1 },
              { CommodityTicker: 'SOL', Amount: 1 },
              { CommodityTicker: 'DRF', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'DCH', Amount: 1 }],
          },
          {
            RecipeName: '50xNFI 1xDCS=>1xDRF',
            DurationMs: 5 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'NFI', Amount: 50 },
              { CommodityTicker: 'DCS', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'DRF', Amount: 1 }],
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
          // 另一建筑上的高利润 BCO 终端，以及不同商会可替代制作 DCH 的异行业配方（验证同建筑垂直产线优先）
          {
            RecipeName: '2xBSC=>2xBCO',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'BSC', Amount: 2 }],
            Outputs: [{ CommodityTicker: 'BCO', Amount: 2 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'ALT_MFG',
        AreaCost: 25,
        Expertise: 'MANUFACTURING',
        Settlers: 50,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 12 }],
        Recipes: [
          {
            RecipeName: '1xMPC 1xPOW 1xSOL 1xDRF=>1xDCH',
            DurationMs: 6 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'MPC', Amount: 1 },
              { CommodityTicker: 'POW', Amount: 1 },
              { CommodityTicker: 'SOL', Amount: 1 },
              { CommodityTicker: 'DRF', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'DCH', Amount: 1 }],
          },
        ],
      }),
    ];

    const drsWfNeeds: WorkforceNeed[] = [
      { WorkforceType: 'SETTLER', Needs: [{ MaterialTicker: 'RAT', Amount: 6 }] },
      { WorkforceType: 'TECHNICIAN', Needs: [{ MaterialTicker: 'RAT', Amount: 6 }] },
      { WorkforceType: 'ENGINEER', Needs: [{ MaterialTicker: 'RAT', Amount: 8 }] },
    ];

    // 刻意让纯 CCD 单工时利润高于 DCH 和 DRF，但三者均有正附加值，检验仍自动组成 1 座垂直产线基地
    const economics = makeEconomics({
      BSE: 500,
      RAT: 100,
      BSC: 50_000,
      MPC: 2_500,
      POW: 9_500,
      SOL: 1_300,
      NFI: 20,
      DCS: 2_200,
      DRF: 7_000, // 原料 1000+2200 = 3200，毛价差 +3800 > 0
      DCH: 25_000, // 原料 2500+9500+1300+7000 = 20300，毛价差 +4700 > 0
      CCD: 88_000, // 原料 50000+25000 = 75000，毛价差 +13000 > 0（纯 CCD 单基更赚钱，但应优先垂直产线）
      BCO: 62_000,
    });

    const drsOnlyCatalog = drsCatalog.filter(b => b.Ticker !== 'ALT_MFG');

    // 0. 存在更高总日利的跨行业替代路线（ALT_MFG）时，统一目标函数以总日利优先，同时在备选路线保留 DRS 垂直路线；
    //    当存在基地数预算上限（maxBaseBudget: 1）时自动收敛到单座 DRS 垂直产线基地。
    const withAltPlan = planIndustrialChain({
      catalog: drsCatalog,
      workforceNeeds: drsWfNeeds,
      extractableResources: new Map(),
      economics,
      config: makeConfig({
        targetTicker: 'CCD',
        targets: [{ ticker: 'CCD', baseCount: 1 }],
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 50_000,
        minStorageDays: 7,
      }),
    });
    expect(withAltPlan.alternatives.some(a => a.baseCount === 1)).toBe(true);
    expect(withAltPlan.totalDailyProfit).toBeGreaterThan(
      withAltPlan.alternatives.find(a => a.baseCount === 1)!.totalDailyProfit,
    );

    // 1. 单终端 CCD（1 座）：在同建筑垂直链内自动生成 1 座 DRS 垂直产线基地，1:1:1 配比，DCH/DRF 对外净流量严格为 0
    const singlePlan = planIndustrialChain({
      catalog: drsOnlyCatalog,
      workforceNeeds: drsWfNeeds,
      extractableResources: new Map(),
      economics,
      config: makeConfig({
        targetTicker: 'CCD',
        targets: [{ ticker: 'CCD', baseCount: 1 }],
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 50_000,
        minStorageDays: 7,
      }),
    });
    expect(singlePlan.bases.length).toBe(1);
    const vBase = singlePlan.bases[0];
    expect(vBase.isTerminal).toBe(true);
    expect(vBase.isVerticalLine).toBe(true);
    expect(vBase.production.length).toBe(1);
    expect(vBase.production[0].building.Ticker).toBe('DRS');
    const lineTickers = vBase.production[0].lines.map(l => l.option.outputTicker).sort();
    expect(lineTickers).toEqual(['CCD', 'DCH', 'DRF']);
    const ratios = computeGroupRecipeRatios(vBase.production[0].lines);
    expect(ratios).toEqual([1, 1, 1]);
    expect(Math.abs(vBase.netFlows.get('DCH') ?? 0)).toBeLessThan(1e-4);
    expect(Math.abs(vBase.netFlows.get('DRF') ?? 0)).toBeLessThan(1e-4);
    expect(vBase.area).toBeLessThanOrEqual(MAX_BASE_AREA);

    // 2. 单终端 CCD（2 座）：生成 2 座完全对称的 DRS 垂直基地，绝不拆成 1 座纯 CCD + 1 座 DCH/DRF
    const doublePlan = planIndustrialChain({
      catalog: drsOnlyCatalog,
      workforceNeeds: drsWfNeeds,
      extractableResources: new Map(),
      economics,
      config: makeConfig({
        targetTicker: 'CCD',
        targets: [{ ticker: 'CCD', baseCount: 2 }],
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 50_000,
        minStorageDays: 7,
      }),
    });
    expect(doublePlan.bases.length).toBe(2);
    for (const b of doublePlan.bases) {
      expect(b.isTerminal).toBe(true);
      expect(b.isVerticalLine).toBe(true);
      expect(b.production[0].building.Ticker).toBe('DRS');
      expect(b.production[0].lines.map(l => l.option.outputTicker).sort()).toEqual([
        'CCD',
        'DCH',
        'DRF',
      ]);
      expect(Math.abs(b.netFlows.get('DCH') ?? 0)).toBeLessThan(1e-4);
      expect(Math.abs(b.netFlows.get('DRF') ?? 0)).toBeLessThan(1e-4);
    }

    // 3. 同行业双终端（CCD 垂直 DRS + BCO ELP）：干净拆成 2 座基地，不打散 CCD 垂直产线
    const dualTermPlan = planIndustrialChain({
      catalog: drsOnlyCatalog,
      workforceNeeds: drsWfNeeds,
      extractableResources: new Map(),
      economics,
      config: makeConfig({
        targetTicker: 'CCD',
        targets: [
          { ticker: 'CCD', baseCount: 1 },
          { ticker: 'BCO', baseCount: 1 },
        ],
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 50_000,
        minStorageDays: 7,
      }),
    });
    expect(dualTermPlan.bases.length).toBe(2);
    const drsBase = dualTermPlan.bases.find(b =>
      b.production.some(p => p.building.Ticker === 'DRS'),
    );
    const elpBase = dualTermPlan.bases.find(b =>
      b.production.some(p => p.building.Ticker === 'ELP'),
    );
    expect(drsBase?.isVerticalLine).toBe(true);
    expect(drsBase?.production[0].lines.map(l => l.option.outputTicker).sort()).toEqual([
      'CCD',
      'DCH',
      'DRF',
    ]);
    expect(elpBase?.producedTickers).toEqual(['BCO']);

    // 4. 手动将 DCH 设为外购时，尊重用户覆盖，不强行垂直自产 DCH/DRF
    const buyDchPlan = planIndustrialChain({
      catalog: drsOnlyCatalog,
      workforceNeeds: drsWfNeeds,
      extractableResources: new Map(),
      economics,
      config: makeConfig({
        targetTicker: 'CCD',
        targets: [{ ticker: 'CCD', baseCount: 1 }],
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 50_000,
        overrides: { DCH: { mode: 'buy' } },
      }),
    });
    expect(buyDchPlan.bases.length).toBe(1);
    expect(buyDchPlan.bases[0].isVerticalLine).toBe(false);
    expect(buyDchPlan.bases[0].producedTickers).toEqual(['CCD']);

    // 5. 若 DRF 市场价格倒挂（原料 3200 > 外购 DRF 2000），仅把有正附加值的 DCH 合入垂直线，不强行自产亏损 DRF
    const invertedDrfEcon = makeEconomics({
      BSE: 500,
      RAT: 100,
      BSC: 50_000,
      MPC: 2_500,
      POW: 9_500,
      SOL: 1_300,
      NFI: 20,
      DCS: 2_200,
      DRF: 2_000, // 倒挂：原料 3200 > 成品 2000
      DCH: 25_000, // 原料 2500+9500+1300+2000 = 15300 < 25000，正附加值
      CCD: 88_000,
    });
    const invertedPlan = planIndustrialChain({
      catalog: drsOnlyCatalog,
      workforceNeeds: drsWfNeeds,
      extractableResources: new Map(),
      economics: invertedDrfEcon,
      config: makeConfig({
        targetTicker: 'CCD',
        targets: [{ ticker: 'CCD', baseCount: 1 }],
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 50_000,
      }),
    });
    expect(invertedPlan.bases.length).toBe(1);
    expect(invertedPlan.bases[0].isVerticalLine).toBe(true);
    expect(
      invertedPlan.bases[0].production[0].lines.map(l => l.option.outputTicker).sort(),
    ).toEqual(['CCD', 'DCH']);
  });

  it('never labels a single-industry base as hybrid mining or assigns ghost experts for absent industries', () => {
    // 当冶炼需求本身已接近填满 1 座 500 面积基地（SME 满编）而装不下 EXT 时，
    // 绝不允许产出一座只有 SME 却标着「冶金+开采 #1」且带「资源开采×1」幽灵专家的假混合基地。
    const econ = makeEconomics({
      BSE: 500,
      RAT: 80,
      FEO: 240,
      FE: 1050,
      STL: 2300,
      GAD: 6000,
    });

    const plan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'GAD',
        targets: [{ ticker: 'GAD', baseCount: 2 }],
        allowMiningMerge: true,
        defaultExperts: 5,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });

    expect(plan.bases.length).toBeGreaterThan(0);
    for (const base of plan.bases) {
      const activeIndustries = new Set(
        base.production
          .filter(g => g.count > 0 && g.lines.length > 0)
          .map(g => g.building.Expertise ?? 'GENERAL'),
      );
      if (base.isHybridMining) {
        expect(base.extractsResources.length).toBeGreaterThan(0);
        expect(activeIndustries.size).toBeGreaterThan(1);
      } else {
        expect(base.label).not.toContain('+开采');
      }
      // 基地上的每一类专家都必须有对应行业的实际生产建筑
      for (const [expInd, count] of Object.entries(base.experts)) {
        if (count > 0) {
          expect(activeIndustries.has(expInd)).toBe(true);
        }
      }
    }
  });

  it('reports non-zero requiredDailyOutput on cloned full bases and skips zero-demand upstream bases', () => {
    const econ = makeEconomics({
      BSE: 500,
      RAT: 80,
      FEO: 240,
      FE: 1050,
      STL: 2300,
      GAD: 6000,
    });

    // 1. 需要多座满编基地（克隆 fullBaseTemplate）时，每座满编基地的 requiredDailyOutput 均不得归零
    const multiPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'GAD',
        targets: [{ ticker: 'GAD', baseCount: 3 }],
        allowMiningMerge: false,
        defaultExperts: 5,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    const extBases = multiPlan.bases.filter(b => b.extractsResources.includes('FEO'));
    expect(extBases.length).toBeGreaterThanOrEqual(2);
    for (const b of extBases) {
      const line = b.production[0].lines[0];
      expect(line.requiredDailyOutput).toBeGreaterThan(0);
    }

    // 2. 手动编辑下游基地使其不再消耗上游矿产（如把 GAD 改成不消耗 FE/FEO 的其他配方，或建筑数改 0）时，
    // 不得残留「需求 0.0」的上游空转开采基地
    const singleInitial = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'GAD',
        targets: [{ ticker: 'GAD', baseCount: 1 }],
        allowMiningMerge: false,
        defaultExperts: 5,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    const gadBase = singleInitial.bases.find(b => b.isTerminal)!;
    const zeroDemandEdited = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'GAD',
        targets: [{ ticker: 'GAD', baseCount: 1 }],
        allowMiningMerge: false,
        defaultExperts: 5,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        baseEdits: {
          [gadBase.key]: {
            productionGroups: [
              {
                buildingTicker: 'ELP',
                count: 0,
                lines: [{ optionId: gadBase.production[0].lines[0].option.id, ratio: 1 }],
              },
            ],
          },
        },
      }),
      selectedRouteId: singleInitial.selectedRouteId,
      onlyRouteId: singleInitial.selectedRouteId,
    });
    const phantomUpstreams = zeroDemandEdited.bases.filter(
      b => !b.isTerminal && b.production.every(g => g.lines.every(l => l.requiredDailyOutput <= 0)),
    );
    expect(phantomUpstreams).toEqual([]);
  });

  it('caps unabsorbable non-terminal surplus by CX market demand, trims/prunes oversupplied upstream bases, and warns on terminal market overload', () => {
    // 场景：终端 FIN 消耗 GRN（FRM 生产 GRN，满编约产 500+/天，而 1 座 FIN 终端仅需约 140/天 GRN）。
    // 当 GRN 市场极窄（日均成交 40、无 MM 收购）时，满编 FRM 会产生 ~360/天卖不出去的余量。
    const basePrices = {
      BSE: 500,
      RAT: 80,
      H2O: 20,
      GRN: 320,
      BAD: 5000,
      CHM: 1200,
      FIN: 5200,
    };
    const makeMarketEcon = (
      liquidityByTicker: Record<string, ChainMarketLiquidity>,
    ): ChainEconomics => ({
      ...makeEconomics(basePrices),
      getMarketLiquidity: ticker => liquidityByTicker[ticker],
    });

    // 1. 不设市场限制时，FRM 满编建设且余量全额计利，高利润通过 minSingleBaseProfit=60,000
    const unlimitedPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeMarketEcon({
        GRN: { dailyMarketVolume: 40, orderBookDemand: 25, orderBookSupply: 100, hasMmBuy: false },
        FIN: {
          dailyMarketVolume: 2000,
          orderBookDemand: 800,
          orderBookSupply: 300,
          hasMmBuy: false,
        },
      }),
      config: makeConfig({
        targetTicker: 'FIN',
        targets: [{ ticker: 'FIN', baseCount: 1 }],
        minAvgBaseProfit: 60_000,
        minSingleBaseProfit: 60_000,
        maxSurplusMarketShare: undefined,
      }),
    });
    const unlimitedFrm = unlimitedPlan.bases.find(b => b.producedTickers.includes('GRN'));
    expect(unlimitedFrm).toBeDefined();
    expect(unlimitedFrm!.production[0].count).toBeGreaterThanOrEqual(10);

    // 2. 启用 50% 余量吃货上限后：GRN 最多只能外销 20/天，多余产值折减后 FRM 无法达到 60k 单基门槛 -> 自动剪枝改为外购
    const prunedByMarketPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeMarketEcon({
        GRN: { dailyMarketVolume: 40, orderBookDemand: 25, orderBookSupply: 100, hasMmBuy: false },
        FIN: {
          dailyMarketVolume: 2000,
          orderBookDemand: 800,
          orderBookSupply: 300,
          hasMmBuy: false,
        },
      }),
      config: makeConfig({
        targetTicker: 'FIN',
        targets: [{ ticker: 'FIN', baseCount: 1 }],
        minAvgBaseProfit: 60_000,
        minSingleBaseProfit: 60_000,
        maxSurplusMarketShare: 0.5,
      }),
    });
    expect(prunedByMarketPlan.bases.some(b => b.producedTickers.includes('GRN'))).toBe(false);
    expect(prunedByMarketPlan.nodes.find(n => n.ticker === 'GRN')?.status).toBe(
      'bought_low_profit',
    );

    // 3. 同样窄市场下放宽单基门槛（minSingleBaseProfit=0），FRM 应自动缩容到“满足自用+市场可消化余量”附近，不再盲目铺满 500 面积
    const trimmedPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeMarketEcon({
        GRN: { dailyMarketVolume: 40, orderBookDemand: 25, orderBookSupply: 100, hasMmBuy: false },
        FIN: {
          dailyMarketVolume: 2000,
          orderBookDemand: 800,
          orderBookSupply: 300,
          hasMmBuy: false,
        },
      }),
      config: makeConfig({
        targetTicker: 'FIN',
        targets: [{ ticker: 'FIN', baseCount: 1 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        maxSurplusMarketShare: 0.5,
      }),
    });
    const trimmedFrm = trimmedPlan.bases.find(b => b.producedTickers.includes('GRN'));
    expect(trimmedFrm).toBeDefined();
    expect(trimmedFrm!.production[0].count).toBeLessThan(unlimitedFrm!.production[0].count);
    // 合并净现金流严格对账（折减后的有效净外销 - 采购 - 人口 - 维修 === totalDailyProfit）
    const trimSales = trimmedPlan.netSales.reduce((s, x) => s + x.dailyValue, 0);
    const trimRaw = trimmedPlan.netPurchases.reduce((s, x) => s + x.dailyValue, 0);
    const trimWf = trimmedPlan.workforcePurchases.reduce((s, x) => s + x.dailyValue, 0);
    const trimRep = trimmedPlan.bases.reduce((s, b) => s + b.dailyRepairs, 0);
    expect(trimmedPlan.totalDailyProfit).toBeCloseTo(trimSales - trimRaw - trimWf - trimRep, 2);

    // 校验落地评估 evaluateBaseOnPlanet 同步扣除超市场容量的不可消化余量产值
    const fertilePlanet: SearchPlanet = {
      id: 'AA-001a',
      name: 'Green World',
      surface: true,
      gravity: 'NORMAL',
      pressure: 'NORMAL',
      temperature: 'NORMAL',
      fertility: 0.5,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_AGRICULTURE'],
      hasLocalMarket: true,
      hasCogc: true,
      hasWarehouse: true,
      hasAdm: false,
      hasShipyard: false,
      plotsTotal: 50,
      plotsUsed: 5,
      ghostSites: 0,
      resources: [],
    };
    const buildingMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const landedUncapped = evaluateBaseOnPlanet({
      base: unlimitedFrm!,
      planet: fertilePlanet,
      buildingByTicker: buildingMap,
      economics: makeMarketEcon({ GRN: { dailyMarketVolume: 40, hasMmBuy: false } }),
      config: makeConfig({ targetTicker: 'FIN', maxSurplusMarketShare: undefined }),
      includeRealFertility: true,
    });
    const landedCapped = evaluateBaseOnPlanet({
      base: unlimitedFrm!,
      planet: fertilePlanet,
      buildingByTicker: buildingMap,
      economics: makeMarketEcon({ GRN: { dailyMarketVolume: 40, hasMmBuy: false } }),
      config: makeConfig({ targetTicker: 'FIN', maxSurplusMarketShare: 0.5 }),
      includeRealFertility: true,
    });
    // 与 XIT FIN 统一口径：dailyProfit 始终保持 FIN 账面口径，超市场容量折减反映在 effectiveDailyProfit 与 unabsorbableSurplusValue 上
    expect(landedCapped.dailyProfit).toBeCloseTo(landedUncapped.dailyProfit, 6);
    expect(landedCapped.unabsorbableSurplusValue ?? 0).toBeGreaterThan(0);
    expect(landedCapped.effectiveDailyProfit).toBeLessThan(landedUncapped.effectiveDailyProfit);

    // 4. 若该物料有 MM 无限收购（hasMmBuy: true），即使日常成交量很低也不受吃货上限限制
    const mmBuyPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeMarketEcon({
        GRN: { dailyMarketVolume: 40, orderBookDemand: 10, orderBookSupply: 50, hasMmBuy: true },
        FIN: {
          dailyMarketVolume: 2000,
          orderBookDemand: 800,
          orderBookSupply: 300,
          hasMmBuy: false,
        },
      }),
      config: makeConfig({
        targetTicker: 'FIN',
        targets: [{ ticker: 'FIN', baseCount: 1 }],
        minAvgBaseProfit: 60_000,
        minSingleBaseProfit: 60_000,
        maxSurplusMarketShare: 0.5,
      }),
    });
    const mmFrm = mmBuyPlan.bases.find(b => b.producedTickers.includes('GRN'));
    expect(mmFrm).toBeDefined();
    expect(mmFrm!.production[0].count).toBe(unlimitedFrm!.production[0].count);
    expect(mmFrm!.unabsorbableSurplusValue ?? 0).toBe(0);
    expect(mmBuyPlan.netSales.find(s => s.ticker === 'GRN')?.marketStatus).toBe('ok');

    // 5. 终端产物本身超市场日均成交量时：保留用户指定的终端基地不剪枝，并在 marketWarnings 中给出超载预警
    const terminalOverloadPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeMarketEcon({
        GRN: {
          dailyMarketVolume: 5000,
          orderBookDemand: 2000,
          orderBookSupply: 500,
          hasMmBuy: false,
        },
        FIN: { dailyMarketVolume: 50, orderBookDemand: 30, orderBookSupply: 120, hasMmBuy: false },
      }),
      config: makeConfig({
        targetTicker: 'FIN',
        targets: [{ ticker: 'FIN', baseCount: 1 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        maxSurplusMarketShare: 0.5,
      }),
    });
    expect(terminalOverloadPlan.bases.some(b => b.isTerminal)).toBe(true);
    const finSale = terminalOverloadPlan.netSales.find(s => s.ticker === 'FIN');
    expect(finSale).toBeDefined();
    expect(finSale!.isTerminalSale).toBe(true);
    expect(finSale!.dailyMarketVolume).toBe(50);
    expect(finSale!.orderBookDepth).toBe(30);
    expect(finSale!.marketStatus).toBe('overload');
    expect(terminalOverloadPlan.marketWarnings.some(w => w.ticker === 'FIN')).toBe(true);
  });

  it('recognizes and packs cross-building same-base vertical lines (same-industry multi-building, hybrid mining, manual edits, and infeasible guard)', () => {
    // 构造同商会跨建筑 3 级垂直产线：PP1 (PG) -> PP2 (PE) -> PP3 (PSL)（均属 MANUFACTURING）
    // 以及超大面积异建筑中间品 HUGE_UP（1 栋 PP3 需要 25 栋 HUGE_BLD，无法装入单许可 500 面积）
    const crossCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'PP1',
        AreaCost: 20,
        Expertise: 'MANUFACTURING',
        Pioneers: 40,
        Recipes: [
          {
            RecipeName: '1xRAW_P=>2xPG',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'RAW_P', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'PG', Amount: 2 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'PP2',
        AreaCost: 25,
        Expertise: 'MANUFACTURING',
        Pioneers: 50,
        Recipes: [
          {
            RecipeName: '1xPG=>1xPE',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'PG', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'PE', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'PP3',
        AreaCost: 30,
        Expertise: 'MANUFACTURING',
        Pioneers: 60,
        Recipes: [
          {
            RecipeName: '1xPE=>1xPSL',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'PE', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'PSL', Amount: 1 }],
          },
          {
            RecipeName: '1xHUGE_UP=>1xPSL_BIG',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'HUGE_UP', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'PSL_BIG', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'HUGE_BLD',
        AreaCost: 40,
        Expertise: 'MANUFACTURING',
        Pioneers: 40,
        Recipes: [
          {
            RecipeName: '1xRAW_P=>1xHUGE_UP',
            DurationMs: 120 * HOUR_MS, // 慢 20 倍：1 栋 PP3 需 20 栋 HUGE_BLD (800 面积 > 500)
            Inputs: [{ CommodityTicker: 'RAW_P', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'HUGE_UP', Amount: 1 }],
          },
        ],
      }),
    ];

    const econ = makeEconomics({
      BSE: 500,
      RAT: 80,
      FEO: 200,
      FE: 1100,
      STL: 2600,
      RAW_P: 100,
      PG: 500, // 毛价差 2*500 - 100 = +900
      PE: 1300, // 毛价差 1300 - 500 = +800
      PSL: 3200, // 毛价差 3200 - 1300 = +1900（纯 PSL 单基利润最高，但应与 PP1/PP2 组成跨建筑垂直基地）
      HUGE_UP: 500,
      PSL_BIG: 3200,
    });

    // 1. 单终端 PSL（1 座）：PP1 + PP2 + PP3 自动打入同一座制造基地，标为垂直产线，且 PG/PE 对外净流接近 0
    const singleCross = planIndustrialChain({
      catalog: crossCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'PSL',
        targets: [{ ticker: 'PSL', baseCount: 1 }],
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 50_000,
        maxSurplusMarketShare: 0.5,
      }),
    });
    expect(singleCross.bases.length).toBe(1);
    const crossBase = singleCross.bases[0];
    expect(crossBase.isTerminal).toBe(true);
    expect(crossBase.isVerticalLine).toBe(true);
    expect(crossBase.area).toBeLessThanOrEqual(MAX_BASE_AREA);
    expect(crossBase.production.map(p => p.building.Ticker).sort()).toEqual(['PP1', 'PP2', 'PP3']);
    expect(crossBase.producedTickers.sort()).toEqual(['PE', 'PG', 'PSL']);
    expect(crossBase.netFlows.get('PE') ?? 0).toBeGreaterThanOrEqual(-1e-3);
    expect(crossBase.netFlows.get('PG') ?? 0).toBeGreaterThanOrEqual(-1e-3);

    // 2. 双终端基地 PSL（2 座）：拆出 2 座对称的跨建筑垂直基地，绝不拆成 2 座纯 PP3 + 单独 PP2/PP1
    const doubleCross = planIndustrialChain({
      catalog: crossCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'PSL',
        targets: [{ ticker: 'PSL', baseCount: 2 }],
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 50_000,
      }),
    });
    expect(doubleCross.bases.length).toBe(2);
    for (const b of doubleCross.bases) {
      expect(b.isTerminal).toBe(true);
      expect(b.isVerticalLine).toBe(true);
      expect(b.production.map(p => p.building.Ticker).sort()).toEqual(['PP1', 'PP2', 'PP3']);
    }

    // 3. 混合开采+冶炼基地（EXT 产 FEO -> SME 耗 FEO）：建筑间直供同样识别为垂直产线
    const hybridPlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeEconomics({ BSE: 500, RAT: 80, FEO: 270, FE: 740 }),
      config: makeConfig({
        targetTicker: 'FE',
        allowMiningMerge: true,
        minAvgBaseProfit: 110_000,
      }),
    });
    const hybridBase = hybridPlan.bases.find(b => b.isHybridMining);
    expect(hybridBase).toBeDefined();
    expect(hybridBase!.isVerticalLine).toBe(true);

    // 4. 手动编辑把异建筑上游（PP1: PG）加到同基地内供给下游（PP2: PE），重算后同样识别为垂直产线
    const peOnlyPlan = planIndustrialChain({
      catalog: crossCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'PE',
        targets: [{ ticker: 'PE', baseCount: 1 }],
        overrides: { PG: { mode: 'buy' } },
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    expect(peOnlyPlan.bases[0].isVerticalLine).toBe(false);
    const manualCrossPlan = planIndustrialChain({
      catalog: crossCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'PE',
        targets: [{ ticker: 'PE', baseCount: 1 }],
        overrides: { PG: { mode: 'buy' } },
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        baseEdits: {
          [peOnlyPlan.bases[0].key]: {
            productionGroups: [
              { buildingTicker: 'PP2', count: 6, lines: [{ optionId: 'PP2#0:PE', ratio: 1 }] },
              { buildingTicker: 'PP1', count: 3, lines: [{ optionId: 'PP1#0:PG', ratio: 1 }] },
            ],
          },
        },
      }),
      selectedRouteId: peOnlyPlan.selectedRouteId,
      onlyRouteId: peOnlyPlan.selectedRouteId,
    });
    expect(manualCrossPlan.bases[0].isVerticalLine).toBe(true);

    // 5. 超大跨建筑中间品（1 栋 PP3 需要 20 栋 HUGE_BLD > 500 面积）安全跳过合束，不得导致终端基地消失
    const hugePlan = planIndustrialChain({
      catalog: crossCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'PSL_BIG',
        targets: [{ ticker: 'PSL_BIG', baseCount: 1 }],
        minAvgBaseProfit: 50_000,
        minSingleBaseProfit: 50_000,
      }),
    });
    const termHuge = hugePlan.bases.find(b => b.isTerminal);
    expect(termHuge).toBeDefined();
    expect(termHuge!.area).toBeLessThanOrEqual(MAX_BASE_AREA);
    expect(termHuge!.production.some(p => p.building.Ticker === 'PP3')).toBe(true);
  });

  it('retains cross-building vertical lines (e.g. SD->SE->SL) even when intermediates are thin standalone or terminal is below minSingleBaseProfit, and previews intra-base demand in draft edits', () => {
    const swCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'HB5',
        AreaCost: 18,
        Expertise: null,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 20 }],
      }),
      makeBuilding({
        Ticker: 'SD',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Scientists: 20,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 16 }],
        Recipes: [
          {
            RecipeName: '=>1xBAI',
            DurationMs: 100 * HOUR_MS, // 无原料软件开发配方
            Inputs: [],
            Outputs: [{ CommodityTicker: 'BAI', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SE',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Scientists: 20,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 18 }],
        Recipes: [
          {
            RecipeName: '1xBAI 1xMLI=>1xNN',
            DurationMs: 36 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'BAI', Amount: 1 },
              { CommodityTicker: 'MLI', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'NN', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SL',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Scientists: 20,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 20 }],
        Recipes: [
          {
            RecipeName: '1xNN 1xROM=>1xWAI',
            DurationMs: 48 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'NN', Amount: 1 },
              { CommodityTicker: 'ROM', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'WAI', Amount: 1 }],
          },
        ],
      }),
    ];

    const swWfNeeds: WorkforceNeed[] = [
      { WorkforceType: 'SCIENTIST', Needs: [{ MaterialTicker: 'RAT', Amount: 100 }] },
    ];

    // 刻意设定：
    // - SD (BAI) 单建满编利润 <= 0（科学家工资高，但 0 原料毛价差 +15,000 > 0）
    // - SL (WAI) 单建满编利润约 +55k（低于 minSingleBaseProfit = 100k）
    // 验证：routeVerticalCandidates 不提前预剪 SD/SE，且剪枝阶段不白白拆散无法靠剥离达标的垂直终端基地！
    const swEcon = makeEconomics({
      BSE: 500,
      RAT: 120,
      MLI: 8_000,
      ROM: 20_000,
      BAI: 15_000, // 0 原料 => 毛价差 +15,000 > 0；但单建 20 栋 SD 收入 ~84k < 人口+折旧 ~90k (<= 0!)
      NN: 35_000, // 原料 15000+8000 = 23000 => 毛价差 +12,000 > 0
      WAI: 70_000, // 原料 35000+20000 = 55000 => 毛价差 +15,000 > 0
    });

    const swPlan = planIndustrialChain({
      catalog: swCatalog,
      workforceNeeds: swWfNeeds,
      extractableResources: new Map(),
      economics: swEcon,
      config: makeConfig({
        targetTicker: 'WAI',
        targets: [{ ticker: 'WAI', baseCount: 1 }],
        defaultExperts: 5,
        minAvgBaseProfit: 100_000,
        minSingleBaseProfit: 100_000,
      }),
    });

    expect(swPlan.bases.length).toBe(1);
    const waiBase = swPlan.bases[0];
    expect(waiBase.isTerminal).toBe(true);
    expect(waiBase.isVerticalLine).toBe(true);
    expect(waiBase.production.map(p => p.building.Ticker).sort()).toEqual(['SD', 'SE', 'SL']);
    expect(waiBase.producedTickers.sort()).toEqual(['BAI', 'NN', 'WAI']);
    expect(waiBase.area).toBeLessThanOrEqual(MAX_BASE_AREA);

    // 验证草稿预览 applyManualBaseEdit：给纯 SL 基地加上 SD(11) 和 SE(4) 后，
    // 立即产出非零日净产、实时回填 NN 与 BAI 的本基直供需求，且标为垂直产线
    const pureSlPlan = planIndustrialChain({
      catalog: swCatalog,
      workforceNeeds: swWfNeeds,
      extractableResources: new Map(),
      economics: swEcon,
      config: makeConfig({
        targetTicker: 'WAI',
        targets: [{ ticker: 'WAI', baseCount: 1 }],
        defaultExperts: 5,
        overrides: { NN: { mode: 'buy' }, BAI: { mode: 'buy' } },
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    const pureSlBase = pureSlPlan.bases[0];
    expect(pureSlBase.isVerticalLine).toBe(false);

    const previewCtx = createPackerContext(
      swCatalog,
      swWfNeeds,
      swEcon,
      makeConfig({
        targetTicker: 'WAI',
        targets: [{ ticker: 'WAI', baseCount: 1 }],
        defaultExperts: 5,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    );
    const preview = applyManualBaseEdit(previewCtx, pureSlBase, {
      productionGroups: [
        { buildingTicker: 'SL', count: 5, lines: [{ optionId: 'SL#0:WAI', ratio: 1 }] },
        { buildingTicker: 'SD', count: 11, lines: [{ optionId: 'SD#0:BAI', ratio: 1 }] },
        { buildingTicker: 'SE', count: 4, lines: [{ optionId: 'SE#0:NN', ratio: 1 }] },
      ],
    });
    expect(preview.isVerticalLine).toBe(true);
    const slLine = preview.production.find(g => g.building.Ticker === 'SL')!.lines[0];
    const seLine = preview.production.find(g => g.building.Ticker === 'SE')!.lines[0];
    const sdLine = preview.production.find(g => g.building.Ticker === 'SD')!.lines[0];
    expect(slLine.dailyNetOutput).toBeGreaterThan(0);
    expect(seLine.dailyNetOutput).toBeGreaterThan(0);
    expect(sdLine.dailyNetOutput).toBeGreaterThan(0);
    // SE(NN) 需求自动对齐 SL(WAI) 消耗，SD(BAI) 需求自动对齐 SE(NN) 消耗
    expect(seLine.requiredDailyOutput).toBeCloseTo(slLine.dailyNetOutput, 3);
    expect(sdLine.requiredDailyOutput).toBeCloseTo(seLine.dailyNetOutput, 3);
  });

  it('matches XIT FIN base profitability accounting exactly (excludes production fees & non-repairable CM/HB/STO repairs, includes real planet env repairs & market value)', () => {
    const prices: Record<string, number> = {
      BSE: 500,
      BBH: 800,
      BDE: 600,
      MCG: 20,
      HSE: 12_000,
      TSH: 15_000,
      DW: 60,
      RAT: 120,
      OVE: 150,
      EXO: 300,
      PT: 250,
      FE: 1_000,
      GAD: 2_500,
    };
    const econ = makeEconomics(prices);
    const plan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'GAD',
        targets: [{ ticker: 'GAD', baseCount: 1 }],
        overrides: { FE: { mode: 'buy' } },
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    const base = plan.bases[0];
    expect(base).toBeDefined();

    // 高压 + 高温岩质星（需 HSE×1 + TSH×1 + MCG×4×Area）且带高额本地生产费
    const harshPlanet: SearchPlanet = {
      id: 'XX-900a',
      name: 'Hot High Pressure',
      surface: true,
      gravity: 'NORMAL',
      pressure: 'HIGH',
      temperature: 'HIGH',
      fertility: -1,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_ELECTRONICS'],
      hasLocalMarket: true,
      hasCogc: true,
      hasWarehouse: true,
      hasAdm: true,
      hasShipyard: false,
      plotsTotal: 100,
      plotsUsed: 10,
      ghostSites: 0,
      resources: [],
    };
    const buildingMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const evWithFee = evaluateBaseOnPlanet({
      base,
      planet: harshPlanet,
      planetEnv: {
        surface: true,
        gravity: 1.0,
        pressure: 2.5,
        temperature: 100,
        resources: [],
        productionFees: [
          {
            Category: 'ELECTRONICS',
            WorkforceLevel: 'SETTLER',
            FeeAmount: 999,
            FeeCurrency: 'ICA',
          },
        ],
      },
      marketCurrency: 'ICA',
      buildingByTicker: buildingMap,
      economics: econ,
      config: makeConfig({ targetTicker: 'GAD', targets: [{ ticker: 'GAD', baseCount: 1 }] }),
      includeRealFertility: true,
    });
    const evNoFee = evaluateBaseOnPlanet({
      base,
      planet: harshPlanet,
      planetEnv: {
        surface: true,
        gravity: 1.0,
        pressure: 2.5,
        temperature: 100,
        resources: [],
        productionFees: [],
      },
      marketCurrency: 'ICA',
      buildingByTicker: buildingMap,
      economics: econ,
      config: makeConfig({ targetTicker: 'GAD', targets: [{ ticker: 'GAD', baseCount: 1 }] }),
      includeRealFertility: true,
    });

    // 1. 生产费仅作为参考展示，绝不扣减基地日利润（与 XIT FIN 完全一致）
    expect(evWithFee.dailyProductionFee).toBeGreaterThan(0);
    expect(evWithFee.productionFees).toEqual([
      { currency: 'ICA', dailyAmount: evWithFee.dailyProductionFee },
    ]);
    expect(evWithFee.dailyProfit).toBeCloseTo(evNoFee.dailyProfit, 6);

    // 2. 手算 FIN 精确公式核对（建筑市价含全部建筑环境建材；日维修仅计入生产/开采建筑 ÷ 180）
    const envExtraPerBuilding = prices.HSE + prices.TSH; // 高压 1 HSE + 高温 1 TSH
    const prodBuildingCount = base.production.reduce((s, g) => s + g.count, 0);
    const totalBuildingCount =
      1 + base.stoCount + base.housing.reduce((s, h) => s + h.count, 0) + prodBuildingCount;
    const expectedBuildCost = base.buildCost + totalBuildingCount * envExtraPerBuilding;
    const expectedRepairs = base.dailyRepairs + (prodBuildingCount * envExtraPerBuilding) / 180;
    const expectedProfit =
      evWithFee.revenue - evWithFee.materialCost - evWithFee.workforceCost - expectedRepairs;

    expect(evWithFee.buildCost).toBeCloseTo(expectedBuildCost, 4);
    expect(evWithFee.dailyRepairs).toBeCloseTo(expectedRepairs, 4);
    expect(evWithFee.dailyProfit).toBeCloseTo(expectedProfit, 4);
    expect(evWithFee.margin).toBeCloseTo(expectedProfit / evWithFee.revenue, 6);
    expect(evWithFee.profitPerArea).toBeCloseTo(expectedProfit / base.area, 4);
    expect(evWithFee.paybackDays).toBeCloseTo(expectedBuildCost / expectedProfit, 4);
  });

  it('quantizes multi-recipe building outputs to exact integer queue ratios matching PRUNplanner and BPLAN (DRS/ECA/CLR)', () => {
    // 复现真实电子垂直基地：DRS×9 (1:1:1 CCD/DCH/DRF), ECA×2 (1:12 SOL/POW), CLR×1 (1:3 NFI/NCS)
    // 160.5% 效率（CoGC 电子 +25% × 5专家 +28.4%）下的精确队列日净产：
    //   DRS×9: CCD = DCH = DRF = 14.74
    //   ECA×2: SOL = POW = 14.82（1:12 批比下 1×12 SOL 与 12×1 POW 严格相等！）
    //   CLR×1: NFI = 740.77, NCS = 185.19（1:3 批比下 NFI/NCS = 4:1！）
    const ccdCatalog: FioBuilding[] = [
      makeBuilding({ Ticker: 'CM', AreaCost: 25 }),
      makeBuilding({ Ticker: 'HB2', AreaCost: 12 }),
      makeBuilding({ Ticker: 'HB3', AreaCost: 14 }),
      makeBuilding({ Ticker: 'HBM', AreaCost: 16 }),
      makeBuilding({ Ticker: 'STO', AreaCost: 25 }),
      makeBuilding({
        Ticker: 'DRS',
        AreaCost: 30,
        Expertise: 'ELECTRONICS',
        Technicians: 40,
        Engineers: 20,
        Recipes: [
          {
            RecipeName: '1xBSC 1xDCH=>1xCCD',
            DurationMs: 12 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'BSC', Amount: 1 },
              { CommodityTicker: 'DCH', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'CCD', Amount: 1 }],
          },
          {
            RecipeName: '1xMPC 1xPOW 1xSOL 1xDRF=>1xDCH',
            DurationMs: 6.72 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'MPC', Amount: 1 },
              { CommodityTicker: 'POW', Amount: 1 },
              { CommodityTicker: 'SOL', Amount: 1 },
              { CommodityTicker: 'DRF', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'DCH', Amount: 1 }],
          },
          {
            RecipeName: '50xNFI 1xDCS=>1xDRF',
            DurationMs: 4.8 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'NFI', Amount: 50 },
              { CommodityTicker: 'DCS', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'DRF', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'ECA',
        AreaCost: 35,
        Expertise: 'ELECTRONICS',
        Settlers: 30,
        Technicians: 30,
        Recipes: [
          {
            RecipeName: '2xCU 2xSI 4xBCO 1xBRO=>12xSOL',
            DurationMs: 4.8 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'CU', Amount: 2 },
              { CommodityTicker: 'SI', Amount: 2 },
              { CommodityTicker: 'BCO', Amount: 4 },
              { CommodityTicker: 'BRO', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'SOL', Amount: 12 }],
          },
          {
            RecipeName: '1xNCS 4xLI=>1xPOW',
            DurationMs: 4.8 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'NCS', Amount: 1 },
              { CommodityTicker: 'LI', Amount: 4 },
            ],
            Outputs: [{ CommodityTicker: 'POW', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'CLR',
        AreaCost: 27,
        Expertise: 'ELECTRONICS',
        Technicians: 40,
        Engineers: 20,
        Recipes: [
          {
            RecipeName: '10xC 2xSI=>1200xNFI',
            DurationMs: 19.2 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'C', Amount: 10 },
              { CommodityTicker: 'SI', Amount: 2 },
            ],
            Outputs: [{ CommodityTicker: 'NFI', Amount: 1200 }],
          },
          {
            RecipeName: '1xC=>100xNCS',
            DurationMs: 14.4 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'C', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'NCS', Amount: 100 }],
          },
        ],
      }),
    ];
    const ccdWf: WorkforceNeed[] = [
      { WorkforceType: 'SETTLER', Needs: [{ MaterialTicker: 'RAT', Amount: 6 }] },
      { WorkforceType: 'TECHNICIAN', Needs: [{ MaterialTicker: 'RAT', Amount: 6 }] },
      { WorkforceType: 'ENGINEER', Needs: [{ MaterialTicker: 'RAT', Amount: 8 }] },
    ];
    const econ = makeEconomics({
      BSE: 500,
      RAT: 100,
      BSC: 52_000,
      MPC: 2_400,
      DCS: 2_000,
      CU: 1_800,
      SI: 2_700,
      BCO: 750,
      BRO: 2_400,
      LI: 2_000,
      C: 1_170,
      NFI: 18,
      NCS: 46,
      SOL: 1_300,
      POW: 9_000,
      DRF: 6_500,
      DCH: 25_000,
      CCD: 88_000,
    });

    const plan = planIndustrialChain({
      catalog: ccdCatalog,
      workforceNeeds: ccdWf,
      extractableResources: new Map(),
      economics: econ,
      config: makeConfig({
        targetTicker: 'CCD',
        targets: [{ ticker: 'CCD', baseCount: 1 }],
        defaultExperts: 5,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        maxSurplusMarketShare: undefined,
      }),
    });
    expect(plan.bases.length).toBe(1);
    const base = plan.bases[0];
    const byOut = (b: typeof base, t: string) =>
      b.production.flatMap(g => g.lines).find(l => l.option.outputTicker === t)!;

    // 自动规划即按整数队列配比算出精确日净产
    const drsGroup = base.production.find(g => g.building.Ticker === 'DRS')!;
    const ecaGroup = base.production.find(g => g.building.Ticker === 'ECA')!;
    const clrGroup = base.production.find(g => g.building.Ticker === 'CLR')!;
    expect(drsGroup.count).toBe(9);
    expect(ecaGroup.count).toBe(2);
    expect(clrGroup.count).toBe(1);
    const ratioMap = (g: typeof drsGroup) => {
      const rs = computeGroupRecipeRatios(g.lines);
      return Object.fromEntries(g.lines.map((l, i) => [l.option.outputTicker, rs[i]]));
    };
    expect(ratioMap(drsGroup)).toEqual({ CCD: 1, DCH: 1, DRF: 1 });
    expect(ratioMap(ecaGroup)).toEqual({ SOL: 1, POW: 12 });
    expect(ratioMap(clrGroup)).toEqual({ NFI: 1, NCS: 3 });

    expect(byOut(base, 'CCD').dailyNetOutput).toBeCloseTo(14.74, 2);
    expect(byOut(base, 'DCH').dailyNetOutput).toBeCloseTo(14.74, 2);
    expect(byOut(base, 'DRF').dailyNetOutput).toBeCloseTo(14.74, 2);
    expect(byOut(base, 'SOL').dailyNetOutput).toBeCloseTo(14.82, 2);
    expect(byOut(base, 'POW').dailyNetOutput).toBeCloseTo(14.82, 2);
    expect(byOut(base, 'NFI').dailyNetOutput).toBeCloseTo(740.77, 2);
    expect(byOut(base, 'NCS').dailyNetOutput).toBeCloseTo(185.19, 2);

    // 仅编辑 STO（未改动配方比例）后，applyManualBaseEdit 也严格保持整数队列产量，不退化为浮点配比
    const ctx = createPackerContext(
      ccdCatalog,
      ccdWf,
      econ,
      makeConfig({
        targetTicker: 'CCD',
        targets: [{ ticker: 'CCD', baseCount: 1 }],
        defaultExperts: 5,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    );
    const edited = applyManualBaseEdit(ctx, base, { stoCount: 0 });
    expect(byOut(edited, 'SOL').dailyNetOutput).toBeCloseTo(14.82, 2);
    expect(byOut(edited, 'POW').dailyNetOutput).toBeCloseTo(14.82, 2);
    expect(byOut(edited, 'NFI').dailyNetOutput).toBeCloseTo(740.77, 2);
    expect(byOut(edited, 'NCS').dailyNetOutput).toBeCloseTo(185.19, 2);
  });

  it('separates global companyHq from single-planet corporateHqPlanetId across planning, landing, pills, and BPLAN export', () => {
    const econ = makeEconomics({
      BSE: 500,
      RAT: 80,
      FEO: 200,
      FE: 1000,
      STL: 2200,
      GAD: 6500,
    });
    const planets: SearchPlanet[] = [
      {
        id: 'AA-001a',
        name: 'Corp HQ World',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_ELECTRONICS'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: true,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 100,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [],
      },
      {
        id: 'BB-002a',
        name: 'Other Electronics World',
        surface: true,
        gravity: 'NORMAL',
        pressure: 'NORMAL',
        temperature: 'NORMAL',
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_ELECTRONICS'],
        hasLocalMarket: true,
        hasCogc: true,
        hasWarehouse: true,
        hasAdm: false,
        hasShipyard: false,
        plotsTotal: 100,
        plotsUsed: 5,
        ghostSites: 0,
        resources: [],
      },
    ];
    const companyHq = { faction: 'AI', usedPermits: 9, totalPermits: 10 };
    const config = makeConfig({
      targetTicker: 'GAD',
      targets: [{ ticker: 'GAD', baseCount: 2 }],
      defaultExperts: 5,
      companyHq,
      corporateHqPlanetId: 'AA-001a',
      overrides: { STL: { mode: 'buy' }, FE: { mode: 'buy' } },
      minAvgBaseProfit: 0,
      minSingleBaseProfit: 0,
    });
    const { plan, recommendation } = planChainWithPlanets({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config,
      planets,
      planetOptions: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: true,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
      },
      manualSelections: {
        'ind:ELECTRONICS#1': 'AA-001a',
        'ind:ELECTRONICS#2': 'BB-002a',
      },
    });

    expect(plan.bases.length).toBe(2);
    const corpBase = plan.bases.find(
      b => recommendation.selectedByBase.get(b.key)?.planet.id === 'AA-001a',
    )!;
    const otherBase = plan.bases.find(
      b => recommendation.selectedByBase.get(b.key)?.planet.id === 'BB-002a',
    )!;
    expect(corpBase).toBeDefined();
    expect(otherBase).toBeDefined();

    // 1. 仅落在集团总部星球 AA-001a 的基地获得 +10% 集团总部效率，BB-002a 基地不得获得；
    //    两座基地均获得公司总部（AI 电子）全局加成，因此 corpBase 效率严格为 otherBase 的 1.1 倍！
    expect(corpBase.hasCorporateHq).toBe(true);
    expect(otherBase.hasCorporateHq).toBe(false);
    expect(corpBase.production[0].efficiency / otherBase.production[0].efficiency).toBeCloseTo(
      1.1,
      6,
    );

    // 2. 落地评估、加成标签与 BPLAN 导出严格区分单星集团总部 vs 全局公司总部
    const buildingMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const evCorp = evaluateBaseOnPlanet({
      base: corpBase,
      planet: planets[0],
      buildingByTicker: buildingMap,
      economics: econ,
      config,
      includeRealFertility: true,
    });
    const evOther = evaluateBaseOnPlanet({
      base: otherBase,
      planet: planets[1],
      buildingByTicker: buildingMap,
      economics: econ,
      config,
      includeRealFertility: true,
    });
    expect(evCorp.corporateHqActive).toBe(true);
    expect(evOther.corporateHqActive).toBe(false);
    expect(evCorp.revenue / evOther.revenue).toBeCloseTo(1.1, 4);

    const corpBd = calcChainEfficiencyBreakdown(
      'ELECTRONICS',
      corpBase.cogcIndustry,
      corpBase.experts,
      corpBase.production[0].building,
      undefined,
      companyHq,
      evCorp.corporateHqActive,
    );
    const otherBd = calcChainEfficiencyBreakdown(
      'ELECTRONICS',
      otherBase.cogcIndustry,
      otherBase.experts,
      otherBase.production[0].building,
      undefined,
      companyHq,
      evOther.corporateHqActive,
    );
    expect(corpBd.companyHq).toBeGreaterThan(1);
    expect(corpBd.corporateHq).toBeCloseTo(1.1, 6);
    expect(otherBd.companyHq).toBeCloseTo(corpBd.companyHq, 6);
    expect(otherBd.corporateHq).toBe(1);

    const exportedCorp = buildBasePlanForExport({
      base: corpBase,
      planName: 'corp',
      exchange: 'IC1',
      planetId: 'AA-001a',
      corporateHq: isCorporateHqPlanet('AA-001a', config.corporateHqPlanetId),
    });
    const exportedOther = buildBasePlanForExport({
      base: otherBase,
      planName: 'other',
      exchange: 'IC1',
      planetId: 'BB-002a',
      corporateHq: isCorporateHqPlanet('BB-002a', config.corporateHqPlanetId),
    });
    expect(exportedCorp.corporateHq).toBe(true);
    expect(exportedOther.corporateHq).toBe(false);
  });

  it('prunes every low-profit upstream in long single-target chains despite large-graph route budget', () => {
    const prices: Record<string, number> = { BSE: 500, RAT: 80 };
    prices.RAW = 100;
    const buildings: FioBuilding[] = [
      ...TEST_CATALOG.filter(b => ['CM', 'HB1', 'HB2', 'STO'].includes(b.Ticker)),
    ];
    const N = 13;
    for (let i = 0; i < N; i++) {
      const inTicker = i === 0 ? 'RAW' : `CH_${i - 1}`;
      const outTicker = `CH_${i}`;
      const margin = i === N - 1 ? 50_000 : 50;
      prices[outTicker] = prices[inTicker] + margin;
      buildings.push(
        makeBuilding({
          Ticker: `BLD_${i}`,
          AreaCost: 25,
          Expertise: `IND_${i}`,
          Pioneers: 10,
          BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 1 }],
          Recipes: [
            {
              RecipeName: `1x${inTicker}=>1x${outTicker}`,
              DurationMs: 6 * HOUR_MS,
              Inputs: [{ CommodityTicker: inTicker, Amount: 1 }],
              Outputs: [{ CommodityTicker: outTicker, Amount: 1 }],
            },
          ],
        }),
      );
    }
    const plan = planIndustrialChain({
      catalog: buildings,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: new Map(),
      economics: makeEconomics(prices),
      config: makeConfig({
        targetTicker: `CH_${N - 1}`,
        targets: [{ ticker: `CH_${N - 1}`, baseCount: 1 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 60_000,
      }),
    });
    expect(plan.bases.length).toBeGreaterThan(0);
    expect(plan.bases.every(b => b.isTerminal || b.dailyProfit >= 60_000 - 1e-2)).toBe(true);
    expect(plan.bases.filter(b => !b.isTerminal)).toEqual([]);
    expect(plan.bases.some(b => b.isTerminal)).toBe(true);
  });

  it('prefers planets close to the terminal base and CX for upstream bases', () => {
    const planet = (id: string): SearchPlanet => ({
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
      plotsTotal: 500,
      plotsUsed: 10,
      ghostSites: 0,
      resources: [],
    });
    const zeroWf = { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 };
    const optionWithInput = (ticker: string) => ({
      recipe: { Inputs: [{ CommodityTicker: ticker, Amount: 1 }], Outputs: [] },
    });
    const terminal = {
      key: 'terminal',
      isTerminal: true,
      producedTickers: ['OUT'],
      production: [{ building: { Ticker: 'X' }, lines: [{ option: optionWithInput('UP') }] }],
      extractsResources: [],
      hasFarming: false,
      cogcIndustry: '',
      requiredWorkforce: zeroWf,
    } as unknown as ChainPlannedBase;
    const upstream = {
      key: 'upstream',
      isTerminal: false,
      producedTickers: ['UP'],
      production: [
        { building: { Ticker: 'Y' }, lines: [{ option: { recipe: { Inputs: [], Outputs: [] } } }] },
      ],
      extractsResources: [],
      hasFarming: false,
      cogcIndustry: '',
      requiredWorkforce: zeroWf,
    } as unknown as ChainPlannedBase;
    const rec = recommendChainPlanets({
      bases: [upstream, terminal],
      planets: [planet('VH-331a'), planet('VH-331b'), planet('AA-001a'), planet('BB-002a')],
      details: {},
      popr: {},
      options: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
      },
    });
    expect(rec.selectedByBase.get('terminal')?.planet.id).toBe('VH-331a');
    expect(rec.selectedByBase.get('upstream')?.planet.id).toBe('VH-331b');
  });

  it('keeps owned planets without free plots in recommendation candidates', () => {
    const planet = (id: string, plotsUsed: number, cogcPrograms: string[] = []): SearchPlanet => ({
      id,
      name: id,
      surface: true,
      gravity: 'NORMAL',
      pressure: 'NORMAL',
      temperature: 'NORMAL',
      fertility: -1,
      cogcStatus: cogcPrograms.length > 0 ? 'ACTIVE' : null,
      cogcPrograms,
      hasLocalMarket: false,
      hasCogc: false,
      hasWarehouse: false,
      hasAdm: false,
      hasShipyard: false,
      plotsTotal: 10,
      plotsUsed,
      ghostSites: 0,
      resources: [],
    });
    const base = {
      key: 'k',
      isTerminal: true,
      producedTickers: ['OUT'],
      production: [],
      extractsResources: [],
      hasFarming: false,
      cogcIndustry: 'MANUFACTURING',
      requiredWorkforce: { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
    } as unknown as ChainPlannedBase;
    const rec = recommendChainPlanets({
      bases: [base],
      planets: [
        planet('VH-331a', 10, ['ADVERTISING_MANUFACTURING']),
        planet('AA-001a', 0, ['ADVERTISING_MANUFACTURING']),
      ],
      details: {},
      popr: {},
      options: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
        ownedPlanetIds: ['VH-331a'],
      },
    });
    const cands = rec.candidatesByBase.get('k') ?? [];
    expect(cands.map(c => c.planet.id)).toContain('VH-331a');
    const owned = cands.find(c => c.planet.id === 'VH-331a')!;
    expect(owned.freePlots).toBe(0);
    expect(owned.warnings).toContain('无空位（已有基地）');
    expect(rec.selectedByBase.get('k')?.planet.id).toBe('AA-001a');
  });

  it('buys small-demand extraction material from CX instead of building a partial mine base', () => {
    const catalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'LAB',
        AreaCost: 25,
        Expertise: 'MANUFACTURING',
        Recipes: [
          {
            RecipeName: '1xFEO=>1xTEST_OUT',
            DurationMs: 24 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'FEO', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'TEST_OUT', Amount: 1 }],
          },
        ],
      }),
    ];
    const plan = planIndustrialChain({
      catalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeEconomics({ BSE: 500, RAT: 80, FEO: 200, TEST_OUT: 1500 }),
      config: makeConfig({
        targetTicker: 'TEST_OUT',
        targets: [{ ticker: 'TEST_OUT', baseCount: 1 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        allowMiningMerge: false,
      }),
    });
    // 需求远小于满编开采基地产量，直接按 CX 采购剪枝。
    expect(plan.bases.some(b => b.extractsResources.includes('FEO'))).toBe(false);
    expect(plan.nodes.find(n => n.ticker === 'FEO')?.status).toBe('bought_small_demand');
    const planSelf = planIndustrialChain({
      catalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeEconomics({ BSE: 500, RAT: 80, FEO: 200, TEST_OUT: 1500 }),
      config: makeConfig({
        targetTicker: 'TEST_OUT',
        targets: [{ ticker: 'TEST_OUT', baseCount: 1 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        allowMiningMerge: false,
        minSelfProduceFullBaseShare: 0,
      }),
    });
    const extBase = planSelf.bases.find(b => b.extractsResources.includes('FEO'));
    expect(extBase).toBeDefined();
    // 关闭小需求外购后，按需求配置少量开采建筑，不铺满整个 500 面积。
    expect(extBase!.area).toBeLessThan(MAX_BASE_AREA);
    expect(extBase!.production.every(g => g.count <= 3)).toBe(true);
  });

  it('does not add extra terminal bases when a manually edited terminal base covers the target output', () => {
    const catalog: FioBuilding[] = [
      ...TEST_CATALOG.filter(b => ['CM', 'HB1', 'HB2', 'STO'].includes(b.Ticker)),
      makeBuilding({
        Ticker: 'UP_MAT',
        AreaCost: 20,
        Expertise: 'MANUFACTURING',
        Recipes: [
          {
            RecipeName: '=>1xMAT_T',
            DurationMs: 24 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'MAT_T', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'TERM_AIR',
        AreaCost: 20,
        Expertise: 'MANUFACTURING',
        Recipes: [
          {
            RecipeName: '1xMAT_T=>2xAIR_T',
            DurationMs: 12 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'MAT_T', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'AIR_T', Amount: 2 }],
          },
        ],
      }),
    ];
    const econ = makeEconomics({ BSE: 500, MAT_T: 100, AIR_T: 1000 });
    const baseConfig = makeConfig({
      targetTicker: 'AIR_T',
      targets: [{ ticker: 'AIR_T', dailyOutput: 50 }],
      defaultExperts: 0,
      minAvgBaseProfit: 0,
      minSingleBaseProfit: 0,
    });
    const auto = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics: econ,
      config: baseConfig,
    });
    expect(auto.bases.some(b => b.isTerminal)).toBe(true);
    const edited = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics: econ,
      config: {
        ...baseConfig,
        baseEdits: {
          'ind:MANUFACTURING#1': {
            productionGroups: [
              {
                buildingTicker: 'TERM_AIR',
                count: 20,
                lines: [{ optionId: 'TERM_AIR#0:AIR_T', ratio: 1 }],
              },
            ],
          },
        },
      },
      selectedRouteId: auto.selectedRouteId,
      onlyRouteId: auto.selectedRouteId,
    });
    const terminals = edited.bases.filter(b => b.isTerminal);
    expect(terminals).toHaveLength(1);
    expect(terminals[0].isManuallyEdited).toBe(true);
  });

  it('applies building condition factor to chain efficiency breakdown', () => {
    const building = TEST_CATALOG.find(b => b.Ticker === 'SME');
    expect(building).toBeDefined();
    const fresh = calcChainEfficiencyBreakdown(
      'METALLURGY',
      'METALLURGY',
      { METALLURGY: 5 },
      building,
      undefined,
      undefined,
      false,
      1,
    );
    const worn = calcChainEfficiencyBreakdown(
      'METALLURGY',
      'METALLURGY',
      { METALLURGY: 5 },
      building,
      undefined,
      undefined,
      false,
      0.93,
    );
    expect(worn.total).toBeCloseTo(fresh.total * 0.93, 6);
    expect(worn.cogc).toBe(fresh.cogc);
  });

  it('deducts workforce consumption from landed unabsorbable surplus value', () => {
    const prices: Record<string, number> = {
      BSE: 500,
      RAT: 100,
      H2O: 50,
      GRN: 400,
    };
    const econ = makeEconomics(prices);
    const plan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: econ,
      config: makeConfig({
        targetTicker: 'GRN',
        targets: [{ ticker: 'GRN', baseCount: 1 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        maxSurplusMarketShare: undefined,
      }),
    });
    const base = plan.bases.find(b => b.producedTickers.includes('GRN'));
    expect(base).toBeDefined();
    const planet: SearchPlanet = {
      id: 'AA-001a',
      name: 'Farm World',
      surface: true,
      gravity: 'NORMAL',
      pressure: 'NORMAL',
      temperature: 'NORMAL',
      fertility: 0.6,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_AGRICULTURE'],
      hasLocalMarket: false,
      hasCogc: true,
      hasWarehouse: false,
      hasAdm: false,
      hasShipyard: false,
      plotsTotal: 100,
      plotsUsed: 10,
      ghostSites: 0,
      resources: [],
    };
    const buildingMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const marketEcon: ChainEconomics = {
      ...econ,
      getMarketLiquidity: ticker =>
        ticker === 'GRN'
          ? { dailyMarketVolume: 20, orderBookDemand: 10, orderBookSupply: 10, hasMmBuy: false }
          : undefined,
    };
    const config = makeConfig({
      targetTicker: 'FIN',
      targets: [{ ticker: 'FIN', baseCount: 1 }],
      minAvgBaseProfit: 0,
      minSingleBaseProfit: 0,
      maxSurplusMarketShare: 0.5,
    });
    const noWf = evaluateBaseOnPlanet({
      base: base!,
      planet,
      buildingByTicker: buildingMap,
      economics: marketEcon,
      config,
      includeRealFertility: true,
    });
    const withWf = evaluateBaseOnPlanet({
      base: { ...base!, workforceConsumption: { ...base!.workforceConsumption, GRN: 50 } },
      planet,
      buildingByTicker: buildingMap,
      economics: marketEcon,
      config,
      includeRealFertility: true,
    });
    expect(noWf.unabsorbableSurplusValue ?? 0).toBeGreaterThan(0);
    expect(
      (noWf.unabsorbableSurplusValue ?? 0) - (withWf.unabsorbableSurplusValue ?? 0),
    ).toBeCloseTo(50 * prices.GRN, 2);
  });

  it('bundle-verticalizes connected recipes across multiple bases to reduce inter-base transfers', () => {
    const catalog: FioBuilding[] = [
      ...TEST_CATALOG.filter(b => ['CM', 'HB1', 'HB2', 'STO'].includes(b.Ticker)),
      makeBuilding({
        Ticker: 'SW_DEV',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Recipes: [
          {
            RecipeName: '=>1xBAI',
            DurationMs: 50 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'BAI', Amount: 1 }],
          },
          {
            RecipeName: '=>1xMLI',
            DurationMs: 50 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'MLI', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SW_ENG',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Recipes: [
          {
            RecipeName: '1xBAI 1xMLI=>1xNN',
            DurationMs: 25 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'BAI', Amount: 1 },
              { CommodityTicker: 'MLI', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'NN', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SW_LAB',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Recipes: [
          {
            RecipeName: '1xNN=>1xWAI',
            DurationMs: 25 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'NN', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'WAI', Amount: 1 }],
          },
        ],
      }),
    ];
    const prices: Record<string, number> = {
      BSE: 500,
      BAI: 10_000,
      MLI: 10_000,
      NN: 30_000,
      WAI: 60_000,
    };
    const plan = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics: makeEconomics(prices),
      config: makeConfig({
        targetTicker: 'WAI',
        targets: [
          { ticker: 'NN', baseCount: 2 },
          { ticker: 'WAI', baseCount: 2 },
        ],
        defaultExperts: 5,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    expect(plan.bases.length).toBeGreaterThan(1);
    for (const b of plan.bases) {
      expect(b.isVerticalLine).toBe(true);
      for (const g of b.production) {
        for (const l of g.lines) {
          if (l.requiredDailyOutput > 1e-3) {
            expect(l.dailyNetOutput).toBeGreaterThanOrEqual(l.requiredDailyOutput - 1e-2);
          }
        }
      }
    }
  });

  it('keeps recommendation candidates strictly matched to active CoGC and respects planet env overrides', () => {
    const options = {
      anchorExchange: 'IC1' as const,
      normalEnvOnly: false,
      allowGasPlanets: false,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    };
    const planet = (id: string, cogcPrograms: string[] = []): SearchPlanet => ({
      id,
      name: id,
      surface: true,
      gravity: 'NORMAL',
      pressure: 'NORMAL',
      temperature: 'NORMAL',
      fertility: -1,
      cogcStatus: cogcPrograms.length > 0 ? 'ACTIVE' : null,
      cogcPrograms,
      hasLocalMarket: false,
      hasCogc: cogcPrograms.length > 0,
      hasWarehouse: false,
      hasAdm: false,
      hasShipyard: false,
      plotsTotal: 50,
      plotsUsed: 5,
      ghostSites: 0,
      resources: [],
    });
    const base = {
      key: 'k',
      isTerminal: true,
      producedTickers: ['OUT'],
      production: [],
      extractsResources: [],
      hasFarming: false,
      cogcIndustry: 'METALLURGY',
      requiredWorkforce: { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
    } as unknown as ChainPlannedBase;
    const metal = planet('BB-002a', ['ADVERTISING_METALLURGY']);
    const electronics = planet('AA-001a', ['ADVERTISING_ELECTRONICS']);
    const none = planet('CC-003a');

    const rec = recommendChainPlanets({
      bases: [base],
      planets: [metal, electronics, none],
      details: {},
      popr: {},
      options,
    });
    expect(rec.candidatesByBase.get('k')?.map(c => c.planet.id)).toEqual(['BB-002a']);
    expect(rec.selectedByBase.get('k')?.planet.id).toBe('BB-002a');

    const now = Date.now();
    const env = (programType: string) => ({
      surface: true,
      gravity: 1,
      pressure: 1,
      temperature: 20,
      resources: [],
      cogcPrograms: [
        { ProgramType: programType, StartEpochMs: now - 1_000, EndEpochMs: now + 60_000 },
      ],
    });
    const recEnv = recommendChainPlanets({
      bases: [base],
      planets: [metal, electronics, none],
      planetEnvs: {
        'BB-002a': env('ADVERTISING_ELECTRONICS'),
        'CC-003a': env('ADVERTISING_METALLURGY'),
      },
      details: {},
      popr: {},
      options,
    });
    expect(recEnv.candidatesByBase.get('k')?.map(c => c.planet.id)).toEqual(['CC-003a']);
    expect(recEnv.selectedByBase.get('k')?.planet.id).toBe('CC-003a');

    const noMatch = recommendChainPlanets({
      bases: [base],
      planets: [electronics],
      details: {},
      popr: {},
      options,
    });
    expect(noMatch.candidatesByBase.get('k')).toEqual([]);
    expect(noMatch.selectedByBase.get('k')).toBeUndefined();

    const constraints = createPlanetConstraints({
      planets: [electronics],
      planetEnvs: { 'AA-001a': env('WORKFORCE_PIONEERS') },
      options,
    });
    expect(constraints.hasCogcProgram?.('WORKFORCE_PIONEERS')).toBe(true);
    expect(constraints.hasCogcProgram?.('ADVERTISING_ELECTRONICS')).toBe(false);
  });

  it('validates recipes during BPLAN export and skips zero-batch production groups', () => {
    type ExportedBuilding = {
      ticker: string;
      count: number;
      recipes: { recipeIdx: number; count: number }[];
    };
    const ext = TEST_CATALOG.find(b => b.Ticker === 'EXT')!;
    const sme = TEST_CATALOG.find(b => b.Ticker === 'SME')!;
    const elp = TEST_CATALOG.find(b => b.Ticker === 'ELP')!;
    const extractionBase = {
      production: [
        {
          building: ext,
          count: 1,
          lines: [
            {
              option: createExtractionRecipeOption(ext, 'FEO', 'MINERAL', 0.5),
              dailyBatches: 1,
            },
          ],
        },
      ],
      housing: [],
      stoCount: 0,
      area: 50,
      experts: {},
      cogcIndustry: 'RESOURCE_EXTRACTION',
    } as unknown as ChainPlannedBase;
    expect(() =>
      buildBasePlanForExport({
        base: extractionBase,
        planName: 'mine',
        exchange: 'IC1',
        planetId: '',
      }),
    ).toThrow(/FEO.*未选择/);
    expect(() =>
      buildBasePlanForExport({
        base: extractionBase,
        planName: 'mine',
        exchange: 'IC1',
        planetId: 'AA-001a',
        planetEnv: {
          surface: true,
          gravity: 1,
          pressure: 1,
          temperature: 20,
          resources: [{ ticker: 'H2O', type: 'LIQUID', factor: 0.5 }],
        },
      }),
    ).toThrow(/FEO.*AA-001a/);
    const mine = buildBasePlanForExport({
      base: extractionBase,
      planName: 'mine',
      exchange: 'IC1',
      planetId: 'AA-001a',
      planetEnv: {
        surface: true,
        gravity: 1,
        pressure: 1,
        temperature: 20,
        resources: [{ ticker: 'FEO', type: 'MINERAL', factor: 0.5 }],
      },
    });
    const mineBuildings = mine.buildings as ExportedBuilding[];
    expect(mineBuildings.find(b => b.ticker === 'EXT')?.recipes).toEqual([
      { recipeIdx: 0, count: 1 },
    ]);

    const productionBase = {
      production: [
        {
          building: sme,
          count: 3,
          lines: [
            {
              option: { isExtraction: false, recipeIdx: 0, outputTicker: 'FE' },
              dailyBatches: 1,
            },
          ],
        },
        {
          building: elp,
          count: 2,
          lines: [
            {
              option: { isExtraction: false, recipeIdx: 1, outputTicker: 'GAD' },
              dailyBatches: 0,
            },
          ],
        },
      ],
      housing: [],
      stoCount: 0,
      area: 100,
      experts: {},
      cogcIndustry: '',
    } as unknown as ChainPlannedBase;
    const exported = buildBasePlanForExport({
      base: productionBase,
      planName: 'factory',
      exchange: 'IC1',
    });
    const exportedBuildings = exported.buildings as ExportedBuilding[];
    expect(exportedBuildings.map(b => b.ticker)).toEqual(['CM', 'SME']);
    expect(exportedBuildings[1].recipes).toEqual([{ recipeIdx: 0, count: 1 }]);

    const invalidRecipeBase = {
      ...productionBase,
      production: [
        {
          building: sme,
          count: 1,
          lines: [
            {
              option: { isExtraction: false, recipeIdx: 99, outputTicker: 'FE' },
              dailyBatches: 1,
            },
          ],
        },
      ],
    } as unknown as ChainPlannedBase;
    expect(() =>
      buildBasePlanForExport({
        base: invalidRecipeBase,
        planName: 'broken',
        exchange: 'IC1',
        planetId: 'AA-001a',
      }),
    ).toThrow(/FE.*AA-001a/);
  });

  it('sizes merged extraction bases to demand instead of filling the base area', () => {
    const catalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'RIG',
        AreaCost: 10,
        Expertise: 'RESOURCE_EXTRACTION',
        Pioneers: 30,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 6 }],
      }),
    ];
    const economics = makeEconomics({ BSE: 500, FEO: 200, H2O: 50 });
    const ctx = createPackerContext(
      catalog,
      [],
      economics,
      makeConfig({
        targetTicker: 'FEO',
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
      }),
    );
    const ext = catalog.find(b => b.Ticker === 'EXT')!;
    const rig = catalog.find(b => b.Ticker === 'RIG')!;
    const tasks: PackingTask[] = [
      {
        option: createExtractionRecipeOption(ext, 'FEO', 'MINERAL', 0.5),
        minDailyOutput: 70,
        isTarget: false,
      },
      {
        option: createExtractionRecipeOption(rig, 'H2O', 'LIQUID', 0.5),
        minDailyOutput: 70,
        isTarget: false,
      },
    ];
    const bases = packGroupIntoBases(ctx, tasks, {
      groupKey: 'extract',
      labelPrefix: '开采',
      industry: 'RESOURCE_EXTRACTION',
      isHybridMining: false,
      cogcIndustry: 'RESOURCE_EXTRACTION',
      experts: {},
      expandMode: 'output',
      startIndex: 0,
    });
    expect(bases).toHaveLength(1);
    const counts = new Map(bases[0].production.map(g => [g.building.Ticker, g.count]));
    expect(counts.get('EXT')).toBe(2);
    expect(counts.get('RIG')).toBe(2);
    expect(bases[0].area).toBeLessThan(MAX_BASE_AREA / 2);
  });

  it('normalizes existing sites with CORE->CM, aggregated buildings and planet metadata', () => {
    const site = makeSite({
      planetId: 'AA-001a',
      area: 500,
      investedPermits: 1,
      maximumPermits: 2,
      platforms: [
        makePlatform({ id: 'p-core', type: 'CORE', ticker: 'CM', area: 25, condition: 1 }),
        makePlatform({
          id: 'p-sme-a',
          type: 'PRODUCTION',
          ticker: 'SME',
          area: 30,
          condition: 0.9,
          reclaim: [['BSE', 6]],
        }),
        makePlatform({
          id: 'p-sme-b',
          type: 'PRODUCTION',
          ticker: 'SME',
          area: 30,
          condition: 0.2,
          reclaim: [
            ['BSE', 2],
            ['FE', 1],
          ],
        }),
        makePlatform({
          id: 'p-ext',
          type: 'RESOURCES',
          ticker: 'EXT',
          area: 25,
          condition: 0.7,
          reclaim: [['BSE', 4]],
        }),
        makePlatform({
          id: 'p-hb',
          type: 'HABITATION',
          ticker: 'HB1',
          area: 10,
          condition: 0.5,
          reclaim: [['BSE', 1]],
        }),
        makePlatform({ id: 'p-sto', type: 'STORAGE', ticker: 'STO', area: 25, condition: 1 }),
      ],
    });
    const planet = makeSearchPlanet('AA-001a', {
      fertility: 0.4,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_AGRICULTURE'],
      resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 70, maxDaily: 100 }],
    });
    const env = activeCogcEnv('METALLURGY', {
      fertility: 0.35,
      resources: [
        { ticker: 'H2O', type: 'LIQUID', factor: 0.5 },
        { ticker: 'FEO', type: 'MINERAL', factor: 0.8 },
      ],
    });
    const normalized = normalizeExistingSite(site, planet, env)!;
    expect(normalized.planetId).toBe('AA-001A');
    expect(normalized.planetName).toBe('Alpha');
    expect(normalized.area).toBe(500);
    expect(normalized.usedArea).toBe(145);
    expect(normalized.investedPermits).toBe(1);
    expect(normalized.maximumPermits).toBe(2);
    expect(normalized.fertility).toBeCloseTo(0.35, 5);
    expect(normalized.resources).toEqual(['FEO', 'H2O']);
    expect(normalized.cogcIndustries).toEqual(['METALLURGY']);
    expect(normalized.buildings.map(b => b.ticker)).toEqual(['CM', 'EXT', 'HB1', 'SME', 'STO']);
    const cm = normalized.buildings.find(b => b.ticker === 'CM')!;
    expect(cm.moduleType).toBe('CORE');
    expect(cm.count).toBe(1);
    expect(cm.area).toBe(25);
    const sme = normalized.buildings.find(b => b.ticker === 'SME')!;
    expect(sme.count).toBe(2);
    expect(sme.area).toBe(60);
    expect(sme.avgCondition).toBeCloseTo(0.55, 5);
    expect(sme.platforms.map(p => p.id)).toEqual(['p-sme-a', 'p-sme-b']);
    expect(sme.platforms[0].reclaimableMaterials).toEqual({ BSE: 6 });
    expect(sme.platforms[1].reclaimableMaterials).toEqual({ BSE: 2, FE: 1 });

    const noEnv = normalizeExistingSite(site, planet)!;
    expect(noEnv.fertility).toBeCloseTo(0.4, 5);
    expect(noEnv.resources).toEqual(['FEO']);
    expect(noEnv.cogcIndustries).toEqual(['AGRICULTURE']);
    expect(
      normalizeExistingSite({ ...site, address: { lines: [] } } as unknown as PrunApi.Site),
    ).toBeUndefined();
  });

  it('computes retrofit demolition, replacement materials and site warnings', () => {
    const catalogMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const sme = catalogMap.get('SME')!;
    const env = activeCogcEnv('ELECTRONICS', {
      surface: true,
      gravity: 0.1,
      pressure: 0.2,
      temperature: -30,
      fertility: 0.25,
      resources: [{ ticker: 'H2O', type: 'LIQUID', factor: 0.5 }],
    });
    const existing = normalizeExistingSite(
      makeSite({
        planetId: 'AA-001a',
        area: 500,
        investedPermits: 1,
        maximumPermits: 3,
        platforms: [
          makePlatform({ id: 'p-core', type: 'CORE', ticker: 'CM', area: 25, condition: 1 }),
          makePlatform({
            id: 'p-sme-a',
            type: 'PRODUCTION',
            ticker: 'SME',
            area: 30,
            condition: 0.85,
            reclaim: [['BSE', 6]],
          }),
          makePlatform({
            id: 'p-sme-b',
            type: 'PRODUCTION',
            ticker: 'SME',
            area: 30,
            condition: 0.2,
            reclaim: [
              ['BSE', 2],
              ['FE', 1],
            ],
          }),
          makePlatform({
            id: 'p-ext',
            type: 'RESOURCES',
            ticker: 'EXT',
            area: 25,
            condition: 0.7,
            reclaim: [['BSE', 4]],
          }),
          makePlatform({
            id: 'p-hb',
            type: 'HABITATION',
            ticker: 'HB1',
            area: 10,
            condition: 0.5,
            reclaim: [['BSE', 1]],
          }),
        ],
      }),
      undefined,
      env,
    )!;
    const base = {
      key: 'b1',
      label: '冶炼',
      production: [
        {
          building: sme,
          count: 1,
          lines: [
            {
              dailyBatches: 2,
              option: { isExtraction: false, recipeIdx: 0, outputTicker: 'FE' },
            },
          ],
        },
      ],
      housing: [{ ticker: 'HB1', count: 2, area: 20 }],
      stoCount: 1,
      extractsResources: ['FEO'],
      hasFarming: false,
      area: 100,
    } as unknown as ChainPlannedBase;
    const plan = computeBaseRetrofitPlan({
      base,
      existing,
      planetEnv: env,
      planetId: 'AA-001a',
      buildingByTicker: catalogMap,
    });
    expect(plan.isNewBase).toBe(false);
    expect(plan.planetId).toBe('AA-001A');
    const diff = (ticker: string) => plan.buildings.find(b => b.ticker === ticker)!;
    expect(diff('CM')).toEqual({
      ticker: 'CM',
      existingCount: 1,
      targetCount: 1,
      keepCount: 1,
      demolishCount: 0,
      buildCount: 0,
    });
    expect(diff('EXT')).toEqual({
      ticker: 'EXT',
      existingCount: 1,
      targetCount: 0,
      keepCount: 0,
      demolishCount: 1,
      buildCount: 0,
    });
    expect(diff('HB1')).toEqual({
      ticker: 'HB1',
      existingCount: 1,
      targetCount: 2,
      keepCount: 1,
      demolishCount: 0,
      buildCount: 1,
    });
    expect(diff('SME')).toEqual({
      ticker: 'SME',
      existingCount: 2,
      targetCount: 1,
      keepCount: 1,
      demolishCount: 1,
      buildCount: 0,
    });
    expect(diff('STO')).toEqual({
      ticker: 'STO',
      existingCount: 0,
      targetCount: 1,
      keepCount: 0,
      demolishCount: 0,
      buildCount: 1,
    });
    // 同类型部分拆除优先拆状况最差的平台，CORE 永不拆除。
    expect(plan.demolishedPlatformIds).toEqual(['p-ext', 'p-sme-b']);
    expect(plan.materials.reclaim).toEqual({ BSE: 6, FE: 1 });
    expect(plan.materials.build).toEqual({ BSE: 10, INS: 350, MCG: 140, MGC: 2, SEA: 35 });
    expect(plan.materials.net).toEqual({
      BSE: 4,
      FE: -1,
      INS: 350,
      MCG: 140,
      MGC: 2,
      SEA: 35,
    });
    expect(plan.existingArea).toBe(500);
    expect(plan.existingUsedArea).toBe(120);
    expect(plan.targetArea).toBe(100);
    expect(plan.existingPermits).toBe(1);
    expect(plan.targetPermits).toBe(1);
    expect(plan.addedPermits).toBe(0);
    expect(plan.warnings.some(w => w.includes('缺少矿藏 FEO'))).toBe(true);
    expect(plan.warnings.some(w => w.includes('与目标产线不匹配'))).toBe(true);
    expect(plan.warnings.some(w => w.includes('超过现有基地面积'))).toBe(false);

    const exactSite = normalizeExistingSite(
      makeSite({
        planetId: 'AA-001a',
        area: 25,
        investedPermits: 1,
        maximumPermits: 1,
        platforms: [
          makePlatform({ id: 'p-core', type: 'CORE', ticker: 'CM', area: 25, condition: 1 }),
        ],
      }),
    )!;
    const exactBase = {
      key: 'empty',
      label: '空',
      production: [],
      housing: [],
      stoCount: 0,
      extractsResources: [],
      hasFarming: false,
      area: 25,
    } as unknown as ChainPlannedBase;
    const exact = computeBaseRetrofitPlan({
      base: exactBase,
      existing: exactSite,
      planetId: 'AA-001a',
      planetEnv: activeCogcEnv('METALLURGY'),
      buildingByTicker: catalogMap,
    });
    expect(exact.buildings).toEqual([
      {
        ticker: 'CM',
        existingCount: 1,
        targetCount: 1,
        keepCount: 1,
        demolishCount: 0,
        buildCount: 0,
      },
    ]);
    expect(exact.materials.build).toEqual({});
    expect(exact.materials.reclaim).toEqual({});
    expect(exact.materials.net).toEqual({});
    expect(exact.demolishedPlatformIds).toEqual([]);
    expect(exact.warnings).toEqual([]);

    const crowded = computeBaseRetrofitPlan({
      base: {
        key: 'big',
        label: '大',
        production: [
          {
            building: sme,
            count: 20,
            lines: [
              {
                dailyBatches: 1,
                option: { isExtraction: false, recipeIdx: 0, outputTicker: 'FE' },
              },
            ],
          },
        ],
        housing: [],
        stoCount: 0,
        extractsResources: [],
        hasFarming: false,
        area: 625,
      } as unknown as ChainPlannedBase,
      existing: exactSite,
      planetId: 'AA-001a',
      planetEnv: activeCogcEnv('METALLURGY'),
      buildingByTicker: catalogMap,
    });
    expect(crowded.targetArea).toBe(625);
    expect(crowded.targetPermits).toBe(2);
    expect(crowded.addedPermits).toBe(1);
    expect(crowded.warnings.some(w => w.includes('超过现有基地面积'))).toBe(true);
    expect(crowded.warnings.some(w => w.includes('超过本星上限'))).toBe(true);

    const summed = summarizeRetrofitPlans([
      { materials: { build: { BSE: 10 }, reclaim: { BSE: 3 }, net: { BSE: 7 } } },
      { materials: { build: { BSE: 2, FE: 1 }, reclaim: { FE: 4 }, net: { BSE: 2, FE: -3 } } },
    ]);
    expect(summed.build).toEqual({ BSE: 12, FE: 1 });
    expect(summed.reclaim).toEqual({ BSE: 3, FE: 4 });
    expect(summed.net).toEqual({ BSE: 9, FE: -3 });
  });

  it('retrofit recommendations only list selected existing sites and warn on CoGC mismatch', () => {
    const sme = TEST_CATALOG.find(b => b.Ticker === 'SME')!;
    const makeBase = (key: string, extracts: string[] = []): ChainPlannedBase =>
      ({
        key,
        label: key,
        isTerminal: true,
        producedTickers: ['FE'],
        production: [
          {
            building: sme,
            count: 1,
            lines: [
              {
                dailyBatches: 1,
                option: { isExtraction: false, recipeIdx: 0, outputTicker: 'FE' },
              },
            ],
          },
        ],
        housing: [],
        stoCount: 0,
        extractsResources: extracts,
        hasFarming: false,
        cogcIndustry: 'METALLURGY',
        requiredWorkforce: zeroWorkforce(),
      }) as unknown as ChainPlannedBase;
    const mismatch = makeSearchPlanet('AA-001a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_ELECTRONICS'],
      hasCogc: true,
    });
    const matched = makeSearchPlanet('BB-002a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_METALLURGY'],
      hasCogc: true,
    });
    const unselected = makeSearchPlanet('CC-003a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_METALLURGY'],
      hasCogc: true,
      fertility: 0.8,
    });
    const options = {
      anchorExchange: 'IC1' as const,
      normalEnvOnly: false,
      allowGasPlanets: false,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
      retrofitPlanetIds: ['AA-001a', 'BB-002a'],
    };
    const rec = recommendChainPlanets({
      bases: [makeBase('b1')],
      planets: [mismatch, matched, unselected],
      details: {},
      popr: {},
      options,
    });
    const cands = rec.candidatesByBase.get('b1') ?? [];
    expect(cands.map(c => c.planet.id).sort()).toEqual(['AA-001a', 'BB-002a']);
    expect(cands.every(c => c.isExistingSite)).toBe(true);
    expect(rec.selectedByBase.get('b1')?.planet.id).toBe('BB-002a');
    expect(cands.find(c => c.planet.id === 'AA-001a')?.warnings).toContain('无匹配 CoGC');
    expect(rec.unusedSiteIds).toEqual(['AA-001a']);
    expect(rec.warnings.some(w => w.includes('未匹配目标基地') && w.includes('AA-001a'))).toBe(
      true,
    );

    const noSelection = recommendChainPlanets({
      bases: [makeBase('b1')],
      planets: [mismatch, matched, unselected],
      details: {},
      popr: {},
      options: { ...options, retrofitPlanetIds: [] },
    });
    expect(noSelection.candidatesByBase.get('b1')).toEqual([]);
    expect(noSelection.selectedByBase.get('b1')).toBeUndefined();
    expect(noSelection.warnings[0]).toContain('改造模式需要至少选择 1 座现有基地');
    expect(noSelection.unusedSiteIds).toEqual([]);

    const overflow = recommendChainPlanets({
      bases: [makeBase('b1'), makeBase('b2')],
      planets: [matched, unselected],
      details: {},
      popr: {},
      options: { ...options, retrofitPlanetIds: ['BB-002a'] },
    });
    expect(overflow.selectedByBase.get('b1')?.planet.id).toBe('BB-002a');
    expect(overflow.selectedByBase.get('b2')).toBeUndefined();
    expect(
      overflow.warnings.some(
        w => w.includes('超过所选现有基地数') && w.includes('未自动改用未选星球'),
      ),
    ).toBe(true);

    const missingOre = recommendChainPlanets({
      bases: [makeBase('b1', ['FEO'])],
      planets: [
        makeSearchPlanet('AA-001a', { resources: [] }),
        makeSearchPlanet('BB-002a', {
          resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 70, maxDaily: 100 }],
        }),
      ],
      details: {},
      popr: {},
      options: { ...options, retrofitPlanetIds: ['AA-001a'] },
    });
    expect(missingOre.selectedByBase.get('b1')).toBeUndefined();
    expect(
      missingOre.warnings.some(w => w.includes('缺少矿藏 FEO') && w.includes('未自动改用未选星球')),
    ).toBe(true);

    const many = Array.from({ length: 6 }, (_, i) =>
      makeSearchPlanet(`AA-00${i + 1}a`, {
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_METALLURGY'],
        hasCogc: true,
      }),
    );
    const manyRec = recommendChainPlanets({
      bases: [makeBase('b1')],
      planets: many,
      details: {},
      popr: {},
      options: { ...options, retrofitPlanetIds: many.map(p => p.id) },
    });
    expect(
      manyRec.candidatesByBase
        .get('b1')
        ?.map(c => c.planet.id)
        .sort(),
    ).toEqual(many.map(p => p.id).sort());
  });

  it('prefers the existing site with matching building configuration over a higher-scored mismatched site', () => {
    const apf = makeBuilding({
      Ticker: 'APF',
      AreaCost: 35,
      Expertise: 'MANUFACTURING',
      Pioneers: 30,
      Settlers: 30,
      Technicians: 20,
      Engineers: 10,
    });
    const target = {
      key: 'hybrid:MANUFACTURING#1',
      label: '制造+开采 #1',
      isTerminal: true,
      producedTickers: ['AIR'],
      production: [
        {
          building: apf,
          count: 9,
          lines: [
            {
              dailyBatches: 1,
              option: { isExtraction: false, recipeIdx: 0, outputTicker: 'AIR' },
            },
          ],
        },
      ],
      housing: [
        { ticker: 'HB3', count: 4, area: 56 },
        { ticker: 'HB4', count: 1, area: 16 },
        { ticker: 'HBM', count: 2, area: 32 },
      ],
      stoCount: 0,
      extractsResources: [],
      hasFarming: false,
      cogcIndustry: 'MANUFACTURING',
      requiredWorkforce: zeroWorkforce(),
    } as unknown as ChainPlannedBase;
    const platform = (id: string, type: string, ticker: string, area: number) =>
      makePlatform({ id, type, ticker, area, condition: 0.9 });
    const cm = (prefix: string) => platform(`${prefix}-cm`, 'CORE', 'CM', 25);
    const fkPlanet = makeSearchPlanet('AA-001a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_MANUFACTURING'],
      hasCogc: true,
    });
    const exactPlanet = makeSearchPlanet('BB-002a', {
      gravity: 'LOW',
      pressure: 'LOW',
      temperature: 'LOW',
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_MANUFACTURING'],
      hasCogc: true,
    });
    const fkSite = normalizeExistingSite(
      makeSite({
        planetId: 'AA-001a',
        platforms: [
          cm('aa'),
          ...Array.from({ length: 11 }, (_, i) => platform(`aa-hb1-${i}`, 'HABITATION', 'HB1', 10)),
          ...Array.from({ length: 35 }, (_, i) => platform(`aa-rig-${i}`, 'RESOURCES', 'RIG', 10)),
          platform('aa-sto', 'STORAGE', 'STO', 25),
        ],
      }),
      fkPlanet,
      activeCogcEnv('MANUFACTURING'),
    )!;
    const exactSite = normalizeExistingSite(
      makeSite({
        planetId: 'BB-002a',
        platforms: [
          cm('bb'),
          ...Array.from({ length: 9 }, (_, i) => platform(`bb-apf-${i}`, 'PRODUCTION', 'APF', 35)),
          ...Array.from({ length: 4 }, (_, i) => platform(`bb-hb3-${i}`, 'HABITATION', 'HB3', 14)),
          platform('bb-hb4-0', 'HABITATION', 'HB4', 16),
          ...Array.from({ length: 2 }, (_, i) => platform(`bb-hbm-${i}`, 'HABITATION', 'HBM', 16)),
        ],
      }),
      exactPlanet,
      activeCogcEnv('MANUFACTURING', {
        gravity: 0.1,
        pressure: 0.2,
        temperature: -30,
      }),
    )!;
    // 同 CoGC 日利相近时，既有建筑完全吻合（省建材 CapEx）的 BB-002a 胜过更近的 AA-001a
    const rec = recommendChainPlanets({
      bases: [target],
      planets: [fkPlanet, exactPlanet],
      details: {},
      popr: {},
      retrofitSites: [fkSite, exactSite],
      options: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
        retrofitPlanetIds: ['AA-001a', 'BB-002a'],
      },
    });
    expect(rec.candidatesByBase.get(target.key)?.map(c => c.planet.id)).toEqual([
      'BB-002a',
      'AA-001a',
    ]);
    expect(rec.selectedByBase.get(target.key)?.planet.id).toBe('BB-002a');
    expect(rec.unusedSiteIds).toEqual(['AA-001a']);

    // 当 BB-002a 缺失制造 CoGC（日利显著落后）时，统一利润优先标尺改选具备制造 CoGC 的 AA-001a
    const wrongCogcPlanet = makeSearchPlanet('BB-002a', {
      gravity: 'LOW',
      pressure: 'LOW',
      temperature: 'LOW',
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
      hasCogc: true,
    });
    const wrongCogcRec = recommendChainPlanets({
      bases: [target],
      planets: [fkPlanet, wrongCogcPlanet],
      details: {},
      popr: {},
      retrofitSites: [fkSite, { ...exactSite, cogcIndustries: ['RESOURCE_EXTRACTION'] }],
      options: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
        retrofitPlanetIds: ['AA-001a', 'BB-002a'],
      },
    });
    expect(wrongCogcRec.selectedByBase.get(target.key)?.planet.id).toBe('AA-001a');
  });

  it('plans retrofit chains only on selected existing sites with real site conditions', () => {
    const planetOptions = {
      anchorExchange: 'IC1' as const,
      normalEnvOnly: false,
      allowGasPlanets: false,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    };
    const lowFert = makeSearchPlanet('AA-001a', {
      fertility: 0.2,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_AGRICULTURE'],
      hasCogc: true,
      resources: [{ ticker: 'H2O', type: 'LIQUID', daily: 70, maxDaily: 100 }],
    });
    const highFert = makeSearchPlanet('BB-002a', {
      fertility: 0.9,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_AGRICULTURE'],
      hasCogc: true,
      resources: [{ ticker: 'H2O', type: 'LIQUID', daily: 70, maxDaily: 100 }],
    });
    const farm = planChainWithPlanets({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeEconomics({ BSE: 500, RAT: 100, H2O: 50, GRN: 400 }),
      config: makeConfig({
        targetTicker: 'GRN',
        planMode: 'retrofit',
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
      }),
      planets: [lowFert, highFert],
      details: {},
      planetOptions: { ...planetOptions, retrofitPlanetIds: ['AA-001a'] },
    });
    const farmBase = farm.plan.bases.find(b => b.hasFarming);
    expect(farmBase).toBeDefined();
    expect(farmBase!.plannedFertility).toBeCloseTo(0.2, 5);
    expect(farm.recommendation.selectedByBase.get(farmBase!.key)?.planet.id).toBe('AA-001a');
    expect(
      [...farm.recommendation.selectedByBase.values()].every(
        c => !c || c.planet.id.toUpperCase() === 'AA-001A',
      ),
    ).toBe(true);

    const chemSelected = makeSearchPlanet('AA-001a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_ELECTRONICS'],
      hasCogc: true,
    });
    const chemBetter = makeSearchPlanet('BB-002a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_CHEMISTRY'],
      hasCogc: true,
    });
    const chem = planChainWithPlanets({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: new Map(),
      economics: makeEconomics({ BSE: 500, RAT: 100, BAD: 100, CHM: 60_000 }),
      config: makeConfig({
        targetTicker: 'CHM',
        planMode: 'retrofit',
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
      }),
      planets: [chemSelected, chemBetter],
      details: {},
      planetOptions: { ...planetOptions, retrofitPlanetIds: ['AA-001a'] },
    });
    expect(chem.plan.bases.length).toBe(1);
    const chemBase = chem.plan.bases.find(b => b.producedTickers.includes('CHM'))!;
    expect(chem.recommendation.selectedByBase.get(chemBase.key)?.planet.id).toBe('AA-001a');
    expect(chemBase.cogcIndustry).toBe('ELECTRONICS');
    expect(
      [...chem.recommendation.selectedByBase.values()].some(c => c?.planet.id === 'BB-002a'),
    ).toBe(false);

    const multiA = makeSearchPlanet('AA-001a', {
      fertility: 0.6,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION', 'ADVERTISING_AGRICULTURE'],
      hasCogc: true,
      resources: [
        { ticker: 'FEO', type: 'MINERAL', daily: 70, maxDaily: 100 },
        { ticker: 'H2O', type: 'LIQUID', daily: 70, maxDaily: 100 },
      ],
    });
    const multiB = makeSearchPlanet('BB-002a', {
      fertility: 0.6,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION', 'ADVERTISING_AGRICULTURE'],
      hasCogc: true,
      resources: [{ ticker: 'H2O', type: 'LIQUID', daily: 70, maxDaily: 100 }],
    });
    const multiUnselected = makeSearchPlanet('CC-003a', {
      fertility: 0.95,
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION', 'ADVERTISING_AGRICULTURE'],
      hasCogc: true,
      resources: [
        { ticker: 'FEO', type: 'MINERAL', daily: 70, maxDaily: 100 },
        { ticker: 'H2O', type: 'LIQUID', daily: 70, maxDaily: 100 },
      ],
    });
    const multi = planChainWithPlanets({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeEconomics({ BSE: 500, RAT: 100, H2O: 50, FEO: 400, GRN: 400 }),
      config: makeConfig({
        targetTicker: 'FEO',
        targets: [
          { ticker: 'FEO', baseCount: 1 },
          { ticker: 'GRN', baseCount: 1 },
        ],
        planMode: 'retrofit',
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
      }),
      planets: [multiA, multiB, multiUnselected],
      details: {},
      planetOptions: { ...planetOptions, retrofitPlanetIds: ['AA-001a', 'BB-002a'] },
    });
    expect(multi.plan.bases.length).toBeGreaterThanOrEqual(2);
    const assigned = [...multi.recommendation.selectedByBase.values()]
      .filter((c): c is NonNullable<typeof c> => c !== undefined)
      .map(c => c.planet.id);
    expect(new Set(assigned).size).toBe(assigned.length);
    expect(assigned.every(id => ['AA-001a', 'BB-002a'].includes(id))).toBe(true);
    expect(assigned).toContain('AA-001a');
    expect(assigned).toContain('BB-002a');

    const configOnlyRetrofit = planChainWithPlanets({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: new Map(),
      economics: makeEconomics({ BSE: 500, RAT: 100, BAD: 100, CHM: 60_000 }),
      config: makeConfig({
        targetTicker: 'CHM',
        planMode: 'retrofit',
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
      }),
      planets: [chemBetter],
      details: {},
      planetOptions,
    });
    expect(
      [...configOnlyRetrofit.recommendation.selectedByBase.values()].some(
        c => c?.planet.id === 'BB-002a',
      ),
    ).toBe(false);
    expect(
      configOnlyRetrofit.recommendation.warnings.some(w =>
        w.includes('改造模式需要至少选择 1 座现有基地'),
      ),
    ).toBe(true);
  });

  it('supports manual planet selection outside recommended CoGC/filters while keeping auto recommendations strictly CoGC-matched', () => {
    const sme = TEST_CATALOG.find(b => b.Ticker === 'SME')!;
    const base = {
      key: 'ind:METALLURGY#1',
      label: '冶金 #1',
      isTerminal: true,
      producedTickers: ['FE'],
      production: [
        {
          building: sme,
          count: 2,
          efficiency: 1.25,
          fertilityFactor: 1,
          lines: [
            {
              dailyBatches: 4,
              dailyNetOutput: 40,
              requiredDailyOutput: 40,
              orderShare: 1,
              option: {
                id: 'SME#0:FE',
                outputTicker: 'FE',
                building: sme,
                recipe: sme.Recipes[0],
                recipeIdx: 0,
                isExtraction: false,
                expertise: 'METALLURGY',
                netOutput: 10,
                isMultiOutput: false,
                isByproduct: false,
                primaryOutputTicker: 'FE',
                outputValueShare: 1,
                consumesRawResources: [],
              },
            },
          ],
        },
      ],
      housing: [],
      stoCount: 0,
      extractsResources: [],
      hasFarming: false,
      cogcIndustry: 'METALLURGY',
      requiredWorkforce: zeroWorkforce(),
      workforceConsumption: {},
      buildCost: 1000,
      dailyRepairs: 10,
      dailyProfit: 1000,
      finDailyProfit: 1000,
      area: 100,
      maxArea: 500,
      netFlows: new Map(),
      storage: computeBaseStorage(new Map(), 0, DEFAULT_BASE_STORAGE, () => undefined, 0),
    } as unknown as ChainPlannedBase;

    const matchedLegacyMulti = makeSearchPlanet('AA-001a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_METALLURGY', 'ADVERTISING_ELECTRONICS'],
      hasCogc: true,
    });
    const plannedNotActive = makeSearchPlanet('AA-001b', {
      cogcStatus: 'PLANNED',
      cogcPrograms: ['ADVERTISING_METALLURGY'],
      hasCogc: true,
    });
    const emptyWindows = makeSearchPlanet('AA-001c', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_METALLURGY'],
      cogcProgramWindows: [],
      hasCogc: true,
    });
    const harshFilteredOut = makeSearchPlanet('BB-002a', {
      gravity: 'LOW',
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_ELECTRONICS'],
      hasCogc: true,
    });
    const options = {
      anchorExchange: 'IC1' as const,
      normalEnvOnly: true,
      allowGasPlanets: false,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    };

    // 1) 非 ACTIVE、空时间窗、被过滤掉的星球 env 不得混入推荐星球；推荐星只显示匹配的 CoGC。
    expect(getPlanetActiveCogcProgramTypes(plannedNotActive)).toEqual([]);
    expect(getPlanetActiveCogcProgramTypes(emptyWindows)).toEqual([]);
    const autoRec = recommendChainPlanets({
      bases: [base],
      planets: [matchedLegacyMulti, plannedNotActive, emptyWindows, harshFilteredOut],
      planetEnvs: { 'BB-002a': activeCogcEnv('METALLURGY') },
      details: {},
      popr: {},
      options,
    });
    const autoCands = autoRec.candidatesByBase.get(base.key) ?? [];
    expect(autoCands.map(c => c.planet.id)).toEqual(['AA-001a']);
    expect(autoCands[0].activeCogc).toEqual(['METALLURGY']);
    expect(fmtPlanetOpt(autoCands[0])).toContain('CoGC 冶金');
    expect(fmtPlanetOpt(autoCands[0])).not.toContain('电子');

    // 2) 游戏实时 cogcsStore (liveCogcByPlanet) 覆盖陈旧索引：AA-001a 实时已变为无 CoGC，应从推荐剔除。
    const liveCleared = recommendChainPlanets({
      bases: [base],
      planets: [matchedLegacyMulti],
      liveCogcByPlanet: { 'AA-001A': [] },
      details: {},
      popr: {},
      options,
    });
    expect(liveCleared.candidatesByBase.get(base.key)).toEqual([]);

    // 3) 手动填写被过滤/CoGC不匹配的星球仍可成功落点并给出警告，同时其余自动推荐仍只保留匹配 CoGC。
    const manualRec = recommendChainPlanets({
      bases: [base],
      planets: [matchedLegacyMulti, harshFilteredOut],
      details: {},
      popr: {},
      options,
      manualSelections: { [base.key]: 'BB-002a' },
    });
    expect(manualRec.selectedByBase.get(base.key)?.planet.id).toBe('BB-002a');
    expect(manualRec.selectedByBase.get(base.key)?.isManualSelection).toBe(true);
    expect(manualRec.selectedByBase.get(base.key)?.warnings).toContain('无匹配 CoGC');
    expect(fmtPlanetOpt(manualRec.selectedByBase.get(base.key)!)).toContain('[手动]');
    expect(manualRec.candidatesByBase.get(base.key)?.map(c => c.planet.id)).toEqual([
      'BB-002a',
      'AA-001a',
    ]);

    const manualDirect = buildManualPlanetCandidate({
      base,
      planet: harshFilteredOut,
      anchorExchange: 'IC1',
    });
    expect(manualDirect.planet.id).toBe('BB-002a');
    expect(manualDirect.isManualSelection).toBe(true);
    expect(manualDirect.cogcMatched).toBe(false);

    // 4) evaluateBaseOnPlanet 按落点星球实际 CoGC 计算（例如手动切到实际匹配的 CoGC 星球）。
    const econ = makeEconomics({ FEO: 100, FE: 500, BSE: 200, MCG: 10 });
    const catalogMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const evMismatch = evaluateBaseOnPlanet({
      base,
      planet: harshFilteredOut,
      buildingByTicker: catalogMap,
      economics: econ,
      config: makeConfig({ targetTicker: 'FE' }),
      includeRealFertility: true,
    });
    const evMatchSameBase = evaluateBaseOnPlanet({
      base,
      planet: matchedLegacyMulti,
      liveCogcPrograms: ['ADVERTISING_METALLURGY'],
      buildingByTicker: catalogMap,
      economics: econ,
      config: makeConfig({ targetTicker: 'FE' }),
      includeRealFertility: true,
    });
    const evLiveUpgrade = evaluateBaseOnPlanet({
      base: { ...base, cogcIndustry: 'ELECTRONICS' },
      planet: matchedLegacyMulti,
      liveCogcPrograms: ['ADVERTISING_METALLURGY'],
      buildingByTicker: catalogMap,
      economics: econ,
      config: makeConfig({ targetTicker: 'FE' }),
      includeRealFertility: true,
    });
    expect(evMatchSameBase.activeCogc).toEqual(['METALLURGY']);
    expect(evMatchSameBase.revenue).toBeCloseTo(evMismatch.revenue * 1.25, 4);
    expect(evLiveUpgrade.revenue).toBeCloseTo(evMatchSameBase.revenue * 1.25, 4);
  });

  it('filters unchanged retrofit buildings and prices retrofit mode strictly by net required materials', () => {
    const catalogMap = new Map(TEST_CATALOG.map(b => [b.Ticker, b]));
    const sme = catalogMap.get('SME')!;
    const econ = makeEconomics({ BSE: 1000, FE: 500, MCG: 10, INS: 20, MGC: 100, SEA: 30 });
    const site = makeSite({
      planetId: 'AA-001a',
      area: 500,
      investedPermits: 1,
      maximumPermits: 3,
      platforms: [
        makePlatform({ id: 'p-core', type: 'CORE', ticker: 'CM', area: 25, condition: 1 }),
        makePlatform({
          id: 'p-sme-a',
          type: 'PRODUCTION',
          ticker: 'SME',
          area: 30,
          condition: 0.9,
          reclaim: [['BSE', 6]],
        }),
        makePlatform({
          id: 'p-ext',
          type: 'RESOURCES',
          ticker: 'EXT',
          area: 25,
          condition: 0.5,
          reclaim: [
            ['BSE', 4],
            ['FE', 2],
          ],
        }),
        makePlatform({
          id: 'p-hb1',
          type: 'HABITATION',
          ticker: 'HB1',
          area: 10,
          condition: 0.8,
          reclaim: [['BSE', 1]],
        }),
      ],
    });
    const planet = makeSearchPlanet('AA-001a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_ELECTRONICS'],
      hasCogc: true,
    });
    // 实时 cogcsStore 显示 METALLURGY，优先于索引中的 ELECTRONICS。
    const existing = normalizeExistingSite(site, planet, undefined, ['ADVERTISING_METALLURGY'])!;
    expect(existing.cogcIndustries).toEqual(['METALLURGY']);

    const base = {
      key: 'b1',
      label: '冶金',
      production: [
        {
          building: sme,
          count: 1,
          lines: [
            {
              dailyBatches: 2,
              option: { isExtraction: false, recipeIdx: 0, outputTicker: 'FE' },
            },
          ],
        },
      ],
      housing: [{ ticker: 'HB1', count: 1, area: 10 }],
      stoCount: 1,
      extractsResources: [],
      hasFarming: false,
      area: 90,
      buildCost: 999_999,
      dailyRepairs: 100,
      dailyProfit: 20_000,
      finDailyProfit: 20_000,
      revenue: 30_000,
      materialCost: 8_000,
      workforceCost: 1_900,
      netFlows: new Map([['FE', 40]]),
      storage: computeBaseStorage(new Map(), 1, DEFAULT_BASE_STORAGE, () => undefined, 0),
    } as unknown as ChainPlannedBase;

    const retrofit = computeBaseRetrofitPlan({
      base,
      existing,
      planet,
      liveCogcPrograms: ['ADVERTISING_METALLURGY'],
      buildingByTicker: catalogMap,
    });
    // CM、SME、HB1 无改动，仅保留需要拆/补的 EXT 与 STO；实时 CoGC 匹配不报无 CoGC 警告。
    expect(retrofit.warnings).toEqual([]);
    expect(getChangedRetrofitBuildings(retrofit).map(b => b.ticker)).toEqual(['EXT', 'STO']);

    // TEST_CATALOG 中 STO 需 BSE×6 + MCG×100，拆除 EXT 回收 BSE×4 + FE×2 -> 净需求 BSE×2、MCG×100（FE×-2 为回收有余，不计负成本）。
    expect(retrofit.materials.net).toEqual({ BSE: 2, FE: -2, MCG: 100 });
    const netCost = calcRetrofitNetMaterialCost(retrofit.materials.net, econ);
    expect(netCost).toBe(2 * 1000 + 100 * 10);

    const pv = buildProfitView(base, undefined, netCost);
    expect(pv.buildCost).toBe(netCost);
    expect(pv.paybackDays).toBeCloseTo(netCost / 20_000, 6);

    // 净需求为 0 时回本天数应为 0（而非 undefined / ∞）。
    const pvZero = buildProfitView(base, undefined, 0);
    expect(pvZero.buildCost).toBe(0);
    expect(pvZero.paybackDays).toBe(0);

    const mockPlan = {
      targetTicker: 'FE',
      targetTickers: ['FE'],
      targetDailyOutputs: { FE: 40 },
      targetDailyOutput: 40,
      bases: [base],
      totalDailyProfit: 20_000,
      avgBaseProfit: 20_000,
      minBaseProfit: 20_000,
      totalBuildCost: 999_999,
      paybackDays: 50,
      minStorageCycleDays: 10,
    } as unknown as ReturnType<typeof planIndustrialChain>;
    const mockEval = {
      planetId: 'AA-001a',
      dailyProfit: 20_000,
      effectiveDailyProfit: 20_000,
      dailyRepairs: 100,
      buildCost: 999_999,
      netFlows: new Map([['FE', 40]]),
      storage: base.storage,
      productionFees: [],
    } as unknown as ReturnType<typeof evaluateBaseOnPlanet>;
    const retrofitCfg = makeConfig({ targetTicker: 'FE', planMode: 'retrofit' });
    const landed = computeLandedTotals(
      mockPlan,
      new Map([[base.key, mockEval]]),
      econ,
      retrofitCfg,
      new Map([[base.key, netCost]]),
    )!;
    expect(landed.buildCost).toBe(netCost);
    expect(landed.paybackDays).toBeCloseTo(netCost / landed.dailyProfit, 6);
    const kpis = buildKpiCards(mockPlan, landed, [], retrofitCfg, true, undefined, false, '', '');
    const costKpi = kpis.find(k => k.title.includes('改造投入'));
    expect(costKpi).toBeDefined();
    expect(costKpi!.sub).toContain('仅计净需求建材');
  });

  it('uses +250m² per extra permit, supports null-expertise workforce CoGC, and solves retrofit bipartite matching', () => {
    // 1) 许可证面积公式：首张 500㎡，第 2/3 张各 +250㎡
    expect(calcPermitsArea(1)).toBe(500);
    expect(calcPermitsArea(2)).toBe(750);
    expect(calcPermitsArea(3)).toBe(1000);
    expect(calcRequiredPermits(500)).toBe(1);
    expect(calcRequiredPermits(501)).toBe(2);
    expect(calcRequiredPermits(750)).toBe(2);
    expect(calcRequiredPermits(751)).toBe(3);
    expect(calcRequiredPermits(1000)).toBe(3);

    const exported3Permit = buildBasePlanForExport({
      base: {
        key: 'b-wide',
        index: 0,
        label: '宽基地',
        industry: 'CHEMISTRY',
        industries: ['CHEMISTRY'],
        isHybridMining: false,
        cogcIndustry: 'CHEMISTRY',
        experts: {},
        production: [],
        housing: [],
        stoCount: 0,
        stoArea: 0,
        area: 760,
        maxArea: 500,
        requiredWorkforce: zeroWorkforce(),
        providedWorkforce: zeroWorkforce(),
        billedWorkforce: zeroWorkforce(),
        workforceConsumption: {},
        revenue: 0,
        materialCost: 0,
        workforceCost: 0,
        dailyRepairs: 0,
        dailyProfit: 0,
        buildCost: 0,
        paybackDays: undefined,
        netFlows: new Map(),
        storage: computeBaseStorage(
          new Map(),
          0,
          DEFAULT_BASE_STORAGE,
          () => ({
            weight: 1,
            volume: 1,
          }),
          DEFAULT_MIN_STORAGE_DAYS,
        ),
        extractsResources: [],
        hasFarming: false,
        plannedResourceFactors: {},
        producedTickers: [],
      },
      planName: 'wide',
      exchange: 'IC1',
    });
    expect(exported3Permit.permits).toBe(3);

    // 2) 无行业专业（expertise === null）建筑仍应正确享受 WORKFORCE_* 教育 CoGC (+10%)
    const generalBld = makeBuilding({
      Ticker: 'GEN',
      AreaCost: 15,
      Expertise: null,
      Pioneers: 20,
    });
    const wfBd = planEfficiencyBreakdown(null, {}, 'WORKFORCE_PIONEERS', {
      building: generalBld,
    });
    expect(wfBd.cogc).toBeCloseTo(1.1, 6);
    expect(wfBd.total).toBeCloseTo(1.1, 6);

    // 3) 改造模式二分图匹配：终端加工基地不能先手抢占唯一的含矿现有基地导致上游开采无法落位
    const chmBld = TEST_CATALOG.find(b => b.Ticker === 'CHP')!;
    const extBld = TEST_CATALOG.find(b => b.Ticker === 'EXT')!;
    const termBase = {
      key: 'ind:CHEMISTRY#1',
      label: '化学 #1',
      isTerminal: true,
      producedTickers: ['CHM'],
      production: [
        {
          building: chmBld,
          count: 1,
          lines: [
            { dailyBatches: 1, option: { isExtraction: false, recipeIdx: 0, outputTicker: 'CHM' } },
          ],
        },
      ],
      housing: [],
      stoCount: 0,
      extractsResources: [],
      hasFarming: false,
      cogcIndustry: 'CHEMISTRY',
      requiredWorkforce: zeroWorkforce(),
    } as unknown as ChainPlannedBase;
    const mineBase = {
      key: 'ext:FEO#1',
      label: '开采 · FEO',
      isTerminal: false,
      producedTickers: ['FEO'],
      production: [
        {
          building: extBld,
          count: 1,
          lines: [
            { dailyBatches: 1, option: { isExtraction: true, recipeIdx: 0, outputTicker: 'FEO' } },
          ],
        },
      ],
      housing: [],
      stoCount: 0,
      extractsResources: ['FEO'],
      hasFarming: false,
      cogcIndustry: 'RESOURCE_EXTRACTION',
      requiredWorkforce: zeroWorkforce(),
    } as unknown as ChainPlannedBase;
    // AA-001a 有 FEO 且带 CHEMISTRY CoGC（对终端 CHM 评分更高）；BB-002a 无矿无 CoGC
    const siteWithOre = makeSearchPlanet('AA-001a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_CHEMISTRY'],
      hasCogc: true,
      resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 70, maxDaily: 100 }],
    });
    const siteNoOre = makeSearchPlanet('BB-002a', {
      cogcStatus: null,
      cogcPrograms: [],
      resources: [],
    });
    const rec = recommendChainPlanets({
      bases: [termBase, mineBase],
      planets: [siteWithOre, siteNoOre],
      details: {},
      popr: {},
      options: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
        retrofitPlanetIds: ['AA-001a', 'BB-002a'],
      },
    });
    expect(rec.unmatchedBaseKeys).toEqual([]);
    expect(rec.unusedSiteIds).toEqual([]);
    expect(rec.selectedByBase.get(mineBase.key)?.planet.id).toBe('AA-001a');
    expect(rec.selectedByBase.get(termBase.key)?.planet.id).toBe('BB-002a');
  });

  it('preserves explicit empty CoGC/housing overrides, handles cross-industry vertical extra demand, and guards pricing/UI helpers', () => {
    // 1) 跨行业额外需求共享垂直产线中间品：不得污染原垂直产线束，且总产出满足两处需求
    const sharedCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'EL1',
        AreaCost: 15,
        Expertise: 'ELECTRONICS',
        Pioneers: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
        Recipes: [
          {
            RecipeName: '=>2xMID_A',
            DurationMs: 12 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'MID_A', Amount: 2 }],
          },
          {
            RecipeName: '1xMID_A=>1xTERM_E',
            DurationMs: 12 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'MID_A', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'TERM_E', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'CH1',
        AreaCost: 15,
        Expertise: 'CHEMISTRY',
        Pioneers: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
        Recipes: [
          {
            RecipeName: '2xMID_A=>1xTERM_C',
            DurationMs: 12 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'MID_A', Amount: 2 }],
            Outputs: [{ CommodityTicker: 'TERM_C', Amount: 1 }],
          },
        ],
      }),
    ];
    const sharedPlan = planIndustrialChain({
      catalog: sharedCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: new Map(),
      economics: makeEconomics({
        BSE: 500,
        RAT: 50,
        MID_A: 2_000,
        TERM_E: 10_000,
        TERM_C: 15_000,
      }),
      config: makeConfig({
        targetTicker: 'TERM_E',
        targets: [
          { ticker: 'TERM_E', baseCount: 1 },
          { ticker: 'TERM_C', baseCount: 1 },
        ],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    const midNode = sharedPlan.nodes.find(n => n.ticker === 'MID_A');
    expect(midNode?.status).toBe('produced');
    expect(midNode!.dailyProduced).toBeGreaterThanOrEqual(midNode!.dailyDemand - 1e-2);

    // 2) 手动编辑：显式清空 CoGC ('') 与清空住房 ({}) 均被保留
    expect(hasManualBaseEdit({ housingCounts: {} })).toBe(true);
    const targetBase = sharedPlan.bases.find(b => b.producedTickers.includes('TERM_E'))!;
    const activePlanet = makeSearchPlanet('AA-001a', {
      cogcStatus: 'ACTIVE',
      cogcPrograms: ['ADVERTISING_ELECTRONICS'],
      hasCogc: true,
    });
    const editCtx = createPackerContext(
      sharedCatalog,
      TEST_WORKFORCE_NEEDS,
      makeEconomics({ BSE: 500, RAT: 50, MID_A: 2_000, TERM_E: 10_000, TERM_C: 15_000 }),
      makeConfig({ targetTicker: 'TERM_E', minAvgBaseProfit: 0 }),
      createPlanetConstraints({
        planets: [activePlanet],
        options: {
          anchorExchange: 'IC1',
          normalEnvOnly: false,
          allowGasPlanets: false,
          requireUnemployedWorkforce: false,
          includeRealFertility: true,
        },
      }),
    );
    const cleared = applyManualBaseEdit(editCtx, targetBase, {
      cogcIndustry: '',
      housingCounts: {},
    });
    expect(cleared.cogcIndustry).toBe('');
    expect(cleared.housing).toEqual([]);

    // 3) 改造模式 CoGC 下拉严格限定为现有基地当前生效的 CoGC
    const bldMap = new Map(sharedCatalog.map(b => [b.Ticker, b]));
    const retrofitCogcOpts = cogcOptionsFor(
      targetBase,
      bldMap,
      activePlanet,
      undefined,
      undefined,
      ['ADVERTISING_CHEMISTRY'],
      true,
    );
    expect(retrofitCogcOpts.some(o => o.value === 'CHEMISTRY')).toBe(true);
    expect(retrofitCogcOpts.some(o => o.value === 'MANUFACTURING')).toBe(false);

    // 4) buildProdRows 按 buildingTicker + optionId 匹配配比，不依赖顺序下标
    const rows = buildProdRows(targetBase, false, {
      productionGroups: [
        {
          buildingTicker: 'DUMMY_FIRST',
          count: 1,
          lines: [{ optionId: 'DUMMY_FIRST#0:X', ratio: 9 }],
        },
        {
          buildingTicker: targetBase.production[0].building.Ticker,
          count: targetBase.production[0].count,
          lines: [...targetBase.production[0].lines]
            .reverse()
            .map((l, idx) => ({ optionId: l.option.id, ratio: idx + 3 })),
        },
      ],
    });
    const reversedLineIds = [...targetBase.production[0].lines].reverse().map(l => l.option.id);
    for (const row of rows) {
      expect(row.ratioPart).toBe(reversedLineIds.indexOf(row.optionId) + 3);
    }

    // 5) ASK_BID 卖方绝不回退到 Ask；fmtProfit 归零 -0/守卫 NaN；buildCogcCounts 过滤不生效的 CoGC
    const cxMap = new Map([
      [
        'IC1',
        new Map([
          [
            'ONLY_ASK',
            {
              Ask: 500,
              Bid: null,
              PriceAverage: null,
              VWAP7D: null,
              VWAP30D: null,
              MMBuy: null,
            } as unknown as import('@src/infrastructure/fio/cx').TickerPriceInfo,
          ],
        ]),
      ],
    ]);
    const strictEcon = createChainEconomics(
      cxMap,
      'IC1',
      'ASK_BID',
      new Set(),
      new Set(),
      new Map([['ONLY_ASK', { weight: 1, volume: 2 }]]),
    );
    expect(strictEcon.getBuyPrice('ONLY_ASK')).toBe(500);
    expect(strictEcon.getSellPrice('ONLY_ASK')).toBeUndefined();
    expect(strictEcon.getMaterialMass('only_ask')).toEqual({ weight: 1, volume: 2 });
    expect(fmtProfit(-0.2)).toBe('0');
    expect(fmtProfit(Number.NaN)).toBe('—');
    const mismatchedBase = { ...targetBase, cogcIndustry: 'CHEMISTRY' };
    expect(buildCogcCounts([mismatchedBase])[0].code).toBe('NONE');

    // 6) 显式日产量目标不足时，节点不应把目标缺口误标为外购量，也不应扣减对外销售余量
    const explicitPlan = planIndustrialChain({
      catalog: sharedCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: new Map(),
      economics: makeEconomics({ BSE: 500, RAT: 50, MID_A: 2_000, TERM_E: 10_000 }),
      config: makeConfig({
        targetTicker: 'TERM_E',
        targets: [{ ticker: 'TERM_E', dailyOutput: 50 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
      }),
    });
    const termNode = explicitPlan.nodes.find(n => n.ticker === 'TERM_E')!;
    expect(termNode.dailyBought).toBe(0);
    expect(termNode.dailySurplus).toBeCloseTo(termNode.dailyProduced, 4);
  });

  it('supports preferDedicatedBuildings toggle, affinity bin packing, and vertical bundling with attached mines', () => {
    const mfgCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'SCA',
        AreaCost: 30,
        Expertise: 'MANUFACTURING',
        Pioneers: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
        Recipes: [
          {
            RecipeName: '1xH=>2xSEN',
            DurationMs: 24 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'H', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'SEN', Amount: 2 }],
          },
          {
            RecipeName: '=>2xPCB',
            DurationMs: 24 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'PCB', Amount: 2 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'PPF',
        AreaCost: 20,
        Expertise: 'MANUFACTURING',
        Pioneers: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 8 }],
        Recipes: [
          {
            RecipeName: '=>3xPSM',
            DurationMs: 24 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'PSM', Amount: 3 }],
          },
          {
            RecipeName: '=>6xPSS',
            DurationMs: 24 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'PSS', Amount: 6 }],
          },
          {
            RecipeName: '6xPSS=>6xDCS',
            DurationMs: 24 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'PSS', Amount: 6 }],
            Outputs: [{ CommodityTicker: 'DCS', Amount: 6 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'ASM',
        AreaCost: 25,
        Expertise: 'CONSTRUCTION',
        Pioneers: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
        Recipes: [
          {
            RecipeName: '1xSEN 1xPCB 1xPSM 1xDCS=>1xSHIP',
            DurationMs: 24 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'SEN', Amount: 1 },
              { CommodityTicker: 'PCB', Amount: 1 },
              { CommodityTicker: 'PSM', Amount: 1 },
              { CommodityTicker: 'DCS', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'SHIP', Amount: 1 }],
          },
        ],
      }),
    ];
    const econ = makeEconomics({
      BSE: 500,
      RAT: 50,
      H: 100,
      SEN: 6_000,
      PCB: 6_000,
      PSM: 6_000,
      PSS: 3_000,
      DCS: 6_000,
      SHIP: 40_000,
    });
    const resMap = new Map<string, ExtractableResourceType>([['H', 'GASEOUS']]);

    // 1) 同厂优先关闭（默认）：压低基地数，且在 allowMiningMerge=true（存在伴生采矿 H）走纯加工拆分时仍把垂直产线 PSS->DCS 绑在同一基地
    const compact = planIndustrialChain({
      catalog: mfgCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: resMap,
      economics: econ,
      config: makeConfig({
        targetTicker: 'SHIP',
        targets: [{ ticker: 'SHIP', baseCount: 1 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minSelfProduceFullBaseShare: 0,
        allowMiningMerge: true,
        preferDedicatedBuildings: false,
      }),
    });
    const compactMfg = compact.bases.filter(b => b.industry === 'MANUFACTURING');
    expect(compactMfg.length).toBe(2);
    const dcsBaseCompact = compactMfg.find(b => b.producedTickers.includes('DCS'));
    expect(dcsBaseCompact).toBeDefined();
    expect(dcsBaseCompact!.producedTickers).toContain('PSS');

    // 2) 同厂优先开启：SCA 与 PPF 不再混建，PPF 的 PSM + PSS + DCS 聚合到纯 PPF 基地，且垂直链 PSS->DCS 仍在同基
    const dedicated = planIndustrialChain({
      catalog: mfgCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: resMap,
      economics: econ,
      config: makeConfig({
        targetTicker: 'SHIP',
        targets: [{ ticker: 'SHIP', baseCount: 1 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minSelfProduceFullBaseShare: 0,
        allowMiningMerge: true,
        preferDedicatedBuildings: true,
      }),
    });
    const dedicatedMfg = dedicated.bases.filter(b => b.industry === 'MANUFACTURING');
    expect(dedicatedMfg.length).toBe(3);
    for (const b of dedicatedMfg) {
      const bldTickers = [
        ...new Set(b.production.filter(g => g.count > 0).map(g => g.building.Ticker)),
      ];
      expect(bldTickers.length).toBe(1);
    }
    const ppfBases = dedicatedMfg.filter(b =>
      b.production.some(g => g.count > 0 && g.building.Ticker === 'PPF'),
    );
    expect(ppfBases.length).toBe(1);
    expect(ppfBases[0].producedTickers.sort()).toEqual(['DCS', 'PSM', 'PSS']);

    // 3) 同厂优先开启时，不同建筑但存在垂直上下游关系的产线仍会放在同一基地
    const crossVertCatalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'PPF',
        AreaCost: 20,
        Expertise: 'MANUFACTURING',
        Pioneers: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 8 }],
        Recipes: [
          {
            RecipeName: '=>2xPART',
            DurationMs: 24 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'PART', Amount: 2 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SCA',
        AreaCost: 25,
        Expertise: 'MANUFACTURING',
        Pioneers: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
        Recipes: [
          {
            RecipeName: '2xPART=>1xDEV',
            DurationMs: 24 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'PART', Amount: 2 }],
            Outputs: [{ CommodityTicker: 'DEV', Amount: 1 }],
          },
        ],
      }),
    ];
    const crossVert = planIndustrialChain({
      catalog: crossVertCatalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: new Map(),
      economics: makeEconomics({ BSE: 500, RAT: 50, PART: 2_000, DEV: 10_000 }),
      config: makeConfig({
        targetTicker: 'DEV',
        targets: [{ ticker: 'DEV', baseCount: 1 }],
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        preferDedicatedBuildings: true,
      }),
    });
    expect(crossVert.bases.length).toBe(1);
    expect(crossVert.bases[0].isVerticalLine).toBe(true);
    expect(crossVert.bases[0].production.map(g => g.building.Ticker).sort()).toEqual([
      'PPF',
      'SCA',
    ]);
  });

  it('does not add redundant automatic upstream bases when manually edited bases already cover demand', () => {
    const catalog: FioBuilding[] = [
      ...TEST_CATALOG,
      makeBuilding({
        Ticker: 'HB5',
        AreaCost: 18,
        Expertise: null,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 20 }],
      }),
      makeBuilding({
        Ticker: 'SD',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Scientists: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 16 }],
        Recipes: [
          {
            RecipeName: '=>1xBAI',
            DurationMs: 24 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'BAI', Amount: 1 }],
          },
          {
            RecipeName: '=>1xMLI',
            DurationMs: 24 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'MLI', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SE',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Scientists: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 18 }],
        Recipes: [
          {
            RecipeName: '1xBAI 1xMLI=>1xNN',
            DurationMs: 24 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'BAI', Amount: 1 },
              { CommodityTicker: 'MLI', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'NN', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SL',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Scientists: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 20 }],
        Recipes: [
          {
            RecipeName: '1xNN=>1xWAI',
            DurationMs: 24 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'NN', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'WAI', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'CLR',
        AreaCost: 20,
        Expertise: 'ELECTRONICS',
        Pioneers: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 15 }],
        Recipes: [
          {
            RecipeName: '=>20xTRN',
            DurationMs: 24 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'TRN', Amount: 20 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'APF',
        AreaCost: 35,
        Expertise: 'MANUFACTURING',
        Pioneers: 10,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 20 }],
        Recipes: [
          {
            RecipeName: '1xWAI 5xTRN=>1xAIR',
            DurationMs: 24 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'WAI', Amount: 1 },
              { CommodityTicker: 'TRN', Amount: 5 },
            ],
            Outputs: [{ CommodityTicker: 'AIR', Amount: 1 }],
          },
        ],
      }),
    ];
    const econ = makeEconomics({
      BSE: 500,
      RAT: 50,
      BAI: 3_000,
      MLI: 3_000,
      NN: 10_000,
      WAI: 20_000,
      TRN: 400,
      AIR: 60_000,
    });
    const baseCfg = makeConfig({
      targetTicker: 'AIR',
      targets: [{ ticker: 'AIR', dailyOutput: 10 }],
      defaultExperts: 0,
      minAvgBaseProfit: 0,
      minSingleBaseProfit: 0,
    });
    const initial = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics: econ,
      config: baseCfg,
    });
    const initMfg = initial.bases.find(b => b.industry === 'MANUFACTURING')!;
    const initElec = initial.bases.filter(b => b.industry === 'ELECTRONICS');
    expect(initElec.length).toBeGreaterThanOrEqual(2);
    const apfEdit = {
      productionGroups: [
        { buildingTicker: 'APF', count: 8, lines: [{ optionId: 'APF#0:AIR', ratio: 1 }] },
      ],
    };
    const waiEdit = {
      productionGroups: [
        { buildingTicker: 'SL', count: 5, lines: [{ optionId: 'SL#0:WAI', ratio: 1 }] },
        { buildingTicker: 'SE', count: 5, lines: [{ optionId: 'SE#0:NN', ratio: 1 }] },
        {
          buildingTicker: 'SD',
          count: 10,
          lines: [
            { optionId: 'SD#0:BAI', ratio: 1 },
            { optionId: 'SD#1:MLI', ratio: 1 },
          ],
        },
      ],
    };

    // 手动编辑终端 8 APF（消耗 10 WAI/天）与 2 座电子基地（每座 5 SL 产 6.25 WAI，2 座合计 12.5 WAI >= 10 WAI 需求）：
    // 自动规划不得再补建多余的 SL/SE/SD 基地，仅保留所需的 CLR 基地。
    const editedTwo = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics: econ,
      config: {
        ...baseCfg,
        baseEdits: {
          [initMfg.key]: apfEdit,
          [initElec[0].key]: waiEdit,
          [initElec[1].key]: waiEdit,
        },
      },
      selectedRouteId: initial.selectedRouteId,
      onlyRouteId: initial.selectedRouteId,
    });
    const waiBasesAfter = editedTwo.bases.filter(b => b.producedTickers.includes('WAI'));
    expect(waiBasesAfter).toHaveLength(2);
    expect(waiBasesAfter.every(b => b.isManuallyEdited)).toBe(true);
    const autoElecAfter = editedTwo.bases.filter(
      b => b.industry === 'ELECTRONICS' && !b.isManuallyEdited,
    );
    for (const b of autoElecAfter) {
      expect(b.producedTickers).not.toContain('WAI');
      expect(b.producedTickers).not.toContain('NN');
      expect(b.producedTickers).not.toContain('BAI');
      expect(b.producedTickers).not.toContain('MLI');
    }
    expect(editedTwo.bases.some(b => b.producedTickers.includes('TRN'))).toBe(true);

    // 仅手动编辑第 2 座电子基地（6.25 WAI）时，自动规划只需 1 座补足剩余 3.75 WAI，总共 2 座 WAI 基地而非 3 座。
    const editedOne = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics: econ,
      config: {
        ...baseCfg,
        baseEdits: {
          [initMfg.key]: apfEdit,
          [initElec[1].key]: waiEdit,
        },
      },
      selectedRouteId: initial.selectedRouteId,
      onlyRouteId: initial.selectedRouteId,
    });
    expect(editedOne.bases.filter(b => b.producedTickers.includes('WAI'))).toHaveLength(2);

    // 若外购 TRN（电子行业仅剩 WAI 垂直链），2 座手动基地已完全覆盖需求，总电子基地数严格为 2，不再多出第 3 座。
    const editedPureWai = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics: econ,
      config: {
        ...baseCfg,
        overrides: { TRN: { mode: 'buy' } },
        baseEdits: {
          [initMfg.key]: apfEdit,
          [initElec[0].key]: waiEdit,
          [initElec[1].key]: waiEdit,
        },
      },
      selectedRouteId: initial.selectedRouteId,
      onlyRouteId: initial.selectedRouteId,
    });
    expect(editedPureWai.bases.filter(b => b.industry === 'ELECTRONICS')).toHaveLength(2);
  });

  it('keeps exact base-count terminal bases when corporate HQ and retrofit sites differ in efficiency', () => {
    const catalog: FioBuilding[] = [
      ...TEST_CATALOG.filter(b => ['CM', 'HB1', 'STO'].includes(b.Ticker)),
      makeBuilding({
        Ticker: 'HB2',
        AreaCost: 10,
        Settlers: 100,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 2 }],
      }),
      makeBuilding({
        Ticker: 'HB3',
        AreaCost: 10,
        Technicians: 100,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 2 }],
      }),
      makeBuilding({
        Ticker: 'APF',
        AreaCost: 35,
        Expertise: 'MANUFACTURING',
        Technicians: 40,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
        Recipes: [
          {
            RecipeName: '1xPCB 1xHCP=>1xAIR',
            DurationMs: 24 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'PCB', Amount: 1 },
              { CommodityTicker: 'HCP', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'AIR', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SCA',
        AreaCost: 14,
        Expertise: 'MANUFACTURING',
        Settlers: 20,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 4 }],
        Recipes: [
          {
            RecipeName: '10xPE 1xSWF=>2xPCB',
            DurationMs: 24 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'PE', Amount: 10 },
              { CommodityTicker: 'SWF', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'PCB', Amount: 2 }],
          },
          {
            RecipeName: '2xSWF=>2xMPC',
            DurationMs: 24 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'SWF', Amount: 2 }],
            Outputs: [{ CommodityTicker: 'MPC', Amount: 2 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'BMP',
        AreaCost: 18,
        Expertise: 'MANUFACTURING',
        Pioneers: 20,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 4 }],
        Recipes: [
          {
            RecipeName: '1xC=>20xPE',
            DurationMs: 24 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'C', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'PE', Amount: 20 }],
          },
          {
            RecipeName: '1xMGS=>4xMG',
            DurationMs: 24 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'MGS', Amount: 1 }],
            Outputs: [{ CommodityTicker: 'MG', Amount: 4 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'DRS',
        AreaCost: 22,
        Expertise: 'ELECTRONICS',
        Technicians: 30,
        BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 6 }],
        Recipes: [
          {
            RecipeName: '1xMPC 1xMG=>1xCCD',
            DurationMs: 24 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'MPC', Amount: 1 },
              { CommodityTicker: 'MG', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'CCD', Amount: 1 }],
          },
        ],
      }),
    ];
    const econ = makeEconomics({
      BSE: 500,
      HCP: 50,
      SWF: 40,
      C: 10,
      MGS: 20,
      PE: 200,
      PCB: 1_200,
      MPC: 1_500,
      MG: 1_000,
      AIR: 25_000,
      CCD: 20_000,
    });
    const planets = [
      makeSearchPlanet('AW-844A', {
        cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        cogcStatus: 'ACTIVE',
        hasCogc: true,
      }),
      makeSearchPlanet('ZV-307C', {
        cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        cogcStatus: 'ACTIVE',
        hasCogc: true,
      }),
      makeSearchPlanet('BS-788C', {
        cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        cogcStatus: 'ACTIVE',
        hasCogc: true,
      }),
      makeSearchPlanet('VH-192D', {
        cogcPrograms: ['ADVERTISING_ELECTRONICS'],
        cogcStatus: 'ACTIVE',
        hasCogc: true,
      }),
      makeSearchPlanet('VH-192A', {
        cogcPrograms: ['ADVERTISING_ELECTRONICS'],
        cogcStatus: 'ACTIVE',
        hasCogc: true,
      }),
    ];
    const existingSites = [
      normalizeExistingSite(
        makeSite({
          planetId: 'ZV-307C',
          platforms: [
            makePlatform({ id: 'zv-cm', type: 'CORE', ticker: 'CM', area: 25, condition: 1 }),
            ...Array.from({ length: 6 }, (_, i) =>
              makePlatform({
                id: `zv-apf-${i}`,
                type: 'PRODUCTION',
                ticker: 'APF',
                area: 35,
                condition: 1,
              }),
            ),
          ],
        }),
        planets[1],
      )!,
      normalizeExistingSite(
        makeSite({
          planetId: 'AW-844A',
          platforms: [
            makePlatform({ id: 'aw-cm', type: 'CORE', ticker: 'CM', area: 25, condition: 1 }),
          ],
        }),
        planets[0],
      )!,
      normalizeExistingSite(
        makeSite({
          planetId: 'BS-788C',
          platforms: [
            makePlatform({ id: 'bs-cm', type: 'CORE', ticker: 'CM', area: 25, condition: 1 }),
            ...Array.from({ length: 4 }, (_, i) =>
              makePlatform({
                id: `bs-sca-${i}`,
                type: 'PRODUCTION',
                ticker: 'SCA',
                area: 14,
                condition: 1,
              }),
            ),
          ],
        }),
        planets[2],
      )!,
      normalizeExistingSite(
        makeSite({
          planetId: 'VH-192D',
          platforms: [
            makePlatform({ id: 'vh1-cm', type: 'CORE', ticker: 'CM', area: 25, condition: 1 }),
            ...Array.from({ length: 8 }, (_, i) =>
              makePlatform({
                id: `vh1-drs-${i}`,
                type: 'PRODUCTION',
                ticker: 'DRS',
                area: 22,
                condition: 1,
              }),
            ),
          ],
        }),
        planets[3],
      )!,
      normalizeExistingSite(
        makeSite({
          planetId: 'VH-192A',
          platforms: [
            makePlatform({ id: 'vh2-cm', type: 'CORE', ticker: 'CM', area: 25, condition: 1 }),
            ...Array.from({ length: 8 }, (_, i) =>
              makePlatform({
                id: `vh2-drs-${i}`,
                type: 'PRODUCTION',
                ticker: 'DRS',
                area: 22,
                condition: 1,
              }),
            ),
          ],
        }),
        planets[4],
      )!,
    ];

    const { plan, recommendation } = planChainWithPlanets({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics: econ,
      planets,
      details: {},
      retrofitSites: existingSites,
      planetOptions: {
        anchorExchange: 'IC1',
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: true,
        retrofitPlanetIds: planets.map(p => p.id),
      },
      config: makeConfig({
        planMode: 'retrofit',
        targetTicker: 'AIR',
        targets: [
          { ticker: 'AIR', baseCount: 1 },
          { ticker: 'CCD', baseCount: 2 },
        ],
        corporateHqPlanetId: 'AW-844A',
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
      }),
    });

    const airBases = plan.bases.filter(b => b.producedTickers.includes('AIR'));
    const ccdBases = plan.bases.filter(b => b.producedTickers.includes('CCD'));
    expect(airBases).toHaveLength(1);
    expect(airBases[0].isVerticalLine).toBe(true);
    // 统一经济标尺下，高日利 AIR 基地优先落在带集团总部（+10% 永久效率）的 AW-844A
    expect(recommendation.selectedByBase.get(airBases[0].key)?.planet.id).toBe('AW-844A');
    expect(ccdBases).toHaveLength(2);
    const nonAirMfgBases = plan.bases.filter(
      b => b.industry === 'MANUFACTURING' && !b.producedTickers.includes('AIR'),
    );
    expect(nonAirMfgBases.length).toBeGreaterThanOrEqual(1);
    for (const b of nonAirMfgBases) {
      expect(b.producedTickers).not.toContain('AIR');
    }
  });

  it('scales global companyHq bonus by total added permits across all bases in the plan', () => {
    const cm = makeBuilding({ Ticker: 'CM', AreaCost: 25 });
    const hb1 = makeBuilding({ Ticker: 'HB1', AreaCost: 10 });
    const sto = makeBuilding({ Ticker: 'STO', AreaCost: 25 });
    const ext = makeBuilding({
      Ticker: 'EXT',
      Expertise: 'RESOURCE_EXTRACTION',
      AreaCost: 25,
      Pioneers: 60,
    });
    const mfg = makeBuilding({
      Ticker: 'PP1',
      Expertise: 'MANUFACTURING',
      AreaCost: 25,
      Pioneers: 50,
      Recipes: [
        {
          RecipeName: 'FE',
          DurationMs: 12 * HOUR_MS,
          Inputs: [{ CommodityTicker: 'FEO', Amount: 6 }],
          Outputs: [{ CommodityTicker: 'FE', Amount: 3 }],
        },
      ],
    });
    const catalog = [cm, hb1, sto, ext, mfg];
    const econ = makeEconomics({ BSE: 10, FEO: 10, FE: 500 });
    // 公司已用 1/4 张许可，CI 派系对 MANUFACTURING 提供 +10% 基准总部奖励：
    // 仅加 1 许可 (2/4) -> 1 + 0.1 * (3 - 1) = 1.20；
    // 方案共新建 2 座基地 (3/4) -> 1 + 0.1 * (3 - 1.5) = 1.15。
    const plan = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map([['FEO', 'MINERAL']]),
      economics: econ,
      config: makeConfig({
        targetTicker: 'FE',
        targets: [{ ticker: 'FE', baseCount: 1 }],
        allowMiningMerge: false,
        defaultExperts: 0,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
        companyHq: { faction: 'CI', usedPermits: 1, totalPermits: 4 },
      }),
    });

    expect(plan.bases).toHaveLength(2);
    expect(plan.plannedAddedPermits).toBe(2);
    const mfgBase = plan.bases.find(b => b.producedTickers.includes('FE'))!;
    const mfgGroup = mfgBase.production.find(g => g.building.Ticker === 'PP1')!;
    // CoGC (+25%) × Company HQ (1.15, 非单基地错误的 1.20)
    expect(mfgGroup.efficiency).toBeCloseTo(1.25 * 1.15, 5);
  });

  it('enforces preferDedicatedBuildings on hybrid mining groups without merging unrelated factories', () => {
    const cm = makeBuilding({ Ticker: 'CM', AreaCost: 25 });
    const hb1 = makeBuilding({ Ticker: 'HB1', AreaCost: 10 });
    const sto = makeBuilding({ Ticker: 'STO', AreaCost: 25 });
    const ext = makeBuilding({
      Ticker: 'EXT',
      Expertise: 'RESOURCE_EXTRACTION',
      AreaCost: 25,
      Pioneers: 60,
    });
    const facA = makeBuilding({
      Ticker: 'FACA',
      Expertise: 'METALLURGY',
      AreaCost: 25,
      Pioneers: 50,
      Recipes: [
        {
          RecipeName: 'A_OUT',
          DurationMs: 12 * HOUR_MS,
          Inputs: [{ CommodityTicker: 'FEO', Amount: 4 }],
          Outputs: [{ CommodityTicker: 'A_OUT', Amount: 2 }],
        },
      ],
    });
    const facB = makeBuilding({
      Ticker: 'FACB',
      Expertise: 'METALLURGY',
      AreaCost: 25,
      Pioneers: 50,
      Recipes: [
        {
          RecipeName: 'B_OUT',
          DurationMs: 12 * HOUR_MS,
          Inputs: [{ CommodityTicker: 'EXT_BUY', Amount: 2 }],
          Outputs: [{ CommodityTicker: 'B_OUT', Amount: 2 }],
        },
      ],
    });
    const catalog = [cm, hb1, sto, ext, facA, facB];
    const econ = makeEconomics({ BSE: 10, FEO: 10, EXT_BUY: 10, A_OUT: 300, B_OUT: 300 });
    const ctx = createPackerContext(
      catalog,
      [],
      econ,
      makeConfig({
        targetTicker: 'A_OUT',
        preferDedicatedBuildings: true,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
      }),
    );
    const extOpt = createExtractionRecipeOption(ext, 'FEO', 'MINERAL', 0.5);
    const aOpt = {
      id: 'FACA#0:A_OUT',
      outputTicker: 'A_OUT',
      building: facA,
      recipe: facA.Recipes[0],
      recipeIdx: 0,
      isExtraction: false,
      expertise: 'METALLURGY',
      netOutput: 2,
      isMultiOutput: false,
      isByproduct: false,
      primaryOutputTicker: 'A_OUT',
      outputValueShare: 1,
      consumesRawResources: ['FEO'],
    };
    const bOpt = {
      id: 'FACB#0:B_OUT',
      outputTicker: 'B_OUT',
      building: facB,
      recipe: facB.Recipes[0],
      recipeIdx: 0,
      isExtraction: false,
      expertise: 'METALLURGY',
      netOutput: 2,
      isMultiOutput: false,
      isByproduct: false,
      primaryOutputTicker: 'B_OUT',
      outputValueShare: 1,
      consumesRawResources: [],
    };
    const tasks: PackingTask[] = [
      { option: aOpt, minDailyOutput: 4, isTarget: true },
      { option: extOpt, minDailyOutput: 8, isTarget: false },
      { option: bOpt, minDailyOutput: 4, isTarget: false },
    ];
    const bases = packGroupIntoBases(ctx, tasks, {
      groupKey: 'ind:METALLURGY',
      labelPrefix: '冶金',
      industry: 'METALLURGY',
      isHybridMining: true,
      cogcIndustry: 'METALLURGY',
      experts: {},
      expandMode: 'profit',
      startIndex: 0,
    });

    expect(bases).toHaveLength(2);
    const bldSets = bases.map(b => b.production.map(g => g.building.Ticker).sort());
    expect(bldSets).toContainEqual(['EXT', 'FACA']);
    expect(bldSets).toContainEqual(['FACB']);
  });

  it('does not double requiredDailyOutput on single-base manual edit fast path', () => {
    const cm = makeBuilding({ Ticker: 'CM', AreaCost: 25 });
    const hb1 = makeBuilding({ Ticker: 'HB1', AreaCost: 10 });
    const sto = makeBuilding({ Ticker: 'STO', AreaCost: 25 });
    const pp1 = makeBuilding({
      Ticker: 'PP1',
      Expertise: 'MANUFACTURING',
      AreaCost: 20,
      Pioneers: 40,
      Recipes: [
        {
          RecipeName: 'BSE',
          DurationMs: 24 * HOUR_MS,
          Inputs: [{ CommodityTicker: 'PE', Amount: 1 }],
          Outputs: [{ CommodityTicker: 'BSE', Amount: 1 }],
        },
      ],
    });
    const catalog = [cm, hb1, sto, pp1];
    const econ = makeEconomics({ PE: 10, BSE: 200 });
    const ctx = createPackerContext(
      catalog,
      [],
      econ,
      makeConfig({
        targetTicker: 'BSE',
        defaultExperts: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
        baseEdits: { 'ind:MANUFACTURING#1': { buildingCounts: { PP1: 10 } } },
      }),
    );
    const opt = {
      id: 'PP1#0:BSE',
      outputTicker: 'BSE',
      building: pp1,
      recipe: pp1.Recipes[0],
      recipeIdx: 0,
      isExtraction: false,
      expertise: 'MANUFACTURING',
      netOutput: 1,
      isMultiOutput: false,
      isByproduct: false,
      primaryOutputTicker: 'BSE',
      outputValueShare: 1,
      consumesRawResources: [],
    };
    const bases = packGroupIntoBases(ctx, [{ option: opt, minDailyOutput: 10, isTarget: true }], {
      groupKey: 'ind:MANUFACTURING',
      labelPrefix: '制造',
      industry: 'MANUFACTURING',
      isHybridMining: false,
      cogcIndustry: 'MANUFACTURING',
      experts: {},
      expandMode: 'profit',
      startIndex: 0,
    });
    expect(bases).toHaveLength(1);
    const line = bases[0].production[0].lines[0];
    expect(line.requiredDailyOutput).toBeCloseTo(10, 6);
  });

  it('reused IndexedPlanetPool discovers newly active CoGC planets after program rotation', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1000);
      const rotatingPlanet: SearchPlanet = makeSearchPlanet('AA-001a', {
        name: 'Rotating',
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_CHEMISTRY', 'ADVERTISING_METALLURGY'],
        cogcProgramWindows: [
          { programType: 'ADVERTISING_CHEMISTRY', startEpochMs: 0, endEpochMs: 2000 },
          { programType: 'ADVERTISING_METALLURGY', startEpochMs: 2000, endEpochMs: 4000 },
        ],
      });
      const opts = {
        anchorExchange: 'UNIVERSE' as const,
        normalEnvOnly: false,
        allowGasPlanets: false,
        requireUnemployedWorkforce: false,
        includeRealFertility: false,
      };
      const pool = buildIndexedPlanetPool([rotatingPlanet], opts);

      vi.setSystemTime(3000);
      const cm = makeBuilding({ Ticker: 'CM', AreaCost: 25 });
      const hb1 = makeBuilding({ Ticker: 'HB1', AreaCost: 10 });
      const sto = makeBuilding({ Ticker: 'STO', AreaCost: 25 });
      const smt = makeBuilding({
        Ticker: 'SME',
        Expertise: 'METALLURGY',
        AreaCost: 25,
        Pioneers: 50,
        Recipes: [
          {
            RecipeName: 'FE',
            DurationMs: 12 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'FEO', Amount: 6 }],
            Outputs: [{ CommodityTicker: 'FE', Amount: 3 }],
          },
        ],
      });
      const catalog = [cm, hb1, sto, smt];
      const econ = makeEconomics({ BSE: 10, FEO: 10, FE: 500 });
      const { recommendation } = planChainWithPlanets({
        catalog,
        workforceNeeds: [],
        extractableResources: new Map(),
        economics: econ,
        planets: [rotatingPlanet],
        pool,
        planetOptions: opts,
        config: makeConfig({
          targetTicker: 'FE',
          minAvgBaseProfit: 0,
          minSingleBaseProfit: 0,
          minStorageDays: 0,
          fillLeftoverWithSto: false,
        }),
      });
      const picked = [...recommendation.selectedByBase.values()][0];
      expect(picked?.planet.id).toBe('AA-001a');
      expect(picked?.cogcMatched).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('computes whole-chain retrofit cost and payback from aggregated net materials', () => {
    const econ = makeEconomics({ BSE: 50, RAT: 100 });
    const planA = {
      materials: { build: {}, reclaim: { BSE: 10 }, net: { BSE: -10 } },
    };
    const planB = {
      materials: { build: { BSE: 10 }, reclaim: {}, net: { BSE: 10 } },
    };
    const summary = summarizeRetrofitPlans([planA, planB]);
    expect(summary.net).toEqual({});
    const wholeChainCost = calcRetrofitNetMaterialCost(summary.net, econ);
    expect(wholeChainCost).toBe(0);

    const dummyBase = {
      key: 'b1',
      index: 0,
      label: 'B1',
      industry: 'MANUFACTURING',
      industries: ['MANUFACTURING'],
      isHybridMining: false,
      cogcIndustry: '',
      experts: {},
      area: 100,
      maxArea: 500,
      production: [],
      housing: [],
      stoCount: 0,
      stoArea: 0,
      requiredWorkforce: zeroWorkforce(),
      providedWorkforce: zeroWorkforce(),
      billedWorkforce: { PIONEER: 0, SETTLER: 0, TECHNICIAN: 0, ENGINEER: 0, SCIENTIST: 0 },
      workforceConsumption: {},
      revenue: 1000,
      materialCost: 0,
      workforceCost: 0,
      dailyRepairs: 0,
      dailyProfit: 1000,
      buildCost: 500,
      paybackDays: 0.5,
      netFlows: new Map([['RAT', 10]]),
      storage: {
        capacityWeight: 1500,
        capacityVolume: 1500,
        importWeight: 0,
        importVolume: 0,
        exportWeight: 1,
        exportVolume: 1,
        cycleDays: 100,
        fillDays: 100,
        cycleLimiting: 't' as const,
        fillLimiting: 't' as const,
        stoCount: 0,
        meetsTargetCycle: true,
      },
      extractsResources: [],
      plannedResourceFactors: {},
      hasFarming: false,
      producedTickers: ['RAT'],
    };
    const totals = computeLandedTotals(
      {
        targetTicker: 'RAT',
        targetTickers: ['RAT'],
        targetDailyOutputs: { RAT: 10 },
        bases: [dummyBase],
        nodes: [],
        alternatives: [],
        selectedRouteId: 'r1',
        targetDailyOutput: 10,
        totalDailyProfit: 1000,
        avgBaseProfit: 1000,
        minBaseProfit: 1000,
        meetsProfitThreshold: true,
        meetsSingleBaseProfitThreshold: true,
        totalBuildCost: 500,
        paybackDays: 0.5,
        minStorageCycleDays: 100,
        netPurchases: [],
        workforcePurchases: [],
        netSales: [],
        marketWarnings: [],
        unpricedTickers: [],
        cyclesDetected: [],
      },
      new Map([
        [
          'b1',
          {
            planetId: 'AA-001a',
            revenue: 1000,
            materialCost: 0,
            workforceCost: 0,
            dailyProfit: 1000,
            effectiveDailyProfit: 1000,
            margin: 1,
            profitPerArea: 10,
            profitDelta: 0,
            dailyProductionFee: 0,
            productionFees: [],
            dailyRepairs: 0,
            buildCost: 500,
            buildCostDelta: 0,
            paybackDays: 0.5,
            netFlows: new Map([['RAT', 10]]),
            storage: dummyBase.storage,
            resourceFactors: {},
            usedRealFactors: false,
            fertilityFactor: 1,
            cogcMatched: true,
          },
        ],
      ]),
      econ,
      makeConfig({ planMode: 'retrofit', targetTicker: 'RAT' }),
      wholeChainCost,
    );
    expect(totals?.buildCost).toBe(0);
    expect(totals?.paybackDays).toBe(0);
  });

  it('includes planetConstraints site factors in packGroupIntoBases cache key', () => {
    const cm = makeBuilding({ Ticker: 'CM', AreaCost: 25 });
    const hb1 = makeBuilding({ Ticker: 'HB1', AreaCost: 10 });
    const sto = makeBuilding({ Ticker: 'STO', AreaCost: 25 });
    const ext = makeBuilding({
      Ticker: 'EXT',
      Expertise: 'RESOURCE_EXTRACTION',
      AreaCost: 25,
      Pioneers: 60,
    });
    const catalog = [cm, hb1, sto, ext];
    const econ = makeEconomics({ BSE: 10, FEO: 100 });
    let activeFactor = 0.8;
    let activePlanetId = 'AA-001a';
    const ctx = createPackerContext(
      catalog,
      [],
      econ,
      makeConfig({
        targetTicker: 'FEO',
        defaultExperts: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
      }),
      {
        resolveSite: () => ({
          planetId: activePlanetId,
          resourceFactors: { FEO: activeFactor },
          cogcIndustries: ['RESOURCE_EXTRACTION'],
        }),
      },
    );
    const task: PackingTask = {
      option: createExtractionRecipeOption(ext, 'FEO', 'MINERAL', 0.5),
      minDailyOutput: 10,
      isTarget: true,
    };
    const opts = {
      groupKey: 'ext:FEO',
      labelPrefix: '开采',
      industry: 'RESOURCE_EXTRACTION',
      isHybridMining: false,
      cogcIndustry: 'RESOURCE_EXTRACTION',
      experts: {},
      expandMode: 'profit' as const,
      startIndex: 0,
    };
    const highBases = packGroupIntoBases(ctx, [task], opts);
    const highOut = highBases[0].production[0].lines[0].dailyNetOutput;

    activeFactor = 0.25;
    activePlanetId = 'BB-002b';
    const lowBases = packGroupIntoBases(ctx, [task], opts);
    const lowOut = lowBases[0].production[0].lines[0].dailyNetOutput;

    expect(highOut).toBeGreaterThan(lowOut * 2);
  });

  it('preserves existing housing and STO on retrofit sites when production requirements already fit', () => {
    const cm = makeBuilding({ Ticker: 'CM', AreaCost: 25 });
    const hb2 = makeBuilding({ Ticker: 'HB2', AreaCost: 12 });
    const hb3 = makeBuilding({ Ticker: 'HB3', AreaCost: 14 });
    const hbc = makeBuilding({ Ticker: 'HBC', AreaCost: 15 });
    const sto = makeBuilding({ Ticker: 'STO', AreaCost: 25 });
    const phf = makeBuilding({
      Ticker: 'PHF',
      Expertise: 'CHEMISTRY',
      AreaCost: 37,
      Settlers: 25,
      Technicians: 25,
      Recipes: [
        {
          RecipeName: '1xDCM=>1xBSC',
          DurationMs: 86_400_000,
          Inputs: [{ CommodityTicker: 'DCM', Amount: 1 }],
          Outputs: [{ CommodityTicker: 'BSC', Amount: 1 }],
        },
      ],
    });
    const catalog = [cm, hb2, hb3, hbc, sto, phf];
    const econ = makeEconomics({ BSE: 10, DCM: 50, BSC: 2000 });
    const cfg = makeConfig({
      targetTicker: 'BSC',
      planMode: 'retrofit',
      defaultExperts: 0,
      minStorageDays: 7,
      fillLeftoverWithSto: false,
    });
    const ctx = createPackerContext(catalog, [], econ, cfg);
    const plan = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics: econ,
      config: cfg,
    });
    const plannedBase = plan.bases[0];
    expect(plannedBase).toBeDefined();
    // Fresh packing picks compact HBC×4 (60m²) instead of HB2×2 + HB3×2 + HBC×1 (67m²).
    expect(plannedBase.housing.map(h => `${h.ticker}x${h.count}`)).toEqual(['HBCx4']);

    const makePlatforms = (ticker: string, moduleType: string, count: number, area: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `${ticker}-${i}`,
        ticker,
        moduleType,
        area,
        condition: 1,
        reclaimableMaterials: {},
      }));
    const existing: ChainExistingSite = {
      siteId: 'site-vh331d',
      planetId: 'VH-331D',
      planetName: 'Helion Prime',
      area: 500,
      usedArea: 499,
      investedPermits: 1,
      maximumPermits: 3,
      buildings: [
        {
          ticker: 'CM',
          moduleType: 'CORE',
          count: 1,
          area: 25,
          avgCondition: 1,
          platforms: makePlatforms('CM', 'CORE', 1, 25),
        },
        {
          ticker: 'PHF',
          moduleType: 'PRODUCTION',
          count: 11,
          area: 407,
          avgCondition: 1,
          platforms: makePlatforms('PHF', 'PRODUCTION', 11, 37),
        },
        {
          ticker: 'HB2',
          moduleType: 'HABITATION',
          count: 2,
          area: 24,
          avgCondition: 1,
          platforms: makePlatforms('HB2', 'HABITATION', 2, 12),
        },
        {
          ticker: 'HB3',
          moduleType: 'HABITATION',
          count: 2,
          area: 28,
          avgCondition: 1,
          platforms: makePlatforms('HB3', 'HABITATION', 2, 14),
        },
        {
          ticker: 'HBC',
          moduleType: 'HABITATION',
          count: 1,
          area: 15,
          avgCondition: 1,
          platforms: makePlatforms('HBC', 'HABITATION', 1, 15),
        },
      ],
      cogcIndustries: ['CHEMISTRY'],
      resources: [],
    };

    const adapted = adaptBaseToExistingRetrofitSite(ctx, plannedBase, existing);
    const retrofit = computeBaseRetrofitPlan({
      base: adapted,
      existing,
      buildingByTicker: new Map(catalog.map(b => [b.Ticker, b])),
    });
    expect(getChangedRetrofitBuildings(retrofit)).toEqual([]);
    expect(retrofit.demolishedPlatformIds).toEqual([]);
  });
});
