import { describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import {
  DEFAULT_BASE_STORAGE,
  type ChainPlannedBase,
  type ExtractableResourceType,
} from '../domain/types';
import { createExtractionRecipeOption, inferExtractableResourceTypes } from '../domain/recipes';
import { computeBaseStorage } from '../domain/storage';
import { createPackerContext, type PackingTask } from './base-packer';
import { packGroupIntoBases } from './group-packer';
import { planChainWithPlanets, planIndustrialChain, recommendChainPlanets } from './pipeline';
import { createPlanetConstraints } from './planet-matcher';
import {
  buildIndexedPlanetPool,
  buildManualPlanetCandidate,
  evaluateBaseOnPlanet,
  getPlanetActiveCogcProgramTypes,
  pickRecommendedAgriculturePlanet,
} from './planet-pool';
import { buildBasePlanForExport } from '../state/export';
import { fmtPlanetOpt } from '../ui/formatters';
import {
  HOUR_MS,
  TEST_CATALOG,
  TEST_RESOURCES,
  TEST_WORKFORCE_NEEDS,
  activeCogcEnv,
  makeBuilding,
  makeConfig,
  makeEconomics,
  makeSearchPlanet,
  zeroWorkforce,
} from '../__tests__/fixtures';

vi.mock('@src/infrastructure/fio/routes', async () => {
  const { MOCK_ROUTE_GRAPH } = await import('../__tests__/fixtures');
  return {
    routesStore: {
      version: 1,
      getNeighbors: (systemId: string) => MOCK_ROUTE_GRAPH[systemId.toUpperCase()] ?? [],
    },
  };
});

vi.mock('@src/utils/format', () => ({
  fixed0: (v?: number) => (v === undefined ? '' : Math.round(v).toLocaleString('en-US')),
  fixed1: (v?: number) => (v === undefined ? '' : v.toFixed(1)),
  percent0: (v?: number) => (v === undefined ? '' : `${Math.round(v * 100)}%`),
  percent1: (v?: number) => (v === undefined ? '' : `${(v * 100).toFixed(1)}%`),
}));

describe('XIT CHAIN solver planets', () => {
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
    expect(elapsed).toBeLessThan(2500);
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
});
