import { parseBaseKey } from '../domain/base-key';
import { parseRecipeRef } from '../domain/recipes';
import {
  DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE,
  type ChainBaseManualEdit,
  type ChainConfig,
  type ChainEconomics,
  type ChainMarketStatus,
  type ChainNodeStatus,
  type ChainPlannedBase,
  type ChainRecipeBenchmark,
  type ChainRecipeOption,
} from '../domain/types';
import type { PackerContext } from './base-packer';
import {
  evaluateChainAssignment,
  type AssignmentSiteContext,
  type EvaluatedChain,
  type NormTarget,
} from './chain-assigner';
import { buildFastRouteSummary, screenPruneRouteFast, type FastPruneResult } from './fast-screener';
import { hasManualBaseEdit } from './manual-edits';
import { comparePlanMetrics, type PlanMetrics, type PlanObjectiveConfig } from './objective';
import {
  calcVerticalSelfMakeMargin,
  collectVerticalTerminalIntermediates,
  topoSortRecipes,
  walkVerticalDeps,
} from './vertical-bundles';

const EPS = 1e-6;
const MAX_ROUTES = 10;
const MAX_PRUNE_CANDS = 6;
const LARGE_GRAPH_ROUTE_NODES = 12;
const MIN_LARGE_GRAPH_ROUTES = 3;
const MAX_LARGE_GRAPH_ROUTES = 3;
const MAX_STAGE2_ROUTES = 2;
const MAX_LARGE_GRAPH_SHARED_NEG_EVALS = 12;
const MAX_LARGE_GRAPH_SHARED_THRESH_EVALS = 18;
const MAX_LARGE_GRAPH_ROUTE_NEG_EVALS = 4;
const MAX_LARGE_GRAPH_ROUTE_THRESH_EVALS = 8;

/**
 * Smooth progressive pruning evaluation budgets keyed by graph size `nodeCount`,
 * eliminating the old `< 12` node cliff (`MAX_ROUTES = 10 x MAX_PRUNE_EVALS = 120`).
 */
export function resolveSmoothPruneBudget(
  nodeCount: number,
  warmStarted: boolean,
): { maxNegEvals: number; maxThreshEvals: number } {
  const n = Math.max(1, nodeCount);
  if (warmStarted) {
    if (n <= 5) {
      return { maxNegEvals: 4, maxThreshEvals: 6 };
    }
    if (n <= 10) {
      return { maxNegEvals: 3, maxThreshEvals: 4 };
    }
    return { maxNegEvals: 2, maxThreshEvals: 3 };
  }
  if (n <= 5) {
    return { maxNegEvals: 16, maxThreshEvals: 24 };
  }
  if (n < LARGE_GRAPH_ROUTE_NODES) {
    return {
      maxNegEvals: Math.max(4, Math.round(54 / n)),
      maxThreshEvals: Math.max(8, Math.round(90 / n)),
    };
  }
  return {
    maxNegEvals: MAX_LARGE_GRAPH_ROUTE_NEG_EVALS,
    maxThreshEvals: MAX_LARGE_GRAPH_ROUTE_THRESH_EVALS,
  };
}

export interface ScreenedCandidateRoute {
  route: CandidateRoute;
  pruned: FastPruneResult;
}

/**
 * Stage-1 linear screening across candidate routes using `screenPruneRouteFast`.
 * Screens all candidate routes in microseconds, ranks them by unified `PlanMetrics`,
 * and selects only the top 1–2 winning routes (plus any explicit `selectedRouteId`)
 * for exact Stage-2 discrete verification.
 */
export function screenRoutesStage1(params: {
  ctx: PackerContext;
  allRoutes: readonly CandidateRoute[];
  terminals: readonly NormTarget[];
  targetTickers: readonly string[];
  targetSet: ReadonlySet<string>;
  allBenches: ReadonlyMap<string, readonly ChainRecipeBenchmark[]>;
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>;
  unavailableTickers: ReadonlySet<string>;
  selectedRouteId?: string;
  onlyRouteId?: string;
  preRetrofitAvgProfit?: number;
}): {
  rankedScreened: ScreenedCandidateRoute[];
  stage2Routes: ScreenedCandidateRoute[];
  isLargeGraph: boolean;
} {
  const {
    ctx,
    allRoutes,
    terminals,
    targetTickers,
    targetSet,
    allBenches,
    benchmarksById,
    unavailableTickers,
    selectedRouteId,
    onlyRouteId,
    preRetrofitAvgProfit,
  } = params;
  if (allRoutes.length === 0) {
    return { rankedScreened: [], stage2Routes: [], isLargeGraph: false };
  }

  const manualSeeds = collectEditSeedTickers(ctx.config.baseEdits);
  const hasManualEdits =
    Object.values(ctx.config.baseEdits ?? {}).some(
      e => hasManualBaseEdit(e) || e.housingCounts !== undefined,
    ) || Object.keys(ctx.config.stoOverrides ?? {}).length > 0;
  const hitOnly = onlyRouteId !== undefined ? allRoutes.find(r => r.id === onlyRouteId) : undefined;
  const pool = hitOnly ? [hitOnly] : [...allRoutes];
  const isLargeGraph = pool.some(r => r.topoOrder.length >= LARGE_GRAPH_ROUTE_NODES);

  const minAvg = safeFinite(ctx.config.minAvgBaseProfit, 0);
  const effectiveMinAvg =
    preRetrofitAvgProfit !== undefined && Number.isFinite(preRetrofitAvgProfit)
      ? Math.max(minAvg, preRetrofitAvgProfit + 0.02)
      : minAvg;
  const objectiveCfg: PlanObjectiveConfig = {
    ...toPlanObjectiveConfig(ctx.config),
    minAvgBaseProfit: effectiveMinAvg,
  };

  const rankedScreened: ScreenedCandidateRoute[] = pool.map(route => ({
    route,
    pruned: screenPruneRouteFast({
      economics: ctx.economics,
      config: ctx.config,
      coreArea: ctx.coreArea,
      terminals,
      targetTickers,
      targetSet,
      activeRecipes: route.activeRecipes,
      topoOrder: route.topoOrder,
      allBenches,
      benchmarksById,
      unavailableTickers,
      preRetrofitAvgProfit,
      manualSeeds,
      hasManualEdits,
    }),
  }));

  rankedScreened.sort((a, b) =>
    comparePlanMetrics(b.pruned.screen.metrics, a.pruned.screen.metrics, objectiveCfg),
  );

  if (hitOnly) {
    return { rankedScreened, stage2Routes: rankedScreened, isLargeGraph };
  }

  const stage2Routes: ScreenedCandidateRoute[] = [];
  const pickedIds = new Set<string>();
  const add = (entry: ScreenedCandidateRoute | undefined) => {
    if (entry && !pickedIds.has(entry.route.id)) {
      pickedIds.add(entry.route.id);
      stage2Routes.push(entry);
    }
  };

  let maxStage2 = MAX_STAGE2_ROUTES;
  if (
    rankedScreened.length >= 2 &&
    selectedRouteId === undefined &&
    manualSeeds.size === 0 &&
    !hasManualEdits &&
    rankedScreened[0].route.topoOrder.length >= 7
  ) {
    const r0 = rankedScreened[0].pruned.screen;
    const r1 = rankedScreened[1].pruned.screen;
    const maxBudget = resolveMaxBaseBudget(ctx.config);
    const r0WithinBudget = maxBudget === undefined || r0.baseCount <= maxBudget;
    const r0ClearWin =
      r0.meetsProfitThreshold &&
      r0WithinBudget &&
      (!r1.meetsProfitThreshold ||
        (ctx.config.mode === 'output'
          ? r0.targetDailyOutput > r1.targetDailyOutput * 1.06
          : r0.totalDailyProfit > r1.totalDailyProfit * 1.06));
    if (r0ClearWin) {
      maxStage2 = 1;
    }
  }

  for (const entry of rankedScreened) {
    if (stage2Routes.length >= maxStage2) {
      break;
    }
    add(entry);
  }
  if (selectedRouteId !== undefined && !pickedIds.has(selectedRouteId)) {
    add(rankedScreened.find(x => x.route.id === selectedRouteId));
  }

  return { rankedScreened, stage2Routes, isLargeGraph };
}

