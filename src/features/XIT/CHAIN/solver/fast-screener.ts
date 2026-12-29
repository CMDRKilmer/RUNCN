import { getMarketSellCap } from '../domain/economics';
import {
  DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE,
  MAX_AUTO_STO,
  MAX_BASE_AREA,
  type ChainConfig,
  type ChainEconomics,
  type ChainNodeStatus,
  type ChainRecipeBenchmark,
  type ChainRecipeOption,
  type ChainRouteSummary,
} from '../domain/types';
import type { NormTarget } from './chain-assigner';
import { comparePlanMetrics, type PlanMetrics, type PlanObjectiveConfig } from './objective';
import {
  buildTerminalVerticalBundles,
  calcVerticalSelfMakeMargin,
  walkVerticalDeps,
} from './vertical-bundles';

const EPS = 1e-6;
const MAX_FAST_PRUNE_CANDS = 8;
const STO_CAPACITY_PER_UNIT = 5_000;
const STO_AREA_DEFAULT = 25;
const ZERO_MASK = BigInt(0);
const ONE_BIT = BigInt(1);

type IoItem = { CommodityTicker: string; Amount: number };

const safeFinite = (v: number | undefined, fallback: number) =>
  v !== undefined && Number.isFinite(v) ? v : fallback;
const safeNonNeg = (v: number | undefined, fallback = 0) => Math.max(0, safeFinite(v, fallback));
const safeQueueSlots = (v: number | undefined) => Math.max(1, Math.floor(safeFinite(v, 20)));

const eachIo = (items: readonly IoItem[], fn: (t: string, a: number) => void, exclude?: string) => {
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.CommodityTicker && it.Amount > 0 && it.CommodityTicker !== exclude) {
      fn(it.CommodityTicker, it.Amount);
    }
  }
};

const resolveFastMaxBaseBudget = (
  config: Pick<ChainConfig, 'maxBaseBudget' | 'existingSiteIds' | 'allowNewBases'>,
): number | undefined => {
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
};

export interface FastScreenContext {
  economics: ChainEconomics;
  config: ChainConfig;
  coreArea: number;
  terminals: readonly NormTarget[];
  targetTickers: readonly string[];
  targetSet: ReadonlySet<string>;
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>;
  topoOrder: readonly string[];
  allBenches: ReadonlyMap<string, readonly ChainRecipeBenchmark[]>;
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>;
  unavailableTickers: ReadonlySet<string>;
  preRetrofitAvgProfit?: number;
  manualSeeds?: ReadonlySet<string>;
  /** True whenever any manual base edit (including buildingCounts/housingCounts/stoCount/cogcIndustry/experts) or stoOverride is active. */
  hasManualEdits?: boolean;
}

export interface FastScreenedBase {
  industry: string;
  tickers: string[];
  tickerIdxs: number[];
  dailyProfit: number;
  isTerminal: boolean;
  isExtraction: boolean;
  isHybridMining: boolean;
}

export interface FastScreenResult {
  selfProduceSet: Set<string>;
  demands: Map<string, number>;
  produced: Map<string, number>;
  baseCount: number;
  bases: FastScreenedBase[];
  targetDailyOutput: number;
  targetDailyOutputs: Record<string, number>;
  totalDailyProfit: number;
  avgBaseProfit: number;
  minBaseProfit: number;
  meetsAvgProfitThreshold: boolean;
  meetsSingleBaseProfitThreshold: boolean;
  meetsProfitThreshold: boolean;
  verticalIntermediateCount: number;
  verticalIntermediates: Set<string>;
  metrics: PlanMetrics;
}

export interface FastPruneResult {
  screen: FastScreenResult;
  selfProduceSet: Set<string>;
  warmStartSet: Set<string>;
  pruneReasons: Map<string, ChainNodeStatus>;
  warmStartPruneReasons: Map<string, ChainNodeStatus>;
}

interface PackItem {
  tickerIdxs: number[];
  frac: number;
  profit: number;
  isTerminal: boolean;
  isExtraction: boolean;
}

interface PrecomputedNode {
  idx: number;
  bit: bigint;
  ticker: string;
  opt: ChainRecipeOption;
  fullOut: number;
  fullProfit: number;
  attrProfit: number;
  fullBatches: number;
  netOutput: number;
  isExtraction: boolean;
  isTarget: boolean;
  isForcedProduce: boolean;
  indIdx: number;
  expertise: string;
  /** Input edges to nodes inside topoOrder: [nodeIdx, amountPerBatch] */
  inNodeIdxs: number[];
  inNodeAmounts: number[];
  /** Secondary output edges inside topoOrder: [nodeIdx, amountPerBatch] */
  secNodeIdxs: number[];
  secNodeAmounts: number[];
  /** All material IDs (including external inputs/outputs) for spread & market-cap accounting. */
  allOutMatIds: number[];
  allOutAmounts: number[];
  allInMatIds: number[];
  allInAmounts: number[];
  /** Raw resource node indices consumed by this recipe (for allowMiningMerge). */
  rawNodeIdxs: number[];
  marketCap: number | undefined;
}

interface CompiledFastBundle {
  termIdx: number;
  indIdx: number;
  vFullOut: number;
  vFullProfit: number;
  bSpreadPerScale: number;
  memberIdxs: number[];
  memberBatchPerUnit: number[];
  memberNetOutput: number[];
}

interface CachedVerticalBundleSet {
  /** Indexed by termIdx -> CompiledFastBundle */
  byTermIdx: Map<number, CompiledFastBundle>;
  byIndIdx: Map<number, CompiledFastBundle[]>;
  vertIntermMask: bigint;
  vertIntermCount: number;
}

const EMPTY_VERTICAL_SET: CachedVerticalBundleSet = {
  byTermIdx: new Map(),
  byIndIdx: new Map(),
  vertIntermMask: ZERO_MASK,
  vertIntermCount: 0,
};

interface FastProbeResult {
  mask: bigint;
  baseCount: number;
  bases: FastScreenedBase[];
  targetDailyOutput: number;
  totalDailyProfit: number;
  avgBaseProfit: number;
  minBaseProfit: number;
  meetsAvgProfitThreshold: boolean;
  meetsSingleBaseProfitThreshold: boolean;
  meetsProfitThreshold: boolean;
  verticalIntermediateCount: number;
  vertIntermMask: bigint;
  metrics: PlanMetrics;
  demandsSnap: Float64Array;
}

interface PreparedFastRoute {
  sctx: FastScreenContext;
  vCount: number;
  nodes: (PrecomputedNode | undefined)[];
  activeNodes: PrecomputedNode[];
  idxByTicker: Map<string, number>;
  bitOf: bigint[];
  /** Material IDs (0..matCount-1) for fast array-based spread & market-cap accounting. */
  matCount: number;
  matTickers: string[];
  matSellPrice: Float64Array;
  matSpreadPrice: Float64Array;
  matCap: Float64Array; // -1 means uncapped
  matIsTarget: Uint8Array;
  matNodeIdx: Int32Array; // -1 if external material
  indNames: string[];
  indCount: number;
  hasAnySpread: boolean;
  hasMarketCap: boolean;
  minSingle: number;
  minAvg: number;
  queueSlots: number;
  termSpecs: { idx: number; ticker: string; baseCount: number; explicitDailyOutput: number }[];
  routeVertCandMask: bigint;
  routeVertCandIdxs: number[];
  hasPosVertMask: bigint;
  verticalCache: Map<bigint, CachedVerticalBundleSet>;
  // Scratch buffers reused across probes (non-reentrant, single-threaded JS)
  demandsBuf: Float64Array;
  bypBuf: Float64Array;
  reqBatchesBuf: Float64Array;
  actualBatchesBuf: Float64Array;
  chainOutBuf: Float64Array;
  chainInBuf: Float64Array;
  bfsQueue: Int32Array;
  rawHostIndBuf: Int32Array;
}

function estimateStoDiscount(
  opt: ChainRecipeOption,
  fullBatches: number,
  bench: ChainRecipeBenchmark,
  economics: ChainEconomics,
  config: ChainConfig,
  coreArea: number,
): number {
  if (
    bench.fullBaseStoCount > 0 ||
    !Number.isFinite(config.minStorageDays) ||
    config.minStorageDays <= 0 ||
    fullBatches <= EPS
  ) {
    return 1;
  }
  let inW = 0;
  let inV = 0;
  let outW = 0;
  let outV = 0;
  const ins = opt.recipe.Inputs;
  for (let i = 0; i < ins.length; i++) {
    const it = ins[i];
    if (it.CommodityTicker && it.Amount > 0) {
      const m = economics.getMaterialMass(it.CommodityTicker);
      if (m) {
        const amt = it.Amount * fullBatches;
        inW += amt * m.weight;
        inV += amt * m.volume;
      }
    }
  }
  const outs = opt.recipe.Outputs;
  for (let i = 0; i < outs.length; i++) {
    const it = outs[i];
    if (it.CommodityTicker && it.Amount > 0) {
      const m = economics.getMaterialMass(it.CommodityTicker);
      if (m) {
        const amt = it.Amount * fullBatches;
        outW += amt * m.weight;
        outV += amt * m.volume;
      }
    }
  }
  const reqW = (inW + outW) * config.minStorageDays;
  const reqV = (inV + outV) * config.minStorageDays;
  const needW = Math.max(0, reqW - config.baseStorageWeight);
  const needV = Math.max(0, reqV - config.baseStorageVolume);
  const extraSto = Math.min(
    MAX_AUTO_STO,
    Math.ceil(Math.max(needW, needV) / STO_CAPACITY_PER_UNIT - 1e-6),
  );
  if (extraSto <= 0) {
    return 1;
  }
  const usable = Math.max(1, MAX_BASE_AREA - coreArea);
  return Math.max(0.25, (usable - extraSto * STO_AREA_DEFAULT) / usable);
}

