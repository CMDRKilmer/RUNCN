import { describe, expect, it } from 'vitest';
import type { FioBuilding, FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';
import { wfTiers } from '@src/features/XIT/PLAN/plan-housing';
import { computeLandedTotals } from '../domain/economics';
import { calcTotalAddedPermits } from '../domain/efficiency';
import { buildProductionRecipeOptions } from '../domain/recipes';
import {
  DEFAULT_BASE_STORAGE,
  DEFAULT_CHAIN_QUEUE_SLOTS,
  DEFAULT_EXPERTS,
  DEFAULT_MIN_AVG_BASE_PROFIT,
  DEFAULT_MIN_STORAGE_DAYS,
  MAX_BASE_AREA,
  type ChainBaseRealEvaluation,
  type ChainBaseRetrofitPlan,
  type ChainBaseRecipeLine,
  type ChainConfig,
  type ChainEconomics,
  type ChainExistingSite,
  type ChainPlanResult,
  type ChainPlannedBase,
  type ChainRecipeOption,
} from '../domain/types';
import {
  benchmarkSingleRecipe,
  createPackerContext,
  packAndFillSingleBase,
  type PackingTask,
} from './base-packer';
import { packGroupIntoBases } from './group-packer';
import {
  adaptBaseToExistingRetrofitSite,
  applyManualBaseEdit,
  pruneCoveredProductionLines,
  stripCoveredTerminalTargets,
} from './manual-edits';
import {
  computeGroupRecipeRatios,
  findBestIntegerRatios,
  gcdInt,
  quantizeGroupBatches,
} from './queue-quantizer';

const HOUR_MS = 3_600_000;

function makeBuilding(overrides: Partial<FioBuilding> & { Ticker: string }): FioBuilding {
  return {
    Ticker: overrides.Ticker,
    Name: overrides.Name ?? overrides.Ticker,
    Expertise: overrides.Expertise ?? 'GENERAL',
    AreaCost: overrides.AreaCost ?? 25,
    Pioneers: overrides.Pioneers ?? 0,
    Settlers: overrides.Settlers ?? 0,
    Technicians: overrides.Technicians ?? 0,
    Engineers: overrides.Engineers ?? 0,
    Scientists: overrides.Scientists ?? 0,
    BuildingCosts: overrides.BuildingCosts ?? [{ CommodityTicker: 'BSE', Amount: 4 }],
    Recipes: overrides.Recipes ?? [],
  };
}

function makeRecipe(
  name: string,
  hours: number,
  inputs: Record<string, number>,
  outputs: Record<string, number>,
): FioRecipe {
  return {
    RecipeName: name,
    DurationMs: hours * HOUR_MS,
    Inputs: Object.entries(inputs).map(([CommodityTicker, Amount]) => ({
      CommodityTicker,
      Amount,
    })),
    Outputs: Object.entries(outputs).map(([CommodityTicker, Amount]) => ({
      CommodityTicker,
      Amount,
    })),
  };
}

function makeEconomics(
  prices: Record<string, number>,
  masses: Record<string, { weight: number; volume: number }> = {},
): ChainEconomics {
  return {
    getBuyPrice: t => prices[t],
    getSellPrice: t => prices[t],
    getMaterialMass: t => masses[t] ?? { weight: 1, volume: 1 },
  };
}

function makeConfig(overrides: Partial<ChainConfig> = {}): ChainConfig {
  return {
    targetTicker: 'RAT',
    mode: 'profit',
    minAvgBaseProfit: DEFAULT_MIN_AVG_BASE_PROFIT,
    baseStorageWeight: DEFAULT_BASE_STORAGE.weight,
    baseStorageVolume: DEFAULT_BASE_STORAGE.volume,
    minStorageDays: DEFAULT_MIN_STORAGE_DAYS,
    fillLeftoverWithSto: true,
    extractionFactor: 0.5,
    defaultExperts: DEFAULT_EXPERTS,
    allowMiningMerge: true,
    queueSlots: DEFAULT_CHAIN_QUEUE_SLOTS,
    overrides: {},
    stoOverrides: {},
    ...overrides,
  };
}

function makeCatalogAndOptions() {
  const cm = makeBuilding({ Ticker: 'CM', AreaCost: 25, BuildingCosts: [] });
  const sto = makeBuilding({
    Ticker: 'STO',
    AreaCost: 25,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 2 }],
  });
  const hb1 = makeBuilding({
    Ticker: 'HB1',
    AreaCost: 10,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 2 }],
  });
  const hb2 = makeBuilding({
    Ticker: 'HB2',
    AreaCost: 12,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 4 }],
  });
  const hbb = makeBuilding({
    Ticker: 'HBB',
    AreaCost: 12,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 5 }],
  });
  const ratRecipe = makeRecipe('1xGRN=>10xRAT', 4, { GRN: 1 }, { RAT: 10 });
  const fp = makeBuilding({
    Ticker: 'FP',
    Expertise: 'FOOD_INDUSTRIES',
    AreaCost: 19,
    Pioneers: 60,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 6 }],
    Recipes: [ratRecipe],
  });
  const alRecipe = makeRecipe('6xALO=>3xAL', 6, { ALO: 6 }, { AL: 3 });
  const sme = makeBuilding({
    Ticker: 'SME',
    Expertise: 'METALLURGY',
    AreaCost: 30,
    Pioneers: 50,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
    Recipes: [alRecipe],
  });
  const lseRecipe = makeRecipe('2xAL=>1xLSE', 6, { AL: 2 }, { LSE: 1 });
  const pp1 = makeBuilding({
    Ticker: 'PP1',
    Expertise: 'MANUFACTURING',
    AreaCost: 19,
    Pioneers: 60,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 6 }],
    Recipes: [lseRecipe],
  });
  const catalog = [cm, sto, hb1, hb2, hbb, fp, sme, pp1];
  const econ = makeEconomics(
    {
      BSE: 100,
      GRN: 20,
      RAT: 120,
      ALO: 50,
      AL: 400,
      LSE: 1200,
    },
    {
      GRN: { weight: 1, volume: 1 },
      RAT: { weight: 2.5, volume: 2.5 },
      ALO: { weight: 1, volume: 1 },
      AL: { weight: 1, volume: 1 },
      LSE: { weight: 1, volume: 1 },
    },
  );
  const ratOpt = buildProductionRecipeOptions(fp, ratRecipe, 0, econ)[0];
  const alOpt = buildProductionRecipeOptions(sme, alRecipe, 0, econ)[0];
  const lseOpt = buildProductionRecipeOptions(pp1, lseRecipe, 0, econ)[0];
  return { catalog, econ, ratOpt, alOpt, lseOpt, fp, sme, pp1 };
}