export { buildFastRouteSummary };

export type RouteArchetype =
  'profit' | 'output' | 'vertical' | 'same_expertise' | 'raw_direct' | 'branch';

export interface CandidateRoute {
  id: string;
  label: string;
  archetype: RouteArchetype;
  activeRecipes: Map<string, ChainRecipeOption>;
  topoOrder: string[];
  depths: Map<string, number>;
}

export interface PruneEvalBudget {
  negUsed: number;
  negMax: number;
  threshUsed: number;
  threshMax: number;
}

type IoItem = { CommodityTicker: string; Amount: number };
type EditsMap = Readonly<Record<string, ChainBaseManualEdit>> | undefined;
type OverridesMap = Readonly<Record<string, { mode: string; recipeId?: string }>>;

const safeFinite = (v: number | undefined, fallback: number) =>
  v !== undefined && Number.isFinite(v) ? v : fallback;
const safeNonNeg = (v: number | undefined, fallback = 0) => Math.max(0, safeFinite(v, fallback));

const eachIo = (items: readonly IoItem[], fn: (t: string, a: number) => void, exclude?: string) => {
  for (const it of items) {
    if (it.CommodityTicker && it.Amount > 0 && it.CommodityTicker !== exclude) {
      fn(it.CommodityTicker, it.Amount);
    }
  }
};

const maxBy = <T>(items: readonly T[], score: (x: T) => number): T =>
  items.reduce((b, c) => (score(c) > score(b) ? c : b));

const hashSig = (s: string) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  }
  return (h >>> 0).toString(36);
};

const setSig = (s: ReadonlySet<string>) => [...s].sort().join(',');

const isRemovable = (
  t: string,
  targets: ReadonlySet<string>,
  ov: OverridesMap,
  prot?: ReadonlySet<string>,
) => !targets.has(t) && ov[t]?.mode !== 'produce' && !(prot?.has(t) ?? false);

const sortByProfit = (
  tickers: readonly string[],
  recipes: ReadonlyMap<string, ChainRecipeOption>,
  benches: ReadonlyMap<string, ChainRecipeBenchmark>,
) =>
  [...tickers].sort(
    (a, b) =>
      (benches.get(recipes.get(a)?.id ?? '')?.attributedDailyProfit ?? 0) -
      (benches.get(recipes.get(b)?.id ?? '')?.attributedDailyProfit ?? 0),
  );

function collectEditSeedTickers(edits: EditsMap): Set<string> {
  const out = new Set<string>();
  const addOpt = (id: string) => {
    const ref = parseRecipeRef(id);
    if (ref) {
      out.add(ref.kind === 'extraction' ? ref.resourceTicker : ref.outputTicker);
      return;
    }
    const i = id.lastIndexOf(':');
    if (i > 0 && i < id.length - 1) {
      out.add(id.slice(i + 1));
    }
  };
  for (const [key, e] of Object.entries(edits ?? {})) {
    if (!hasManualBaseEdit(e)) {
      continue;
    }
    const parsedKey = parseBaseKey(key);
    if (
      parsedKey?.kind === 'extraction' &&
      parsedKey.slot !== undefined &&
      parsedKey.scope !== 'RESOURCE_EXTRACTION'
    ) {
      out.add(parsedKey.scope);
    }
    for (const g of e.productionGroups ?? []) {
      if (g.count > 0) {
        for (const l of g.lines) {
          if (l.ratio > 0) {
            addOpt(l.optionId);
          }
        }
      }
    }
    for (const [id, r] of Object.entries(e.recipeRatios ?? {})) {
      if (r > 0) {
        addOpt(id);
      }
    }
  }
  return out;
}

const collectProtectedTickers = (bases: readonly ChainPlannedBase[]): Set<string> =>
  new Set(
    bases
      .filter(b => b.isManuallyEdited)
      .flatMap(b => b.production.flatMap(g => g.lines.map(l => l.option.outputTicker))),
  );

export function resolveMaxBaseBudget(
  config: Pick<ChainConfig, 'maxBaseBudget' | 'existingSiteIds' | 'allowNewBases'>,
): number | undefined {
  if (
    config.maxBaseBudget !== undefined &&
    Number.isFinite(config.maxBaseBudget) &&
    config.maxBaseBudget >= 0
  ) {
    return Math.floor(config.maxBaseBudget);
  }
  if ((config.existingSiteIds?.length ?? 0) > 0 && config.allowNewBases === false) {
    return config.existingSiteIds!.length;
  }
  return undefined;
}

export function createLargeGraphPruneBudget(): PruneEvalBudget {
  return {
    negUsed: 0,
    negMax: MAX_LARGE_GRAPH_SHARED_NEG_EVALS,
    threshUsed: 0,
    threshMax: MAX_LARGE_GRAPH_SHARED_THRESH_EVALS,
  };
}

export function toPlanMetrics(plan: EvaluatedChain): PlanMetrics {
  return {
    baseCount: plan.bases.length,
    effectiveDailyProfit: plan.totalDailyProfit,
    avgBaseProfit: plan.avgBaseProfit,
    minBaseProfit: plan.minBaseProfit,
    targetDailyOutput: plan.targetDailyOutput,
    baseProfits: plan.bases.map(b => b.dailyProfit),
    verticalIntermediateCount: plan.verticalIntermediateCount,
  };
}

