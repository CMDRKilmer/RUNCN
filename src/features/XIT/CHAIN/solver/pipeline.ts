import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type {
  PlanetDetail,
  SearchPlanet,
  Workforce,
} from '@src/features/XIT/PSEARCH/psearch-index';
import { calcNetFlowProfits, getMarketSellCap } from '../domain/economics';
import {
  calcTotalAddedPermits,
  collectBuildingWorkforceCogcs,
  resolvePlanetBaseCogc,
} from '../domain/efficiency';
import {
  buildChainRecipeIndex,
  expandReachableMaterials,
  selectOptionsToExpand,
} from '../domain/recipes';
import {
  MAX_BASE_AREA,
  type ChainBaseSiteSpec,
  type ChainConfig,
  type ChainDiagnostic,
  type ChainEconomics,
  type ChainExistingSite,
  type ChainFlowEntry,
  type ChainNodeResult,
  type ChainNodeStatus,
  type ChainPlanetConstraints,
  type ChainPlanResult,
  type ChainPlannedBase,
  type ChainRecipeBenchmark,
  type ChainRecipeOption,
  type ChainRouteSummary,
  type ExtractableResourceMap,
  type PlanetRecommendationOptions,
} from '../domain/types';
import {
  benchmarkSingleRecipe,
  clonePackerContextForPass2,
  createPackerContext,
  type PackerContext,
} from './base-packer';
import type { AssignmentSiteContext, EvaluatedChain } from './chain-assigner';
import { adaptBaseToExistingRetrofitSite } from './manual-edits';
import type { SiteScoreWeights } from './objective';
import {
  createPlanetConstraints,
  recommendChainPlanetsUnified,
  type RecommendChainPlanetsUnifiedParams,
  type UnifiedPlanetRecommendationResult,
} from './planet-matcher';
import {
  buildIndexedPlanetPool,
  buildSiteSpec,
  createNormalizedPlanetLookup,
  evaluateBaseOnPlanet,
  lookupLiveCogc,
  lookupPlanetDetail,
  lookupPlanetEnv,
  poolMatchesOptions,
  type IndexedPlanetPool,
  type PlanetPoolOptions,
} from './planet-pool';
import {
  buildFastRouteSummary,
  classifyMarketStatus,
  compareEvaluatedPlans,
  createLargeGraphPruneBudget,
  enumerateCandidateRoutes,
  normalizeTerminalTargets,
  pruneRouteToThreshold,
  resolveMaxBaseBudget,
  screenRoutesStage1,
  selectNonDominatedCandidates,
  type CandidateRoute,
  type ScreenedCandidateRoute,
} from './route-search';

const EPS = 1e-6;
type IoItem = { CommodityTicker: string; Amount: number };

const safeFinite = (v: number | undefined, fallback: number) =>
  v !== undefined && Number.isFinite(v) ? v : fallback;
const safeNonNeg = (v: number | undefined, fallback = 0) => Math.max(0, safeFinite(v, fallback));

const addMap = (m: Map<string, number>, k: string, d: number) => {
  if (d !== 0) {
    m.set(k, (m.get(k) ?? 0) + d);
  }
};

const pushList = <K, V>(m: Map<K, V[]>, k: K, v: V) => {
  const l = m.get(k);
  if (l) {
    l.push(v);
  } else {
    m.set(k, [v]);
  }
};

const eachIo = (items: readonly IoItem[], fn: (t: string, a: number) => void, exclude?: string) => {
  for (const it of items) {
    if (it.CommodityTicker && it.Amount > 0 && it.CommodityTicker !== exclude) {
      fn(it.CommodityTicker, it.Amount);
    }
  }
};

const emptyPlan = (targetTickers: string[], cyclesDetected: string[]): ChainPlanResult => ({
  targetTicker: targetTickers[0] ?? '',
  targetTickers,
  targetDailyOutputs: Object.fromEntries(targetTickers.map(t => [t, 0])),
  bases: [],
  nodes: [],
  alternatives: [],
  selectedRouteId: '',
  targetDailyOutput: 0,
  totalDailyProfit: 0,
  avgBaseProfit: 0,
  minBaseProfit: 0,
  meetsProfitThreshold: false,
  meetsSingleBaseProfitThreshold: false,
  totalBuildCost: 0,
  paybackDays: undefined,
  minStorageCycleDays: Infinity,
  netPurchases: [],
  workforcePurchases: [],
  netSales: [],
  marketWarnings: [],
  unpricedTickers: [],
  cyclesDetected,
});

export interface PlanIndustrialChainParams {
  catalog: readonly FioBuilding[];
  workforceNeeds: readonly WorkforceNeed[];
  extractableResources: ExtractableResourceMap;
  economics: ChainEconomics;
  config: ChainConfig;
  planetConstraints?: ChainPlanetConstraints;
  selectedRouteId?: string;
  onlyRouteId?: string;
  /** Optional existing sites + matched base-to-planet map for unified HQ permit convergence. */
  existingSites?: readonly ChainExistingSite[];
  basePlanetMap?: ReadonlyMap<string, string>;
}

interface PlanPassReuseState {
  packerCtx: PackerContext;
  recipeIndex: Map<string, ChainRecipeOption[]>;
  unavailableTickers: Set<string>;
  reachableDepths: Map<string, number>;
  cyclesDetected: string[];
  expandedOptions: Map<string, ChainRecipeOption[]>;
  allBenches: Map<string, ChainRecipeBenchmark[]>;
  benchesById: Map<string, ChainRecipeBenchmark>;
  allRoutes: CandidateRoute[];
  winningSelfProduceSet: Set<string>;
  winningPruneReasons: Map<string, ChainNodeStatus>;
  winningAddedPermits: number;
}

export function planIndustrialChain(params: PlanIndustrialChainParams): ChainPlanResult {
  return planIndustrialChainInternal(params).result;
}

