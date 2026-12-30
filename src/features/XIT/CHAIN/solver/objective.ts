import { calcNetFlowProfits } from '../domain/economics';
import type { ChainEconomics, ChainOptimizeMode, ChainPlannedBase } from '../domain/types';

export interface PlanObjectiveWeights {
  /** Tolerance for threshold feasibility and deficit comparisons. */
  thresholdEps: number;
  /** Minimum meaningful difference in primary profit before falling through to tie-breakers. */
  profitEps: number;
  /** Minimum meaningful difference in target output before falling through to tie-breakers. */
  outputEps: number;
  /** Minimum meaningful difference in average/minimum base profit for tie-breakers. */
  avgProfitEps: number;
  /** Light tie-break weight per vertical intermediate in scalar scoring (never overrides profit). */
  verticalTiebreakWeight: number;
}

export const DEFAULT_PLAN_OBJECTIVE_WEIGHTS: Readonly<PlanObjectiveWeights> = {
  thresholdEps: 1e-2,
  profitEps: 1,
  outputEps: 1e-3,
  avgProfitEps: 1,
  verticalTiebreakWeight: 1e-4,
};

export interface PlanMetrics {
  baseCount: number;
  /** Market-adjusted effective daily profit of the entire chain. */
  effectiveDailyProfit: number;
  /** Average daily profit per base. */
  avgBaseProfit: number;
  /** Minimum single-base daily profit across all bases. */
  minBaseProfit: number;
  /** Total daily output across terminal target tickers. */
  targetDailyOutput: number;
  /** Explicit count of bases violating minSingleBaseProfit (inferred from baseProfits or minBaseProfit if omitted). */
  singleProfitViolationCount?: number;
  /** Optional per-base daily profits for exact single-base violation counting. */
  baseProfits?: readonly number[];
  /** Number of intermediate materials produced vertically inside terminal bases (tie-breaker only). */
  verticalIntermediateCount?: number;
}

export interface PlanObjectiveConfig {
  mode: ChainOptimizeMode;
  minAvgBaseProfit: number;
  minSingleBaseProfit?: number;
  /** Hard base count limit (e.g. existingSiteIds.length when allowNewBases === false). */
  maxBaseBudget?: number;
  weights?: Partial<PlanObjectiveWeights>;
}

export interface SiteScoreWeights {
  /** Amortization horizon (days) converting CapEx savings into daily profit tie-break. */
  capexTiebreakDays: number;
  /** Light daily penalty per jump to anchor CX. */
  cxJumpPenalty: number;
  /** Penalty when CX jump distance is unavailable. */
  unknownCxJumpPenalty: number;
  /** Light daily penalty per average jump to supply-linked neighbor bases. */
  chainAvgJumpPenalty: number;
  /** Light bonus when co-located in the exact same system as neighbor bases. */
  sameSystemChainBonus: number;
  /** Light daily penalty per jump to the nearest terminal base. */
  terminalJumpPenalty: number;
  /** Penalty when terminal bases exist but jump distance is unavailable. */
  unknownTerminalJumpPenalty: number;
  /** Light bonus when co-located in the same system as a terminal base. */
  sameSystemTerminalBonus: number;
  /** Penalty for a non-existing candidate planet with zero free plots. */
  noFreePlotsPenalty: number;
  /** Light facility convenience bonus for a local market. */
  localMarketBonus: number;
  /** Light facility convenience bonus for a warehouse. */
  warehouseBonus: number;
}

export const DEFAULT_SITE_SCORE_WEIGHTS: Readonly<SiteScoreWeights> = {
  capexTiebreakDays: 365,
  cxJumpPenalty: 250,
  unknownCxJumpPenalty: 2_500,
  chainAvgJumpPenalty: 150,
  sameSystemChainBonus: 350,
  terminalJumpPenalty: 250,
  unknownTerminalJumpPenalty: 1_500,
  sameSystemTerminalBonus: 500,
  noFreePlotsPenalty: 1_000,
  localMarketBonus: 100,
  warehouseBonus: 60,
};

export interface SiteScoreInput {
  /** Market-adjusted daily profit on this site. */
  effectiveDailyProfit: number;
  /** Optional local production fee in market currency (subtracted from effectiveDailyProfit). */
  dailyProductionFee?: number;
  /** Reference full new-build CapEx for the base. */
  referenceNewBuildCost: number;
  /** Candidate net CapEx (retrofit net material cost for existing sites; full build cost for new planets). */
  candidateNetBuildCost: number;
  cxJumps?: number;
  chainAvgJumps?: number;
  terminalJumps?: number;
  /** Whether a terminal base anchor exists (undefined terminalJumps incurs unknownTerminalJumpPenalty). */
  hasTerminalAnchor?: boolean;
  isExistingSite?: boolean;
  freePlots?: number;
  hasLocalMarket?: boolean;
  hasWarehouse?: boolean;
}

