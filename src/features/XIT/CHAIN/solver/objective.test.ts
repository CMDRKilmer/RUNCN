import { describe, expect, it } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { ChainEconomics, ChainPlannedBase, ChainRecipeOption } from '../domain/types';
import {
  compareBaseSets,
  comparePlanMetrics,
  DEFAULT_SITE_SCORE_WEIGHTS,
  scoreBaseSetUnified,
  scoreSiteCandidate,
  type PlanMetrics,
  type PlanObjectiveConfig,
} from './objective';
import {
  buildTerminalVerticalBundles,
  bundleVerticalComponents,
  calcVerticalSelfMakeMargin,
  collectVerticalTerminalIntermediates,
  compileVerticalBundle,
  isComponentVerticalBundle,
  isTerminalVerticalBundle,
  toVerticalBundleTasks,
  topoSortRecipes,
  walkVerticalDeps,
  type VerticalBundleTask,
} from './vertical-bundles';

const HOUR_MS = 3_600_000;

function makeBuilding(
  ticker: string,
  areaCost: number,
  expertise: string,
  pioneers = 50,
): FioBuilding {
  return {
    Ticker: ticker,
    Name: ticker,
    AreaCost: areaCost,
    Expertise: expertise,
    Pioneers: pioneers,
    Settlers: 0,
    Technicians: 0,
    Engineers: 0,
    Scientists: 0,
    BuildingCosts: [],
    Recipes: [],
  };
}

function makeOption(params: {
  id: string;
  outputTicker: string;
  building: FioBuilding;
  inputs?: { CommodityTicker: string; Amount: number }[];
  outputAmount?: number;
  durationHours?: number;
  isExtraction?: boolean;
}): ChainRecipeOption {
  const outputAmount = params.outputAmount ?? 10;
  const inputs = params.inputs ?? [];
  return {
    id: params.id,
    outputTicker: params.outputTicker,
    building: params.building,
    recipe: {
      RecipeName: params.id,
      DurationMs: (params.durationHours ?? 6) * HOUR_MS,
      Inputs: inputs,
      Outputs: [{ CommodityTicker: params.outputTicker, Amount: outputAmount }],
    },
    recipeIdx: 0,
    isExtraction: params.isExtraction ?? false,
    expertise: params.building.Expertise ?? 'GENERAL',
    netOutput: outputAmount,
    isMultiOutput: false,
    isByproduct: false,
    primaryOutputTicker: params.outputTicker,
    outputValueShare: 1,
    consumesRawResources: [],
  };
}