function prepareFastRoute(sctx: FastScreenContext): PreparedFastRoute {
  const {
    economics,
    config,
    coreArea,
    terminals,
    targetSet,
    activeRecipes,
    topoOrder,
    benchmarksById,
  } = sctx;
  const vCount = topoOrder.length;
  const idxByTicker = new Map<string, number>();
  const bitOf = new Array<bigint>(vCount);
  for (let i = 0; i < vCount; i++) {
    idxByTicker.set(topoOrder[i], i);
    bitOf[i] = ONE_BIT << BigInt(i);
  }

  const hasMarketCap =
    config.maxSurplusMarketShare !== undefined &&
    Number.isFinite(config.maxSurplusMarketShare) &&
    config.maxSurplusMarketShare > 0;
  let hasAnySpread = false;

  const matIdByTicker = new Map<string, number>();
  const matTickers: string[] = [];
  const matSellList: number[] = [];
  const matSpreadList: number[] = [];
  const matCapList: number[] = [];
  const matTargetList: number[] = [];
  const matNodeIdxList: number[] = [];

  const ensureMat = (t: string): number => {
    const hit = matIdByTicker.get(t);
    if (hit !== undefined) {
      return hit;
    }
    const id = matTickers.length;
    matIdByTicker.set(t, id);
    matTickers.push(t);
    const sp = Math.max(0, economics.getSellPrice(t) ?? 0);
    const bp = Math.max(0, economics.getBuyPrice(t) ?? 0);
    matSellList.push(sp);
    const diff = bp > sp + EPS ? bp - sp : 0;
    matSpreadList.push(diff);
    if (diff > EPS) {
      hasAnySpread = true;
    }
    const cap = hasMarketCap
      ? getMarketSellCap(t, economics, config.maxSurplusMarketShare)
      : undefined;
    matCapList.push(cap !== undefined ? cap : -1);
    matTargetList.push(targetSet.has(t) ? 1 : 0);
    matNodeIdxList.push(idxByTicker.get(t) ?? -1);
    return id;
  };

  const indIdByName = new Map<string, number>();
  const indNames: string[] = [];
  const ensureInd = (name: string): number => {
    const hit = indIdByName.get(name);
    if (hit !== undefined) {
      return hit;
    }
    const id = indNames.length;
    indIdByName.set(name, id);
    indNames.push(name);
    return id;
  };

  const nodes = new Array<PrecomputedNode | undefined>(vCount);
  const activeNodes: PrecomputedNode[] = [];
  for (let i = 0; i < vCount; i++) {
    const ticker = topoOrder[i];
    const matId = ensureMat(ticker);
    const opt = activeRecipes.get(ticker);
    if (!opt) {
      continue;
    }
    const bench = benchmarksById.get(opt.id);
    const rawFullOut = bench?.fullBaseDailyOutput ?? 0;
    const rawFullProfit = bench?.fullBaseDailyProfit ?? 0;
    const rawFullBatches = opt.netOutput > EPS && rawFullOut > EPS ? rawFullOut / opt.netOutput : 0;
    const stoDisc =
      bench && rawFullOut > EPS
        ? estimateStoDiscount(opt, rawFullBatches, bench, economics, config, coreArea)
        : 1;
    const fullOut = rawFullOut * stoDisc;
    const fullProfit = rawFullProfit * stoDisc;
    const attrProfit = (bench?.attributedDailyProfit ?? 0) * stoDisc;
    const fullBatches = rawFullBatches * stoDisc;

    const inNodeIdxs: number[] = [];
    const inNodeAmounts: number[] = [];
    const allInMatIds: number[] = [];
    const allInAmounts: number[] = [];
    eachIo(
      opt.recipe.Inputs,
      (k, a) => {
        const mid = ensureMat(k);
        allInMatIds.push(mid);
        allInAmounts.push(a);
        const ni = idxByTicker.get(k);
        if (ni !== undefined) {
          inNodeIdxs.push(ni);
          inNodeAmounts.push(a);
        }
      },
      ticker,
    );

    const secNodeIdxs: number[] = [];
    const secNodeAmounts: number[] = [];
    const allOutMatIds: number[] = [];
    const allOutAmounts: number[] = [];
    eachIo(opt.recipe.Outputs, (k, a) => {
      const mid = ensureMat(k);
      allOutMatIds.push(mid);
      allOutAmounts.push(a);
      if (k !== ticker) {
        const ni = idxByTicker.get(k);
        if (ni !== undefined) {
          secNodeIdxs.push(ni);
          secNodeAmounts.push(a);
        }
      }
    });

    const rawNodeIdxs: number[] = [];
    for (let r = 0; r < opt.consumesRawResources.length; r++) {
      const ri = idxByTicker.get(opt.consumesRawResources[r]);
      if (ri !== undefined) {
        rawNodeIdxs.push(ri);
      }
    }

    const node: PrecomputedNode = {
      idx: i,
      bit: bitOf[i],
      ticker,
      opt,
      fullOut,
      fullProfit,
      attrProfit,
      fullBatches,
      netOutput: opt.netOutput,
      isExtraction: opt.isExtraction,
      isTarget: targetSet.has(ticker),
      isForcedProduce: config.overrides[ticker]?.mode === 'produce',
      indIdx: opt.isExtraction ? -1 : ensureInd(opt.expertise),
      expertise: opt.expertise,
      inNodeIdxs,
      inNodeAmounts,
      secNodeIdxs,
      secNodeAmounts,
      allOutMatIds,
      allOutAmounts,
      allInMatIds,
      allInAmounts,
      rawNodeIdxs,
      marketCap: hasMarketCap && matCapList[matId] >= 0 ? matCapList[matId] : undefined,
    };
    nodes[i] = node;
    activeNodes.push(node);
  }

  let routeVertCandMask = ZERO_MASK;
  let hasPosVertMask = ZERO_MASK;
  const routeVertCandIdxs: number[] = [];
  const seenVert = new Set<number>();
  for (const term of terminals) {
    walkVerticalDeps(
      term.ticker,
      t => activeRecipes.get(t),
      (dep, termOpt) => {
        const ov = config.overrides[dep];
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
        const m = calcVerticalSelfMakeMargin(depOpt, economics);
        const pos = m !== undefined && m > EPS;
        const ni = idxByTicker.get(dep);
        if (ni === undefined) {
          return false;
        }
        if (pos) {
          hasPosVertMask |= bitOf[ni];
        }
        if (ov?.mode === 'produce' || pos) {
          if (!seenVert.has(ni)) {
            seenVert.add(ni);
            routeVertCandIdxs.push(ni);
            routeVertCandMask |= bitOf[ni];
          }
          return true;
        }
        return false;
      },
    );
  }

  const termSpecs: {
    idx: number;
    ticker: string;
    baseCount: number;
    explicitDailyOutput: number;
  }[] = [];
  for (let i = 0; i < terminals.length; i++) {
    const t = terminals[i];
    const idx = idxByTicker.get(t.ticker);
    if (idx !== undefined && nodes[idx]) {
      termSpecs.push({
        idx,
        ticker: t.ticker,
        baseCount: t.baseCount,
        explicitDailyOutput: t.explicitDailyOutput,
      });
    }
  }

  const matCount = matTickers.length;
  return {
    sctx,
    vCount,
    nodes,
    activeNodes,
    idxByTicker,
    bitOf,
    matCount,
    matTickers,
    matSellPrice: Float64Array.from(matSellList),
    matSpreadPrice: Float64Array.from(matSpreadList),
    matCap: Float64Array.from(matCapList),
    matIsTarget: Uint8Array.from(matTargetList),
    matNodeIdx: Int32Array.from(matNodeIdxList),
    indNames,
    indCount: indNames.length,
    hasAnySpread,
    hasMarketCap,
    minSingle: safeNonNeg(config.minSingleBaseProfit, 0),
    minAvg: safeFinite(config.minAvgBaseProfit, 0),
    queueSlots: safeQueueSlots(config.queueSlots),
    termSpecs,
    routeVertCandMask,
    routeVertCandIdxs,
    hasPosVertMask,
    verticalCache: new Map(),
    demandsBuf: new Float64Array(vCount),
    bypBuf: new Float64Array(vCount),
    reqBatchesBuf: new Float64Array(vCount),
    actualBatchesBuf: new Float64Array(vCount),
    chainOutBuf: new Float64Array(matCount),
    chainInBuf: new Float64Array(matCount),
    bfsQueue: new Int32Array(vCount),
    rawHostIndBuf: new Int32Array(vCount),
  };
}