export interface SiteScoreBreakdown {
  score: number;
  netDailyProfit: number;
  capexSavings: number;
  capexTiebreakBonus: number;
  jumpPenalty: number;
  facilityAdjustment: number;
}

const safeFinite = (value: number | undefined, fallback: number): number =>
  value !== undefined && Number.isFinite(value) ? value : fallback;

const safeNonNeg = (value: number | undefined, fallback = 0): number =>
  Math.max(0, safeFinite(value, fallback));

function resolvePlanWeights(weights?: Partial<PlanObjectiveWeights>): PlanObjectiveWeights {
  if (!weights) {
    return DEFAULT_PLAN_OBJECTIVE_WEIGHTS;
  }
  return {
    thresholdEps: safeNonNeg(weights.thresholdEps, DEFAULT_PLAN_OBJECTIVE_WEIGHTS.thresholdEps),
    profitEps: safeNonNeg(weights.profitEps, DEFAULT_PLAN_OBJECTIVE_WEIGHTS.profitEps),
    outputEps: safeNonNeg(weights.outputEps, DEFAULT_PLAN_OBJECTIVE_WEIGHTS.outputEps),
    avgProfitEps: safeNonNeg(weights.avgProfitEps, DEFAULT_PLAN_OBJECTIVE_WEIGHTS.avgProfitEps),
    verticalTiebreakWeight: safeNonNeg(
      weights.verticalTiebreakWeight,
      DEFAULT_PLAN_OBJECTIVE_WEIGHTS.verticalTiebreakWeight,
    ),
  };
}

function resolveSiteWeights(weights?: Partial<SiteScoreWeights>): SiteScoreWeights {
  if (!weights) {
    return DEFAULT_SITE_SCORE_WEIGHTS;
  }
  return {
    capexTiebreakDays: safeNonNeg(
      weights.capexTiebreakDays,
      DEFAULT_SITE_SCORE_WEIGHTS.capexTiebreakDays,
    ),
    cxJumpPenalty: safeNonNeg(weights.cxJumpPenalty, DEFAULT_SITE_SCORE_WEIGHTS.cxJumpPenalty),
    unknownCxJumpPenalty: safeNonNeg(
      weights.unknownCxJumpPenalty,
      DEFAULT_SITE_SCORE_WEIGHTS.unknownCxJumpPenalty,
    ),
    chainAvgJumpPenalty: safeNonNeg(
      weights.chainAvgJumpPenalty,
      DEFAULT_SITE_SCORE_WEIGHTS.chainAvgJumpPenalty,
    ),
    sameSystemChainBonus: safeNonNeg(
      weights.sameSystemChainBonus,
      DEFAULT_SITE_SCORE_WEIGHTS.sameSystemChainBonus,
    ),
    terminalJumpPenalty: safeNonNeg(
      weights.terminalJumpPenalty,
      DEFAULT_SITE_SCORE_WEIGHTS.terminalJumpPenalty,
    ),
    unknownTerminalJumpPenalty: safeNonNeg(
      weights.unknownTerminalJumpPenalty,
      DEFAULT_SITE_SCORE_WEIGHTS.unknownTerminalJumpPenalty,
    ),
    sameSystemTerminalBonus: safeNonNeg(
      weights.sameSystemTerminalBonus,
      DEFAULT_SITE_SCORE_WEIGHTS.sameSystemTerminalBonus,
    ),
    noFreePlotsPenalty: safeNonNeg(
      weights.noFreePlotsPenalty,
      DEFAULT_SITE_SCORE_WEIGHTS.noFreePlotsPenalty,
    ),
    localMarketBonus: safeNonNeg(
      weights.localMarketBonus,
      DEFAULT_SITE_SCORE_WEIGHTS.localMarketBonus,
    ),
    warehouseBonus: safeNonNeg(weights.warehouseBonus, DEFAULT_SITE_SCORE_WEIGHTS.warehouseBonus),
  };
}