function planIndustrialChainInternal(
  params: PlanIndustrialChainParams,
  pass1Reuse?: PlanPassReuseState,
): { result: ChainPlanResult; reuseState?: PlanPassReuseState } {
  const {
    catalog,
    workforceNeeds,
    extractableResources,
    economics,
    config,
    planetConstraints,
    selectedRouteId,
    onlyRouteId,
    existingSites,
    basePlanetMap,
  } = params;
  const terminals = normalizeTerminalTargets(config);
  const targetTickers = terminals.map(t => t.ticker);
  const targetSet = new Set(targetTickers);
  if (terminals.length === 0) {
    return { result: emptyPlan([], []) };
  }

  const mergedOv: Record<string, ChainConfig['overrides'][string]> = { ...config.overrides };
  for (const term of terminals) {
    const ex = mergedOv[term.ticker];
    if (ex?.mode === 'buy') {
      if (term.recipeId !== undefined) {
        mergedOv[term.ticker] = { mode: 'produce', recipeId: term.recipeId };
      } else {
        delete mergedOv[term.ticker];
      }
    } else if (term.recipeId !== undefined && ex?.recipeId === undefined) {
      mergedOv[term.ticker] = { mode: ex?.mode ?? 'produce', recipeId: term.recipeId };
    }
  }

  const nextConfig: ChainConfig = {
    ...config,
    targetTicker: targetTickers[0],
    overrides: mergedOv,
  };
  const ctx = pass1Reuse
    ? clonePackerContextForPass2(pass1Reuse.packerCtx, nextConfig, planetConstraints)
    : createPackerContext(catalog, workforceNeeds, economics, nextConfig, planetConstraints);

  let recipeIndex: Map<string, ChainRecipeOption[]>;
  let unavailableTickers: Set<string>;
  let reachableDepths: Map<string, number>;
  let cyclesDetected: string[];
  let expandedOptions: Map<string, ChainRecipeOption[]>;
  let allBenches: Map<string, ChainRecipeBenchmark[]>;
  let benchesById: Map<string, ChainRecipeBenchmark>;
  let allRoutes: CandidateRoute[];

  if (pass1Reuse) {
    recipeIndex = pass1Reuse.recipeIndex;
    unavailableTickers = pass1Reuse.unavailableTickers;
    reachableDepths = pass1Reuse.reachableDepths;
    cyclesDetected = pass1Reuse.cyclesDetected;
    expandedOptions = pass1Reuse.expandedOptions;
    allBenches = pass1Reuse.allBenches;
    benchesById = pass1Reuse.benchesById;
    allRoutes = pass1Reuse.allRoutes;
  } else {
    const builtIdx = buildChainRecipeIndex(
      catalog,
      extractableResources,
      config.extractionFactor,
      planetConstraints,
      economics,
    );
    recipeIndex = builtIdx.index;
    unavailableTickers = builtIdx.unavailableTickers;
    const expanded = expandReachableMaterials(
      targetTickers,
      recipeIndex,
      economics,
      ctx.config.overrides,
    );
    reachableDepths = expanded.depths;
    cyclesDetected = expanded.cycles;
    expandedOptions = expanded.expandedOptions;

    allBenches = new Map<string, ChainRecipeBenchmark[]>();
    benchesById = new Map<string, ChainRecipeBenchmark>();
    for (const ticker of reachableDepths.keys()) {
      const ov = ctx.config.overrides[ticker];
      const baseOpts =
        ov?.mode === 'buy' || ov?.recipeId !== undefined
          ? selectOptionsToExpand(ticker, recipeIndex.get(ticker) ?? [], economics)
          : (expandedOptions.get(ticker) ?? recipeIndex.get(ticker) ?? []);
      const optMap = new Map(baseOpts.map(o => [o.id, o]));
      for (const o of expandedOptions.get(ticker) ?? []) {
        optMap.set(o.id, o);
      }
      const benches = [...optMap.values()].map(opt => {
        const b = benchmarkSingleRecipe(ctx, opt, undefined, targetSet.has(ticker));
        benchesById.set(opt.id, b);
        return b;
      });
      benches.sort((a, b) =>
        a.option.isByproduct !== b.option.isByproduct
          ? a.option.isByproduct
            ? 1
            : -1
          : b.attributedDailyProfit - a.attributedDailyProfit,
      );
      allBenches.set(ticker, benches);
    }

    const termBlds = new Set(
      targetTickers.flatMap(t =>
        (allBenches.get(t) ?? [])
          .filter(b => b.fullBaseBuildings > 0 && !b.option.isExtraction)
          .map(b => b.option.building.Ticker),
      ),
    );
    const nonDom = new Map(
      [...allBenches].map(([t, bs]) => [
        t,
        selectNonDominatedCandidates(t, targetSet, termBlds, bs, ctx.config),
      ]),
    );

    allRoutes = enumerateCandidateRoutes(
      targetTickers,
      nonDom,
      reachableDepths,
      ctx.economics,
      ctx.config.overrides,
      config.mode,
    );
  }

  const existingByPlanet =
    existingSites && existingSites.length > 0
      ? new Map(existingSites.map(s => [s.planetId.toUpperCase(), s]))
      : undefined;
  const participatingExisting =
    existingSites && existingSites.length > 0
      ? config.existingSiteIds && config.existingSiteIds.length > 0
        ? (() => {
            const idSet = new Set(config.existingSiteIds.map(id => id.toUpperCase()));
            const matched = existingSites.filter(s => idSet.has(s.planetId.toUpperCase()));
            return matched.length > 0 ? matched : existingSites;
          })()
        : existingSites
      : [];
  const isPureRetrofitPlan =
    config.planMode === 'retrofit' ||
    (config.allowNewBases === false && participatingExisting.length > 0);
  const hasPreRetrofitBaseline = participatingExisting.some(
    s => s.currentDailyProfit !== undefined && Number.isFinite(s.currentDailyProfit),
  );
  const preRetrofitAvgProfit =
    isPureRetrofitPlan && hasPreRetrofitBaseline && participatingExisting.length > 0
      ? participatingExisting.reduce(
          (sum, s) =>
            sum +
            (s.currentDailyProfit !== undefined && Number.isFinite(s.currentDailyProfit)
              ? s.currentDailyProfit
              : 0),
          0,
        ) / participatingExisting.length
      : undefined;
  const routeCompareConfig =
    preRetrofitAvgProfit !== undefined
      ? {
          ...ctx.config,
          minAvgBaseProfit: Math.max(
            safeFinite(ctx.config.minAvgBaseProfit, 0),
            preRetrofitAvgProfit + 0.02,
          ),
        }
      : ctx.config;

  const lockedPass2Route =
    pass1Reuse && onlyRouteId !== undefined ? allRoutes.find(r => r.id === onlyRouteId) : undefined;

  let rankedScreened: ScreenedCandidateRoute[] = [];
  let stage2Entries: {
    route: CandidateRoute;
    warmStartSet?: ReadonlySet<string>;
    warmStartPruneReasons?: ReadonlyMap<string, ChainNodeStatus>;
    fastPass2Verify?: boolean;
    estBaseCount?: number;
  }[];
  let isLargeGraph: boolean;

  if (lockedPass2Route && pass1Reuse) {
    isLargeGraph = lockedPass2Route.topoOrder.length >= 12;
    stage2Entries = [
      {
        route: lockedPass2Route,
        warmStartSet: pass1Reuse.winningSelfProduceSet,
        warmStartPruneReasons: pass1Reuse.winningPruneReasons,
        fastPass2Verify: true,
        estBaseCount: pass1Reuse.winningAddedPermits,
      },
    ];
  } else {
    const screened = screenRoutesStage1({
      ctx,
      allRoutes,
      terminals,
      targetTickers,
      targetSet,
      allBenches,
      benchmarksById: benchesById,
      unavailableTickers,
      selectedRouteId,
      onlyRouteId,
      preRetrofitAvgProfit,
    });
    rankedScreened = screened.rankedScreened;
    isLargeGraph = screened.isLargeGraph;
    stage2Entries = screened.stage2Routes.map(entry => ({
      route: entry.route,
      warmStartSet: entry.pruned.warmStartSet,
      warmStartPruneReasons: entry.pruned.warmStartPruneReasons,
      estBaseCount: entry.pruned.screen.baseCount,
    }));
  }

  const initWarmPermits =
    ctx.config.companyHq !== undefined && ctx.config.companyHqAddedPermits === undefined
      ? pass1Reuse
        ? pass1Reuse.winningAddedPermits
        : isPureRetrofitPlan
          ? 0
          : stage2Entries[0]?.estBaseCount !== undefined && stage2Entries[0].estBaseCount > 0
            ? stage2Entries[0].estBaseCount
            : undefined
      : undefined;

  const siteCtx: AssignmentSiteContext = {
    existingByPlanet,
    basePlanetMap,
    verticalProbeCache: new Map<string, number | null>(),
    fullOutCache: new Map<string, number>(),
    warmAddedPermits: initWarmPermits,
  };
  const sharedBudget = isLargeGraph ? createLargeGraphPruneBudget() : undefined;
  const sharedEvalCache = new Map<string, EvaluatedChain>();

  const evalRoutes: {
    route: CandidateRoute;
    plan: EvaluatedChain;
    pruneReasons: Map<string, ChainNodeStatus>;
    summary: ChainRouteSummary;
  }[] = [];

  for (let idx = 0; idx < stage2Entries.length; idx++) {
    const entry = stage2Entries[idx];
    const route = entry.route;
    const pruned = pruneRouteToThreshold(
      ctx,
      terminals,
      targetTickers,
      targetSet,
      route.activeRecipes,
      route.topoOrder,
      allBenches,
      benchesById,
      unavailableTickers,
      {
        siteCtx,
        sharedBudget,
        remainingRoutes: stage2Entries.length - idx,
        sharedEvalCache,
        preRetrofitAvgProfit,
        warmStartSet: entry.warmStartSet,
        warmStartPruneReasons: entry.warmStartPruneReasons,
        fastPass2Verify: entry.fastPass2Verify,
      },
    );
    evalRoutes.push({
      route,
      ...pruned,
      summary: {
        id: route.id,
        label: route.label,
        recipeMap: Object.fromEntries([...route.activeRecipes].map(([t, o]) => [t, o.id])),
        baseCount: pruned.plan.bases.length,
        targetDailyOutput: pruned.plan.targetDailyOutput,
        targetDailyOutputs: { ...pruned.plan.targetDailyOutputs },
        totalDailyProfit: pruned.plan.totalDailyProfit,
        avgBaseProfit: pruned.plan.avgBaseProfit,
        minBaseProfit: pruned.plan.minBaseProfit,
        meetsProfitThreshold: pruned.plan.meetsProfitThreshold,
        minStorageCycleDays: pruned.plan.minStorageCycleDays,
      },
    });
  }

  if (evalRoutes.length === 0) {
    return { result: emptyPlan(targetTickers, cyclesDetected) };
  }

  evalRoutes.sort((a, b) => compareEvaluatedPlans(b.plan, a.plan, routeCompareConfig));
  const chosen =
    (selectedRouteId !== undefined
      ? evalRoutes.find(x => x.route.id === selectedRouteId)
      : undefined) ?? evalRoutes[0];
  const { route, plan, pruneReasons } = chosen;

  const baseKeysByTicker = new Map<string, string[]>();
  const chainIn = new Map<string, number>();
  const chainOut = new Map<string, number>();
  const wfNeed = new Map<string, number>();
  const netAll = new Map<string, number>();
  const unpriced = new Set<string>();
  const manualProduced = new Set<string>();
  const manualTickers = new Set<string>();

  for (const base of plan.bases) {
    const baseProdSet = new Set<string>(base.producedTickers);
    for (const g of base.production) {
      for (const l of g.lines) {
        if (l.dailyBatches > EPS) {
          eachIo(l.option.recipe.Outputs, k => baseProdSet.add(k));
          if (base.isManuallyEdited) {
            manualProduced.add(l.option.outputTicker);
            manualTickers.add(l.option.outputTicker);
            eachIo(l.option.recipe.Inputs, k => manualTickers.add(k));
          }
        }
        eachIo(l.option.recipe.Inputs, (k, a) => addMap(chainIn, k, a * l.dailyBatches));
        eachIo(l.option.recipe.Outputs, (k, a) => addMap(chainOut, k, a * l.dailyBatches));
      }
    }
    for (const t of baseProdSet) {
      pushList(baseKeysByTicker, t, base.key);
    }
    for (const [t, n] of base.netFlows) {
      addMap(netAll, t, n);
    }
    for (const [t, w] of Object.entries(base.workforceConsumption)) {
      if (w > EPS) {
        addMap(wfNeed, t, w);
      }
    }
  }

  const activeTickers = new Set([...targetTickers, ...plan.selfProduceSet, ...manualTickers]);
  for (const t of plan.selfProduceSet) {
    const opt = route.activeRecipes.get(t);
    if (opt) {
      eachIo(opt.recipe.Inputs, k => activeTickers.add(k));
    }
  }
  const termExplicit = new Map(terminals.map(t => [t.ticker, t.explicitDailyOutput]));
  const maxShare = ctx.config.maxSurplusMarketShare;

  const nodes: ChainNodeResult[] = [...activeTickers].map(ticker => {
    const baseKeys = baseKeysByTicker.get(ticker) ?? [];
    const prod = chainOut.get(ticker) ?? 0;
    const actuallyBuilt = prod > EPS && baseKeys.length > 0;
    const isProd =
      (plan.selfProduceSet.has(ticker) && actuallyBuilt) ||
      (!plan.selfProduceSet.has(ticker) && manualProduced.has(ticker) && actuallyBuilt);
    const opt = route.activeRecipes.get(ticker);
    const cands = allBenches.get(ticker) ?? [];
    const inpNeed = chainIn.get(ticker) ?? 0;
    const demand = targetSet.has(ticker) ? (termExplicit.get(ticker) ?? 0) + inpNeed : inpNeed;
    const surplus = Math.max(0, prod - inpNeed - (wfNeed.get(ticker) ?? 0));
    const bought = Math.max(0, inpNeed - prod);
    const status: ChainNodeStatus = isProd
      ? 'produced'
      : plan.selfProduceSet.has(ticker)
        ? unavailableTickers.has(ticker) ||
          (planetConstraints !== undefined &&
            Boolean(
              opt &&
              (opt.isExtraction || opt.building.Ticker === 'FRM' || opt.building.Ticker === 'ORC'),
            ))
          ? 'bought_no_planet'
          : 'bought_low_profit'
        : (pruneReasons.get(ticker) ??
          (unavailableTickers.has(ticker)
            ? 'bought_no_planet'
            : cands.length === 0
              ? 'bought_no_recipe'
              : 'bought_low_profit'));
    if (isProd && opt) {
      for (const u of benchesById.get(opt.id)?.unpricedTickers ?? []) {
        unpriced.add(u);
      }
    } else if (bought > EPS && economics.getBuyPrice(ticker) === undefined) {
      unpriced.add(ticker);
    }
    const liq = economics.getMarketLiquidity?.(ticker);
    const sm =
      surplus > EPS
        ? classifyMarketStatus(
            surplus,
            liq?.dailyMarketVolume,
            liq?.hasMmBuy,
            'sell',
            maxShare,
            targetSet.has(ticker),
          )
        : undefined;
    return {
      ticker,
      depth: route.depths.get(ticker) ?? reachableDepths.get(ticker) ?? 0,
      status,
      selectedRecipeId: isProd ? opt?.id : undefined,
      selectedBuilding: isProd ? opt?.building.Ticker : undefined,
      selectedRecipeName: isProd ? opt?.recipe.RecipeName : undefined,
      candidates: cands,
      dailyDemand: demand,
      dailyProduced: prod,
      dailySurplus: surplus,
      dailyBought: bought,
      dailyMarketVolume: liq?.dailyMarketVolume,
      surplusMarketShare: sm?.share,
      surplusMarketStatus: sm?.status,
      baseKeys,
    };
  });
  nodes.sort((a, b) =>
    a.depth !== b.depth
      ? a.depth - b.depth
      : a.status !== b.status && (a.status === 'produced' || b.status === 'produced')
        ? a.status === 'produced'
          ? -1
          : 1
        : b.dailyDemand - a.dailyDemand,
  );

  const makeFlow = (
    ticker: string,
    amount: number,
    side: 'buy' | 'sell',
    isWorkforce: boolean,
    mktAmt = amount,
  ): ChainFlowEntry => {
    const unitPrice =
      side === 'buy' ? (economics.getBuyPrice(ticker) ?? 0) : (economics.getSellPrice(ticker) ?? 0);
    const mass = economics.getMaterialMass(ticker);
    const liq = economics.getMarketLiquidity?.(ticker);
    const isTerm = side === 'sell' && targetSet.has(ticker);
    const gross = amount * unitPrice;
    const cap = side === 'sell' ? getMarketSellCap(ticker, economics, maxShare) : undefined;
    const absorbable = cap !== undefined ? Math.min(amount, cap) : amount;
    const effective = side === 'sell' && !isTerm ? absorbable : amount;
    const unabs = Math.max(0, amount - absorbable);
    const market = classifyMarketStatus(
      mktAmt,
      liq?.dailyMarketVolume,
      liq?.hasMmBuy,
      side,
      maxShare,
      isTerm,
    );
    return {
      ticker,
      dailyAmount: amount,
      unitPrice,
      dailyValue: effective * unitPrice,
      grossDailyValue:
        side === 'sell' && Math.abs(gross - effective * unitPrice) > 1e-2 ? gross : undefined,
      absorbableAmount: side === 'sell' ? absorbable : undefined,
      unabsorbableAmount: side === 'sell' && unabs > EPS ? unabs : undefined,
      dailyMarketVolume: liq?.dailyMarketVolume,
      orderBookDepth: side === 'sell' ? liq?.orderBookDemand : liq?.orderBookSupply,
      marketShare: market.share,
      hasMmBuy: liq?.hasMmBuy,
      marketStatus: market.status,
      isTerminalSale: side === 'sell' ? isTerm : undefined,
      dailyWeight: amount * (mass?.weight ?? 0),
      dailyVolume: amount * (mass?.volume ?? 0),
      isWorkforce,
    };
  };

  const netPurchases: ChainFlowEntry[] = [];
  const workforcePurchases: ChainFlowEntry[] = [];
  const netSales: ChainFlowEntry[] = [];
  for (const [ticker, net] of netAll) {
    if (net > EPS) {
      if (economics.getSellPrice(ticker) === undefined) {
        unpriced.add(ticker);
      }
      netSales.push(makeFlow(ticker, net, 'sell', false));
    } else if (net < -EPS) {
      const totalBuy = -net;
      if (economics.getBuyPrice(ticker) === undefined) {
        unpriced.add(ticker);
      }
      const wfPart = Math.min(totalBuy, wfNeed.get(ticker) ?? 0);
      const rawPart = Math.max(0, totalBuy - wfPart);
      if (rawPart > EPS) {
        netPurchases.push(makeFlow(ticker, rawPart, 'buy', false, totalBuy));
      }
      if (wfPart > EPS) {
        workforcePurchases.push(makeFlow(ticker, wfPart, 'buy', true, totalBuy));
      }
    }
  }
  const byVal = (a: ChainFlowEntry, b: ChainFlowEntry) => b.dailyValue - a.dailyValue;
  netPurchases.sort(byVal);
  workforcePurchases.sort(byVal);
  netSales.sort(byVal);

  const marketWarnings = netSales
    .filter(x => x.marketStatus === 'overload' || (x.unabsorbableAmount ?? 0) > EPS)
    .sort((a, b) => (b.marketShare ?? 0) - (a.marketShare ?? 0));
  const unpricedTickers = [...unpriced].sort();

  const diagnostics: ChainDiagnostic[] = [];
  const maxBaseBudget = resolveMaxBaseBudget(ctx.config);
  const prunedBaseLimitCount = nodes.filter(n => n.status === 'bought_base_limit').length;
  if (prunedBaseLimitCount > 0 && maxBaseBudget !== undefined) {
    diagnostics.push({
      code: 'base_limit_pruned',
      params: { count: prunedBaseLimitCount, maxBaseBudget },
    });
  }
  if (maxBaseBudget !== undefined && plan.bases.length > maxBaseBudget) {
    diagnostics.push({
      code: 'base_limit_exceeded',
      params: { baseCount: plan.bases.length, siteCount: maxBaseBudget, maxBaseBudget },
    });
  }
  if (cyclesDetected.length > 0) {
    diagnostics.push({
      code: 'cycle_detected',
      params: { count: cyclesDetected.length, cycles: cyclesDetected.join('、') },
    });
  }
  if (unpricedTickers.length > 0) {
    diagnostics.push({
      code: 'unpriced_materials',
      params: { count: unpricedTickers.length, tickers: unpricedTickers.join('、') },
    });
  }
  if (marketWarnings.length > 0) {
    diagnostics.push({
      code: 'market_overload',
      params: {
        count: marketWarnings.length,
        tickers: marketWarnings.map(w => w.ticker).join('、'),
      },
    });
  }
  if (
    preRetrofitAvgProfit !== undefined &&
    plan.bases.length > 0 &&
    plan.avgBaseProfit <= preRetrofitAvgProfit + EPS
  ) {
    diagnostics.push({
      code: 'retrofit_avg_profit_below_baseline',
      params: {
        preAvg: preRetrofitAvgProfit,
        postAvg: plan.avgBaseProfit,
        delta: plan.avgBaseProfit - preRetrofitAvgProfit,
        matchedCount: plan.bases.length,
      },
    });
  }

  const topAlts: ChainRouteSummary[] = [];
  const altIds = new Set<string>();
  const pushAlt = (s: ChainRouteSummary) => {
    if (!altIds.has(s.id) && topAlts.length < 5) {
      altIds.add(s.id);
      topAlts.push(s);
    }
  };
  for (const ev of evalRoutes) {
    pushAlt(ev.summary);
  }
  // Fill remaining alternative slots (up to 5) with Stage-1 screened routes,
  // prioritizing distinct representative archetypes before branch variants.
  if (topAlts.length < 5 && rankedScreened.length > evalRoutes.length) {
    const archetypeOrder: CandidateRoute['archetype'][] =
      config.mode === 'output'
        ? ['output', 'profit', 'vertical', 'same_expertise', 'raw_direct']
        : ['profit', 'vertical', 'same_expertise', 'output', 'raw_direct'];
    for (const arch of archetypeOrder) {
      if (topAlts.length >= 5) {
        break;
      }
      const found = rankedScreened.find(x => x.route.archetype === arch && !altIds.has(x.route.id));
      if (found) {
        pushAlt(
          buildFastRouteSummary(
            found.route.id,
            found.route.label,
            found.route.activeRecipes,
            found.pruned.screen,
            ctx.config.minStorageDays,
          ),
        );
      }
    }
    for (const item of rankedScreened) {
      if (topAlts.length >= 5) {
        break;
      }
      if (!altIds.has(item.route.id)) {
        pushAlt(
          buildFastRouteSummary(
            item.route.id,
            item.route.label,
            item.route.activeRecipes,
            item.pruned.screen,
            ctx.config.minStorageDays,
          ),
        );
      }
    }
  }
  if (!altIds.has(route.id)) {
    topAlts.push(chosen.summary);
  }

  const result: ChainPlanResult = {
    targetTicker: targetTickers[0],
    targetTickers,
    targetDailyOutputs: plan.targetDailyOutputs,
    bases: plan.bases,
    nodes,
    alternatives: topAlts,
    selectedRouteId: route.id,
    targetDailyOutput: plan.targetDailyOutput,
    totalDailyProfit: plan.totalDailyProfit,
    avgBaseProfit: plan.avgBaseProfit,
    minBaseProfit: plan.minBaseProfit,
    meetsProfitThreshold: plan.meetsProfitThreshold,
    meetsSingleBaseProfitThreshold: plan.meetsSingleBaseProfitThreshold,
    totalBuildCost: plan.totalBuildCost,
    paybackDays:
      plan.totalDailyProfit > 0 && plan.totalBuildCost > 0
        ? plan.totalBuildCost / plan.totalDailyProfit
        : undefined,
    minStorageCycleDays: plan.minStorageCycleDays,
    plannedAddedPermits: plan.plannedAddedPermits,
    netPurchases,
    workforcePurchases,
    netSales,
    marketWarnings,
    unpricedTickers,
    cyclesDetected,
    diagnostics: diagnostics.length > 0 ? diagnostics : undefined,
  };

  return {
    result,
    reuseState: {
      packerCtx: ctx,
      recipeIndex,
      unavailableTickers,
      reachableDepths,
      cyclesDetected,
      expandedOptions,
      allBenches,
      benchesById,
      allRoutes,
      winningSelfProduceSet: new Set(plan.selfProduceSet),
      winningPruneReasons: new Map(pruneReasons),
      winningAddedPermits: plan.plannedAddedPermits,
    },
  };
}