function getVerticalBundlesForMask(prep: PreparedFastRoute, mask: bigint): CachedVerticalBundleSet {
  const activeVertMask = mask & prep.routeVertCandMask;
  if (activeVertMask === ZERO_MASK) {
    return EMPTY_VERTICAL_SET;
  }
  const hit = prep.verticalCache.get(activeVertMask);
  if (hit) {
    return hit;
  }

  const { sctx, idxByTicker, nodes, bitOf, matSpreadPrice } = prep;
  const activeTerms: NormTarget[] = [];
  for (let i = 0; i < prep.termSpecs.length; i++) {
    const ts = prep.termSpecs[i];
    if ((mask & bitOf[ts.idx]) !== ZERO_MASK) {
      activeTerms.push(sctx.terminals.find(t => t.ticker === ts.ticker)!);
    }
  }
  const selfSet = new Set<string>();
  for (let i = 0; i < prep.activeNodes.length; i++) {
    const n = prep.activeNodes[i];
    if ((mask & n.bit) !== ZERO_MASK) {
      selfSet.add(n.ticker);
    }
  }

  const verticalBundles = buildTerminalVerticalBundles(
    { economics: sctx.economics, overrides: sctx.config.overrides, coreArea: sctx.coreArea },
    activeTerms,
    sctx.targetSet,
    sctx.activeRecipes,
    selfSet,
    prep.queueSlots,
  );
  if (verticalBundles.size === 0) {
    prep.verticalCache.set(activeVertMask, EMPTY_VERTICAL_SET);
    return EMPTY_VERTICAL_SET;
  }

  const byTermIdx = new Map<number, CompiledFastBundle>();
  const byIndIdx = new Map<number, CompiledFastBundle[]>();
  let vertIntermMask = ZERO_MASK;
  let vertIntermCount = 0;

  for (const [termTicker, bundle] of verticalBundles) {
    const termIdx = idxByTicker.get(termTicker);
    const termNode = termIdx !== undefined ? nodes[termIdx] : undefined;
    if (termIdx === undefined || !termNode) {
      continue;
    }
    let totalSharePerUnit = 0;
    let valid = true;
    const memberIdxs: number[] = [];
    const memberBatchPerUnit: number[] = [];
    const memberNetOutput: number[] = [];
    for (let mi = 0; mi < bundle.members.length; mi++) {
      const m = bundle.members[mi];
      const idx = idxByTicker.get(m.option.outputTicker);
      const mNode = idx !== undefined ? nodes[idx] : undefined;
      if (
        idx === undefined ||
        !mNode ||
        mNode.fullOut <= EPS ||
        !Number.isFinite(mNode.fullProfit)
      ) {
        valid = false;
        break;
      }
      totalSharePerUnit += (m.batchPerUnit * m.option.netOutput) / mNode.fullOut;
      memberIdxs.push(idx);
      memberBatchPerUnit.push(m.batchPerUnit);
      memberNetOutput.push(m.option.netOutput);
    }
    if (!valid || totalSharePerUnit <= EPS) {
      continue;
    }
    const vFullOut = 1 / totalSharePerUnit;
    let vFullProfit = 0;
    let bSpread = 0;
    const bOut = prep.hasAnySpread ? new Float64Array(prep.matCount) : undefined;
    const bIn = prep.hasAnySpread ? new Float64Array(prep.matCount) : undefined;
    for (let mi = 0; mi < memberIdxs.length; mi++) {
      const mNode = nodes[memberIdxs[mi]]!;
      const mBatches = vFullOut * memberBatchPerUnit[mi];
      const mShare = (mBatches * memberNetOutput[mi]) / mNode.fullOut;
      vFullProfit += mShare * mNode.fullProfit;
      if (bOut && bIn) {
        for (let k = 0; k < mNode.allOutMatIds.length; k++) {
          bOut[mNode.allOutMatIds[k]] += mNode.allOutAmounts[k] * mBatches;
        }
        for (let k = 0; k < mNode.allInMatIds.length; k++) {
          bIn[mNode.allInMatIds[k]] += mNode.allInAmounts[k] * mBatches;
        }
      }
      if (memberIdxs[mi] !== termIdx && (vertIntermMask & mNode.bit) === ZERO_MASK) {
        vertIntermMask |= mNode.bit;
        vertIntermCount++;
      }
    }
    if (bOut && bIn) {
      for (let m = 0; m < prep.matCount; m++) {
        const selfUsed = bOut[m] < bIn[m] ? bOut[m] : bIn[m];
        if (selfUsed > EPS && matSpreadPrice[m] > EPS) {
          bSpread += selfUsed * matSpreadPrice[m];
        }
      }
      vFullProfit += bSpread;
    }
    const compiled: CompiledFastBundle = {
      termIdx,
      indIdx: termNode.indIdx,
      vFullOut,
      vFullProfit,
      bSpreadPerScale: bSpread,
      memberIdxs,
      memberBatchPerUnit,
      memberNetOutput,
    };
    byTermIdx.set(termIdx, compiled);
    const list = byIndIdx.get(termNode.indIdx);
    if (list) {
      list.push(compiled);
    } else {
      byIndIdx.set(termNode.indIdx, [compiled]);
    }
  }

  const built: CachedVerticalBundleSet = {
    byTermIdx,
    byIndIdx,
    vertIntermMask,
    vertIntermCount,
  };
  prep.verticalCache.set(activeVertMask, built);
  return built;
}