interface NormalizedPlanEval {
  empty: boolean;
  excessBases: number;
  meetsAllThresholds: boolean;
  singleViolations: number;
  thresholdDeficit: number;
  effectiveDailyProfit: number;
  avgBaseProfit: number;
  minBaseProfit: number;
  targetDailyOutput: number;
  baseCount: number;
  verticalIntermediateCount: number;
}

function evaluatePlanForComparison(
  plan: PlanMetrics,
  config: PlanObjectiveConfig,
  weights: PlanObjectiveWeights,
): NormalizedPlanEval {
  const baseCount = Math.max(0, Math.floor(safeFinite(plan.baseCount, 0)));
  const empty = baseCount <= 0;
  const hasBudget =
    config.maxBaseBudget !== undefined &&
    Number.isFinite(config.maxBaseBudget) &&
    config.maxBaseBudget >= 0;
  const excessBases = hasBudget ? Math.max(0, baseCount - Math.floor(config.maxBaseBudget!)) : 0;
  const minAvg = safeFinite(config.minAvgBaseProfit, 0);
  const minSingle = safeNonNeg(config.minSingleBaseProfit, 0);
  const effectiveDailyProfit = safeFinite(plan.effectiveDailyProfit, 0);
  const avgBaseProfit = safeFinite(plan.avgBaseProfit, 0);
  const minBaseProfit = safeFinite(plan.minBaseProfit, 0);
  const targetDailyOutput = safeFinite(plan.targetDailyOutput, 0);
  const verticalIntermediateCount = Math.max(
    0,
    Math.floor(safeFinite(plan.verticalIntermediateCount, 0)),
  );

  const singleViolations =
    plan.singleProfitViolationCount !== undefined &&
    Number.isFinite(plan.singleProfitViolationCount)
      ? Math.max(0, Math.floor(plan.singleProfitViolationCount))
      : plan.baseProfits !== undefined
        ? plan.baseProfits.filter(p => p < minSingle - weights.thresholdEps).length
        : minBaseProfit < minSingle - weights.thresholdEps
          ? 1
          : 0;
  const meetsAvg = !empty && avgBaseProfit >= minAvg - weights.thresholdEps;
  const meetsSingle =
    !empty &&
    (plan.singleProfitViolationCount !== undefined
      ? singleViolations === 0
      : singleViolations === 0 && minBaseProfit >= minSingle - weights.thresholdEps);
  const thresholdDeficit =
    Math.max(0, minAvg - avgBaseProfit) + Math.max(0, minSingle - minBaseProfit);

  return {
    empty,
    excessBases,
    meetsAllThresholds: meetsAvg && meetsSingle,
    singleViolations,
    thresholdDeficit,
    effectiveDailyProfit,
    avgBaseProfit,
    minBaseProfit,
    targetDailyOutput,
    baseCount,
    verticalIntermediateCount,
  };
}

/**
 * Unified plan comparator replacing the 4 divergent criteria across base-set scoring,
 * pruning, direct single-base pruning, and evaluated route ranking.
 *
 * Returns > 0 when `a` is better than `b`, < 0 when `b` is better than `a`, 0 when tied.
 *
 * Strict lexicographic priority:
 * 1. Non-empty plan > empty
 * 2. Meets `maxBaseBudget` (fewer excess bases wins)
 * 3. Meets `minAvgBaseProfit` & `minSingleBaseProfit` (fewer violations -> smaller deficit -> higher minBaseProfit)
 * 4. Primary objective (`profit`: `effectiveDailyProfit`; `output`: `targetDailyOutput` then `effectiveDailyProfit`)
 * 5. Tie-breakers: higher `avgBaseProfit` -> fewer bases -> higher `verticalIntermediateCount`
 */