export function toPlanObjectiveConfig(
  config: Pick<
    ChainConfig,
    | 'mode'
    | 'minAvgBaseProfit'
    | 'minSingleBaseProfit'
    | 'maxBaseBudget'
    | 'existingSiteIds'
    | 'allowNewBases'
  >,
): PlanObjectiveConfig {
  return {
    mode: config.mode,
    minAvgBaseProfit: safeFinite(config.minAvgBaseProfit, 0),
    minSingleBaseProfit: safeNonNeg(config.minSingleBaseProfit, 0),
    maxBaseBudget: resolveMaxBaseBudget(config),
  };
}

/**
 * Compares two evaluated plans using the unified lexicographic `comparePlanMetrics` comparator.
 * Returns > 0 when `a` is better than `b`.
 */
export function compareEvaluatedPlans(
  a: EvaluatedChain,
  b: EvaluatedChain,
  config:
    | ChainConfig['mode']
    | Pick<
        ChainConfig,
        | 'mode'
        | 'minAvgBaseProfit'
        | 'minSingleBaseProfit'
        | 'maxBaseBudget'
        | 'existingSiteIds'
        | 'allowNewBases'
      >,
): number {
  const objectiveCfg: PlanObjectiveConfig =
    typeof config === 'string'
      ? { mode: config, minAvgBaseProfit: 0, minSingleBaseProfit: 0 }
      : toPlanObjectiveConfig(config);
  return comparePlanMetrics(toPlanMetrics(a), toPlanMetrics(b), objectiveCfg);
}

export function normalizeTerminalTargets(config: ChainConfig): NormTarget[] {
  const byT = new Map<string, NormTarget>();
  for (const t of config.targets && config.targets.length > 0
    ? config.targets
    : [{ ticker: config.targetTicker, baseCount: 1, dailyOutput: config.targetDailyOutput }]) {
    const ticker = t.ticker.trim().toUpperCase();
    if (!ticker) {
      continue;
    }
    const hasOut =
      t.dailyOutput !== undefined && Number.isFinite(t.dailyOutput) && t.dailyOutput > 0;
    const baseCount = hasOut
      ? 0
      : Math.max(
          1,
          Math.min(
            64,
            Math.floor(t.baseCount !== undefined && Number.isFinite(t.baseCount) ? t.baseCount : 1),
          ),
        );
    const prev = byT.get(ticker);
    if (!prev) {
      byT.set(ticker, {
        ticker,
        baseCount,
        explicitDailyOutput: hasOut ? t.dailyOutput! : 0,
        recipeId: t.recipeId || undefined,
      });
    } else {
      prev.baseCount = Math.min(64, prev.baseCount + baseCount);
      prev.explicitDailyOutput += hasOut ? t.dailyOutput! : 0;
      prev.recipeId ??= t.recipeId || undefined;
    }
  }
  return [...byT.values()];
}

export function selectNonDominatedCandidates(
  ticker: string,
  targetSet: ReadonlySet<string>,
  termBlds: ReadonlySet<string>,
  benchmarks: readonly ChainRecipeBenchmark[],
  config: ChainConfig,
): ChainRecipeBenchmark[] {
  const isTarget = targetSet.has(ticker);
  const ov = config.overrides[ticker];
  if (ov?.mode === 'buy' && !isTarget) {
    return [];
  }
  if (ov?.recipeId !== undefined) {
    const ex = benchmarks.find(x => x.option.id === ov.recipeId);
    return ex ? [ex] : [];
  }
  const validAll = benchmarks.filter(x => x.fullBaseBuildings > 0);
  const nonByp = validAll.filter(x => !x.option.isByproduct);
  const valid = nonByp.length > 0 ? nonByp : !isTarget && ov?.mode !== 'produce' ? [] : validAll;
  if (valid.length <= 1) {
    return valid;
  }
  const picked = new Map<string, ChainRecipeBenchmark>();
  const keepBest = (keyFn: (x: ChainRecipeBenchmark) => string | undefined) => {
    const best = new Map<string, ChainRecipeBenchmark>();
    for (const item of valid) {
      const k = keyFn(item);
      if (
        k !== undefined &&
        item.attributedDailyProfit > (best.get(k)?.attributedDailyProfit ?? -Infinity)
      ) {
        best.set(k, item);
      }
    }
    for (const item of best.values()) {
      picked.set(item.option.id, item);
    }
  };
  for (const b of [
    maxBy(valid, x => x.attributedDailyProfit),
    maxBy(valid, x => x.fullBaseDailyOutput),
  ]) {
    picked.set(b.option.id, b);
  }
  keepBest(x => x.option.expertise);
  const raw = valid.filter(x => x.option.consumesRawResources.length > 0);
  if (raw.length > 0) {
    const r = maxBy(raw, x => x.attributedDailyProfit);
    picked.set(r.option.id, r);
  }
  if (!isTarget && termBlds.size > 0) {
    keepBest(x =>
      !x.option.isExtraction && termBlds.has(x.option.building.Ticker)
        ? x.option.building.Ticker
        : undefined,
    );
  }
  return [...picked.values()]
    .sort((a, b) => b.attributedDailyProfit - a.attributedDailyProfit)
    .slice(0, 6);
}

export function buildAcyclicRoute(
  targetTickers: readonly string[],
  rawChoiceMap: ReadonlyMap<string, ChainRecipeOption>,
  candsByTicker: ReadonlyMap<string, readonly ChainRecipeBenchmark[]>,
) {
  const activeRecipes = new Map<string, ChainRecipeOption>();
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const dfs = (ticker: string) => {
    if (visited.has(ticker) || visiting.has(ticker)) {
      return;
    }
    visiting.add(ticker);
    const pref = rawChoiceMap.get(ticker);
    const ordered: ChainRecipeOption[] = [
      ...(pref ? [pref] : []),
      ...(candsByTicker.get(ticker) ?? []).map(c => c.option).filter(o => o.id !== pref?.id),
    ];
    const chosen = ordered.find(
      opt =>
        !opt.recipe.Inputs.some(
          i =>
            i.CommodityTicker &&
            i.Amount > 0 &&
            i.CommodityTicker !== ticker &&
            visiting.has(i.CommodityTicker),
        ),
    );
    if (chosen) {
      activeRecipes.set(ticker, chosen);
      eachIo(chosen.recipe.Inputs, dfs, ticker);
    }
    visiting.delete(ticker);
    visited.add(ticker);
  };
  for (const t of targetTickers) {
    dfs(t);
  }
  const dq = targetTickers.filter(t => visited.has(t));
  for (const t of dq) {
    depths.set(t, 0);
  }
  while (dq.length > 0) {
    const cur = dq.shift()!;
    const opt = activeRecipes.get(cur);
    if (opt) {
      const nd = (depths.get(cur) ?? 0) + 1;
      eachIo(
        opt.recipe.Inputs,
        dep => {
          if (visited.has(dep) && !depths.has(dep)) {
            depths.set(dep, nd);
            dq.push(dep);
          }
        },
        cur,
      );
    }
  }
  return {
    activeRecipes,
    topoOrder: topoSortRecipes(
      visited,
      activeRecipes,
      false,
      (a, b) => (depths.get(a) ?? 0) - (depths.get(b) ?? 0),
    ),
    depths,
  };
}

