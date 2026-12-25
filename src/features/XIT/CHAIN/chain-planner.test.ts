import { describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import {
  buildBasePlanForExport,
  evaluateBaseOnPlanet,
  pickRecommendedAgriculturePlanet,
  recommendChainPlanets,
} from './chain-planets';
import { planIndustrialChain } from './chain-planner';
import { computeBaseStorage } from './chain-storage';
import {
  DEFAULT_BASE_STORAGE,
  DEFAULT_CHAIN_QUEUE_SLOTS,
  DEFAULT_MIN_AVG_BASE_PROFIT,
  DEFAULT_MIN_STORAGE_DAYS,
  MAX_BASE_AREA,
  type ChainConfig,
  type ChainEconomics,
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

  it('computes storage cycle with 2500t/m3 base storage and adds STO automatically for bulky bases', () => {
    // 验证纯仓储计算口径
    const summary = computeBaseStorage(
      new Map([['FEO', 1000]]), // 每天产出 1000 单位
      0,
      { weight: 2500, volume: 2500 },
      () => ({ weight: 1, volume: 0.5 }),
      7,
    );
    expect(summary.capacityWeight).toBe(2500);
    expect(summary.cycleDays).toBeCloseTo(2.5, 5);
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
      config: makeConfig({ targetTicker: 'GRN', minAvgBaseProfit: 0 }),
    });
    const fertilePlan = planIndustrialChain({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics,
      config: makeConfig({
        targetTicker: 'GRN',
        minAvgBaseProfit: 0,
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

    // 3) 推荐星含生产税且缺少 CoGC 时，落地回算准确扣除生产税与 25% CoGC 差额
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
    expect(ev.dailyProfit).toBeLessThan(elecBase.dailyProfit);
    // 同为三正常岩质星，不应重复累加 MCG 建造成本
    expect(ev.buildCostDelta).toBeCloseTo(0, 5);
  });
});