/**
 * Backward-compatible wrapper around `recommendChainPlanetsUnified` that preserves
 * existing call signatures from legacy `chain-planets.ts` callers and tests.
 */
export function recommendChainPlanets(
  params: RecommendChainPlanetsUnifiedParams,
): UnifiedPlanetRecommendationResult {
  return recommendChainPlanetsUnified(params);
}

export interface PlanChainWithPlanetsParams {
  catalog: readonly FioBuilding[];
  workforceNeeds: readonly WorkforceNeed[];
  extractableResources: ExtractableResourceMap;
  economics: ChainEconomics;
  config: ChainConfig;
  planets: readonly SearchPlanet[];
  pool?: IndexedPlanetPool;
  details?: Readonly<Record<string, PlanetDetail>>;
  planetEnvs?: Readonly<Record<string, PlanetEnvironment>>;
  liveCogcByPlanet?: Readonly<Record<string, readonly string[]>>;
  popr?: Readonly<Record<string, Workforce>>;
  manualSelections?: Readonly<Record<string, string>>;
  /** Unified existing sites participating in planning (pure retrofit or hybrid competition). */
  existingSites?: readonly ChainExistingSite[];
  /** Legacy alias for `existingSites`. */
  retrofitSites?: readonly ChainExistingSite[];
  planetOptions: PlanetRecommendationOptions;
  selectedRouteId?: string;
  onlyRouteId?: string;
  topN?: number;
  marketCurrency?: string;
  allowAnyFeeCurrency?: boolean;
  siteScoreWeights?: Partial<SiteScoreWeights>;
}