export function enumerateCandidateRoutes(
  targetTickers: readonly string[],
  candsByTicker: ReadonlyMap<string, readonly ChainRecipeBenchmark[]>,
  reachableDepths: ReadonlyMap<string, number>,
  economics: ChainEconomics,
  overrides: OverridesMap,
  mode: ChainConfig['mode'],
): CandidateRoute[] {
  const routes: CandidateRoute[] = [];
  const seen = new Set<string>();
  const addRoute = (
    label: string,
    archetype: RouteArchetype,
    rawMap: Map<string, ChainRecipeOption>,
  ) => {
    if (routes.length >= MAX_ROUTES) {
      return;
    }
    const built = buildAcyclicRoute(targetTickers, rawMap, candsByTicker);
    const sig = [...built.activeRecipes]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([t, o]) => `${t}=${o.id}`)
      .join('|');
    if (!seen.has(sig)) {
      seen.add(sig);
      routes.push({ id: `route-${hashSig(sig)}`, label, archetype, ...built });
    }
  };
  const buildMap = (pick: (c: readonly ChainRecipeBenchmark[]) => ChainRecipeBenchmark) =>
    new Map(
      [...candsByTicker].filter(([, c]) => c.length > 0).map(([t, c]) => [t, pick(c).option]),
    );

  const profitMap = buildMap(c => maxBy(c, x => x.attributedDailyProfit));
  const outputMap = buildMap(c => maxBy(c, x => x.fullBaseDailyOutput));
  if (mode === 'output') {
    addRoute('产量优先路线', 'output', outputMap);
  }
  addRoute('利润优先路线', 'profit', profitMap);

  const verticalMap = new Map(profitMap);
  let mutated = false;
  for (const target of targetTickers) {
    walkVerticalDeps(
      target,
      t => verticalMap.get(t),
      (dep, termOpt) => {
        const ov = overrides[dep];
        if (ov?.mode === 'buy' || ov?.recipeId !== undefined) {
          return false;
        }
        const base = (candsByTicker.get(dep) ?? []).filter(
          c => !c.option.isExtraction && !c.option.isByproduct && c.unpricedTickers.length === 0,
        );
        const sameBld = base.filter(c => c.option.building.Ticker === termOpt.building.Ticker);
        const pool =
          sameBld.length > 0 ? sameBld : base.filter(c => c.option.expertise === termOpt.expertise);
        if (pool.length === 0) {
          return false;
        }
        const best = maxBy(pool, x => x.attributedDailyProfit);
        const margin = calcVerticalSelfMakeMargin(best.option, economics);
        if (margin === undefined || margin <= EPS) {
          return false;
        }
        if (verticalMap.get(dep)?.id !== best.option.id) {
          verticalMap.set(dep, best.option);
          mutated = true;
        }
        return true;
      },
    );
  }
  if (mutated) {
    addRoute('终端垂直产线路线', 'vertical', verticalMap);
  }
  if (mode !== 'output') {
    addRoute('产量优先路线', 'output', outputMap);
  }

  const termExps = new Set(
    targetTickers.map(t => profitMap.get(t)?.expertise).filter((x): x is string => x !== undefined),
  );
  if (termExps.size > 0) {
    addRoute(
      '同商会聚合路线',
      'same_expertise',
      buildMap(c => {
        const s = c.filter(x => termExps.has(x.option.expertise));
        return maxBy(s.length > 0 ? s : c, x => x.attributedDailyProfit);
      }),
    );
  }
  addRoute(
    '原矿直连路线',
    'raw_direct',
    buildMap(c => {
      const r = c.filter(x => x.option.consumesRawResources.length > 0);
      return maxBy(r.length > 0 ? r : c, x => x.attributedDailyProfit);
    }),
  );

  if (routes.length > 0) {
    const seedMap = mode === 'output' ? outputMap : profitMap;
    const branch = [...routes[0].activeRecipes.keys()]
      .filter(t => (candsByTicker.get(t)?.length ?? 0) > 1)
      .sort((a, b) => (reachableDepths.get(a) ?? 99) - (reachableDepths.get(b) ?? 99));
    for (const node of branch) {
      if (routes.length >= MAX_ROUTES) {
        break;
      }
      for (const cand of candsByTicker.get(node) ?? []) {
        if (cand.option.id !== seedMap.get(node)?.id) {
          addRoute(
            `${node} 改用 ${cand.option.building.Ticker}`,
            'branch',
            new Map(seedMap).set(node, cand.option),
          );
        }
      }
    }
    const top = branch.slice(0, 3);
    for (let i = 0; i < top.length && routes.length < MAX_ROUTES; i++) {
      for (let j = i + 1; j < top.length && routes.length < MAX_ROUTES; j++) {
        for (const c1 of (candsByTicker.get(top[i]) ?? []).slice(0, 2)) {
          for (const c2 of (candsByTicker.get(top[j]) ?? []).slice(0, 2)) {
            addRoute(
              `${top[i]}:${c1.option.building.Ticker} + ${top[j]}:${c2.option.building.Ticker}`,
              'branch',
              new Map(seedMap).set(top[i], c1.option).set(top[j], c2.option),
            );
          }
        }
      }
    }
  }
  return routes;
}

/**
 * Selects routes to evaluate without collapsing `>= 12`-node graphs to a single route.
 * On large graphs, always picks at least 3 distinct deduplicated representative archetypes
 * (e.g. profit-first, vertical-line, same-expertise / output / raw-direct / branch)
 * plus any explicitly requested `selectedRouteId`.
 */