function makeSimpleBase(params: {
  key: string;
  dailyProfit: number;
  netFlows?: [string, number][];
  dailyRepairs?: number;
  option?: ChainRecipeOption;
  dailyNetOutput?: number;
  isTerminal?: boolean;
}): ChainPlannedBase {
  const bld = params.option?.building ?? makeBuilding('PP1', 19, 'MANUFACTURING');
  return {
    key: params.key,
    index: 0,
    label: params.key,
    industry: 'MANUFACTURING',
    industries: ['MANUFACTURING'],
    isHybridMining: false,
    cogcIndustry: 'MANUFACTURING',
    experts: {},
    area: 450,
    maxArea: 500,
    production: params.option
      ? [
          {
            building: bld,
            count: 10,
            efficiency: 1.25,
            fertilityFactor: 1,
            lines: [
              {
                option: params.option,
                dailyBatches: 10,
                dailyNetOutput: params.dailyNetOutput ?? 100,
                requiredDailyOutput: params.dailyNetOutput ?? 100,
                orderShare: 1,
              },
            ],
          },
        ]
      : [],
    housing: [],
    stoCount: 0,
    stoArea: 0,
    requiredWorkforce: { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
    providedWorkforce: { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
    billedWorkforce: {},
    workforceConsumption: {},
    revenue: Math.max(0, params.dailyProfit),
    materialCost: 0,
    workforceCost: 0,
    dailyRepairs: params.dailyRepairs ?? 0,
    dailyProfit: params.dailyProfit,
    buildCost: 1_000_000,
    paybackDays: params.dailyProfit > 0 ? 1_000_000 / params.dailyProfit : undefined,
    netFlows: new Map(params.netFlows ?? [['RAT', Math.max(0, params.dailyProfit / 100)]]),
    storage: {
      capacityWeight: 1500,
      capacityVolume: 1500,
      importWeight: 0,
      importVolume: 0,
      exportWeight: 0,
      exportVolume: 0,
      cycleDays: 30,
      fillDays: 30,
      cycleLimiting: 't',
      fillLimiting: 't',
      stoCount: 0,
      meetsTargetCycle: true,
    },
    extractsResources: [],
    plannedResourceFactors: {},
    hasFarming: false,
    isTerminal: params.isTerminal,
    producedTickers: params.option ? [params.option.outputTicker] : ['RAT'],
  };
}

function makeEcon(prices: Record<string, number>): ChainEconomics {
  return {
    getBuyPrice: t => prices[t],
    getSellPrice: t => prices[t],
    getMaterialMass: () => ({ weight: 1, volume: 1 }),
  };
}

describe('solver/objective', () => {
  describe('comparePlanMetrics', () => {
    const baseCfg: PlanObjectiveConfig = {
      mode: 'profit',
      minAvgBaseProfit: 100_000,
      minSingleBaseProfit: 50_000,
    };

    it('prefers non-empty plans over empty plans', () => {
      const empty: PlanMetrics = {
        baseCount: 0,
        effectiveDailyProfit: 0,
        avgBaseProfit: 0,
        minBaseProfit: 0,
        targetDailyOutput: 0,
      };
      const nonEmpty: PlanMetrics = {
        baseCount: 1,
        effectiveDailyProfit: 10_000,
        avgBaseProfit: 10_000,
        minBaseProfit: 10_000,
        targetDailyOutput: 10,
      };
      expect(comparePlanMetrics(nonEmpty, empty, baseCfg)).toBeGreaterThan(0);
      expect(comparePlanMetrics(empty, nonEmpty, baseCfg)).toBeLessThan(0);
      expect(comparePlanMetrics(empty, empty, baseCfg)).toBe(0);
    });

    it('enforces maxBaseBudget ahead of profit and prefers fewer excess bases', () => {
      const cfg: PlanObjectiveConfig = { ...baseCfg, maxBaseBudget: 2 };
      const fitsBudget: PlanMetrics = {
        baseCount: 2,
        effectiveDailyProfit: 240_000,
        avgBaseProfit: 120_000,
        minBaseProfit: 110_000,
        targetDailyOutput: 100,
      };
      const exceedsBy1: PlanMetrics = {
        baseCount: 3,
        effectiveDailyProfit: 600_000,
        avgBaseProfit: 200_000,
        minBaseProfit: 180_000,
        targetDailyOutput: 300,
      };
      const exceedsBy2: PlanMetrics = {
        baseCount: 4,
        effectiveDailyProfit: 900_000,
        avgBaseProfit: 225_000,
        minBaseProfit: 200_000,
        targetDailyOutput: 400,
      };

      expect(comparePlanMetrics(fitsBudget, exceedsBy1, cfg)).toBeGreaterThan(0);
      expect(comparePlanMetrics(exceedsBy1, exceedsBy2, cfg)).toBeGreaterThan(0);
      expect(comparePlanMetrics(exceedsBy2, fitsBudget, cfg)).toBeLessThan(0);
    });

    it('ranks higher effectiveDailyProfit strictly above verticalIntermediateCount when both meet thresholds', () => {
      const higherProfitNoVertical: PlanMetrics = {
        baseCount: 3,
        effectiveDailyProfit: 520_000,
        avgBaseProfit: 173_333,
        minBaseProfit: 120_000,
        targetDailyOutput: 200,
        verticalIntermediateCount: 0,
      };
      const lowerProfitWithVertical: PlanMetrics = {
        baseCount: 3,
        effectiveDailyProfit: 410_000,
        avgBaseProfit: 136_666,
        minBaseProfit: 120_000,
        targetDailyOutput: 200,
        verticalIntermediateCount: 3,
      };

      expect(
        comparePlanMetrics(higherProfitNoVertical, lowerProfitWithVertical, baseCfg),
      ).toBeGreaterThan(0);
      expect(
        comparePlanMetrics(lowerProfitWithVertical, higherProfitNoVertical, baseCfg),
      ).toBeLessThan(0);
    });

    it('uses avgBaseProfit -> fewer bases -> verticalIntermediateCount strictly as tie-breakers', () => {
      const baseA: PlanMetrics = {
        baseCount: 2,
        effectiveDailyProfit: 300_000,
        avgBaseProfit: 150_000,
        minBaseProfit: 140_000,
        targetDailyOutput: 100,
        verticalIntermediateCount: 0,
      };
      const moreBasesSameProfit: PlanMetrics = {
        baseCount: 3,
        effectiveDailyProfit: 300_000,
        avgBaseProfit: 100_000,
        minBaseProfit: 100_000,
        targetDailyOutput: 100,
        verticalIntermediateCount: 2,
      };
      const tiedProfitAndAvgMoreVertical: PlanMetrics = {
        ...baseA,
        verticalIntermediateCount: 2,
      };

      expect(comparePlanMetrics(baseA, moreBasesSameProfit, baseCfg)).toBeGreaterThan(0);
      expect(comparePlanMetrics(tiedProfitAndAvgMoreVertical, baseA, baseCfg)).toBeGreaterThan(0);
    });

    it('ranks threshold satisfaction and violation/deficit reduction consistently', () => {
      const meets: PlanMetrics = {
        baseCount: 2,
        effectiveDailyProfit: 210_000,
        avgBaseProfit: 105_000,
        minBaseProfit: 80_000,
        targetDailyOutput: 100,
      };
      const oneViolation: PlanMetrics = {
        baseCount: 3,
        effectiveDailyProfit: 400_000,
        avgBaseProfit: 133_333,
        minBaseProfit: 30_000,
        baseProfits: [200_000, 170_000, 30_000],
        targetDailyOutput: 200,
      };
      const twoViolations: PlanMetrics = {
        baseCount: 3,
        effectiveDailyProfit: 450_000,
        avgBaseProfit: 150_000,
        minBaseProfit: 40_000,
        baseProfits: [370_000, 40_000, 40_000],
        targetDailyOutput: 200,
      };

      expect(comparePlanMetrics(meets, oneViolation, baseCfg)).toBeGreaterThan(0);
      expect(comparePlanMetrics(oneViolation, twoViolations, baseCfg)).toBeGreaterThan(0);
    });

    it('uses targetDailyOutput as primary objective in output mode', () => {
      const outputCfg: PlanObjectiveConfig = { ...baseCfg, mode: 'output' };
      const moreOutput: PlanMetrics = {
        baseCount: 2,
        effectiveDailyProfit: 220_000,
        avgBaseProfit: 110_000,
        minBaseProfit: 100_000,
        targetDailyOutput: 500,
      };
      const moreProfitLessOutput: PlanMetrics = {
        baseCount: 2,
        effectiveDailyProfit: 380_000,
        avgBaseProfit: 190_000,
        minBaseProfit: 180_000,
        targetDailyOutput: 350,
      };
      expect(comparePlanMetrics(moreOutput, moreProfitLessOutput, outputCfg)).toBeGreaterThan(0);
    });
  });

  describe('scoreBaseSetUnified & compareBaseSets', () => {
    it('agrees with comparePlanMetrics on base budget and profit', () => {
      const econ = makeEcon({ RAT: 100 });
      const b1 = makeSimpleBase({
        key: 'ind:FP#1',
        dailyProfit: 150_000,
        netFlows: [['RAT', 1500]],
      });
      const b2 = makeSimpleBase({
        key: 'ind:FP#2',
        dailyProfit: 140_000,
        netFlows: [['RAT', 1400]],
      });
      const b3 = makeSimpleBase({
        key: 'ind:FP#3',
        dailyProfit: 130_000,
        netFlows: [['RAT', 1300]],
      });
      const opts = {
        targetTickers: new Set(['RAT']),
        economics: econ,
        minAvgBaseProfit: 100_000,
        minSingleBaseProfit: 50_000,
        maxBaseBudget: 2,
      };

      expect(compareBaseSets([b1, b2], [b1, b2, b3], opts)).toBeGreaterThan(0);
      expect(scoreBaseSetUnified([b1, b2], opts)).toBeGreaterThan(
        scoreBaseSetUnified([b1, b2, b3], opts),
      );
      expect(scoreBaseSetUnified([], opts)).toBe(-Infinity);
    });
  });

  describe('scoreSiteCandidate', () => {
    it('lets CapEx savings break ties in favor of retrofit when daily profit is comparable', () => {
      const existing = scoreSiteCandidate({
        effectiveDailyProfit: 150_000,
        referenceNewBuildCost: 2_000_000,
        candidateNetBuildCost: 175_000,
        cxJumps: 2,
        isExistingSite: true,
      });
      const newPlanet = scoreSiteCandidate({
        effectiveDailyProfit: 150_000,
        referenceNewBuildCost: 2_000_000,
        candidateNetBuildCost: 2_000_000,
        cxJumps: 2,
        isExistingSite: false,
      });

      expect(existing.capexSavings).toBe(1_825_000);
      expect(existing.capexTiebreakBonus).toBeCloseTo(
        1_825_000 / DEFAULT_SITE_SCORE_WEIGHTS.capexTiebreakDays,
        6,
      );
      expect(newPlanet.capexSavings).toBe(0);
      expect(existing.score).toBeGreaterThan(newPlanet.score);
    });

    it('lets meaningfully higher daily profit beat retrofit CapEx savings', () => {
      const inferiorExisting = scoreSiteCandidate({
        effectiveDailyProfit: 110_000,
        referenceNewBuildCost: 2_000_000,
        candidateNetBuildCost: 0,
        cxJumps: 2,
        isExistingSite: true,
      });
      const betterNew = scoreSiteCandidate({
        effectiveDailyProfit: 145_000,
        referenceNewBuildCost: 2_000_000,
        candidateNetBuildCost: 2_000_000,
        cxJumps: 2,
        isExistingSite: false,
      });

      expect(betterNew.score).toBeGreaterThan(inferiorExisting.score);
    });

    it('deducts local production fee and applies consistent jump penalties', () => {
      const lowFeeNear = scoreSiteCandidate({
        effectiveDailyProfit: 120_000,
        dailyProductionFee: 500,
        referenceNewBuildCost: 1_000_000,
        candidateNetBuildCost: 1_000_000,
        cxJumps: 1,
        chainAvgJumps: 0,
        terminalJumps: 0,
        hasTerminalAnchor: true,
      });
      const highFeeFar = scoreSiteCandidate({
        effectiveDailyProfit: 120_000,
        dailyProductionFee: 4_000,
        referenceNewBuildCost: 1_000_000,
        candidateNetBuildCost: 1_000_000,
        cxJumps: 6,
        chainAvgJumps: 4,
        terminalJumps: 5,
        hasTerminalAnchor: true,
      });

      expect(lowFeeNear.netDailyProfit).toBe(119_500);
      expect(highFeeFar.netDailyProfit).toBe(116_000);
      expect(highFeeFar.jumpPenalty).toBeGreaterThan(lowFeeNear.jumpPenalty);
      expect(lowFeeNear.score).toBeGreaterThan(highFeeFar.score);
    });

    it('penalizes zero free plots for new candidates but not for existing sites', () => {
      const newZeroPlots = scoreSiteCandidate({
        effectiveDailyProfit: 100_000,
        referenceNewBuildCost: 1_000_000,
        candidateNetBuildCost: 1_000_000,
        cxJumps: 2,
        isExistingSite: false,
        freePlots: 0,
      });
      const existingZeroPlots = scoreSiteCandidate({
        effectiveDailyProfit: 100_000,
        referenceNewBuildCost: 1_000_000,
        candidateNetBuildCost: 1_000_000,
        cxJumps: 2,
        isExistingSite: true,
        freePlots: 0,
      });
      expect(existingZeroPlots.score - newZeroPlots.score).toBe(
        DEFAULT_SITE_SCORE_WEIGHTS.noFreePlotsPenalty,
      );
    });
  });
});

describe('solver/vertical-bundles', () => {
  it('builds typed terminal bundles and component bundles without vcomp: prefix reliance', () => {
    const pp1 = makeBuilding('PP1', 19, 'MANUFACTURING');
    const pp2 = makeBuilding('PP2', 19, 'MANUFACTURING');
    const rawOpt = makeOption({
      id: 'PP1#0:MID',
      outputTicker: 'MID',
      building: pp1,
      inputs: [{ CommodityTicker: 'ORE', Amount: 2 }],
      outputAmount: 4,
    });
    const finalOpt = makeOption({
      id: 'PP2#0:FIN',
      outputTicker: 'FIN',
      building: pp2,
      inputs: [{ CommodityTicker: 'MID', Amount: 2 }],
      outputAmount: 1,
    });
    const econ = makeEcon({ ORE: 10, MID: 100, FIN: 500 });
    expect(calcVerticalSelfMakeMargin(rawOpt, econ)).toBe(380);

    const activeRecipes = new Map<string, ChainRecipeOption>([
      ['MID', rawOpt],
      ['FIN', finalOpt],
    ]);
    expect(topoSortRecipes(new Set(['MID', 'FIN']), activeRecipes, true)).toEqual(['FIN', 'MID']);

    const walked: string[] = [];
    walkVerticalDeps(
      'FIN',
      t => activeRecipes.get(t),
      dep => {
        walked.push(dep);
        return true;
      },
    );
    expect(walked).toEqual(['MID', 'ORE']);

    const compiled = compileVerticalBundle('FIN', finalOpt, new Set(['FIN', 'MID']), activeRecipes);
    expect(compiled?.kind).toBe('terminal');
    expect(compiled?.members.map(m => m.option.outputTicker)).toEqual(['FIN', 'MID']);

    const bundles = buildTerminalVerticalBundles(
      { economics: econ, overrides: {}, coreArea: 25 },
      [{ ticker: 'FIN' }],
      new Set(['FIN']),
      activeRecipes,
      new Set(['FIN', 'MID']),
      20,
    );
    const termBundle = bundles.get('FIN');
    expect(termBundle).toBeDefined();
    expect(termBundle!.kind).toBe('terminal');

    const termTasks = toVerticalBundleTasks(termBundle!, 100, 1);
    expect(termTasks.every(isTerminalVerticalBundle)).toBe(true);
    expect(termTasks.some(isComponentVerticalBundle)).toBe(false);

    // Unbundled connected upstream tasks become typed `kind: 'component'` bundles.
    const compInput: VerticalBundleTask[] = [
      { option: finalOpt, minDailyOutput: 20, isTarget: false },
      { option: rawOpt, minDailyOutput: 40, isTarget: false },
    ];
    const compOut = bundleVerticalComponents(compInput, 'ind:MANUFACTURING');
    expect(compOut.every(isComponentVerticalBundle)).toBe(true);
    expect(compOut[0].verticalBundleId).toBe(compOut[1].verticalBundleId);
    expect(compOut[0].verticalBundleId?.startsWith('vcomp:')).toBe(false);

    // Terminal vertical intermediate detection on planned bases.
    const vertBase = makeSimpleBase({
      key: 'ind:MANUFACTURING#1',
      dailyProfit: 200_000,
      option: finalOpt,
      isTerminal: true,
    });
    vertBase.production.push({
      building: pp1,
      count: 5,
      efficiency: 1.25,
      fertilityFactor: 1,
      lines: [
        {
          option: rawOpt,
          dailyBatches: 10,
          dailyNetOutput: 40,
          requiredDailyOutput: 40,
          orderShare: 1,
        },
      ],
    });
    expect(collectVerticalTerminalIntermediates([vertBase], new Set(['FIN']))).toEqual(
      new Set(['MID']),
    );
  });
});