describe('XIT CHAIN solver/packer (Phase 2)', () => {
  describe('dynamic maxArea forward packing', () => {
    it('packs single base strictly within 250m² with valid housing and STO', () => {
      const { catalog, econ, ratOpt } = makeCatalogAndOptions();
      const ctx = createPackerContext(
        catalog,
        [],
        econ,
        makeConfig({
          targetTicker: 'RAT',
          defaultExperts: 0,
          minStorageDays: 7,
          fillLeftoverWithSto: true,
        }),
      );
      const task: PackingTask = { option: ratOpt, minDailyOutput: 0, isTarget: true };
      const meta = {
        key: 'ind:FOOD_INDUSTRIES#1',
        index: 0,
        label: '食品工业',
        industry: 'FOOD_INDUSTRIES',
        isHybridMining: false,
        cogcIndustry: 'FOOD_INDUSTRIES',
        experts: {},
      };

      const base500 = packAndFillSingleBase(ctx, [task], meta, 'output')!;
      const base250 = packAndFillSingleBase(ctx, [task], meta, 'output', {
        maxArea: 250,
        permitBaseline: 1,
      })!;

      expect(base500).toBeDefined();
      expect(base250).toBeDefined();
      expect(base500.maxArea).toBe(MAX_BASE_AREA);
      expect(base250.maxArea).toBe(250);
      expect(base250.area).toBeLessThanOrEqual(250);
      expect(base250.production[0].count).toBeGreaterThan(0);
      expect(base250.production[0].count).toBeLessThan(base500.production[0].count);
      for (const tier of wfTiers) {
        expect(base250.providedWorkforce[tier]).toBeGreaterThanOrEqual(
          base250.requiredWorkforce[tier],
        );
      }
      // 必须计入 STO 满足仓储周期且不超出 250m²
      expect(base250.stoCount).toBeGreaterThanOrEqual(1);
      expect(base250.storage.meetsTargetCycle).toBe(true);
      const calcArea =
        ctx.coreArea +
        base250.production.reduce((s, g) => s + g.building.AreaCost * g.count, 0) +
        base250.housing.reduce((s, h) => s + h.area, 0) +
        base250.stoArea;
      expect(base250.area).toBe(calcArea);
    });

    it('splits demand across multiple bases in packGroupIntoBases when constrained to 250m²', () => {
      const { catalog, econ, ratOpt } = makeCatalogAndOptions();
      const ctx = createPackerContext(
        catalog,
        [],
        econ,
        makeConfig({
          targetTicker: 'RAT',
          defaultExperts: 0,
          minStorageDays: 7,
          fillLeftoverWithSto: true,
        }),
      );
      // 9 台 FP（无 CoGC 约 540 RAT/日）：500m² 一座基地装得下，250m² 必须正向拆成 >=2 座基地
      const demand = 600;
      const tasks: PackingTask[] = [{ option: ratOpt, minDailyOutput: demand, isTarget: true }];
      const baseOpts = {
        groupKey: 'ind:FOOD_INDUSTRIES',
        labelPrefix: '食品工业',
        industry: 'FOOD_INDUSTRIES',
        isHybridMining: false,
        cogcIndustry: '',
        experts: {},
        expandMode: 'profit' as const,
        startIndex: 0,
      };

      const bases500 = packGroupIntoBases(ctx, tasks, baseOpts);
      const bases250 = packGroupIntoBases(ctx, tasks, {
        ...baseOpts,
        siteSpec: { planetId: 'RET-250a', resourceFactors: {}, maxArea: 250 },
      });

      expect(bases500).toHaveLength(1);
      expect(bases500[0].area).toBeLessThanOrEqual(500);
      expect(bases250.length).toBeGreaterThanOrEqual(2);
      let totalRat = 0;
      for (const b of bases250) {
        expect(b.maxArea).toBe(250);
        expect(b.area).toBeLessThanOrEqual(250);
        for (const tier of wfTiers) {
          expect(b.providedWorkforce[tier]).toBeGreaterThanOrEqual(b.requiredWorkforce[tier]);
        }
        totalRat += b.production[0].lines[0].dailyNetOutput;
      }
      expect(totalRat).toBeGreaterThanOrEqual(demand - 1e-4);

      // 验证缓存不会在 250m² 与 500m² 之间串用
      const bases250ViaMaxArea = packGroupIntoBases(ctx, tasks, { ...baseOpts, maxArea: 250 });
      expect(bases250ViaMaxArea.length).toBe(bases250.length);
      expect(bases250ViaMaxArea.every(b => b.area <= 250 && b.maxArea === 250)).toBe(true);
    });

    it('benchmarks single recipes with dynamic maxArea without cache collision', () => {
      const { catalog, econ, ratOpt } = makeCatalogAndOptions();
      const ctx = createPackerContext(
        catalog,
        [],
        econ,
        makeConfig({ defaultExperts: 0, minStorageDays: 0 }),
      );
      const b500Fast = benchmarkSingleRecipe(ctx, ratOpt, undefined, false);
      const b250Fast = benchmarkSingleRecipe(ctx, ratOpt, undefined, false, {
        maxArea: 250,
        permitBaseline: 1,
      });
      const b250Exact = benchmarkSingleRecipe(ctx, ratOpt, undefined, true, {
        maxArea: 250,
        permitBaseline: 1,
      });

      expect(b250Fast.fullBaseArea).toBeLessThanOrEqual(250);
      expect(b250Fast.fullBaseBuildings).toBeLessThan(b500Fast.fullBaseBuildings);
      expect(b250Exact.fullBaseArea).toBeLessThanOrEqual(250);
      expect(b250Exact.fullBaseBuildings).toBeGreaterThan(0);
    });
  });

  describe('pruneCoveredProductionLines and stripCoveredTerminalTargets', () => {
    it('prunes covered terminal lines cleanly without faking isManuallyEdited or editWarnings', () => {
      const { catalog, econ, alOpt, lseOpt } = makeCatalogAndOptions();
      const ctx = createPackerContext(
        catalog,
        [],
        econ,
        makeConfig({
          targetTicker: 'LSE',
          defaultExperts: 5,
          minStorageDays: 0,
          fillLeftoverWithSto: false,
        }),
      );
      const mixed = packAndFillSingleBase(
        ctx,
        [
          { option: alOpt, minDailyOutput: 20, isTarget: false },
          { option: lseOpt, minDailyOutput: 10, isTarget: true },
        ],
        {
          key: 'ind:METALLURGY#1',
          index: 0,
          label: '冶金',
          industry: 'METALLURGY',
          isHybridMining: false,
          cogcIndustry: 'MANUFACTURING',
          experts: { METALLURGY: 3, MANUFACTURING: 2 },
        },
        'profit',
      )!;
      expect(mixed.producedTickers).toEqual(expect.arrayContaining(['AL', 'LSE']));
      expect(mixed.isManuallyEdited).toBeFalsy();

      const pruned = pruneCoveredProductionLines(ctx, mixed, new Set(['LSE']))!;
      expect(pruned).toBeDefined();
      expect(pruned.producedTickers).toEqual(['AL']);
      expect(pruned.isManuallyEdited).toBeFalsy();
      expect(pruned.isManuallyEdited).not.toBe(true);
      expect(pruned.editWarnings).toBeUndefined();
      // 剥离 MANUFACTURING 产线后，CoGC 和专家自动收窄到保留的 METALLURGY
      expect(pruned.cogcIndustry).toBe('METALLURGY');
      expect(pruned.experts).toEqual({ METALLURGY: 3 });

      // 若全部产线均已被覆盖，则整座基地被剥离
      expect(pruneCoveredProductionLines(ctx, mixed, new Set(['AL', 'LSE']))).toBeUndefined();

      // stripCoveredTerminalTargets 保留已手动编辑的基地且不改动它
      const manualBase = applyManualBaseEdit(ctx, mixed, { stoCount: 1 });
      expect(manualBase.isManuallyEdited).toBe(true);
      const stripped = stripCoveredTerminalTargets(ctx, [mixed, manualBase], new Set(['LSE']));
      expect(stripped).toHaveLength(2);
      expect(stripped[0].producedTickers).toEqual(['AL']);
      expect(stripped[0].isManuallyEdited).toBeFalsy();
      expect(stripped[0].editWarnings).toBeUndefined();
      expect(stripped[1]).toBe(manualBase);
      expect(stripped[1].producedTickers).toEqual(expect.arrayContaining(['AL', 'LSE']));
    });
  });

  describe('adaptBaseToExistingRetrofitSite', () => {
    function makeExistingSite(
      area: number,
      buildings: { ticker: string; count: number; areaEach: number; moduleType?: string }[],
    ): ChainExistingSite {
      const normalized = buildings.map(b => ({
        ticker: b.ticker,
        moduleType: b.moduleType ?? (b.ticker === 'CM' ? 'CORE' : 'HABITATION'),
        count: b.count,
        area: b.count * b.areaEach,
        avgCondition: 1,
        platforms: Array.from({ length: b.count }, (_, idx) => ({
          id: `${b.ticker}-${idx}`,
          ticker: b.ticker,
          moduleType: b.moduleType ?? (b.ticker === 'CM' ? 'CORE' : 'HABITATION'),
          area: b.areaEach,
          condition: 1,
          reclaimableMaterials: {},
        })),
      }));
      return {
        siteId: 'site-1',
        planetId: 'AA-001a',
        area,
        usedArea: normalized.reduce((s, b) => s + b.area, 0),
        investedPermits: 1,
        maximumPermits: 3,
        buildings: normalized,
        cogcIndustries: ['FOOD_INDUSTRIES'],
        resources: [],
      };
    }

    it('preserves existing habs and STOs strictly within site area limit', () => {
      const { catalog, econ, ratOpt } = makeCatalogAndOptions();
      const ctx = createPackerContext(
        catalog,
        [],
        econ,
        makeConfig({
          targetTicker: 'RAT',
          defaultExperts: 0,
          minStorageDays: 0,
          fillLeftoverWithSto: false,
        }),
      );
      // 构造一座 250m² 基地：5x FP (95m², 300 Pio) + CM (25m²) + 3x HB1 (30m²) = 150m², 0 STO
      const planned = packAndFillSingleBase(
        ctx,
        [{ option: ratOpt, minDailyOutput: 10, isTarget: true }],
        {
          key: 'ind:FOOD_INDUSTRIES#1',
          index: 0,
          label: '食品工业',
          industry: 'FOOD_INDUSTRIES',
          isHybridMining: false,
          cogcIndustry: 'FOOD_INDUSTRIES',
          experts: {},
          maxArea: 250,
        },
        'profit',
      )!;
      // 手动缩成 3x FP (57m², 180 Pio) + CM (25m²) + 2x HB1 (20m²) = 102m², 0 STO
      const compact = applyManualBaseEdit(ctx, planned, {
        buildingCounts: { FP: 3 },
        stoCount: 0,
      });
      const autoBase: ChainPlannedBase = {
        ...compact,
        isManuallyEdited: false,
        editWarnings: undefined,
      };
      // 现有基地（250m²）已有 3x HBB (36m², 225 Pio + 225 Set，足够 180 Pio) 与 8x STO (200m²)
      // 可用 STO 剩余面积 = 250 - (25 + 57 + 36) = 132m² => 最多保留 floor(132 / 25) = 5 个 STO
      const existing = makeExistingSite(250, [
        { ticker: 'CM', count: 1, areaEach: 25, moduleType: 'CORE' },
        { ticker: 'HBB', count: 3, areaEach: 12, moduleType: 'HABITATION' },
        { ticker: 'STO', count: 8, areaEach: 25, moduleType: 'STORAGE' },
      ]);

      const adapted = adaptBaseToExistingRetrofitSite(ctx, autoBase, existing);
      expect(adapted.maxArea).toBe(250);
      expect(adapted.area).toBeLessThanOrEqual(250);
      expect(adapted.housing).toEqual([{ ticker: 'HBB', count: 3, area: 36 }]);
      expect(adapted.stoCount).toBe(5);
      expect(adapted.area).toBe(25 + 57 + 36 + 5 * 25);
    });

    it('tops up deficit housing incrementally without demolishing existing habs when area permits', () => {
      const { catalog, econ, ratOpt } = makeCatalogAndOptions();
      const ctx = createPackerContext(
        catalog,
        [],
        econ,
        makeConfig({
          targetTicker: 'RAT',
          defaultExperts: 0,
          minStorageDays: 0,
          fillLeftoverWithSto: false,
        }),
      );
      const planned = packAndFillSingleBase(
        ctx,
        [{ option: ratOpt, minDailyOutput: 10, isTarget: true }],
        {
          key: 'ind:FOOD_INDUSTRIES#1',
          index: 0,
          label: '食品工业',
          industry: 'FOOD_INDUSTRIES',
          isHybridMining: false,
          cogcIndustry: 'FOOD_INDUSTRIES',
          experts: {},
          maxArea: 250,
        },
        'profit',
      )!;
      // 3x FP => 180 Pio
      const compact = applyManualBaseEdit(ctx, planned, {
        buildingCounts: { FP: 3 },
        stoCount: 0,
      });
      const autoBase: ChainPlannedBase = {
        ...compact,
        isManuallyEdited: false,
        editWarnings: undefined,
      };
      // 现有基地仅有 1x HBB (75 Pio)，缺口 105 Pio => 保留 1x HBB 并补建 2x HB1 (200 Pio)
      const existing = makeExistingSite(250, [
        { ticker: 'CM', count: 1, areaEach: 25, moduleType: 'CORE' },
        { ticker: 'HBB', count: 1, areaEach: 12, moduleType: 'HABITATION' },
      ]);

      const adapted = adaptBaseToExistingRetrofitSite(ctx, autoBase, existing);
      expect(adapted.area).toBeLessThanOrEqual(250);
      const byHab = Object.fromEntries(adapted.housing.map(h => [h.ticker, h.count]));
      expect(byHab.HBB).toBe(1);
      expect(byHab.HB1).toBe(2);
      expect(adapted.providedWorkforce.Pioneers).toBeGreaterThanOrEqual(180);
    });
  });

  describe('queue-quantizer', () => {
    it('computes gcdInt across positive, zero, and negative inputs', () => {
      expect(gcdInt(12, 18)).toBe(6);
      expect(gcdInt(7, 13)).toBe(1);
      expect(gcdInt(0, 5)).toBe(5);
      expect(gcdInt(0, 0)).toBe(1);
      expect(gcdInt(-15, 25)).toBe(5);
    });

    it('respects queue slot limits and feasibility predicates in findBestIntegerRatios', () => {
      expect(findBestIntegerRatios([0.25, 0.75], 20)).toEqual([1, 3]);
      expect(findBestIntegerRatios([0.5, 0.5], 1)).toBeUndefined();
      // 限制总槽位 <= 5，同时要求第 1 项占比至少 0.6
      const constrained = findBestIntegerRatios(
        [0.55, 0.45],
        5,
        counts => counts[0] / (counts[0] + counts[1]) >= 0.6,
      );
      expect(constrained).toEqual([3, 2]);
      expect(constrained!.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(5);
    });

    it('quantizes group batches under queue slot cap and falls back safely when floors are infeasible', () => {
      const metrics = [
        { bpb: 6, task: { option: { recipe: { DurationMs: 4 * HOUR_MS } } } },
        { bpb: 6, task: { option: { recipe: { DurationMs: 4 * HOUR_MS } } } },
      ];
      // 2 台建筑满载（共 12 批/日），目标比例 1:3（3 批与 9 批）
      const quantized = quantizeGroupBatches(metrics, [3.02, 8.98], [2.9, 8.8], 2, 1, 0, 10);
      expect(quantized[0]).toBeCloseTo(3, 5);
      expect(quantized[1]).toBeCloseTo(9, 5);

      // 槽位上限仅为 3，无法表达满足极高不平衡下限（1.0 与 11.0）的整数比 -> 安全回退原始批次
      const fallback = quantizeGroupBatches(metrics, [1, 11], [1, 11], 2, 1, 0, 3);
      expect(fallback).toEqual([1, 11]);
    });

    it('reduces computeGroupRecipeRatios by GCD and caps total slots', () => {
      const fakeLine = (dailyBatches: number): ChainBaseRecipeLine => ({
        option: {} as ChainRecipeOption,
        dailyBatches,
        dailyNetOutput: dailyBatches,
        requiredDailyOutput: 0,
        orderShare: 0,
      });
      expect(computeGroupRecipeRatios([fakeLine(10), fakeLine(20)], 20)).toEqual([1, 2]);
      expect(computeGroupRecipeRatios([fakeLine(0), fakeLine(15)], 20)).toEqual([0, 1]);
      expect(computeGroupRecipeRatios([fakeLine(0), fakeLine(0)], 20)).toEqual([1, 1]);
      const capped = computeGroupRecipeRatios([fakeLine(1), fakeLine(50)], 8);
      expect(capped.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(8);
      expect(capped[0]).toBeGreaterThanOrEqual(1);
    });
  });

  describe('Phase 1 domain review fixes', () => {
    it('guards plain-record lookups in calcTotalAddedPermits against prototype-chain keys', () => {
      const added = calcTotalAddedPermits(
        [
          { key: 'toString', area: 500 },
          { key: 'constructor', planetId: 'valueOf', area: 500 },
        ],
        {},
        {},
      );
      // 原型链键不得误命中，两座 500m² 新基地各需 1 张许可
      expect(added).toBe(2);
    });

    it('uses retrofit net material cost per matched base in computeLandedTotals even in hybrid (non-retrofit) mode', () => {
      const { catalog, econ, ratOpt } = makeCatalogAndOptions();
      const ctx = createPackerContext(
        catalog,
        [],
        econ,
        makeConfig({ targetTicker: 'RAT', planMode: 'new', defaultExperts: 0, minStorageDays: 0 }),
      );
      const base1 = packAndFillSingleBase(
        ctx,
        [{ option: ratOpt, minDailyOutput: 10, isTarget: true }],
        {
          key: 'ind:FOOD_INDUSTRIES#1',
          index: 0,
          label: '食品工业 #1',
          industry: 'FOOD_INDUSTRIES',
          isHybridMining: false,
          cogcIndustry: 'FOOD_INDUSTRIES',
          experts: {},
        },
        'profit',
      )!;
      const base2: ChainPlannedBase = {
        ...base1,
        key: 'ind:FOOD_INDUSTRIES#2',
        index: 1,
        label: '食品工业 #2',
      };
      const plan = {
        targetTicker: 'RAT',
        targetTickers: ['RAT'],
        targetDailyOutputs: { RAT: 200 },
        bases: [base1, base2],
        nodes: [],
        alternatives: [],
        selectedRouteId: 'r1',
        targetDailyOutput: 200,
        totalDailyProfit: 40_000,
        avgBaseProfit: 20_000,
        minBaseProfit: 20_000,
        meetsProfitThreshold: true,
        meetsSingleBaseProfitThreshold: true,
        totalBuildCost: 200_000,
        paybackDays: 5,
        minStorageCycleDays: 10,
        netPurchases: [],
        workforcePurchases: [],
        netSales: [],
        marketWarnings: [],
        unpricedTickers: [],
        cyclesDetected: [],
      } as ChainPlanResult;
      const mkEval = (planetId: string, buildCost: number): ChainBaseRealEvaluation => ({
        planetId,
        revenue: 25_000,
        materialCost: 4_000,
        workforceCost: 0,
        dailyProfit: 20_000,
        effectiveDailyProfit: 20_000,
        margin: 0.8,
        profitPerArea: 40,
        profitDelta: 0,
        dailyProductionFee: 0,
        productionFees: [],
        dailyRepairs: 1_000,
        buildCost,
        buildCostDelta: 0,
        paybackDays: buildCost / 20_000,
        netFlows: new Map([['RAT', 100]]),
        storage: base1.storage,
        resourceFactors: {},
        usedRealFactors: false,
        fertilityFactor: 1,
        cogcMatched: true,
      });
      const evalMap = new Map<string, ChainBaseRealEvaluation>([
        [base1.key, mkEval('AA-001a', 100_000)],
        [base2.key, mkEval('BB-002a', 120_000)],
      ]);

      // 混合规划（planMode: 'new'）：base1 匹配既有改造计划（仅净需 50 个 BSE = 5,000），base2 为新建基地（120,000）
      const retrofitPlans = new Map<string, Pick<ChainBaseRetrofitPlan, 'isNewBase' | 'materials'>>(
        [
          [
            base1.key,
            {
              isNewBase: false,
              materials: { build: { BSE: 80 }, reclaim: { BSE: 30 }, net: { BSE: 50, AL: -10 } },
            },
          ],
          [
            base2.key,
            {
              isNewBase: true,
              materials: { build: { BSE: 1200 }, reclaim: {}, net: { BSE: 1200 } },
            },
          ],
        ],
      );
      const hybridCfg = makeConfig({
        targetTicker: 'RAT',
        planMode: 'new',
        existingSiteIds: ['site-1'],
        allowNewBases: true,
      });
      const hybridTotals = computeLandedTotals(plan, evalMap, econ, hybridCfg, retrofitPlans)!;
      expect(hybridTotals.buildCost).toBe(5_000 + 120_000);
      expect(hybridTotals.paybackDays).toBeCloseTo(125_000 / hybridTotals.dailyProfit, 6);

      // 传入 Map<string, number> 时，仅命中改造成本的基地取改造成本，未命中的新建基地回落到 ev.buildCost
      const partialCostMap = new Map<string, number>([[base1.key, 0]]);
      const hybridNumMapTotals = computeLandedTotals(
        plan,
        evalMap,
        econ,
        hybridCfg,
        partialCostMap,
      )!;
      expect(hybridNumMapTotals.buildCost).toBe(120_000);

      // 纯零净投入改造（即使未设 planMode: 'retrofit'）应返回 buildCost = 0, paybackDays = 0
      const allZeroRetrofit = new Map<
        string,
        Pick<ChainBaseRetrofitPlan, 'isNewBase' | 'materials'>
      >([
        [
          base1.key,
          { isNewBase: false, materials: { build: {}, reclaim: { BSE: 10 }, net: { BSE: -10 } } },
        ],
        [base2.key, { isNewBase: false, materials: { build: {}, reclaim: {}, net: {} } }],
      ]);
      const zeroTotals = computeLandedTotals(plan, evalMap, econ, hybridCfg, allZeroRetrofit)!;
      expect(zeroTotals.buildCost).toBe(0);
      expect(zeroTotals.paybackDays).toBe(0);
    });
  });
});