export function selectRoutesForEvaluation(
  allRoutes: readonly CandidateRoute[],
  mode: ChainConfig['mode'],
  selectedRouteId?: string,
  onlyRouteId?: string,
): { routes: CandidateRoute[]; isLargeGraph: boolean } {
  if (allRoutes.length === 0) {
    return { routes: [], isLargeGraph: false };
  }
  const hitOnly = onlyRouteId !== undefined ? allRoutes.find(r => r.id === onlyRouteId) : undefined;
  if (hitOnly) {
    return {
      routes: [hitOnly],
      isLargeGraph: hitOnly.topoOrder.length >= LARGE_GRAPH_ROUTE_NODES,
    };
  }
  const isLargeGraph = allRoutes.some(r => r.topoOrder.length >= LARGE_GRAPH_ROUTE_NODES);
  if (!isLargeGraph || allRoutes.length <= MIN_LARGE_GRAPH_ROUTES) {
    return { routes: [...allRoutes], isLargeGraph };
  }

  const priority: RouteArchetype[] =
    mode === 'output'
      ? ['output', 'profit', 'vertical', 'same_expertise', 'raw_direct', 'branch']
      : ['profit', 'vertical', 'same_expertise', 'output', 'raw_direct', 'branch'];
  const picked: CandidateRoute[] = [];
  const pickedIds = new Set<string>();
  const add = (route: CandidateRoute | undefined) => {
    if (route && !pickedIds.has(route.id)) {
      picked.push(route);
      pickedIds.add(route.id);
    }
  };

  // First pass: pick one representative route per distinct archetype in priority order.
  for (const arch of priority) {
    if (picked.length >= MAX_LARGE_GRAPH_ROUTES) {
      break;
    }
    const found = allRoutes.find(r => r.archetype === arch && !pickedIds.has(r.id));
    add(found);
  }
  // Guarantee at least MIN_LARGE_GRAPH_ROUTES deduplicated routes whenever available.
  for (const route of allRoutes) {
    if (picked.length >= MIN_LARGE_GRAPH_ROUTES) {
      break;
    }
    add(route);
  }
  if (selectedRouteId !== undefined && !pickedIds.has(selectedRouteId)) {
    add(allRoutes.find(r => r.id === selectedRouteId));
  }
  return { routes: picked, isLargeGraph: true };
}

function removeWithCascade(
  targetTickers: readonly string[],
  targetSet: ReadonlySet<string>,
  selfSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  toRemove: readonly string[],
  overrides: OverridesMap,
  protectedTickers?: ReadonlySet<string>,
): Set<string> {
  const next = new Set(selfSet);
  for (const t of toRemove) {
    if (isRemovable(t, targetSet, overrides, protectedTickers)) {
      next.delete(t);
    }
  }
  const reachable = new Set<string>();
  const q = [
    ...targetTickers,
    ...[...next].filter(
      t => overrides[t]?.mode === 'produce' || (protectedTickers?.has(t) ?? false),
    ),
  ];
  while (q.length > 0) {
    const cur = q.shift()!;
    if (!next.has(cur) || reachable.has(cur)) {
      continue;
    }
    reachable.add(cur);
    const opt = activeRecipes.get(cur);
    if (opt) {
      eachIo(opt.recipe.Inputs, dep => next.has(dep) && q.push(dep));
    }
  }
  return reachable;
}