export function comparePlanMetrics(
  a: PlanMetrics,
  b: PlanMetrics,
  config: PlanObjectiveConfig,
): number {
  const w = resolvePlanWeights(config.weights);
  const ea = evaluatePlanForComparison(a, config, w);
  const eb = evaluatePlanForComparison(b, config, w);

  if (ea.empty !== eb.empty) {
    return ea.empty ? -1 : 1;
  }
  if (ea.empty && eb.empty) {
    return 0;
  }

  if (ea.excessBases !== eb.excessBases) {
    return eb.excessBases - ea.excessBases;
  }

  if (ea.meetsAllThresholds !== eb.meetsAllThresholds) {
    return ea.meetsAllThresholds ? 1 : -1;
  }
  if (!ea.meetsAllThresholds && !eb.meetsAllThresholds) {
    if (ea.singleViolations !== eb.singleViolations) {
      return eb.singleViolations - ea.singleViolations;
    }
    if (Math.abs(ea.thresholdDeficit - eb.thresholdDeficit) > w.thresholdEps) {
      return eb.thresholdDeficit - ea.thresholdDeficit;
    }
    if (Math.abs(ea.minBaseProfit - eb.minBaseProfit) > w.avgProfitEps) {
      return ea.minBaseProfit - eb.minBaseProfit;
    }
  }

  if (config.mode === 'output') {
    if (Math.abs(ea.targetDailyOutput - eb.targetDailyOutput) > w.outputEps) {
      return ea.targetDailyOutput - eb.targetDailyOutput;
    }
  }
  if (Math.abs(ea.effectiveDailyProfit - eb.effectiveDailyProfit) > w.profitEps) {
    return ea.effectiveDailyProfit - eb.effectiveDailyProfit;
  }

  if (Math.abs(ea.avgBaseProfit - eb.avgBaseProfit) > w.avgProfitEps) {
    return ea.avgBaseProfit - eb.avgBaseProfit;
  }
  if (ea.baseCount !== eb.baseCount) {
    return eb.baseCount - ea.baseCount;
  }
  if (ea.verticalIntermediateCount !== eb.verticalIntermediateCount) {
    return ea.verticalIntermediateCount - eb.verticalIntermediateCount;
  }
  return 0;
}

export interface BaseSetEvalOptions {
  targetTickers: ReadonlySet<string>;
  economics: ChainEconomics;
  maxSurplusMarketShare?: number;
  mode?: ChainOptimizeMode;
  minAvgBaseProfit: number;
  minSingleBaseProfit?: number;
  maxBaseBudget?: number;
  verticalIntermediateCount?: number;
  weights?: Partial<PlanObjectiveWeights>;
}

/** Aggregates a set of planned bases into `PlanMetrics` on the unified effective-profit yardstick. */
export function summarizeBaseSetMetrics(
  bases: readonly ChainPlannedBase[],
  options: BaseSetEvalOptions,
): PlanMetrics {
  if (bases.length === 0) {
    return {
      baseCount: 0,
      effectiveDailyProfit: 0,
      avgBaseProfit: 0,
      minBaseProfit: 0,
      targetDailyOutput: 0,
      singleProfitViolationCount: 0,
      baseProfits: [],
      verticalIntermediateCount: 0,
    };
  }
  const netAll = new Map<string, number>();
  let totalRepairs = 0;
  let minBaseProfit = Infinity;
  let targetDailyOutput = 0;
  const baseProfits: number[] = [];

  for (const base of bases) {
    totalRepairs += base.dailyRepairs;
    minBaseProfit = Math.min(minBaseProfit, base.dailyProfit);
    baseProfits.push(base.dailyProfit);
    for (const [ticker, net] of base.netFlows) {
      if (ticker && Math.abs(net) >= 1e-8) {
        netAll.set(ticker, (netAll.get(ticker) ?? 0) + net);
      }
    }
    for (const group of base.production) {
      for (const line of group.lines) {
        if (options.targetTickers.has(line.option.outputTicker) && line.dailyNetOutput > 0) {
          targetDailyOutput += line.dailyNetOutput;
        }
      }
    }
  }

  const { effectiveProfit } = calcNetFlowProfits(
    netAll,
    totalRepairs,
    options.targetTickers,
    options.economics,
    options.maxSurplusMarketShare,
  );
  return {
    baseCount: bases.length,
    effectiveDailyProfit: effectiveProfit,
    avgBaseProfit: effectiveProfit / bases.length,
    minBaseProfit: Number.isFinite(minBaseProfit) ? minBaseProfit : 0,
    targetDailyOutput,
    baseProfits,
    verticalIntermediateCount: options.verticalIntermediateCount ?? 0,
  };
}

/** Lexicographically compares two candidate base sets using `comparePlanMetrics`. */
export function compareBaseSets(
  a: readonly ChainPlannedBase[],
  b: readonly ChainPlannedBase[],
  options: BaseSetEvalOptions,
): number {
  const ma = summarizeBaseSetMetrics(a, options);
  const mb = summarizeBaseSetMetrics(b, options);
  return comparePlanMetrics(ma, mb, {
    mode: options.mode ?? 'profit',
    minAvgBaseProfit: options.minAvgBaseProfit,
    minSingleBaseProfit: options.minSingleBaseProfit,
    maxBaseBudget: options.maxBaseBudget,
    weights: options.weights,
  });
}