function resolveUnifiedPlanningScenario(
  config: ChainConfig,
  planetOptions: PlanetRecommendationOptions,
  existingSites: readonly ChainExistingSite[],
) {
  const existingSiteIdSet = new Set<string>();
  for (const id of config.existingSiteIds ?? []) {
    if (id) {
      existingSiteIdSet.add(id.toUpperCase());
    }
  }
  for (const site of existingSites) {
    existingSiteIdSet.add(site.planetId.toUpperCase());
  }
  for (const id of planetOptions.retrofitPlanetIds ?? []) {
    if (id) {
      existingSiteIdSet.add(id.toUpperCase());
    }
  }
  const existingSiteIds = [...existingSiteIdSet];

  const isPureRetrofit =
    config.planMode === 'retrofit' ||
    (config.allowNewBases === false && existingSiteIds.length > 0) ||
    (config.allowNewBases === undefined && planetOptions.retrofitPlanetIds !== undefined);
  const allowNewBases = isPureRetrofit ? false : (config.allowNewBases ?? true);
  const allowExpandExisting = config.allowExpandExisting ?? false;

  const effectiveMaxBaseBudget =
    config.maxBaseBudget !== undefined
      ? config.maxBaseBudget
      : isPureRetrofit && existingSiteIds.length > 0
        ? existingSiteIds.length
        : undefined;

  const effectiveConfig: ChainConfig = {
    ...config,
    existingSiteIds,
    allowNewBases,
    allowExpandExisting,
    ...(effectiveMaxBaseBudget !== undefined ? { maxBaseBudget: effectiveMaxBaseBudget } : {}),
  };

  const poolOptions: PlanetPoolOptions = {
    ...planetOptions,
    existingSiteIds,
    allowNewBases,
    retrofitPlanetIds: isPureRetrofit ? existingSiteIds : undefined,
  };

  return {
    existingSiteIds,
    isPureRetrofit,
    allowNewBases,
    allowExpandExisting,
    effectiveConfig,
    poolOptions,
  };
}

