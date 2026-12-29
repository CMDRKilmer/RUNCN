import { describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import {
  DEFAULT_BASE_STORAGE,
  DEFAULT_EXPERTS,
  MAX_BASE_AREA,
  type ChainEconomics,
  type ChainMarketLiquidity,
  type ChainPlannedBase,
  type ExtractableResourceType,
} from './types';
import { calcChainEfficiencyBreakdown, isCorporateHqPlanet } from './efficiency';
import { createExtractionRecipeOption } from './recipes';
import { computeBaseStorage } from './storage';
import { createPackerContext } from '../solver/base-packer';
import { applyManualBaseEdit } from '../solver/manual-edits';
import { planChainWithPlanets, planIndustrialChain } from '../solver/pipeline';
import { evaluateBaseOnPlanet } from '../solver/planet-pool';
import { computeGroupRecipeRatios } from '../solver/queue-quantizer';
import { buildBasePlanForExport } from '../state/export';
import {
  HOUR_MS,
  TEST_CATALOG,
  TEST_RESOURCES,
  TEST_WORKFORCE_NEEDS,
  makeBuilding,
  makeConfig,
  makeEconomics,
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

describe('XIT CHAIN domain', () => {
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
});