function screenPreparedMask(prep: PreparedFastRoute, mask: bigint): FastProbeResult {
  const {
    sctx,
    vCount,
    nodes,
    activeNodes,
    bitOf,
    indNames,
    indCount,
    termSpecs,
    demandsBuf,
    bypBuf,
    reqBatchesBuf,
    actualBatchesBuf,
    rawHostIndBuf,
  } = prep;
  const { config } = sctx;

  let hasActiveTerm = false;
  for (let i = 0; i < termSpecs.length; i++) {
    if ((mask & bitOf[termSpecs[i].idx]) !== ZERO_MASK) {
      hasActiveTerm = true;
      break;
    }
  }
  if (!hasActiveTerm) {
    return {
      mask,
      baseCount: 0,
      bases: [],
      targetDailyOutput: 0,
      totalDailyProfit: 0,
      avgBaseProfit: 0,
      minBaseProfit: 0,
      meetsAvgProfitThreshold: false,
      meetsSingleBaseProfitThreshold: false,
      meetsProfitThreshold: false,
      verticalIntermediateCount: 0,
      vertIntermMask: ZERO_MASK,
      metrics: {
        baseCount: 0,
        effectiveDailyProfit: 0,
        avgBaseProfit: 0,
        minBaseProfit: 0,
        targetDailyOutput: 0,
        baseProfits: [],
        verticalIntermediateCount: 0,
      },
      demandsSnap: new Float64Array(vCount),
    };
  }

  const vert = getVerticalBundlesForMask(prep, mask);

  demandsBuf.fill(0);
  bypBuf.fill(0);
  reqBatchesBuf.fill(0);
  actualBatchesBuf.fill(0);

  // 1. Seed initial terminal demands
  for (let i = 0; i < termSpecs.length; i++) {
    const ts = termSpecs[i];
    if ((mask & bitOf[ts.idx]) === ZERO_MASK) {
      continue;
    }
    const node = nodes[ts.idx]!;
    const vBundle = vert.byTermIdx.get(ts.idx);
    const fullOut = vBundle ? vBundle.vFullOut : node.fullOut > EPS ? node.fullOut : 1;
    if (ts.explicitDailyOutput > 0 && ts.baseCount === 0) {
      demandsBuf[ts.idx] = ts.explicitDailyOutput;
    } else {
      demandsBuf[ts.idx] = ts.explicitDailyOutput + ts.baseCount * Math.max(1e-3, fullOut);
    }
  }

  // 2. O(V + E) topological demand propagation + industry grouping
  const procByInd: (PrecomputedNode[] | undefined)[] = new Array(indCount);
  const exts: PrecomputedNode[] = [];
  const allowMerge = config.allowMiningMerge;
  if (allowMerge) {
    rawHostIndBuf.fill(-1);
  }

  for (let i = 0; i < activeNodes.length; i++) {
    const node = activeNodes[i];
    if ((mask & node.bit) === ZERO_MASK) {
      continue;
    }
    if (node.isExtraction) {
      exts.push(node);
    } else {
      let list = procByInd[node.indIdx];
      if (!list) {
        list = [];
        procByInd[node.indIdx] = list;
      }
      list.push(node);
      if (allowMerge && node.rawNodeIdxs.length > 0) {
        const raws = node.rawNodeIdxs;
        for (let r = 0; r < raws.length; r++) {
          const ri = raws[r];
          if (rawHostIndBuf[ri] === -1) {
            rawHostIndBuf[ri] = node.indIdx;
          }
        }
      }
    }

    if (node.netOutput <= EPS) {
      continue;
    }
    const need = demandsBuf[node.idx] - bypBuf[node.idx];
    if (need <= EPS) {
      continue;
    }
    const batches = need / node.netOutput;
    reqBatchesBuf[node.idx] = batches;
    actualBatchesBuf[node.idx] = batches;

    const sIdxs = node.secNodeIdxs;
    const sAmts = node.secNodeAmounts;
    for (let j = 0; j < sIdxs.length; j++) {
      bypBuf[sIdxs[j]] += sAmts[j] * batches;
    }
    const iIdxs = node.inNodeIdxs;
    const iAmts = node.inNodeAmounts;
    for (let j = 0; j < iIdxs.length; j++) {
      demandsBuf[iIdxs[j]] += iAmts[j] * batches;
    }
  }

  // 3. Map mergeable extractions to their consumer industry
  const miningAttach: (PrecomputedNode[] | undefined)[] = allowMerge ? new Array(indCount) : [];
  const standaloneExts: PrecomputedNode[] = [];
  for (let i = 0; i < exts.length; i++) {
    const extNode = exts[i];
    const host = allowMerge && !extNode.isTarget ? rawHostIndBuf[extNode.idx] : -1;
    if (host >= 0 && procByInd[host]) {
      let list = miningAttach[host];
      if (!list) {
        list = [];
        miningAttach[host] = list;
      }
      list.push(extNode);
    } else {
      standaloneExts.push(extNode);
    }
  }

  // 4. Industry-grouped base packing + spare expansion
  const bases: FastScreenedBase[] = [];
  let mergedExtMask = ZERO_MASK;
  const coveredNeed = vert.byTermIdx.size > 0 ? new Float64Array(vCount) : undefined;

  for (let indIdx = 0; indIdx < indCount; indIdx++) {
    const indNodes = procByInd[indIdx];
    if (!indNodes) {
      continue;
    }
    const industry = indNames[indIdx];
    const bundles = vert.byIndIdx.get(indIdx);
    let bundledTermMask = ZERO_MASK;
    const items: PackItem[] = [];
    let groupFrac = 0;

    if (bundles && coveredNeed) {
      for (let bi = 0; bi < bundles.length; bi++) {
        const b = bundles[bi];
        const tNeed = Math.max(0, demandsBuf[b.termIdx] - bypBuf[b.termIdx]);
        bundledTermMask |= bitOf[b.termIdx];
        const bFrac = tNeed / b.vFullOut;
        if (bFrac > EPS || nodes[b.termIdx]!.isTarget) {
          const effFrac = bFrac > EPS ? bFrac : 1;
          groupFrac += effFrac;
          items.push({
            tickerIdxs: b.memberIdxs,
            frac: effFrac,
            profit: effFrac * b.vFullProfit,
            isTerminal: true,
            isExtraction: false,
          });
          for (let mi = 0; mi < b.memberIdxs.length; mi++) {
            coveredNeed[b.memberIdxs[mi]] +=
              effFrac * b.vFullOut * b.memberBatchPerUnit[mi] * b.memberNetOutput[mi];
          }
        }
      }
    }

    for (let ni = 0; ni < indNodes.length; ni++) {
      const node = indNodes[ni];
      if ((bundledTermMask & node.bit) !== ZERO_MASK) {
        continue;
      }
      if (node.fullOut <= EPS || !Number.isFinite(node.fullProfit)) {
        continue;
      }
      const rawNeed = Math.max(0, demandsBuf[node.idx] - bypBuf[node.idx]);
      const covered = coveredNeed ? coveredNeed[node.idx] : 0;
      const remNeed = Math.max(0, rawNeed - covered);
      const forceKeep = (node.isTarget || node.isForcedProduce) && covered <= EPS;
      if (remNeed <= EPS && !forceKeep) {
        continue;
      }
      const frac = remNeed / node.fullOut;
      groupFrac += frac;
      items.push({
        tickerIdxs: [node.idx],
        frac,
        profit: frac * node.fullProfit,
        isTerminal: node.isTarget,
        isExtraction: false,
      });
    }

    if (items.length === 0) {
      continue;
    }

    const attached = miningAttach[indIdx];
    if (attached) {
      for (let ai = 0; ai < attached.length; ai++) {
        const extNode = attached[ai];
        const extNeed = Math.max(0, demandsBuf[extNode.idx] - bypBuf[extNode.idx]);
        if (extNode.fullOut <= EPS || extNeed <= EPS || !Number.isFinite(extNode.fullProfit)) {
          standaloneExts.push(extNode);
          continue;
        }
        const extFrac = extNeed / extNode.fullOut;
        const splitBases =
          Math.max(1, Math.ceil(groupFrac - 1e-4)) + Math.max(1, Math.ceil(extFrac - 1e-4));
        const mergedBases = Math.max(1, Math.ceil(groupFrac + extFrac - 1e-4));
        if (mergedBases < splitBases && extNode.fullProfit > -1e9) {
          groupFrac += extFrac;
          mergedExtMask |= extNode.bit;
          items.push({
            tickerIdxs: [extNode.idx],
            frac: extFrac,
            profit: extFrac * extNode.fullProfit,
            isTerminal: false,
            isExtraction: true,
          });
        } else {
          standaloneExts.push(extNode);
        }
      }
    }

    const groupBases = Math.max(1, Math.ceil(groupFrac - 1e-4));
    const spareFrac = Math.max(0, groupBases - groupFrac);

    if (spareFrac > 1e-4) {
      let bestFillProf = -Infinity;
      let bestBundle: CompiledFastBundle | undefined;
      let bestNode: PrecomputedNode | undefined;

      if (config.mode === 'output') {
        if (bundles && bundles.length > 0) {
          bestBundle = bundles[0];
          bestFillProf = bestBundle.vFullProfit;
        } else {
          for (let ni = 0; ni < indNodes.length; ni++) {
            const node = indNodes[ni];
            if (node.isTarget && node.fullOut > EPS) {
              bestNode = node;
              bestFillProf = node.fullProfit;
              break;
            }
          }
        }
      }
      if (!bestBundle && !bestNode) {
        if (bundles) {
          for (let bi = 0; bi < bundles.length; bi++) {
            const b = bundles[bi];
            if (b.vFullProfit > 0 && b.vFullProfit > bestFillProf) {
              bestFillProf = b.vFullProfit;
              bestBundle = b;
            }
          }
        }
        for (let ni = 0; ni < indNodes.length; ni++) {
          const node = indNodes[ni];
          if ((vert.vertIntermMask & node.bit) !== ZERO_MASK || node.fullOut <= EPS) {
            continue;
          }
          if (node.fullProfit > 0 && node.fullProfit > bestFillProf) {
            bestFillProf = node.fullProfit;
            bestBundle = undefined;
            bestNode = node;
          }
        }
      }

      if (bestBundle) {
        for (let mi = 0; mi < bestBundle.memberIdxs.length; mi++) {
          actualBatchesBuf[bestBundle.memberIdxs[mi]] +=
            spareFrac * bestBundle.vFullOut * bestBundle.memberBatchPerUnit[mi];
        }
        items.push({
          tickerIdxs: bestBundle.memberIdxs,
          frac: spareFrac,
          profit: spareFrac * bestFillProf,
          isTerminal: true,
          isExtraction: false,
        });
      } else if (bestNode && bestNode.fullBatches > EPS) {
        let fillFrac = spareFrac;
        if (prep.hasMarketCap && !bestNode.isTarget && bestNode.marketCap !== undefined) {
          fillFrac = Math.min(fillFrac, Math.max(0, bestNode.marketCap / bestNode.fullOut));
        }
        if (fillFrac > 1e-4) {
          actualBatchesBuf[bestNode.idx] += fillFrac * bestNode.fullBatches;
          items.push({
            tickerIdxs: [bestNode.idx],
            frac: fillFrac,
            profit: fillFrac * bestNode.fullProfit,
            isTerminal: bestNode.isTarget,
            isExtraction: false,
          });
        }
      }
    }

    if (groupBases === 1) {
      let totProf = 0;
      let isTerm = false;
      let hasExt = false;
      let hasProc = false;
      let tMask = ZERO_MASK;
      const tIdxs: number[] = [];
      const tNames: string[] = [];
      for (let ii = 0; ii < items.length; ii++) {
        const it = items[ii];
        totProf += it.profit;
        isTerm = isTerm || it.isTerminal;
        hasExt = hasExt || it.isExtraction;
        hasProc = hasProc || !it.isExtraction;
        for (let ti = 0; ti < it.tickerIdxs.length; ti++) {
          const idx = it.tickerIdxs[ti];
          if ((tMask & bitOf[idx]) === ZERO_MASK) {
            tMask |= bitOf[idx];
            tIdxs.push(idx);
            tNames.push(nodes[idx]!.ticker);
          }
        }
      }
      bases.push({
        industry,
        tickers: tNames,
        tickerIdxs: tIdxs,
        dailyProfit: totProf,
        isTerminal: isTerm,
        isExtraction: hasExt && !hasProc,
        isHybridMining: hasExt && hasProc,
      });
      continue;
    }

    const groupBaseStart = bases.length;
    const fracItems: PackItem[] = [];
    for (let ii = 0; ii < items.length; ii++) {
      const item = items[ii];
      if (item.frac >= 1 - 1e-4) {
        const fullCnt = Math.floor(item.frac + 1e-4);
        const unitProf = item.frac > EPS ? item.profit / item.frac : 0;
        const tNames = item.tickerIdxs.map(idx => nodes[idx]!.ticker);
        for (let k = 0; k < fullCnt; k++) {
          bases.push({
            industry,
            tickers: tNames,
            tickerIdxs: item.tickerIdxs,
            dailyProfit: unitProf,
            isTerminal: item.isTerminal,
            isExtraction: item.isExtraction,
            isHybridMining: false,
          });
        }
        const rem = item.frac - fullCnt;
        if (rem > 1e-4) {
          fracItems.push({ ...item, frac: rem, profit: rem * unitProf });
        }
      } else if (item.frac > EPS || item.isTerminal) {
        fracItems.push(item);
      }
    }

    if (fracItems.length > 1) {
      fracItems.sort((a, b) => b.frac - a.frac);
    }
    const bins: {
      frac: number;
      profit: number;
      tMask: bigint;
      tIdxs: number[];
      isTerminal: boolean;
      hasExt: boolean;
      hasProc: boolean;
    }[] = [];
    for (let fi = 0; fi < fracItems.length; fi++) {
      const item = fracItems[fi];
      let placed = false;
      for (let bi = 0; bi < bins.length; bi++) {
        const bin = bins[bi];
        if (bin.frac + item.frac <= 1 + 1e-3) {
          bin.frac += item.frac;
          bin.profit += item.profit;
          for (let ti = 0; ti < item.tickerIdxs.length; ti++) {
            const idx = item.tickerIdxs[ti];
            if ((bin.tMask & bitOf[idx]) === ZERO_MASK) {
              bin.tMask |= bitOf[idx];
              bin.tIdxs.push(idx);
            }
          }
          bin.isTerminal = bin.isTerminal || item.isTerminal;
          bin.hasExt = bin.hasExt || item.isExtraction;
          bin.hasProc = bin.hasProc || !item.isExtraction;
          placed = true;
          break;
        }
      }
      if (!placed) {
        let tMask = ZERO_MASK;
        const tIdxs: number[] = [];
        for (let ti = 0; ti < item.tickerIdxs.length; ti++) {
          const idx = item.tickerIdxs[ti];
          if ((tMask & bitOf[idx]) === ZERO_MASK) {
            tMask |= bitOf[idx];
            tIdxs.push(idx);
          }
        }
        bins.push({
          frac: item.frac,
          profit: item.profit,
          tMask,
          tIdxs,
          isTerminal: item.isTerminal,
          hasExt: item.isExtraction,
          hasProc: !item.isExtraction,
        });
      }
    }

    const fullAdded = bases.length - groupBaseStart;
    while (fullAdded + bins.length > groupBases && bins.length >= 2) {
      bins.sort((a, b) => a.frac - b.frac);
      const b0 = bins.shift()!;
      const b1 = bins[0];
      b1.frac += b0.frac;
      b1.profit += b0.profit;
      for (let ti = 0; ti < b0.tIdxs.length; ti++) {
        const idx = b0.tIdxs[ti];
        if ((b1.tMask & bitOf[idx]) === ZERO_MASK) {
          b1.tMask |= bitOf[idx];
          b1.tIdxs.push(idx);
        }
      }
      b1.isTerminal = b1.isTerminal || b0.isTerminal;
      b1.hasExt = b1.hasExt || b0.hasExt;
      b1.hasProc = b1.hasProc || b0.hasProc;
    }

    for (let bi = 0; bi < bins.length; bi++) {
      const bin = bins[bi];
      bases.push({
        industry,
        tickers: bin.tIdxs.map(idx => nodes[idx]!.ticker),
        tickerIdxs: bin.tIdxs,
        dailyProfit: bin.profit,
        isTerminal: bin.isTerminal,
        isExtraction: bin.hasExt && !bin.hasProc,
        isHybridMining: bin.hasExt && bin.hasProc,
      });
    }
  }

  // 4f. Standalone extraction bases
  for (let i = 0; i < standaloneExts.length; i++) {
    const extNode = standaloneExts[i];
    if ((mergedExtMask & extNode.bit) !== ZERO_MASK) {
      continue;
    }
    if (extNode.fullOut <= EPS || !Number.isFinite(extNode.fullProfit)) {
      continue;
    }
    const need = Math.max(0, demandsBuf[extNode.idx] - bypBuf[extNode.idx]);
    if (need <= EPS && !extNode.isTarget && !extNode.isForcedProduce) {
      continue;
    }
    let scale = need / extNode.fullOut;
    if (extNode.isTarget && scale < 1) {
      scale = 1;
      actualBatchesBuf[extNode.idx] = extNode.fullBatches;
    } else if (scale <= EPS) {
      scale = 0.05;
      actualBatchesBuf[extNode.idx] = scale * extNode.fullBatches;
    }
    const extBases = Math.max(1, Math.ceil(scale - 1e-4));
    const perBaseProfit = (scale * extNode.fullProfit) / extBases;
    const tIdxs = [extNode.idx];
    const tNames = [extNode.ticker];
    for (let k = 0; k < extBases; k++) {
      bases.push({
        industry: 'RESOURCE_EXTRACTION',
        tickers: tNames,
        tickerIdxs: tIdxs,
        dailyProfit: perBaseProfit,
        isTerminal: extNode.isTarget,
        isExtraction: true,
        isHybridMining: false,
      });
    }
  }

  // 5. Chain-level spread savings & market sell-cap deductions (flat TypedArrays)
  let spreadDelta = 0;
  let unattributedUnabs = 0;
  if (prep.hasAnySpread || prep.hasMarketCap) {
    const chainOut = prep.chainOutBuf;
    const chainIn = prep.chainInBuf;
    chainOut.fill(0);
    chainIn.fill(0);
    for (let i = 0; i < activeNodes.length; i++) {
      const node = activeNodes[i];
      const batches = actualBatchesBuf[node.idx];
      if (batches <= EPS) {
        continue;
      }
      const oIds = node.allOutMatIds;
      const oAmts = node.allOutAmounts;
      for (let j = 0; j < oIds.length; j++) {
        chainOut[oIds[j]] += oAmts[j] * batches;
      }
      const iIds = node.allInMatIds;
      const iAmts = node.allInAmounts;
      for (let j = 0; j < iIds.length; j++) {
        chainIn[iIds[j]] += iAmts[j] * batches;
      }
    }

    if (prep.hasAnySpread) {
      const spArr = prep.matSpreadPrice;
      for (let m = 0; m < prep.matCount; m++) {
        const selfUsed = chainOut[m] < chainIn[m] ? chainOut[m] : chainIn[m];
        if (selfUsed > EPS && spArr[m] > EPS) {
          spreadDelta += selfUsed * spArr[m];
        }
      }
      for (const b of vert.byTermIdx.values()) {
        if (b.bSpreadPerScale <= EPS) {
          continue;
        }
        const termNode = nodes[b.termIdx]!;
        const termBatches = actualBatchesBuf[b.termIdx];
        if (termBatches > EPS) {
          spreadDelta -= ((termBatches * termNode.netOutput) / b.vFullOut) * b.bSpreadPerScale;
        }
      }
    }

    if (prep.hasMarketCap) {
      const capArr = prep.matCap;
      const sellArr = prep.matSellPrice;
      const isTgtArr = prep.matIsTarget;
      const nodeIdxArr = prep.matNodeIdx;
      for (let m = 0; m < prep.matCount; m++) {
        if (isTgtArr[m] === 1 || capArr[m] < 0) {
          continue;
        }
        const surplus = chainOut[m] - chainIn[m];
        if (surplus <= capArr[m] + EPS) {
          continue;
        }
        const penalty = (surplus - capArr[m]) * sellArr[m];
        const nIdx = nodeIdxArr[m];
        if (nIdx >= 0) {
          let prodCnt = 0;
          for (let bi = 0; bi < bases.length; bi++) {
            if (bases[bi].tickerIdxs.includes(nIdx)) {
              prodCnt++;
            }
          }
          if (prodCnt > 0) {
            const share = penalty / prodCnt;
            for (let bi = 0; bi < bases.length; bi++) {
              if (bases[bi].tickerIdxs.includes(nIdx)) {
                bases[bi].dailyProfit -= share;
              }
            }
          } else {
            unattributedUnabs += penalty;
          }
        } else {
          unattributedUnabs += penalty;
        }
      }
    }
  }

  const baseCount = bases.length;
  let totalDailyProfit = spreadDelta - unattributedUnabs;
  let minBaseProfit = baseCount > 0 ? Infinity : 0;
  const baseProfits = new Array<number>(baseCount);
  for (let i = 0; i < baseCount; i++) {
    const p = bases[i].dailyProfit;
    totalDailyProfit += p;
    if (p < minBaseProfit) {
      minBaseProfit = p;
    }
    baseProfits[i] = p;
  }

  const avgBaseProfit = baseCount > 0 ? totalDailyProfit / baseCount : 0;
  const meetsAvg = baseCount > 0 && avgBaseProfit >= prep.minAvg - 1e-2;
  const meetsSingle = baseCount > 0 && minBaseProfit >= prep.minSingle - 1e-2;
  let targetDailyOutput = 0;
  for (let i = 0; i < termSpecs.length; i++) {
    const ts = termSpecs[i];
    const b = actualBatchesBuf[ts.idx];
    if (b > EPS) {
      targetDailyOutput += b * nodes[ts.idx]!.netOutput;
    }
  }

  return {
    mask,
    baseCount,
    bases,
    targetDailyOutput,
    totalDailyProfit,
    avgBaseProfit,
    minBaseProfit,
    meetsAvgProfitThreshold: meetsAvg,
    meetsSingleBaseProfitThreshold: meetsSingle,
    meetsProfitThreshold: meetsAvg && meetsSingle,
    verticalIntermediateCount: vert.vertIntermCount,
    vertIntermMask: vert.vertIntermMask,
    metrics: {
      baseCount,
      effectiveDailyProfit: totalDailyProfit,
      avgBaseProfit,
      minBaseProfit,
      targetDailyOutput,
      baseProfits,
      verticalIntermediateCount: vert.vertIntermCount,
    },
    demandsSnap: new Float64Array(demandsBuf),
  };
}