function recalculatePlanTotalsAfterAdaptation(params: {
  plan: ChainPlanResult;
  adaptedBases: ChainPlannedBase[];
  economics: ChainEconomics;
  config: ChainConfig;
  existingSiteById: ReadonlyMap<string, ChainExistingSite>;
  matchedPlanetByBase: ReadonlyMap<string, string>;
}): ChainPlanResult {
  const { plan, adaptedBases, economics, config, existingSiteById, matchedPlanetByBase } = params;
  const targetSet = new Set(plan.targetTickers);
  const netAll = new Map<string, number>();
  let totalRepairs = 0;
  let totalBuildCost = 0;
  let minBaseProfit = adaptedBases.length > 0 ? Infinity : 0;
  let minStorageCycleDays = Infinity;
  for (const b of adaptedBases) {
    totalRepairs += b.dailyRepairs;
    totalBuildCost += b.buildCost;
    minBaseProfit = Math.min(minBaseProfit, b.dailyProfit);
    minStorageCycleDays = Math.min(minStorageCycleDays, b.storage.cycleDays);
    for (const [t, n] of b.netFlows) {
      addMap(netAll, t, n);
    }
  }
  const { effectiveProfit: totalDailyProfit } = calcNetFlowProfits(
    netAll,
    totalRepairs,
    targetSet,
    economics,
    config.maxSurplusMarketShare,
  );
  const avgBaseProfit = adaptedBases.length > 0 ? totalDailyProfit / adaptedBases.length : 0;
  const minAvg = safeFinite(config.minAvgBaseProfit, 0);
  const minSingle = safeNonNeg(config.minSingleBaseProfit, 0);
  const meetsAvg = adaptedBases.length > 0 && avgBaseProfit >= minAvg - 1e-2;
  const meetsSingle = adaptedBases.length > 0 && minBaseProfit >= minSingle - 1e-2;
  const plannedAddedPermits =
    config.companyHqAddedPermits !== undefined
      ? Math.max(0, Math.floor(config.companyHqAddedPermits))
      : calcTotalAddedPermits(adaptedBases, existingSiteById, matchedPlanetByBase);

  return {
    ...plan,
    bases: adaptedBases,
    totalDailyProfit,
    avgBaseProfit,
    minBaseProfit,
    meetsProfitThreshold: meetsAvg && meetsSingle,
    meetsSingleBaseProfitThreshold: meetsSingle,
    totalBuildCost,
    paybackDays:
      totalDailyProfit > 0 && totalBuildCost > 0 ? totalBuildCost / totalDailyProfit : undefined,
    minStorageCycleDays,
    plannedAddedPermits,
  };
}