export function pruneRouteToThreshold(
  ctx: PackerContext,
  terminals: readonly NormTarget[],
  targetTickers: readonly string[],
  targetSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  topoOrder: readonly string[],
  allBenches: ReadonlyMap<string, readonly ChainRecipeBenchmark[]>,
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>,
  unavailableTickers: ReadonlySet<string>,
  options?: {
    siteCtx?: AssignmentSiteContext;
    sharedBudget?: PruneEvalBudget;
    remainingRoutes?: number;
    sharedEvalCache?: Map<string, EvaluatedChain>;
    /** Pure-retrofit pre-retrofit average daily profit floor (post avg must be strictly greater). */
    preRetrofitAvgProfit?: number;
    /** Optional warm-start self-produce set (from Stage-1 fast screener or Pass 1). */
    warmStartSet?: ReadonlySet<string>;
    /** Prune reasons corresponding to nodes excluded from `warmStartSet`. */
    warmStartPruneReasons?: ReadonlyMap<string, ChainNodeStatus>;
    /** When true (Pass-2 pinned-site sync), return immediately on 1 discrete eval if constraints still hold. */
    fastPass2Verify?: boolean;
  },
): { plan: EvaluatedChain; pruneReasons: Map<string, ChainNodeStatus> } {
  const pruneReasons = new Map<string, ChainNodeStatus>();
  const manualSeeds = collectEditSeedTickers(ctx.config.baseEdits);
  const minSingle = safeNonNeg(ctx.config.minSingleBaseProfit, 0);
  const minAvg = safeFinite(ctx.config.minAvgBaseProfit, 0);
  const preRetrofitAvg =
    options?.preRetrofitAvgProfit !== undefined && Number.isFinite(options.preRetrofitAvgProfit)
      ? options.preRetrofitAvgProfit
      : undefined;
  // Use +0.02 (> 2 * thresholdEps=1e-2) so equality never satisfies the strict-greater retrofit floor.
  const effectiveMinAvg =
    preRetrofitAvg !== undefined ? Math.max(minAvg, preRetrofitAvg + 0.02) : minAvg;
  const maxBaseBudget = resolveMaxBaseBudget(ctx.config);
  const objectiveCfg = {
    ...toPlanObjectiveConfig(ctx.config),
    minAvgBaseProfit: effectiveMinAvg,
  };
  const meetsTargetAvg = (p: EvaluatedChain) =>
    p.meetsAvgProfitThreshold &&
    (preRetrofitAvg === undefined || p.avgBaseProfit > preRetrofitAvg + EPS);
  const meetsTargetAll = (p: EvaluatedChain) => p.meetsProfitThreshold && meetsTargetAvg(p);

  const hasPosVert = (t: string) => {
    const opt = activeRecipes.get(t);
    const m = opt ? calcVerticalSelfMakeMargin(opt, ctx.economics) : undefined;
    return m !== undefined && m > EPS;
  };

  const routeVertCands = new Set<string>();
  for (const term of terminals) {
    walkVerticalDeps(
      term.ticker,
      t => activeRecipes.get(t),
      (dep, termOpt) => {
        const ov = ctx.config.overrides[dep];
        const depOpt = activeRecipes.get(dep);
        if (
          ov?.mode === 'buy' ||
          !depOpt ||
          depOpt.isExtraction ||
          depOpt.expertise !== termOpt.expertise
        ) {
          return false;
        }
        const bench = benchmarksById.get(depOpt.id);
        if (bench && bench.unpricedTickers.length > 0 && ov?.mode !== 'produce') {
          return false;
        }
        if (ov?.mode === 'produce' || hasPosVert(dep)) {
          routeVertCands.add(dep);
          return true;
        }
        return false;
      },
    );
  }

  const initialSet = new Set<string>();
  for (const t of topoOrder) {
    const isTarget = targetSet.has(t);
    const ov = ctx.config.overrides[t];
    if (ov?.mode === 'buy' && !isTarget) {
      pruneReasons.set(t, 'bought_manual');
      continue;
    }
    const opt = activeRecipes.get(t);
    if (!opt) {
      const tBenches = allBenches.get(t) ?? [];
      const onlyUnpriced =
        tBenches.length > 0 &&
        tBenches.every(b => b.fullBaseBuildings === 0 && b.unpricedTickers.length > 0);
      pruneReasons.set(
        t,
        onlyUnpriced
          ? 'bought_unpriced'
          : unavailableTickers.has(t)
            ? 'bought_no_planet'
            : 'bought_no_recipe',
      );
      continue;
    }
    const bench = benchmarksById.get(opt.id);
    const protInit = isTarget || ov?.mode === 'produce' || manualSeeds.has(t);
    if (bench && bench.unpricedTickers.length > 0 && !protInit) {
      pruneReasons.set(t, 'bought_unpriced');
      continue;
    }
    const hasSpread =
      (ctx.economics.getBuyPrice(t) ?? 0) > (ctx.economics.getSellPrice(t) ?? 0) + EPS;
    if (
      bench &&
      bench.attributedDailyProfit <= 0 &&
      !hasSpread &&
      !routeVertCands.has(t) &&
      !protInit &&
      !opt.isExtraction
    ) {
      pruneReasons.set(t, 'bought_negative');
      continue;
    }
    initialSet.add(t);
  }

  const cascade = (set: ReadonlySet<string>, rem: readonly string[], prot?: ReadonlySet<string>) =>
    removeWithCascade(
      targetTickers,
      targetSet,
      set,
      activeRecipes,
      rem,
      ctx.config.overrides,
      prot,
    );
  const evalCache = options?.sharedEvalCache ?? new Map<string, EvaluatedChain>();
  const isLargeGraph = topoOrder.length >= LARGE_GRAPH_ROUTE_NODES;
  const isWarmStarted = options?.warmStartSet !== undefined;
  const shared = options?.sharedBudget;
  const remainingRoutes = Math.max(1, options?.remainingRoutes ?? 1);
  const smooth = resolveSmoothPruneBudget(topoOrder.length, isWarmStarted);
  const maxNegEvals =
    isLargeGraph && shared
      ? Math.max(
          2,
          Math.min(
            smooth.maxNegEvals,
            Math.ceil(Math.max(0, shared.negMax - shared.negUsed) / remainingRoutes),
          ),
        )
      : smooth.maxNegEvals;
  const maxThreshEvals =
    isLargeGraph && shared
      ? Math.max(
          3,
          Math.min(
            smooth.maxThreshEvals,
            Math.ceil(Math.max(0, shared.threshMax - shared.threshUsed) / remainingRoutes),
          ),
        )
      : smooth.maxThreshEvals;
  let negEvals = 0;
  let threshEvals = 0;

  const evalKey = (set: ReadonlySet<string>) =>
    [...set]
      .sort()
      .map(t => `${t}=${activeRecipes.get(t)?.id ?? ''}`)
      .join('|');

  const hqConverges =
    ctx.config.companyHq !== undefined && ctx.config.companyHqAddedPermits === undefined;

  const evalSet = (set: Set<string>, budget?: 'neg' | 'thresh', fixedPermitProbe = false) => {
    const sig = evalKey(set);
    const exactHit = evalCache.get(sig);
    if (exactHit) {
      return exactHit;
    }
    const useFixed =
      fixedPermitProbe && hqConverges && options?.siteCtx?.warmAddedPermits !== undefined;
    const cacheKey = useFixed ? `${sig}@p${options!.siteCtx!.warmAddedPermits}` : sig;
    let hit = evalCache.get(cacheKey);
    if (!hit) {
      const probeSiteCtx = useFixed
        ? { ...options!.siteCtx, skipHqConvergence: true }
        : options?.siteCtx;
      hit = evaluateChainAssignment(
        ctx,
        terminals,
        targetSet,
        activeRecipes,
        topoOrder,
        benchmarksById,
        set,
        probeSiteCtx,
      );
      evalCache.set(cacheKey, hit);
      if (budget === 'neg') {
        negEvals++;
        if (shared) {
          shared.negUsed++;
        }
      } else if (budget === 'thresh') {
        threshEvals++;
        if (shared) {
          shared.threshUsed++;
        }
      }
    }
    return hit;
  };

  let curSet: Set<string>;
  if (options?.warmStartSet) {
    if (options.warmStartPruneReasons) {
      for (const [t, r] of options.warmStartPruneReasons) {
        if (!options.warmStartSet.has(t)) {
          pruneReasons.set(t, r);
        }
      }
    }
    const seed = new Set<string>();
    for (const t of options.warmStartSet) {
      if (initialSet.has(t)) {
        seed.add(t);
      }
    }
    for (const t of targetTickers) {
      if (initialSet.has(t)) {
        seed.add(t);
      }
    }
    for (const t of manualSeeds) {
      if (initialSet.has(t)) {
        seed.add(t);
      }
    }
    for (const t of initialSet) {
      if (ctx.config.overrides[t]?.mode === 'produce') {
        seed.add(t);
      }
    }
    curSet = cascade(seed, [], manualSeeds);
  } else {
    curSet = cascade(initialSet, [], manualSeeds);
  }
  let cur = evalSet(curSet, undefined, false);
  let curNeedsHqConverge = false;
  const applyMove = (
    nextSet: Set<string>,
    nextPlan: EvaluatedChain,
    reason: ChainNodeStatus,
    wasFixedProbe = false,
  ) => {
    for (const t of curSet) {
      if (!nextSet.has(t)) {
        pruneReasons.set(t, reason);
      }
    }
    curSet = nextSet;
    cur = nextPlan;
    curNeedsHqConverge = curNeedsHqConverge || (wasFixedProbe && hqConverges);
  };

  const countViol = (p: EvaluatedChain, nonTermOnly: boolean) =>
    p.bases.filter(
      b =>
        b.dailyProfit < minSingle - 1e-2 && !b.isManuallyEdited && (!nonTermOnly || !b.isTerminal),
    ).length;

  const directPrune = () => {
    if (minSingle <= 0) {
      return;
    }
    for (let step = 0; step < Math.max(32, topoOrder.length + 16); step++) {
      const prot = collectProtectedTickers(cur.bases);
      const violating = cur.bases
        .filter(b => b.dailyProfit < minSingle - 1e-2 && !b.isManuallyEdited)
        .sort((a, b) => a.dailyProfit - b.dailyProfit);
      if (violating.length === 0) {
        break;
      }
      const curSig = setSig(curSet);
      const curVert = collectVerticalTerminalIntermediates(cur.bases, targetSet);
      let pruned = false;
      for (const onlyNonTerm of [true, false]) {
        const curViol = countViol(cur, onlyNonTerm);
        for (const bad of violating) {
          if (onlyNonTerm === Boolean(bad.isTerminal)) {
            continue;
          }
          const rem = bad.producedTickers.filter(t =>
            isRemovable(t, targetSet, ctx.config.overrides, prot),
          );
          if (rem.length === 0) {
            continue;
          }
          const sorted = sortByProfit(rem, activeRecipes, benchmarksById);
          const tries: string[][] = onlyNonTerm
            ? isLargeGraph
              ? [rem]
              : [...(rem.length > 1 ? sorted.map(t => [t]) : []), rem]
            : [
                ...sorted.filter(t => !curVert.has(t)).map(t => [t]),
                ...(rem.length > 1 && sorted.every(t => curVert.has(t)) ? [[sorted[0]]] : []),
                rem,
              ];
          for (const remList of tries) {
            const nextSet = cascade(curSet, remList, prot);
            if (setSig(nextSet) === curSig) {
              continue;
            }
            const nextPlan = evalSet(nextSet, undefined, true);
            const nextViol = countViol(nextPlan, onlyNonTerm);
            const stripsPosVert =
              !onlyNonTerm &&
              bad.dailyProfit > EPS &&
              remList.some(t => curVert.has(t) && hasPosVert(t));
            const accept =
              (onlyNonTerm && remList === rem) ||
              (stripsPosVert
                ? nextViol < curViol
                : nextViol < curViol ||
                  (!onlyNonTerm &&
                    nextViol <= curViol &&
                    (nextPlan.minBaseProfit > cur.minBaseProfit + 1e-2 ||
                      nextPlan.totalDailyProfit > cur.totalDailyProfit + 1e-2)));
            if (accept) {
              applyMove(nextSet, nextPlan, 'bought_low_profit', true);
              pruned = true;
              break;
            }
          }
          if (pruned) {
            break;
          }
        }
        if (pruned) {
          break;
        }
      }
      if (!pruned) {
        break;
      }
    }
  };

  const pruneLowDemand = () => {
    const minShare = safeNonNeg(
      ctx.config.minSelfProduceFullBaseShare,
      DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE,
    );
    if (minShare <= 0) {
      return false;
    }
    const prot = collectProtectedTickers(cur.bases);
    for (const b of cur.bases) {
      if (b.isManuallyEdited) {
        continue;
      }
      const mixedWithProcessing =
        b.isHybridMining ||
        b.production.some(g => g.lines.some(l => !l.option.isExtraction && l.dailyBatches > EPS));
      if (mixedWithProcessing) {
        continue;
      }
      for (const t of b.producedTickers) {
        if (!isRemovable(t, targetSet, ctx.config.overrides, prot)) {
          continue;
        }
        const opt = activeRecipes.get(t);
        if (!opt?.isExtraction) {
          continue;
        }
        const bench = benchmarksById.get(opt.id);
        const fullOut = bench?.fullBaseDailyOutput ?? 0;
        if (fullOut <= EPS) {
          continue;
        }
        const demand = cur.demands.get(t) ?? 0;
        if (demand >= fullOut * minShare - EPS) {
          continue;
        }
        const nextSet = cascade(curSet, [t], prot);
        if (setSig(nextSet) === setSig(curSet)) {
          continue;
        }
        const nextPlan = evalSet(nextSet, undefined, true);
        if (nextPlan.bases.length === 0) {
          continue;
        }
        applyMove(nextSet, nextPlan, 'bought_small_demand', true);
        return true;
      }
    }
    return false;
  };

  const runPruneLowDemand = () => {
    for (let i = 0; i < topoOrder.length + 4 && pruneLowDemand(); i++) {
      // Convert tiny standalone extraction demand to bought
    }
  };

  /**
   * Enforces `bases.length <= maxBaseBudget` (e.g. pure retrofit mode) by converting
   * lowest-value removable upstream nodes to bought with status `'bought_base_limit'`.
   */
  const pruneToBaseBudget = () => {
    if (maxBaseBudget === undefined) {
      return;
    }
    for (
      let step = 0;
      step < Math.max(32, topoOrder.length + 16) && cur.bases.length > maxBaseBudget;
      step++
    ) {
      const prot = collectProtectedTickers(cur.bases);
      const curSig = setSig(curSet);
      const seen = new Set([curSig]);
      const candidates: Set<string>[] = [];
      const addMove = (tickers: readonly string[]) => {
        const rem = tickers.filter(t => isRemovable(t, targetSet, ctx.config.overrides, prot));
        if (rem.length === 0) {
          return;
        }
        const nextSet = cascade(curSet, rem, prot);
        const sig = setSig(nextSet);
        if (!seen.has(sig)) {
          seen.add(sig);
          candidates.push(nextSet);
        }
      };

      // Prioritize dropping lowest-profit non-terminal bases first, then individual upstream tickers.
      const nonTermBases = cur.bases
        .filter(b => !b.isTerminal && !b.isManuallyEdited)
        .sort((a, b) => a.dailyProfit - b.dailyProfit);
      for (const b of nonTermBases) {
        addMove(b.producedTickers);
        for (const t of sortByProfit(b.producedTickers, activeRecipes, benchmarksById)) {
          addMove([t]);
        }
      }
      // Fallback: removable upstream tickers hosted inside terminal bases (e.g. if stripping frees an extra base).
      if (candidates.length === 0) {
        const termBases = cur.bases
          .filter(b => b.isTerminal && !b.isManuallyEdited)
          .sort((a, b) => a.dailyProfit - b.dailyProfit);
        for (const b of termBases) {
          const rem = b.producedTickers.filter(t =>
            isRemovable(t, targetSet, ctx.config.overrides, prot),
          );
          for (const t of sortByProfit(rem, activeRecipes, benchmarksById)) {
            addMove([t]);
          }
          if (rem.length > 1) {
            addMove(rem);
          }
        }
      }
      if (candidates.length === 0) {
        break;
      }

      let bestReduced: { set: Set<string>; plan: EvaluatedChain } | undefined;
      let bestSameCount: { set: Set<string>; plan: EvaluatedChain } | undefined;
      const evalCands = isWarmStarted ? candidates.slice(0, MAX_PRUNE_CANDS) : candidates;
      for (const nextSet of evalCands) {
        const nextPlan = evalSet(nextSet, undefined, true);
        if (nextPlan.bases.length === 0) {
          continue;
        }
        if (nextPlan.bases.length < cur.bases.length) {
          if (
            !bestReduced ||
            comparePlanMetrics(
              toPlanMetrics(nextPlan),
              toPlanMetrics(bestReduced.plan),
              objectiveCfg,
            ) > 0
          ) {
            bestReduced = { set: nextSet, plan: nextPlan };
          }
        } else if (nextPlan.bases.length === cur.bases.length && nextSet.size < curSet.size) {
          if (
            !bestSameCount ||
            comparePlanMetrics(
              toPlanMetrics(nextPlan),
              toPlanMetrics(bestSameCount.plan),
              objectiveCfg,
            ) > 0
          ) {
            bestSameCount = { set: nextSet, plan: nextPlan };
          }
        }
      }

      const chosen = bestReduced ?? bestSameCount;
      if (!chosen) {
        break;
      }
      applyMove(chosen.set, chosen.plan, 'bought_base_limit', true);
    }
  };

  runPruneLowDemand();

  // Pass-2 pinned-site warm-start fast path: when Pass 1's winning selfProduceSet still
  // satisfies all profit/budget/health constraints on pinned sites, skip redundant re-pruning.
  if (
    options?.fastPass2Verify &&
    isWarmStarted &&
    cur.bases.length > 0 &&
    meetsTargetAll(cur) &&
    (maxBaseBudget === undefined || cur.bases.length <= maxBaseBudget) &&
    cur.bases.every(
      b =>
        b.dailyProfit > 1e-2 &&
        (b.unabsorbableSurplusValue === undefined || b.unabsorbableSurplusValue <= 1e-2),
    )
  ) {
    return { plan: cur, pruneReasons };
  }

  const buildCandidates = (
    plan: EvaluatedChain,
    phase: 'negative' | 'threshold',
  ): Set<string>[] => {
    const sets: Set<string>[] = [];
    const seen = new Set([setSig(plan.selfProduceSet)]);
    const prot = collectProtectedTickers(plan.bases);
    if (phase === 'negative') {
      for (const vt of collectVerticalTerminalIntermediates(plan.bases, targetSet)) {
        const pbs = hasPosVert(vt) ? plan.bases.filter(b => b.producedTickers.includes(vt)) : [];
        if (pbs.length > 0 && pbs.every(b => b.isTerminal && b.dailyProfit > EPS)) {
          prot.add(vt);
        }
      }
    }
    const addMove = (tickers: string[]) => {
      if (sets.length >= MAX_PRUNE_CANDS) {
        return;
      }
      const rem = tickers.filter(t => isRemovable(t, targetSet, ctx.config.overrides, prot));
      if (rem.length === 0) {
        return;
      }
      const nextSet = cascade(plan.selfProduceSet, rem, prot);
      const sig = setSig(nextSet);
      if (!seen.has(sig)) {
        seen.add(sig);
        sets.push(nextSet);
      }
    };
    const ceiling = Math.max(effectiveMinAvg, minSingle);
    for (const b of [...plan.bases].sort((a, b2) => a.dailyProfit - b2.dailyProfit)) {
      if (sets.length >= MAX_PRUNE_CANDS) {
        break;
      }
      const hasUnabs =
        b.unabsorbableSurplusValue !== undefined && b.unabsorbableSurplusValue > 1e-2;
      const allPosAttr = b.producedTickers.every(
        t => (benchmarksById.get(activeRecipes.get(t)?.id ?? '')?.attributedDailyProfit ?? 0) > EPS,
      );
      if (
        b.isManuallyEdited ||
        (phase === 'negative' &&
          !hasUnabs &&
          ((isWarmStarted && b.dailyProfit > 1e-2 && allPosAttr) ||
            (b.dailyProfit > ceiling && b.producedTickers.length <= 1))) ||
        (phase === 'threshold' &&
          b.dailyProfit >= ceiling &&
          (b.isTerminal || meetsTargetAvg(plan)))
      ) {
        continue;
      }
      if (!b.isTerminal) {
        addMove(b.producedTickers);
      }
      for (const t of sortByProfit(b.producedTickers, activeRecipes, benchmarksById)) {
        addMove([t]);
      }
    }
    return sets;
  };

  for (let step = 0; step < 12 && negEvals < maxNegEvals; step++) {
    let best: { set: Set<string>; plan: EvaluatedChain; gain: number } | undefined;
    for (const nextSet of buildCandidates(cur, 'negative')) {
      if (negEvals >= maxNegEvals) {
        break;
      }
      const nextPlan = evalSet(nextSet, 'neg', true);
      const gain = nextPlan.totalDailyProfit - cur.totalDailyProfit;
      if (gain > 1e-2 && (!best || gain > best.gain)) {
        best = { set: nextSet, plan: nextPlan, gain };
      }
    }
    if (!best) {
      break;
    }
    applyMove(best.set, best.plan, 'bought_negative', true);
  }
  directPrune();
  runPruneLowDemand();

  const countSingleViol = (p: EvaluatedChain) =>
    p.bases.filter(b => b.dailyProfit < minSingle - 1e-2).length;

  for (let step = 0; step < 15 && !meetsTargetAll(cur) && threshEvals < maxThreshEvals; step++) {
    const curViol = countSingleViol(cur);
    const curMetrics = toPlanMetrics(cur);
    let bestCandidate: { set: Set<string>; plan: EvaluatedChain } | undefined;
    for (const nextSet of buildCandidates(cur, 'threshold')) {
      if (threshEvals >= maxThreshEvals) {
        break;
      }
      const nextPlan = evalSet(nextSet, 'thresh', true);
      const nextMetrics = toPlanMetrics(nextPlan);
      if (comparePlanMetrics(nextMetrics, curMetrics, objectiveCfg) <= 0) {
        continue;
      }
      const lostVert =
        !meetsTargetAll(nextPlan) &&
        curViol > 0 &&
        countSingleViol(nextPlan) >= curViol &&
        nextPlan.verticalIntermediateCount < cur.verticalIntermediateCount &&
        cur.minBaseProfit > EPS;
      if (lostVert) {
        continue;
      }
      if (
        !bestCandidate ||
        comparePlanMetrics(nextMetrics, toPlanMetrics(bestCandidate.plan), objectiveCfg) > 0
      ) {
        bestCandidate = { set: nextSet, plan: nextPlan };
      }
    }
    if (!bestCandidate) {
      break;
    }
    applyMove(bestCandidate.set, bestCandidate.plan, 'bought_low_profit', true);
  }

  directPrune();
  runPruneLowDemand();
  pruneToBaseBudget();
  runPruneLowDemand();

  // Final exact HQ permit convergence on the winning assignment when pruning moves used fixed-permit probes.
  if (curNeedsHqConverge && hqConverges) {
    cur = evalSet(curSet, undefined, false);
    curNeedsHqConverge = false;
    if (!meetsTargetAll(cur) || (maxBaseBudget !== undefined && cur.bases.length > maxBaseBudget)) {
      directPrune();
      pruneToBaseBudget();
      if (curNeedsHqConverge) {
        cur = evalSet(curSet, undefined, false);
      }
    }
  }
  return { plan: cur, pruneReasons };
}

export function classifyMarketStatus(
  amount: number,
  dailyVol: number | undefined,
  hasMmBuy: boolean | undefined,
  side: 'buy' | 'sell',
  maxShare: number | undefined,
  isTerm = false,
): { share?: number; status: ChainMarketStatus } {
  if (side === 'sell' && hasMmBuy === true) {
    return {
      share: dailyVol !== undefined && dailyVol > EPS ? amount / dailyVol : 0,
      status: 'ok',
    };
  }
  if (dailyVol === undefined || !Number.isFinite(dailyVol)) {
    return { status: 'unknown' };
  }
  if (dailyVol <= EPS) {
    return { share: amount > EPS ? Infinity : 0, status: amount > EPS ? 'overload' : 'ok' };
  }
  const share = amount / dailyVol;
  const overload =
    side === 'sell' && !isTerm && maxShare !== undefined && maxShare > 0 ? maxShare : 0.7;
  return {
    share,
    status:
      share > overload + EPS
        ? 'overload'
        : share > Math.min(0.3, overload * 0.6) + EPS
          ? 'tight'
          : 'ok',
  };
}