function materializeScreenResult(
  prep: PreparedFastRoute,
  probe: FastProbeResult,
): FastScreenResult {
  // Re-run once into scratch buffers so `actualBatchesBuf` matches `probe.mask`
  const exactProbe = screenPreparedMask(prep, probe.mask);
  const selfProduceSet = new Set<string>();
  const demands = new Map<string, number>();
  const produced = new Map<string, number>();
  const verticalIntermediates = new Set<string>();
  const { topoOrder } = prep.sctx;

  for (let i = 0; i < prep.vCount; i++) {
    const t = topoOrder[i];
    if ((exactProbe.mask & prep.bitOf[i]) !== ZERO_MASK) {
      selfProduceSet.add(t);
    }
    if (exactProbe.demandsSnap[i] > EPS) {
      demands.set(t, exactProbe.demandsSnap[i]);
    }
    if ((exactProbe.vertIntermMask & prep.bitOf[i]) !== ZERO_MASK) {
      verticalIntermediates.add(t);
    }
    const node = prep.nodes[i];
    const batches = prep.actualBatchesBuf[i];
    if (node && batches > EPS) {
      produced.set(t, (produced.get(t) ?? 0) + batches * node.netOutput);
      for (let j = 0; j < node.secNodeIdxs.length; j++) {
        const st = topoOrder[node.secNodeIdxs[j]];
        produced.set(st, (produced.get(st) ?? 0) + batches * node.secNodeAmounts[j]);
      }
    }
  }

  const targetDailyOutputs: Record<string, number> = {};
  for (let i = 0; i < prep.sctx.terminals.length; i++) {
    const t = prep.sctx.terminals[i].ticker;
    targetDailyOutputs[t] = produced.get(t) ?? 0;
  }

  return {
    selfProduceSet,
    demands,
    produced,
    baseCount: exactProbe.baseCount,
    bases: exactProbe.bases,
    targetDailyOutput: exactProbe.targetDailyOutput,
    targetDailyOutputs,
    totalDailyProfit: exactProbe.totalDailyProfit,
    avgBaseProfit: exactProbe.avgBaseProfit,
    minBaseProfit: exactProbe.minBaseProfit,
    meetsAvgProfitThreshold: exactProbe.meetsAvgProfitThreshold,
    meetsSingleBaseProfitThreshold: exactProbe.meetsSingleBaseProfitThreshold,
    meetsProfitThreshold: exactProbe.meetsProfitThreshold,
    verticalIntermediateCount: exactProbe.verticalIntermediateCount,
    verticalIntermediates,
    metrics: exactProbe.metrics,
  };
}