/**
 * Scalar scoring helper aligned with `comparePlanMetrics` for trial maximization
 * (e.g. hybrid-mining vs split-mining or merged vs split extraction comparisons).
 */
export function scoreBaseSetUnified(
  bases: readonly ChainPlannedBase[],
  options: BaseSetEvalOptions,
): number {
  if (bases.length === 0) {
    return -Infinity;
  }
  const w = resolvePlanWeights(options.weights);
  const metrics = summarizeBaseSetMetrics(bases, options);
  const config: PlanObjectiveConfig = {
    mode: options.mode ?? 'profit',
    minAvgBaseProfit: options.minAvgBaseProfit,
    minSingleBaseProfit: options.minSingleBaseProfit,
    maxBaseBudget: options.maxBaseBudget,
    weights: w,
  };
  const ev = evaluatePlanForComparison(metrics, config, w);

  const budgetScore = -ev.excessBases * 1e12;
  const thresholdScore = ev.meetsAllThresholds
    ? 1e10
    : -ev.singleViolations * 1e8 - ev.thresholdDeficit * 10;
  const primaryScore =
    config.mode === 'output'
      ? ev.targetDailyOutput * 1e5 + ev.effectiveDailyProfit * 1e-2
      : ev.effectiveDailyProfit;
  const tieBreak =
    ev.avgBaseProfit * 1e-4 -
    ev.baseCount * 1e-3 +
    ev.verticalIntermediateCount * w.verticalTiebreakWeight;

  return budgetScore + thresholdScore + primaryScore + tieBreak;
}

/**
 * Unified economic site competition yardstick for both `[改造]` existing sites and `[新建]` planets:
 *
 *   score = netDailyProfit + capexSavings / capexTiebreakDays - jumpPenalty + facilityAdjustment
 *
 * Pure effective daily profit (net of market cap and local production fee) dominates;
 * CapEx savings amortized over `capexTiebreakDays` (default 365d) acts as a light tie-breaker
 * favoring retrofit when daily profit is comparable, while consistent jump penalties break ties
 * toward closer CX / supply-chain clusters.
 */
export function scoreSiteCandidate(
  input: SiteScoreInput,
  weights?: Partial<SiteScoreWeights>,
): SiteScoreBreakdown {
  const w = resolveSiteWeights(weights);
  const netDailyProfit =
    safeFinite(input.effectiveDailyProfit, 0) - safeNonNeg(input.dailyProductionFee, 0);
  const refCost = safeNonNeg(input.referenceNewBuildCost, 0);
  const netCost = safeNonNeg(input.candidateNetBuildCost, 0);
  const capexSavings = Math.max(0, refCost - netCost);
  const capexTiebreakBonus = w.capexTiebreakDays > 0 ? capexSavings / w.capexTiebreakDays : 0;

  const cxPenalty =
    input.cxJumps !== undefined && Number.isFinite(input.cxJumps)
      ? Math.max(0, input.cxJumps) * w.cxJumpPenalty
      : w.unknownCxJumpPenalty;
  const chainPenalty =
    input.chainAvgJumps !== undefined && Number.isFinite(input.chainAvgJumps)
      ? Math.max(0, input.chainAvgJumps) * w.chainAvgJumpPenalty -
        (input.chainAvgJumps === 0 ? w.sameSystemChainBonus : 0)
      : 0;
  const terminalPenalty =
    input.terminalJumps !== undefined && Number.isFinite(input.terminalJumps)
      ? Math.max(0, input.terminalJumps) * w.terminalJumpPenalty -
        (input.terminalJumps === 0 ? w.sameSystemTerminalBonus : 0)
      : input.hasTerminalAnchor === true
        ? w.unknownTerminalJumpPenalty
        : 0;
  const jumpPenalty = cxPenalty + chainPenalty + terminalPenalty;

  const facilityAdjustment =
    (input.hasLocalMarket === true ? w.localMarketBonus : 0) +
    (input.hasWarehouse === true ? w.warehouseBonus : 0) -
    (input.isExistingSite !== true &&
    input.freePlots !== undefined &&
    Number.isFinite(input.freePlots) &&
    input.freePlots < 1
      ? w.noFreePlotsPenalty
      : 0);

  return {
    score: netDailyProfit + capexTiebreakBonus - jumpPenalty + facilityAdjustment,
    netDailyProfit,
    capexSavings,
    capexTiebreakBonus,
    jumpPenalty,
    facilityAdjustment,
  };
}
