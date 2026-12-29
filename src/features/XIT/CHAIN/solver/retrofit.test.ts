import { describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import {
  calcPermitsArea,
  calcRequiredPermits,
  planEfficiencyBreakdown,
} from '@src/features/XIT/PLAN/plan-production';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import {
  DEFAULT_BASE_STORAGE,
  DEFAULT_MIN_STORAGE_DAYS,
  MAX_BASE_AREA,
  type ChainExistingSite,
  type ChainPlannedBase,
  type ExtractableResourceType,
} from '../domain/types';
import { computeLandedTotals, createChainEconomics } from '../domain/economics';
import { computeBaseStorage } from '../domain/storage';
import { createPackerContext } from './base-packer';
import { packGroupIntoBases } from './group-packer';
import {
  adaptBaseToExistingRetrofitSite,
  applyManualBaseEdit,
  hasManualBaseEdit,
} from './manual-edits';
import { planChainWithPlanets, planIndustrialChain, recommendChainPlanets } from './pipeline';
import { createPlanetConstraints } from './planet-matcher';
import { evaluateBaseOnPlanet } from './planet-pool';
import {
  calcRetrofitNetMaterialCost,
  computeBaseRetrofitPlan,
  getChangedRetrofitBuildings,
  normalizeExistingSite,
  summarizeRetrofitPlans,
} from './retrofit';
import { buildBasePlanForExport } from '../state/export';
import {
  buildCogcCounts,
  buildKpiCards,
  computeDeploymentSummary,
  fmtProfit,
} from '../state/selectors';
import { buildProdRows, buildProfitView, cogcOptionsFor } from '../ui/formatters';
import {
  HOUR_MS,
  TEST_CATALOG,
  TEST_RESOURCES,
  TEST_WORKFORCE_NEEDS,
  activeCogcEnv,
  makeBuilding,
  makeConfig,
  makeEconomics,
  makePlatform,
  makeSearchPlanet,
  makeSite,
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

describe('XIT CHAIN solver retrofit & manual edits', () => {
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
    const deployment = computeDeploymentSummary({
      bases: [base],
      selectedExistingIds: [existing.planetId],
      existingByPlanet: new Map([[existing.planetId.toUpperCase(), existing]]),
      basePlanetMap: new Map([[base.key, existing.planetId]]),
      retrofitPlansByBase: new Map([[base.key, retrofit]]),
      evalByBase: new Map([[base.key, mockEval]]),
      economics: econ,
    });
    const kpis = buildKpiCards({
      plan: mockPlan,
      landed,
      targets: [],
      config: retrofitCfg,
      profitOk: true,
      deployment,
    });
    const costKpi = kpis.find(k => k.title.includes('改造净投入'));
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

  it('keeps requested terminal baseCount when base #1 is manually edited to exceed 2x vertical bundle output', () => {
    const cm = makeBuilding({ Ticker: 'CM', AreaCost: 25 });
    const hb1 = makeBuilding({ Ticker: 'HB1', AreaCost: 10 });
    const sto = makeBuilding({ Ticker: 'STO', AreaCost: 25 });
    const ppf = makeBuilding({
      Ticker: 'PPF',
      Expertise: 'MANUFACTURING',
      AreaCost: 35,
      Pioneers: 50,
      Recipes: [
        {
          RecipeName: 'HCP',
          DurationMs: 24 * HOUR_MS,
          Inputs: [{ CommodityTicker: 'RAW', Amount: 1 }],
          Outputs: [{ CommodityTicker: 'HCP', Amount: 1 }],
        },
      ],
    });
    const apf = makeBuilding({
      Ticker: 'APF',
      Expertise: 'MANUFACTURING',
      AreaCost: 35,
      Pioneers: 50,
      Recipes: [
        {
          RecipeName: 'AIR',
          DurationMs: 24 * HOUR_MS,
          Inputs: [{ CommodityTicker: 'HCP', Amount: 2 }],
          Outputs: [{ CommodityTicker: 'AIR', Amount: 1 }],
        },
      ],
    });
    const catalog = [cm, hb1, sto, ppf, apf];
    const economics = makeEconomics({ RAW: 10, HCP: 500, AIR: 5000 });
    const baseEdits = {
      'ind:MANUFACTURING#1': {
        productionGroups: [
          { buildingTicker: 'APF', count: 10, lines: [{ optionId: 'APF#0:AIR', ratio: 1 }] },
        ],
      },
    };

    const plan1 = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics,
      config: makeConfig({
        targetTicker: 'AIR',
        targets: [{ ticker: 'AIR', baseCount: 1 }],
        defaultExperts: 0,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
        baseEdits,
      }),
    });
    const airBases1 = plan1.bases.filter(b => b.producedTickers.includes('AIR'));
    expect(airBases1).toHaveLength(1);
    expect(airBases1[0].isManuallyEdited).toBe(true);

    // Increasing terminal baseCount from 1 -> 2 must spawn a 2nd AIR base even though
    // manually edited base #1 (pure APF×10) already exceeds 2x a single vertical bundle's AIR output.
    const plan2 = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics,
      config: makeConfig({
        targetTicker: 'AIR',
        targets: [{ ticker: 'AIR', baseCount: 2 }],
        defaultExperts: 0,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
        baseEdits,
      }),
    });
    const airBases2 = plan2.bases.filter(b => b.producedTickers.includes('AIR'));
    expect(airBases2).toHaveLength(2);
    expect(airBases2.some(b => b.isManuallyEdited)).toBe(true);
    expect(airBases2.some(b => !b.isManuallyEdited)).toBe(true);
    expect(plan2.targetDailyOutputs.AIR).toBeGreaterThan(plan1.targetDailyOutputs.AIR);
  });

  it('expands terminal baseCount past a manually edited same-industry upstream base at slot #2', () => {
    const cm = makeBuilding({ Ticker: 'CM', AreaCost: 25 });
    const hb1 = makeBuilding({ Ticker: 'HB1', AreaCost: 10 });
    const sto = makeBuilding({ Ticker: 'STO', AreaCost: 25 });
    const sl = makeBuilding({
      Ticker: 'SL',
      Expertise: 'ELECTRONICS',
      AreaCost: 30,
      Pioneers: 40,
      Recipes: [
        {
          RecipeName: 'WAI',
          DurationMs: 24 * HOUR_MS,
          Inputs: [{ CommodityTicker: 'RAW', Amount: 1 }],
          Outputs: [{ CommodityTicker: 'WAI', Amount: 1 }],
        },
      ],
    });
    const eca = makeBuilding({
      Ticker: 'ECA',
      Expertise: 'ELECTRONICS',
      AreaCost: 35,
      Pioneers: 50,
      Recipes: [
        {
          RecipeName: 'CCD',
          DurationMs: 24 * HOUR_MS,
          Inputs: [{ CommodityTicker: 'WAI', Amount: 1 }],
          Outputs: [{ CommodityTicker: 'CCD', Amount: 1 }],
        },
      ],
    });
    const catalog = [cm, hb1, sto, sl, eca];
    const economics = makeEconomics({ RAW: 10, WAI: 500, CCD: 5000 });
    // Slot #2 in ELECTRONICS is manually edited to produce WAI (not CCD).
    const baseEdits = {
      'ind:ELECTRONICS#2': {
        productionGroups: [
          { buildingTicker: 'SL', count: 8, lines: [{ optionId: 'SL#0:WAI', ratio: 1 }] },
        ],
      },
    };

    const plan2 = planIndustrialChain({
      catalog,
      workforceNeeds: [],
      extractableResources: new Map(),
      economics,
      config: makeConfig({
        targetTicker: 'CCD',
        targets: [{ ticker: 'CCD', baseCount: 2 }],
        defaultExperts: 0,
        minAvgBaseProfit: 0,
        minSingleBaseProfit: 0,
        minStorageDays: 0,
        fillLeftoverWithSto: false,
        baseEdits,
      }),
    });

    const ccdBases = plan2.bases.filter(b => b.producedTickers.includes('CCD'));
    const editedWai = plan2.bases.find(b => b.key === 'ind:ELECTRONICS#2');
    expect(ccdBases).toHaveLength(2);
    expect(editedWai).toBeDefined();
    expect(editedWai!.isManuallyEdited).toBe(true);
    expect(editedWai!.producedTickers).toContain('WAI');
  });
});