/**
 * Evaluates a `(route, selfProduceSet)` assignment in O(V + E) closed-form linear arithmetic
 * using precomputed full-base recipe benchmarks — ~1,000x faster than discrete multi-base packing.
 */
export function screenRouteFast(
  sctx: FastScreenContext,
  selfSet: ReadonlySet<string>,
): FastScreenResult {
  const prep = prepareFastRoute(sctx);
  let mask = ZERO_MASK;
  for (let i = 0; i < prep.vCount; i++) {
    if (selfSet.has(sctx.topoOrder[i])) {
      mask |= prep.bitOf[i];
    }
  }
  const probe = screenPreparedMask(prep, mask);
  return materializeScreenResult(prep, probe);
}

/**
 * Runs full buy/produce pruning in the O(V + E) linear bitmask model (microseconds per route)
 * to rank candidate routes and produce both a screened optimal `selfProduceSet` and a
 * conservative `warmStartSet` (retaining borderline nodes) for Stage-2 discrete verification.
 */
export function screenPruneRouteFast(sctx: FastScreenContext): FastPruneResult {
  const prep = prepareFastRoute(sctx);
  const {
    config,
    targetSet,
    activeRecipes,
    topoOrder,
    allBenches,
    benchmarksById,
    unavailableTickers,
  } = sctx;
  const { vCount, nodes, bitOf, bfsQueue } = prep;
  const pruneReasons = new Map<string, ChainNodeStatus>();
  const manualSeeds = sctx.manualSeeds ?? new Set<string>();
  const minSingle = prep.minSingle;
  const minAvg = prep.minAvg;
  const preRetrofitAvg =
    sctx.preRetrofitAvgProfit !== undefined && Number.isFinite(sctx.preRetrofitAvgProfit)
      ? sctx.preRetrofitAvgProfit
      : undefined;
  const effectiveMinAvg =
    preRetrofitAvg !== undefined ? Math.max(minAvg, preRetrofitAvg + 0.02) : minAvg;
  const maxBaseBudget = resolveFastMaxBaseBudget(config);
  const objectiveCfg: PlanObjectiveConfig = {
    mode: config.mode,
    minAvgBaseProfit: effectiveMinAvg,
    minSingleBaseProfit: minSingle,
    maxBaseBudget,
  };
  const meetsTargetAvg = (r: FastProbeResult) =>
    r.meetsAvgProfitThreshold &&
    (preRetrofitAvg === undefined || r.avgBaseProfit > preRetrofitAvg + EPS);
  const meetsTargetAll = (r: FastProbeResult) => r.meetsProfitThreshold && meetsTargetAvg(r);

  let initialMask = ZERO_MASK;
  let baseProtectedMask = ZERO_MASK;
  let manualMask = ZERO_MASK;
  const hardExcluded = new Set<string>();

  for (let i = 0; i < vCount; i++) {
    const t = topoOrder[i];
    const bit = bitOf[i];
    const isTarget = targetSet.has(t);
    const ov = config.overrides[t];
    if (isTarget || ov?.mode === 'produce') {
      baseProtectedMask |= bit;
    }
    if (manualSeeds.has(t)) {
      manualMask |= bit;
      baseProtectedMask |= bit;
    }
    if (ov?.mode === 'buy' && !isTarget) {
      pruneReasons.set(t, 'bought_manual');
      hardExcluded.add(t);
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
      hardExcluded.add(t);
      continue;
    }
    const bench = benchmarksById.get(opt.id);
    const protInit = (baseProtectedMask & bit) !== ZERO_MASK;
    if (bench && bench.unpricedTickers.length > 0 && !protInit) {
      pruneReasons.set(t, 'bought_unpriced');
      hardExcluded.add(t);
      continue;
    }
    const node = nodes[i]!;
    const hasSpread = (prep.matSpreadPrice[prep.matNodeIdx.indexOf(i)] ?? 0) > EPS;
    if (
      bench &&
      bench.attributedDailyProfit <= 0 &&
      !hasSpread &&
      (prep.routeVertCandMask & bit) === ZERO_MASK &&
      !protInit &&
      !node.isExtraction
    ) {
      pruneReasons.set(t, 'bought_negative');
      hardExcluded.add(t);
      continue;
    }
    initialMask |= bit;
  }

  // O(V + E) zero-allocation bitmask cascade reachability
  const cascadeMask = (mask: bigint, remMask: bigint, extraProtMask = ZERO_MASK): bigint => {
    const prot = baseProtectedMask | extraProtMask;
    const next = mask & ~(remMask & ~prot);
    let reachable = ZERO_MASK;
    let tail = 0;
    const seeds = next & prot;
    for (let i = 0; i < vCount; i++) {
      if ((seeds & bitOf[i]) !== ZERO_MASK) {
        reachable |= bitOf[i];
        bfsQueue[tail++] = i;
      }
    }
    for (let head = 0; head < tail; head++) {
      const curIdx = bfsQueue[head];
      const node = nodes[curIdx];
      if (!node) {
        continue;
      }
      const ins = node.inNodeIdxs;
      for (let j = 0; j < ins.length; j++) {
        const dep = ins[j];
        const dBit = bitOf[dep];
        if ((next & dBit) !== ZERO_MASK && (reachable & dBit) === ZERO_MASK) {
          reachable |= dBit;
          bfsQueue[tail++] = dep;
        }
      }
    }
    return reachable;
  };

  const screenCache = new Map<bigint, FastProbeResult>();
  const evalFast = (mask: bigint): FastProbeResult => {
    let hit = screenCache.get(mask);
    if (!hit) {
      hit = screenPreparedMask(prep, mask);
      screenCache.set(mask, hit);
    }
    return hit;
  };

  let curMask = cascadeMask(initialMask, ZERO_MASK);
  let cur = evalFast(curMask);
  const initialDemands = new Float64Array(cur.demandsSnap);

  const applyMove = (nextMask: bigint, nextRes: FastProbeResult, reason: ChainNodeStatus) => {
    const removed = curMask & ~nextMask;
    if (removed !== ZERO_MASK) {
      for (let i = 0; i < vCount; i++) {
        if ((removed & bitOf[i]) !== ZERO_MASK) {
          pruneReasons.set(topoOrder[i], reason);
        }
      }
    }
    curMask = nextMask;
    cur = nextRes;
  };

  const sortIdxsByProfit = (idxs: readonly number[]) =>
    [...idxs].sort((a, b) => (nodes[a]?.attrProfit ?? 0) - (nodes[b]?.attrProfit ?? 0));

  const runLowDemandFast = () => {
    const minShare = safeNonNeg(
      config.minSelfProduceFullBaseShare,
      DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE,
    );
    if (minShare <= 0) {
      return;
    }
    for (let iter = 0; iter < vCount + 4; iter++) {
      let moved = false;
      for (let bi = 0; bi < cur.bases.length; bi++) {
        const b = cur.bases[bi];
        if (!b.isExtraction || b.isHybridMining) {
          continue;
        }
        for (let ti = 0; ti < b.tickerIdxs.length; ti++) {
          const idx = b.tickerIdxs[ti];
          const bit = bitOf[idx];
          if ((baseProtectedMask & bit) !== ZERO_MASK) {
            continue;
          }
          const node = nodes[idx];
          if (!node?.isExtraction || node.fullOut <= EPS) {
            continue;
          }
          if (cur.demandsSnap[idx] >= node.fullOut * minShare - EPS) {
            continue;
          }
          const nextMask = cascadeMask(curMask, bit);
          if (nextMask === curMask) {
            continue;
          }
          const nextRes = evalFast(nextMask);
          if (nextRes.baseCount === 0) {
            continue;
          }
          applyMove(nextMask, nextRes, 'bought_small_demand');
          moved = true;
          break;
        }
        if (moved) {
          break;
        }
      }
      if (!moved) {
        break;
      }
    }
  };

  const buildFastCands = (res: FastProbeResult, phase: 'negative' | 'threshold'): bigint[] => {
    const masks: bigint[] = [];
    const seen = new Set<bigint>([res.mask]);
    let extraProt = ZERO_MASK;
    if (phase === 'negative' && res.vertIntermMask !== ZERO_MASK) {
      for (let i = 0; i < prep.routeVertCandIdxs.length; i++) {
        const vi = prep.routeVertCandIdxs[i];
        const vBit = bitOf[vi];
        if (
          (res.vertIntermMask & vBit) === ZERO_MASK ||
          (prep.hasPosVertMask & vBit) === ZERO_MASK
        ) {
          continue;
        }
        let found = false;
        let allTermPos = true;
        for (let bi = 0; bi < res.bases.length; bi++) {
          const b = res.bases[bi];
          if (b.tickerIdxs.includes(vi)) {
            found = true;
            if (!b.isTerminal || b.dailyProfit <= EPS) {
              allTermPos = false;
              break;
            }
          }
        }
        if (found && allTermPos) {
          extraProt |= vBit;
        }
      }
    }
    const addMoveMask = (remMask: bigint) => {
      if (masks.length >= MAX_FAST_PRUNE_CANDS || remMask === ZERO_MASK) {
        return;
      }
      const nextMask = cascadeMask(res.mask, remMask, extraProt);
      if (!seen.has(nextMask)) {
        seen.add(nextMask);
        masks.push(nextMask);
      }
    };
    const ceiling = Math.max(effectiveMinAvg, minSingle);
    const sortedBases = [...res.bases].sort((a, b2) => a.dailyProfit - b2.dailyProfit);
    for (let bi = 0; bi < sortedBases.length; bi++) {
      if (masks.length >= MAX_FAST_PRUNE_CANDS) {
        break;
      }
      const b = sortedBases[bi];
      if (
        (phase === 'negative' && b.dailyProfit > ceiling && b.tickerIdxs.length <= 1) ||
        (phase === 'threshold' && b.dailyProfit >= ceiling && (b.isTerminal || meetsTargetAvg(res)))
      ) {
        continue;
      }
      if (!b.isTerminal) {
        let allRem = ZERO_MASK;
        for (let ti = 0; ti < b.tickerIdxs.length; ti++) {
          allRem |= bitOf[b.tickerIdxs[ti]];
        }
        addMoveMask(allRem);
      }
      const sorted = sortIdxsByProfit(b.tickerIdxs);
      for (let ti = 0; ti < sorted.length; ti++) {
        addMoveMask(bitOf[sorted[ti]]);
      }
    }
    return masks;
  };

  runLowDemandFast();

  // Negative-profit pruning
  for (let step = 0; step < 12; step++) {
    let best: { mask: bigint; res: FastProbeResult; gain: number } | undefined;
    const cands = buildFastCands(cur, 'negative');
    for (let ci = 0; ci < cands.length; ci++) {
      const nextMask = cands[ci];
      const nextRes = evalFast(nextMask);
      const gain = nextRes.totalDailyProfit - cur.totalDailyProfit;
      if (gain > 1e-2 && (!best || gain > best.gain)) {
        best = { mask: nextMask, res: nextRes, gain };
      }
    }
    if (!best) {
      break;
    }
    applyMove(best.mask, best.res, 'bought_negative');
  }

  // Direct single-base profit pruning
  const directPruneFast = () => {
    if (minSingle <= 0) {
      return;
    }
    for (let step = 0; step < Math.max(20, vCount + 6); step++) {
      const violating = cur.bases
        .filter(b => b.dailyProfit < minSingle - 1e-2)
        .sort((a, b) => a.dailyProfit - b.dailyProfit);
      if (violating.length === 0) {
        break;
      }
      let pruned = false;
      for (const onlyNonTerm of [true, false]) {
        let curViol = 0;
        for (let bi = 0; bi < cur.bases.length; bi++) {
          const b = cur.bases[bi];
          if (b.dailyProfit < minSingle - 1e-2 && (!onlyNonTerm || !b.isTerminal)) {
            curViol++;
          }
        }
        for (const bad of violating) {
          if (onlyNonTerm === bad.isTerminal) {
            continue;
          }
          const rem = bad.tickerIdxs.filter(idx => (baseProtectedMask & bitOf[idx]) === ZERO_MASK);
          if (rem.length === 0) {
            continue;
          }
          const sorted = sortIdxsByProfit(rem);
          let allRemMask = ZERO_MASK;
          for (let ti = 0; ti < rem.length; ti++) {
            allRemMask |= bitOf[rem[ti]];
          }
          const tryMasks: bigint[] = [];
          if (onlyNonTerm) {
            if (rem.length > 1) {
              for (let ti = 0; ti < sorted.length; ti++) {
                tryMasks.push(bitOf[sorted[ti]]);
              }
            }
            tryMasks.push(allRemMask);
          } else {
            let allVert = true;
            for (let ti = 0; ti < sorted.length; ti++) {
              const idx = sorted[ti];
              if ((cur.vertIntermMask & bitOf[idx]) === ZERO_MASK) {
                allVert = false;
                tryMasks.push(bitOf[idx]);
              }
            }
            if (rem.length > 1 && allVert) {
              tryMasks.push(bitOf[sorted[0]]);
            }
            tryMasks.push(allRemMask);
          }
          for (let ti = 0; ti < tryMasks.length; ti++) {
            const remMask = tryMasks[ti];
            const nextMask = cascadeMask(curMask, remMask);
            if (nextMask === curMask) {
              continue;
            }
            const nextRes = evalFast(nextMask);
            let nextViol = 0;
            for (let bi = 0; bi < nextRes.bases.length; bi++) {
              const b = nextRes.bases[bi];
              if (b.dailyProfit < minSingle - 1e-2 && (!onlyNonTerm || !b.isTerminal)) {
                nextViol++;
              }
            }
            const stripsPosVert =
              !onlyNonTerm &&
              bad.dailyProfit > EPS &&
              (remMask & cur.vertIntermMask & prep.hasPosVertMask) !== ZERO_MASK;
            const accept =
              (onlyNonTerm && remMask === allRemMask) ||
              (stripsPosVert
                ? nextViol < curViol
                : nextViol < curViol ||
                  (!onlyNonTerm &&
                    nextViol <= curViol &&
                    (nextRes.minBaseProfit > cur.minBaseProfit + 1e-2 ||
                      nextRes.totalDailyProfit > cur.totalDailyProfit + 1e-2)));
            if (accept) {
              applyMove(nextMask, nextRes, 'bought_low_profit');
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

  directPruneFast();
  runLowDemandFast();

  // Threshold pruning
  const countSingleViol = (r: FastProbeResult) => {
    let cnt = 0;
    for (let i = 0; i < r.bases.length; i++) {
      if (r.bases[i].dailyProfit < minSingle - 1e-2) {
        cnt++;
      }
    }
    return cnt;
  };
  for (let step = 0; step < 16 && !meetsTargetAll(cur); step++) {
    const curViol = countSingleViol(cur);
    let bestCand: { mask: bigint; res: FastProbeResult } | undefined;
    const cands = buildFastCands(cur, 'threshold');
    for (let ci = 0; ci < cands.length; ci++) {
      const nextMask = cands[ci];
      const nextRes = evalFast(nextMask);
      if (comparePlanMetrics(nextRes.metrics, cur.metrics, objectiveCfg) <= 0) {
        continue;
      }
      const lostVert =
        !meetsTargetAll(nextRes) &&
        curViol > 0 &&
        countSingleViol(nextRes) >= curViol &&
        nextRes.verticalIntermediateCount < cur.verticalIntermediateCount &&
        cur.minBaseProfit > EPS;
      if (lostVert) {
        continue;
      }
      if (
        !bestCand ||
        comparePlanMetrics(nextRes.metrics, bestCand.res.metrics, objectiveCfg) > 0
      ) {
        bestCand = { mask: nextMask, res: nextRes };
      }
    }
    if (!bestCand) {
      break;
    }
    applyMove(bestCand.mask, bestCand.res, 'bought_low_profit');
  }

  directPruneFast();
  runLowDemandFast();

  // Base budget pruning
  if (maxBaseBudget !== undefined) {
    for (let step = 0; step < Math.max(20, vCount + 6) && cur.baseCount > maxBaseBudget; step++) {
      const seen = new Set<bigint>([curMask]);
      const cands: bigint[] = [];
      const addMoveMask = (remMask: bigint) => {
        if (cands.length >= MAX_FAST_PRUNE_CANDS || remMask === ZERO_MASK) {
          return;
        }
        const nextMask = cascadeMask(curMask, remMask);
        if (!seen.has(nextMask)) {
          seen.add(nextMask);
          cands.push(nextMask);
        }
      };
      const nonTerm = cur.bases
        .filter(b => !b.isTerminal)
        .sort((a, b) => a.dailyProfit - b.dailyProfit);
      for (const b of nonTerm) {
        let allM = ZERO_MASK;
        for (let ti = 0; ti < b.tickerIdxs.length; ti++) {
          allM |= bitOf[b.tickerIdxs[ti]];
        }
        addMoveMask(allM);
        for (const idx of sortIdxsByProfit(b.tickerIdxs)) {
          addMoveMask(bitOf[idx]);
        }
      }
      if (cands.length === 0) {
        const termBases = cur.bases
          .filter(b => b.isTerminal)
          .sort((a, b) => a.dailyProfit - b.dailyProfit);
        for (const b of termBases) {
          const rem = b.tickerIdxs.filter(idx => (baseProtectedMask & bitOf[idx]) === ZERO_MASK);
          let allM = ZERO_MASK;
          for (const idx of sortIdxsByProfit(rem)) {
            allM |= bitOf[idx];
            addMoveMask(bitOf[idx]);
          }
          if (rem.length > 1) {
            addMoveMask(allM);
          }
        }
      }
      if (cands.length === 0) {
        break;
      }
      let bestReduced: { mask: bigint; res: FastProbeResult } | undefined;
      let bestSame: { mask: bigint; res: FastProbeResult } | undefined;
      for (let ci = 0; ci < cands.length; ci++) {
        const nextMask = cands[ci];
        const nextRes = evalFast(nextMask);
        if (nextRes.baseCount === 0) {
          continue;
        }
        if (nextRes.baseCount < cur.baseCount) {
          if (
            !bestReduced ||
            comparePlanMetrics(nextRes.metrics, bestReduced.res.metrics, objectiveCfg) > 0
          ) {
            bestReduced = { mask: nextMask, res: nextRes };
          }
        } else if (nextRes.baseCount === cur.baseCount && nextMask !== curMask) {
          if (
            !bestSame ||
            comparePlanMetrics(nextRes.metrics, bestSame.res.metrics, objectiveCfg) > 0
          ) {
            bestSame = { mask: nextMask, res: nextRes };
          }
        }
      }
      const chosen = bestReduced ?? bestSame;
      if (!chosen) {
        break;
      }
      applyMove(chosen.mask, chosen.res, 'bought_base_limit');
    }
  }

  runLowDemandFast();

  // Materialize final winning screen result ONCE
  const screen = materializeScreenResult(prep, cur);
  const selfProduceSet = screen.selfProduceSet;

  // Build conservative warm-start set for Stage-2 discrete verification
  let warmMask: bigint;
  const warmStartPruneReasons = new Map<string, ChainNodeStatus>();
  const useInitialWarm = manualMask !== ZERO_MASK || sctx.hasManualEdits === true;
  if (useInitialWarm) {
    warmMask = cascadeMask(initialMask, ZERO_MASK);
    for (const t of hardExcluded) {
      const r = pruneReasons.get(t);
      if (r) {
        warmStartPruneReasons.set(t, r);
      }
    }
  } else {
    const ceiling = Math.max(effectiveMinAvg, minSingle);
    const minShare = safeNonNeg(
      config.minSelfProduceFullBaseShare,
      DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE,
    );
    const atBudget = maxBaseBudget !== undefined && cur.baseCount >= maxBaseBudget;
    const borderline: { idx: number; score: number }[] = [];

    for (let i = 0; i < vCount; i++) {
      const bit = bitOf[i];
      if ((initialMask & bit) === ZERO_MASK || (curMask & bit) !== ZERO_MASK) {
        continue;
      }
      const t = topoOrder[i];
      const reason = pruneReasons.get(t);
      const node = nodes[i];
      if (!node || reason === 'bought_base_limit') {
        continue;
      }
      if (atBudget && vCount > 5 && (prep.routeVertCandMask & bit) === ZERO_MASK) {
        continue;
      }
      let keepBorderline = false;
      if (reason === 'bought_small_demand') {
        const dem = initialDemands[i];
        let mergeableConsumer = false;
        if (config.allowMiningMerge) {
          for (let ci = 0; ci < prep.activeNodes.length; ci++) {
            const cNode = prep.activeNodes[ci];
            if ((curMask & cNode.bit) !== ZERO_MASK && cNode.rawNodeIdxs.includes(i)) {
              mergeableConsumer = true;
              break;
            }
          }
        }
        if (
          (mergeableConsumer &&
            (vCount <= 5 || (node.fullOut > EPS && dem >= node.fullOut * minShare * 0.4))) ||
          (node.fullOut > EPS && dem >= node.fullOut * minShare * 0.65)
        ) {
          keepBorderline = true;
        }
      } else if (reason === 'bought_low_profit') {
        if (
          vCount <= 5 ||
          (prep.routeVertCandMask & bit) !== ZERO_MASK ||
          node.attrProfit >= ceiling * 0.72
        ) {
          keepBorderline = true;
        }
      } else if (reason === 'bought_negative') {
        if (
          vCount <= 5 ||
          (prep.routeVertCandMask & bit) !== ZERO_MASK ||
          node.attrProfit >= -Math.max(5_000, ceiling * 0.1)
        ) {
          keepBorderline = true;
        }
      }
      if (keepBorderline) {
        borderline.push({ idx: i, score: node.attrProfit });
      }
    }

    borderline.sort((a, b) => b.score - a.score);
    const maxBorderline = vCount <= 5 ? 4 : 2;
    let candWarm = curMask;
    for (let i = 0; i < Math.min(maxBorderline, borderline.length); i++) {
      candWarm |= bitOf[borderline[i].idx];
    }
    warmMask = cascadeMask(candWarm, ZERO_MASK);
  }

  const warmStartSet = new Set<string>();
  for (let i = 0; i < vCount; i++) {
    if ((warmMask & bitOf[i]) !== ZERO_MASK) {
      warmStartSet.add(topoOrder[i]);
    }
  }
  if (!useInitialWarm) {
    for (const [t, r] of pruneReasons) {
      if (!warmStartSet.has(t)) {
        warmStartPruneReasons.set(t, r);
      }
    }
  }

  return {
    screen,
    selfProduceSet,
    warmStartSet,
    pruneReasons,
    warmStartPruneReasons,
  };
}

export function buildFastRouteSummary(
  routeId: string,
  label: string,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  screen: FastScreenResult,
  fallbackStorageDays: number,
): ChainRouteSummary {
  return {
    id: routeId,
    label,
    recipeMap: Object.fromEntries([...activeRecipes].map(([t, o]) => [t, o.id])),
    baseCount: screen.baseCount,
    targetDailyOutput: screen.targetDailyOutput,
    targetDailyOutputs: { ...screen.targetDailyOutputs },
    totalDailyProfit: screen.totalDailyProfit,
    avgBaseProfit: screen.avgBaseProfit,
    minBaseProfit: screen.minBaseProfit,
    meetsProfitThreshold: screen.meetsProfitThreshold,
    minStorageCycleDays: fallbackStorageDays,
  };
}