/**
 * Unified two-pass planning + planet matching orchestrator supporting:
 * 1. Pure New (`existingSites` empty & `allowNewBases !== false`)
 * 2. Pure Retrofit (`existingSites` non-empty & `allowNewBases === false`, or legacy `planMode === 'retrofit'`)
 * 3. Hybrid Competition (`existingSites` non-empty & `allowNewBases === true`)
 */
export function planChainWithPlanets(params: PlanChainWithPlanetsParams): {
  plan: ChainPlanResult;
  recommendation: UnifiedPlanetRecommendationResult;
} {
  const {
    catalog,
    workforceNeeds,
    extractableResources,
    economics,
    config,
    planets,
    planetOptions,
    selectedRouteId,
    onlyRouteId,
    topN = 5,
    marketCurrency,
    allowAnyFeeCurrency,
    siteScoreWeights,
  } = params;
  const details = params.details ?? {};
  const planetEnvs = params.planetEnvs ?? {};
  const liveCogcByPlanet = params.liveCogcByPlanet ?? {};
  const popr = params.popr ?? {};
  const manual = params.manualSelections ?? {};
  const existingSites = params.existingSites ?? params.retrofitSites ?? [];
  const existingSiteById = new Map(existingSites.map(s => [s.planetId.toUpperCase(), s]));
  const buildingByTicker = new Map(catalog.map(b => [b.Ticker, b]));

  const { isPureRetrofit, allowNewBases, allowExpandExisting, effectiveConfig, poolOptions } =
    resolveUnifiedPlanningScenario(config, planetOptions, existingSites);

  const lookup = createNormalizedPlanetLookup({
    details,
    planetEnvs,
    liveCogcByPlanet,
    popr,
  });
  const sharedPool =
    params.pool && poolMatchesOptions(params.pool, poolOptions)
      ? params.pool
      : buildIndexedPlanetPool(planets, poolOptions);
  const hasManual =
    (effectiveConfig.baseEdits !== undefined &&
      Object.keys(effectiveConfig.baseEdits).length > 0) ||
    Object.keys(effectiveConfig.stoOverrides).length > 0 ||
    Object.values(manual).some(Boolean);

  const common = {
    planets,
    pool: sharedPool,
    details,
    planetEnvs,
    liveCogcByPlanet,
    popr,
    existingSites,
    allowNewBases,
    now: lookup.now,
  };

  const runPlan = (
    pinned?: ReadonlyMap<string, ChainBaseSiteSpec>,
    routeId?: string,
    pinOnly?: string,
    addedPermitsOverride?: number,
    basePlanetMap?: ReadonlyMap<string, string>,
    pass1Reuse?: PlanPassReuseState,
  ) =>
    planIndustrialChainInternal(
      {
        catalog,
        workforceNeeds,
        extractableResources,
        economics,
        config:
          addedPermitsOverride !== undefined
            ? { ...effectiveConfig, companyHqAddedPermits: addedPermitsOverride }
            : effectiveConfig,
        planetConstraints: createPlanetConstraints({
          ...common,
          options: poolOptions,
          manualSelections: manual,
          pinnedSites: pinned,
          corporateHqPlanetId: effectiveConfig.corporateHqPlanetId,
        }),
        selectedRouteId: routeId,
        onlyRouteId: pinOnly,
        existingSites,
        basePlanetMap,
      },
      pass1Reuse,
    );

  const runRec = (
    bases: readonly ChainPlannedBase[],
    man: Readonly<Record<string, string>>,
    pref?: Readonly<Record<string, string>>,
  ) =>
    recommendChainPlanetsUnified({
      ...common,
      bases,
      options: poolOptions,
      allowExpandExisting,
      economics,
      buildingByTicker,
      config: effectiveConfig,
      marketCurrency,
      allowAnyFeeCurrency,
      manualSelections: man,
      preferredSelections: pref,
      corporateHqPlanetId: effectiveConfig.corporateHqPlanetId,
      topN,
      siteScoreWeights,
    });

  // Pass 1: route planning + unified site competition / matching
  const pass1 = runPlan(
    undefined,
    selectedRouteId,
    onlyRouteId ?? (selectedRouteId && hasManual ? selectedRouteId : undefined),
  );
  let plan = pass1.result;
  let latestReuseState = pass1.reuseState;
  let recommendation = runRec(plan.bases, manual);

  // Inspect Pass 1 matched sites to detect physical/economic drift requiring Pass 2 sync.
  const pinned = new Map<string, ChainBaseSiteSpec>();
  const matchedPlanetByBase = new Map<string, string>();
  let needsSync = isPureRetrofit && plan.bases.length > 0;

  for (const b of plan.bases) {
    const picked = recommendation.selectedByBase.get(b.key);
    if (!picked) {
      continue;
    }
    matchedPlanetByBase.set(b.key, picked.planet.id);
    const existing = existingSiteById.get(picked.planet.id.toUpperCase());
    const baseSpec = buildSiteSpec(
      picked.planet,
      b.extractsResources,
      b.hasFarming,
      b.extractResourceTypes,
      lookupPlanetDetail(lookup, picked.planet.id),
      lookupPlanetEnv(lookup, picked.planet.id),
      effectiveConfig.corporateHqPlanetId,
      lookupLiveCogc(lookup, picked.planet.id),
      lookup.now,
    );
    if (!baseSpec) {
      needsSync = needsSync || b.extractsResources.length > 0 || b.hasFarming;
      continue;
    }

    const siteMaxArea = existing
      ? allowExpandExisting
        ? Math.max(MAX_BASE_AREA, existing.area > 0 ? existing.area : MAX_BASE_AREA)
        : existing.area > 0
          ? existing.area
          : MAX_BASE_AREA
      : MAX_BASE_AREA;
    const spec: ChainBaseSiteSpec = existing ? { ...baseSpec, maxArea: siteMaxArea } : baseSpec;
    pinned.set(b.key, spec);

    const inds = new Set(b.industries.filter(i => i !== '' && i !== 'GENERAL'));
    const fertDiff =
      b.hasFarming &&
      spec.fertility !== undefined &&
      (b.plannedFertility === undefined || Math.abs(spec.fertility - b.plannedFertility) > 1e-4);
    const resDiff = b.extractsResources.some(
      r =>
        spec.resourceFactors[r] !== undefined &&
        (b.plannedResourceFactors[r] === undefined ||
          Math.abs(spec.resourceFactors[r] - b.plannedResourceFactors[r]) > 1e-4),
    );
    const isDual = b.isHybridMining || inds.size > 1;
    const cogcDiff =
      spec.cogcIndustries !== undefined &&
      resolvePlanetBaseCogc(
        b.cogcIndustry,
        spec,
        inds,
        collectBuildingWorkforceCogcs(b.production.filter(g => g.count > 0).map(g => g.building)),
        isDual,
        isPureRetrofit || existing !== undefined,
      ) !== b.cogcIndustry;
    const corpHqDiff = Boolean(spec.hasCorporateHq) !== Boolean(b.hasCorporateHq);
    const areaDiff =
      existing !== undefined &&
      (Math.abs((b.maxArea ?? MAX_BASE_AREA) - siteMaxArea) > 1e-4 || b.area > siteMaxArea + 1e-4);

    if (fertDiff || resDiff || cogcDiff || corpHqDiff || areaDiff) {
      needsSync = true;
    }
  }

  // Unified Company HQ permit check across matched existing + new bases.
  let syncedAddedPermits: number | undefined;
  if (
    effectiveConfig.companyHq !== undefined &&
    effectiveConfig.companyHqAddedPermits === undefined &&
    plan.bases.length > 0
  ) {
    const totalAdded = calcTotalAddedPermits(plan.bases, existingSiteById, matchedPlanetByBase);
    if (totalAdded !== (plan.plannedAddedPermits ?? 0)) {
      syncedAddedPermits = totalAdded;
      needsSync = true;
    }
  }

  // Pass 2: forward-pack pinned sites with exact site.area, real CoGC/resources/fertility,
  // and unified HQ added permits, then refresh recommendation with pinned anchors.
  if (needsSync && pinned.size > 0) {
    const routeId = selectedRouteId ?? plan.selectedRouteId;
    const pass2Reuse =
      latestReuseState !== undefined
        ? {
            ...latestReuseState,
            winningAddedPermits: syncedAddedPermits ?? latestReuseState.winningAddedPermits,
          }
        : undefined;
    const pass2 = runPlan(
      pinned,
      routeId,
      routeId,
      // When existing sites are present, pass `basePlanetMap` so `evaluateChainAssignment`
      // converges `calcTotalAddedPermits` dynamically if Pass 2 base areas change; otherwise
      // use the computed permit override directly.
      existingSiteById.size > 0 ? undefined : syncedAddedPermits,
      matchedPlanetByBase,
      pass2Reuse,
    );
    const synced = pass2.result;
    if (pass2.reuseState) {
      latestReuseState = pass2.reuseState;
    }
    plan = {
      ...synced,
      alternatives: plan.alternatives.length > 0 ? plan.alternatives : synced.alternatives,
    };
    const preferred: Record<string, string> = {};
    const claimed = new Set(
      Object.values(manual)
        .filter(Boolean)
        .map(pid => pid.toUpperCase()),
    );
    for (const [k, s] of pinned) {
      const upper = s.planetId?.toUpperCase();
      if (manual[k] === undefined && s.planetId && upper && !claimed.has(upper)) {
        preferred[k] = s.planetId;
        claimed.add(upper);
      }
    }
    recommendation = runRec(plan.bases, manual, preferred);
  }

  // Adapt housing & STO ONLY for bases whose matched planet is an existing site
  // (works seamlessly in both pure retrofit and hybrid competition modes).
  if (existingSiteById.size > 0 && plan.bases.length > 0) {
    const finalPlanetByBase = new Map<string, string>();
    for (const b of plan.bases) {
      const picked = recommendation.selectedByBase.get(b.key);
      if (picked) {
        finalPlanetByBase.set(b.key, picked.planet.id);
      }
    }
    const adaptConfig: ChainConfig = {
      ...effectiveConfig,
      ...(plan.plannedAddedPermits !== undefined &&
      effectiveConfig.companyHqAddedPermits === undefined
        ? { companyHqAddedPermits: plan.plannedAddedPermits }
        : {}),
    };
    const packerCtx = latestReuseState
      ? clonePackerContextForPass2(latestReuseState.packerCtx, adaptConfig)
      : createPackerContext(catalog, workforceNeeds, economics, adaptConfig);
    let adaptedAny = false;
    const adaptedBases = plan.bases.map(b => {
      const picked = recommendation.selectedByBase.get(b.key);
      const existing = picked ? existingSiteById.get(picked.planet.id.toUpperCase()) : undefined;
      if (!existing) {
        return b;
      }
      const next = adaptBaseToExistingRetrofitSite(packerCtx, b, existing);
      if (next !== b) {
        adaptedAny = true;
      }
      return next;
    });
    if (adaptedAny) {
      plan = recalculatePlanTotalsAfterAdaptation({
        plan,
        adaptedBases,
        economics,
        config: effectiveConfig,
        existingSiteById,
        matchedPlanetByBase: finalPlanetByBase,
      });
    }

    // Re-evaluate post-retrofit average daily profit vs pre-retrofit baseline on the actual
    // matched existing sites after Pass 2 + retrofit adaptation.
    let matchedCount = 0;
    let hasBaseline = false;
    let preSum = 0;
    let postSum = 0;
    for (const b of plan.bases) {
      const picked = recommendation.selectedByBase.get(b.key);
      const upper = picked?.planet.id.toUpperCase();
      const existing = upper ? existingSiteById.get(upper) : undefined;
      if (!existing || !picked) {
        continue;
      }
      matchedCount++;
      if (
        existing.currentDailyProfit !== undefined &&
        Number.isFinite(existing.currentDailyProfit)
      ) {
        hasBaseline = true;
        preSum += existing.currentDailyProfit;
      }
      const ev = evaluateBaseOnPlanet({
        base: b,
        planet: picked.planet,
        detail: lookupPlanetDetail(lookup, picked.planet.id),
        planetEnv: lookupPlanetEnv(lookup, picked.planet.id),
        liveCogcPrograms: lookupLiveCogc(lookup, picked.planet.id),
        marketCurrency,
        allowAnyFeeCurrency,
        buildingByTicker,
        economics,
        config: effectiveConfig,
        addedPermits: plan.plannedAddedPermits,
        includeRealFertility: poolOptions.includeRealFertility,
        now: lookup.now,
      });
      postSum += Number.isFinite(ev.effectiveDailyProfit) ? ev.effectiveDailyProfit : b.dailyProfit;
    }

    const baseDiagnostics = (plan.diagnostics ?? []).filter(
      d => d.code !== 'retrofit_avg_profit_below_baseline',
    );
    if (matchedCount > 0 && hasBaseline) {
      const preAvg = preSum / matchedCount;
      const postAvg = postSum / matchedCount;
      if (postAvg <= preAvg + EPS) {
        baseDiagnostics.push({
          code: 'retrofit_avg_profit_below_baseline',
          params: {
            preAvg,
            postAvg,
            delta: postAvg - preAvg,
            matchedCount,
          },
        });
      }
    }
    plan = {
      ...plan,
      diagnostics: baseDiagnostics.length > 0 ? baseDiagnostics : undefined,
    };
  }

  return { plan, recommendation };
}
