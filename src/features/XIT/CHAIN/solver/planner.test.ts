import { describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import { MAX_BASE_AREA, type ExtractableResourceType } from '../domain/types';
import { createExtractionRecipeOption } from '../domain/recipes';
import { createPackerContext, type PackingTask } from './base-packer';
import { packGroupIntoBases } from './group-packer';
import { applyManualBaseEdit } from './manual-edits';
import { planIndustrialChain } from './pipeline';
import { computeGroupRecipeRatios } from './queue-quantizer';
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

describe('XIT CHAIN solver planner', () => {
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
    expect(elapsed).toBeLessThan(2000);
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
});
