import { EXPERTISE_LABELS } from '@src/core/experts';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import {
  benchmarkSingleRecipe,
  calcBasesAddedPermits,
  collectBuildingWorkforceCogcs,
  createPackerContext,
  enumerateExpertSplits,
  getMarketSellCap,
  hasManualBaseEdit,
  isBaseVerticalLineProduction,
  packAndFillSingleBase,
  packGroupIntoBases,
  resolveConfigAddedPermits,
  resolvePlanetBaseCogc,
  resolveSiteCorporateHq,
  stripCoveredTerminalTargets,
  withAddedPermits,
  type PackerContext,
  type PackingTask,
} from './chain-packer';
import {
  buildChainRecipeIndex,
  expandReachableMaterials,
  selectOptionsToExpand,
} from './chain-recipes';
import {
  DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE,
  MAX_BASE_AREA,
  type ChainBaseManualEdit,
  ChainConfig,
  ChainEconomics,
  ChainFlowEntry,
  ChainMarketStatus,
  ChainNodeResult,
  ChainNodeStatus,
  ChainPlanetConstraints,
  ChainPlanResult,
  ChainPlannedBase,
  ChainRecipeBenchmark,
  ChainRecipeOption,
  ChainRouteSummary,
  ExtractableResourceMap,
  ExtractableResourceType,
} from './chain-types';

const EPS = 1e-6;
const DAY_MS = 86_400_000;
const MAX_ROUTES = 10;
const MAX_FIXED_POINT_PASSES = 2;
const MAX_PRUNE_CANDS = 6;
const MAX_PRUNE_EVALS = 120;
const LARGE_GRAPH_ROUTE_NODES = 12;
const MAX_LARGE_GRAPH_ROUTES = 1;
const MAX_LARGE_GRAPH_MULTI_ROUTES = 2;
const MAX_LARGE_GRAPH_PRUNE_EVALS = 6;
const MAX_LARGE_GRAPH_THRESHOLD_EVALS = 12;

const safeFinite = (v: number | undefined, fallback: number) =>
  v !== undefined && Number.isFinite(v) ? v : fallback;
const safeNonNeg = (v: number | undefined, fallback = 0) => Math.max(0, safeFinite(v, fallback));
const safeQueueSlots = (v: number | undefined) => Math.max(1, Math.floor(safeFinite(v, 20)));

interface NormTarget {
  ticker: string;
  baseCount: number;
  explicitDailyOutput: number;
  recipeId?: string;
}
interface EvaluatedChain {
  bases: ChainPlannedBase[];
  selfProduceSet: Set<string>;
  demands: Map<string, number>;
  produced: Map<string, number>;
  targetDailyOutput: number;
  targetDailyOutputs: Record<string, number>;
  totalDailyProfit: number;
  avgBaseProfit: number;
  minBaseProfit: number;
  meetsAvgProfitThreshold: boolean;
  meetsSingleBaseProfitThreshold: boolean;
  meetsProfitThreshold: boolean;
  totalBuildCost: number;
  minStorageCycleDays: number;
  plannedAddedPermits: number;
  verticalIntermediateCount: number;
}
interface VerticalBundle {
  bundleId: string;
  terminalTicker: string;
  buildingTicker: string;
  industry: string;
  members: { option: ChainRecipeOption; batchPerUnit: number; isTarget: boolean }[];
}
interface CandidateRoute {
  id: string;
  label: string;
  activeRecipes: Map<string, ChainRecipeOption>;
  topoOrder: string[];
  depths: Map<string, number>;
}
type IoItem = { CommodityTicker: string; Amount: number };
type EditsMap = Readonly<Record<string, ChainBaseManualEdit>> | undefined;
type OverridesMap = Readonly<Record<string, { mode: string; recipeId?: string }>>;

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
const indLabel = (ind: string) => EXPERTISE_LABELS[ind] ?? (ind === 'GENERAL' ? '通用' : ind);
const hasEditPrefix = (edits: EditsMap, prefix: string) =>
  edits !== undefined &&
  Object.entries(edits).some(([k, v]) => k.startsWith(prefix) && hasManualBaseEdit(v));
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

export function calcNetFlowProfits(
  netAll: ReadonlyMap<string, number>,
  totalRepairs: number,
  targetSet: ReadonlySet<string>,
  econ: ChainEconomics,
  maxShare: number | undefined,
) {
  let finProfit = -totalRepairs;
  let effectiveProfit = -totalRepairs;
  for (const [t, net] of netAll) {
    if (net > EPS) {
      const p = econ.getSellPrice(t) ?? 0;
      finProfit += net * p;
      const cap = targetSet.has(t) ? undefined : getMarketSellCap(t, econ, maxShare);
      effectiveProfit += (cap !== undefined ? Math.min(net, cap) : net) * p;
    } else if (net < -EPS) {
      const c = net * (econ.getBuyPrice(t) ?? 0);
      finProfit += c;
      effectiveProfit += c;
    }
  }
  return { finProfit, effectiveProfit };
}

function collectEditSeedTickers(edits: EditsMap): Set<string> {
  const out = new Set<string>();
  const addOpt = (id: string) => {
    const i = id.lastIndexOf(':');
    if (i > 0 && i < id.length - 1) {
      out.add(id.slice(i + 1));
    }
  };
  for (const [key, e] of Object.entries(edits ?? {})) {
    if (!hasManualBaseEdit(e)) {
      continue;
    }
    const extMatch = /^ext:([^#]+)#/.exec(key);
    if (extMatch && extMatch[1] !== 'RESOURCE_EXTRACTION') {
      out.add(extMatch[1]);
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

const collectProtectedTickers = (bases: readonly ChainPlannedBase[]) =>
  new Set(
    bases
      .filter(b => b.isManuallyEdited)
      .flatMap(b => b.production.flatMap(g => g.lines.map(l => l.option.outputTicker))),
  );

function scoreBaseSet(
  list: readonly ChainPlannedBase[],
  minAvg: number,
  minSingle: number,
  targetSet: ReadonlySet<string>,
  econ: ChainEconomics,
  maxShare: number | undefined,
): number {
  if (list.length === 0) {
    return -Infinity;
  }
  const netAll = new Map<string, number>();
  let totalRepairs = 0;
  let minP = Infinity;
  for (const b of list) {
    totalRepairs += b.dailyRepairs;
    minP = Math.min(minP, b.dailyProfit);
    for (const [t, n] of b.netFlows) {
      addMap(netAll, t, n);
    }
  }
  const { effectiveProfit: total } = calcNetFlowProfits(
    netAll,
    totalRepairs,
    targetSet,
    econ,
    maxShare,
  );
  const avg = total / list.length;
  return (
    (avg >= minAvg - 1e-2 && minP >= minSingle - 1e-2 ? 1e12 : 0) +
    total +
    avg * 0.01 +
    minP * 0.005
  );
}

function topoSortRecipes(
  nodes: ReadonlySet<string>,
  recipes: ReadonlyMap<string, ChainRecipeOption>,
  includeOutputs: boolean,
  tie?: (a: string, b: string) => number,
): string[] {
  const inDeg = new Map([...nodes].map(t => [t, 0]));
  const adj = new Map<string, string[]>([...nodes].map(t => [t, []]));
  for (const t of nodes) {
    const opt = recipes.get(t);
    if (!opt) {
      continue;
    }
    const seen = new Set<string>();
    const link = (dep: string) => {
      if (dep !== t && nodes.has(dep) && !seen.has(dep)) {
        seen.add(dep);
        adj.get(t)!.push(dep);
        addMap(inDeg, dep, 1);
      }
    };
    eachIo(opt.recipe.Inputs, link, t);
    if (includeOutputs) {
      eachIo(opt.recipe.Outputs, link, t);
    }
  }
  const q = [...inDeg.entries()].filter(([, d]) => d === 0).map(([n]) => n);
  const order: string[] = [];
  while (q.length > 0) {
    if (tie && q.length > 1) {
      q.sort(tie);
    }
    const cur = q.shift()!;
    order.push(cur);
    for (const dep of adj.get(cur) ?? []) {
      const nd = (inDeg.get(dep) ?? 1) - 1;
      inDeg.set(dep, nd);
      if (nd === 0) {
        q.push(dep);
      }
    }
  }
  for (const n of nodes) {
    if (!order.includes(n)) {
      order.push(n);
    }
  }
  return order;
}

function walkVerticalDeps(
  start: string,
  getOpt: (t: string) => ChainRecipeOption | undefined,
  onDep: (dep: string, termOpt: ChainRecipeOption) => boolean,
) {
  const termOpt = getOpt(start);
  if (!termOpt || termOpt.isExtraction) {
    return;
  }
  const seen = new Set([start]);
  const q = [start];
  while (q.length > 0) {
    const cur = q.shift()!;
    const curOpt = getOpt(cur);
    if (!curOpt) {
      continue;
    }
    eachIo(
      curOpt.recipe.Inputs,
      dep => {
        if (!seen.has(dep)) {
          seen.add(dep);
          if (onDep(dep, termOpt)) {
            q.push(dep);
          }
        }
      },
      cur,
    );
  }
}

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

function calcVerticalSelfMakeMargin(
  opt: ChainRecipeOption,
  econ: ChainEconomics,
): number | undefined {
  const buySelf = econ.getBuyPrice(opt.outputTicker);
  if (buySelf === undefined) {
    return undefined;
  }
  let credit = buySelf * opt.netOutput;
  let cost = 0;
  let missing = false;
  const acc = (items: readonly IoItem[], buy: boolean) =>
    eachIo(
      items,
      (t, a) => {
        const p = buy ? econ.getBuyPrice(t) : econ.getSellPrice(t);
        if (p === undefined) {
          missing = true;
        } else if (buy) {
          cost += p * a;
        } else {
          credit += p * a;
        }
      },
      opt.outputTicker,
    );
  acc(opt.recipe.Outputs, false);
  acc(opt.recipe.Inputs, true);
  return missing ? undefined : credit - cost;
}

function compileVerticalBundle(
  terminalTicker: string,
  termOpt: ChainRecipeOption,
  memberSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
): VerticalBundle | undefined {
  if (memberSet.size < 2) {
    return undefined;
  }
  const need = new Map([[terminalTicker, 1]]);
  const byp = new Map<string, number>();
  const members: VerticalBundle['members'] = [];
  for (const t of topoSortRecipes(memberSet, activeRecipes, true)) {
    const opt = activeRecipes.get(t);
    const netNeed = Math.max(0, (need.get(t) ?? 0) - (byp.get(t) ?? 0));
    if (!opt || opt.netOutput <= EPS || netNeed <= EPS) {
      continue;
    }
    const batches = netNeed / opt.netOutput;
    members.push({ option: opt, batchPerUnit: batches, isTarget: t === terminalTicker });
    eachIo(opt.recipe.Outputs, (k, a) => addMap(byp, k, a * batches), t);
    eachIo(opt.recipe.Inputs, (k, a) => memberSet.has(k) && addMap(need, k, a * batches), t);
  }
  return members.length < 2
    ? undefined
    : {
        bundleId: `vertical:${terminalTicker}`,
        terminalTicker,
        buildingTicker: termOpt.building.Ticker,
        industry: termOpt.expertise,
        members,
      };
}

function estimateBundleMinArea(b: VerticalBundle, termBld: string, coreArea: number): number {
  const loadByB = new Map<string, { bld: FioBuilding; load: number }>();
  for (const m of b.members) {
    const e = loadByB.get(m.option.building.Ticker) ?? { bld: m.option.building, load: 0 };
    e.load += (m.batchPerUnit * Math.max(1, m.option.recipe.DurationMs)) / DAY_MS;
    loadByB.set(m.option.building.Ticker, e);
  }
  const termLoad = loadByB.get(termBld)?.load ?? 0;
  if (termLoad <= EPS) {
    return Infinity;
  }
  let area = coreArea;
  const pops = [0, 0, 0, 0, 0];
  for (const { bld, load } of loadByB.values()) {
    const cnt = Math.max(1, Math.ceil(load / termLoad - 1e-5));
    area += cnt * bld.AreaCost;
    pops[0] += bld.Pioneers * cnt;
    pops[1] += bld.Settlers * cnt;
    pops[2] += bld.Technicians * cnt;
    pops[3] += bld.Engineers * cnt;
    pops[4] += bld.Scientists * cnt;
  }
  return area + pops.reduce((s, p) => s + (p > 0 ? Math.ceil(p / 100) * 10 : 0), 0);
}

function buildTerminalVerticalBundles(
  ctx: PackerContext,
  terminals: readonly NormTarget[],
  targetSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  selfSet: ReadonlySet<string>,
  queueSlots: number,
): Map<string, VerticalBundle> {
  const bundles = new Map<string, VerticalBundle>();
  for (const term of terminals) {
    const termOpt = selfSet.has(term.ticker) ? activeRecipes.get(term.ticker) : undefined;
    if (!termOpt || termOpt.isExtraction) {
      continue;
    }
    const termBld = termOpt.building.Ticker;
    const memberSet = new Set([term.ticker]);
    const bldSlots = new Map([[termBld, 1]]);
    for (const cross of [false, true]) {
      const q = [...memberSet];
      const visited = new Set(memberSet);
      while (q.length > 0) {
        const cur = q.shift()!;
        const curOpt = activeRecipes.get(cur);
        if (!curOpt) {
          continue;
        }
        eachIo(
          curOpt.recipe.Inputs,
          dep => {
            if (visited.has(dep)) {
              return;
            }
            if (cross) {
              visited.add(dep);
            }
            const depOpt =
              !memberSet.has(dep) && !targetSet.has(dep) && selfSet.has(dep)
                ? activeRecipes.get(dep)
                : undefined;
            if (
              !depOpt ||
              depOpt.isExtraction ||
              (cross ? depOpt.expertise !== termOpt.expertise : depOpt.building.Ticker !== termBld)
            ) {
              return;
            }
            const margin =
              ctx.config.overrides[dep]?.mode === 'produce'
                ? 1
                : calcVerticalSelfMakeMargin(depOpt, ctx.economics);
            const depBld = depOpt.building.Ticker;
            const slots = bldSlots.get(depBld) ?? 0;
            if (
              margin === undefined ||
              margin <= EPS ||
              slots >= queueSlots ||
              (slots === 0 && bldSlots.size >= 6)
            ) {
              return;
            }
            if (cross) {
              const trial = compileVerticalBundle(
                term.ticker,
                termOpt,
                new Set([...memberSet, dep]),
                activeRecipes,
              );
              if (!trial || estimateBundleMinArea(trial, termBld, ctx.coreArea) > MAX_BASE_AREA) {
                return;
              }
            }
            memberSet.add(dep);
            visited.add(dep);
            bldSlots.set(depBld, slots + 1);
            q.push(dep);
          },
          cur,
        );
      }
    }
    const compiled = compileVerticalBundle(term.ticker, termOpt, memberSet, activeRecipes);
    if (compiled) {
      bundles.set(term.ticker, compiled);
    }
  }
  return bundles;
}

function collectVerticalTerminalIntermediates(
  bases: readonly ChainPlannedBase[],
  targetSet: ReadonlySet<string>,
): Set<string> {
  const result = new Set<string>();
  for (const base of bases) {
    const active = base.isTerminal
      ? base.production
          .filter(g => g.count > 0)
          .flatMap(g => g.lines.filter(l => l.dailyBatches > EPS))
      : [];
    if (active.length < 2) {
      continue;
    }
    const nonExt = new Set(
      active.filter(l => !l.option.isExtraction).map(l => l.option.outputTicker),
    );
    for (const l of active) {
      eachIo(
        l.option.recipe.Inputs,
        dep => nonExt.has(dep) && !targetSet.has(dep) && result.add(dep),
        l.option.outputTicker,
      );
    }
  }
  return result;
}

function probeVerticalBundleFullBaseOutput(
  ctx: PackerContext,
  bundle: VerticalBundle,
  baseKey?: string,
): number | undefined {
  const mode: 'profit' | 'output' = ctx.config.mode === 'output' ? 'output' : 'profit';
  const key = `${bundle.industry}|${mode}|${baseKey ?? ''}|${bundle.members.map(m => `${m.option.id}@${m.batchPerUnit.toFixed(4)}`).join('+')}`;
  const cached = ctx.verticalProbeCache.get(key);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const farm = bundle.members.some(
    m => m.option.building.Ticker === 'FRM' || m.option.building.Ticker === 'ORC',
  );
  const retrofitMode = ctx.config.planMode === 'retrofit';
  const site =
    ctx.planetConstraints && (farm || retrofitMode || baseKey !== undefined)
      ? ctx.planetConstraints.resolveSite({
          extractsResources: [],
          hasFarming: farm,
          cogcIndustry: bundle.industry,
          baseKey,
        })
      : undefined;
  const inds = new Set(
    bundle.members.map(m => m.option.expertise).filter(e => e !== '' && e !== 'GENERAL'),
  );
  const cogcIndustry =
    site?.cogcIndustries !== undefined
      ? resolvePlanetBaseCogc(
          bundle.industry,
          site,
          inds,
          collectBuildingWorkforceCogcs(bundle.members.map(m => m.option.building)),
          inds.size > 1,
          retrofitMode,
        )
      : bundle.industry;
  const probed = packAndFillSingleBase(
    ctx,
    bundle.members.map(m => ({
      option: m.option,
      minDailyOutput: 0,
      isTarget: m.isTarget,
      verticalBundleId: bundle.bundleId,
      verticalBatchPerUnit: m.batchPerUnit,
    })),
    {
      key: baseKey ?? `bench:${bundle.bundleId}`,
      index: 0,
      label: bundle.terminalTicker,
      industry: bundle.industry,
      isHybridMining: false,
      cogcIndustry,
      experts:
        ctx.config.defaultExperts > 0 ? { [bundle.industry]: ctx.config.defaultExperts } : {},
      fertilityOverride: farm ? site?.fertility : undefined,
      plannedResourceFactors: site?.resourceFactors,
      hasCorporateHq: resolveSiteCorporateHq(ctx.config, site),
    },
    mode,
  );
  const out = probed?.production
    .flatMap(p => p.lines)
    .find(l => l.option.outputTicker === bundle.terminalTicker)?.dailyNetOutput;
  ctx.verticalProbeCache.set(key, out ?? null);
  return out;
}

function normalizeTerminalTargets(config: ChainConfig): NormTarget[] {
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

function selectNonDominatedCandidates(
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

function buildAcyclicRoute(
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

function enumerateCandidateRoutes(
  targetTickers: readonly string[],
  candsByTicker: ReadonlyMap<string, readonly ChainRecipeBenchmark[]>,
  reachableDepths: ReadonlyMap<string, number>,
  economics: ChainEconomics,
  overrides: OverridesMap,
  mode: ChainConfig['mode'],
): CandidateRoute[] {
  const routes: CandidateRoute[] = [];
  const seen = new Set<string>();
  const addRoute = (label: string, rawMap: Map<string, ChainRecipeOption>) => {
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
      routes.push({ id: `route-${hashSig(sig)}`, label, ...built });
    }
  };
  const buildMap = (pick: (c: readonly ChainRecipeBenchmark[]) => ChainRecipeBenchmark) =>
    new Map(
      [...candsByTicker].filter(([, c]) => c.length > 0).map(([t, c]) => [t, pick(c).option]),
    );

  const profitMap = buildMap(c => maxBy(c, x => x.attributedDailyProfit));
  const outputMap = buildMap(c => maxBy(c, x => x.fullBaseDailyOutput));
  if (mode === 'output') {
    addRoute('产量优先路线', outputMap);
  }
  addRoute('利润优先路线', profitMap);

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
    addRoute('终端垂直产线路线', verticalMap);
  }
  if (mode !== 'output') {
    addRoute('产量优先路线', outputMap);
  }

  const termExps = new Set(
    targetTickers.map(t => profitMap.get(t)?.expertise).filter((x): x is string => x !== undefined),
  );
  if (termExps.size > 0) {
    addRoute(
      '同商会聚合路线',
      buildMap(c => {
        const s = c.filter(x => termExps.has(x.option.expertise));
        return maxBy(s.length > 0 ? s : c, x => x.attributedDailyProfit);
      }),
    );
  }
  addRoute(
    '原矿直连路线',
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
              new Map(seedMap).set(top[i], c1.option).set(top[j], c2.option),
            );
          }
        }
      }
    }
  }
  return routes;
}

const packMineGroup = (
  ctx: PackerContext,
  tasks: PackingTask[],
  groupKey: string,
  labelPrefix: string,
  startIndex: number,
) =>
  packGroupIntoBases(ctx, tasks, {
    groupKey,
    labelPrefix,
    industry: 'RESOURCE_EXTRACTION',
    isHybridMining: false,
    cogcIndustry: 'RESOURCE_EXTRACTION',
    experts:
      ctx.config.defaultExperts > 0 ? { RESOURCE_EXTRACTION: ctx.config.defaultExperts } : {},
    expandMode: tasks.some(t => t.isTarget) && ctx.config.mode === 'output' ? 'output' : 'profit',
    startIndex,
  });

function evaluateChainAssignmentCore(
  ctx: PackerContext,
  terminals: readonly NormTarget[],
  targetSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  topoOrder: readonly string[],
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>,
  selfSet: ReadonlySet<string>,
): EvaluatedChain {
  const activeTerms = terminals.filter(t => activeRecipes.has(t.ticker) && selfSet.has(t.ticker));
  if (activeTerms.length === 0) {
    return {
      bases: [],
      selfProduceSet: new Set(selfSet),
      demands: new Map(terminals.map(t => [t.ticker, t.explicitDailyOutput])),
      produced: new Map(),
      targetDailyOutput: 0,
      targetDailyOutputs: Object.fromEntries(terminals.map(t => [t.ticker, 0])),
      totalDailyProfit: 0,
      avgBaseProfit: 0,
      minBaseProfit: 0,
      meetsAvgProfitThreshold: false,
      meetsSingleBaseProfitThreshold: false,
      meetsProfitThreshold: false,
      totalBuildCost: 0,
      minStorageCycleDays: Infinity,
      plannedAddedPermits: 0,
      verticalIntermediateCount: 0,
    };
  }

  const minSingle = safeNonNeg(ctx.config.minSingleBaseProfit, 0);
  const minAvg = safeFinite(ctx.config.minAvgBaseProfit, 0);
  const queueSlots = safeQueueSlots(ctx.config.queueSlots);
  const verticalBundles = buildTerminalVerticalBundles(
    ctx,
    activeTerms,
    targetSet,
    activeRecipes,
    selfSet,
    queueSlots,
  );
  const procByInd = new Map<string, ChainRecipeOption[]>();
  const extOpts: ChainRecipeOption[] = [];
  for (const t of topoOrder) {
    const opt = selfSet.has(t) ? activeRecipes.get(t) : undefined;
    if (opt) {
      if (opt.isExtraction) {
        extOpts.push(opt);
      } else {
        pushList(procByInd, opt.expertise, opt);
      }
    }
  }
  const termsPerInd = new Map<string, number>();
  for (const term of activeTerms) {
    const opt = activeRecipes.get(term.ticker)!;
    addMap(termsPerInd, opt.isExtraction ? 'ext:RESOURCE_EXTRACTION' : opt.expertise, 1);
  }

  const initDemands = new Map<string, number>();
  const bundlesByInd = new Map<string, VerticalBundle[]>();
  for (const term of activeTerms) {
    const opt = activeRecipes.get(term.ticker)!;
    const singleInInd =
      (termsPerInd.get(opt.isExtraction ? 'ext:RESOURCE_EXTRACTION' : opt.expertise) ?? 0) === 1;
    let bundle = verticalBundles.get(term.ticker);
    let verticalOut: number | undefined;
    if (bundle) {
      verticalOut = probeVerticalBundleFullBaseOutput(
        ctx,
        bundle,
        singleInInd && term.baseCount === 1 ? `ind:${opt.expertise}#1` : undefined,
      );
      if (verticalOut === undefined || verticalOut <= EPS) {
        verticalBundles.delete(term.ticker);
        bundle = undefined;
      } else {
        pushList(bundlesByInd, bundle.industry, bundle);
      }
    }
    const rawOpts = bundle ? bundle.members.map(m => m.option) : [opt];
    const allowedInInd = new Set(rawOpts.map(o => o.outputTicker));
    const indProcOpts = opt.isExtraction ? [] : (procByInd.get(opt.expertise) ?? []);
    const onlyOwnIndRecipes =
      !opt.isExtraction &&
      indProcOpts.length > 0 &&
      indProcOpts.every(o => allowedInInd.has(o.outputTicker));
    const canMergeRaw =
      ctx.config.allowMiningMerge &&
      term.explicitDailyOutput === 0 &&
      term.baseCount === 1 &&
      singleInInd &&
      onlyOwnIndRecipes &&
      rawOpts.some(o =>
        o.consumesRawResources.some(r => selfSet.has(r) && activeRecipes.get(r)?.isExtraction),
      );
    if (term.explicitDailyOutput > 0 && term.baseCount === 0) {
      initDemands.set(term.ticker, term.explicitDailyOutput);
    } else if (canMergeRaw) {
      initDemands.set(term.ticker, 0);
    } else {
      const hqPermitChanged =
        ctx.config.companyHq !== undefined &&
        resolveConfigAddedPermits(ctx.config) !== (ctx.config.planMode === 'retrofit' ? 0 : 1);
      let fullOut =
        verticalOut ??
        (hqPermitChanged
          ? benchmarkSingleRecipe(ctx, opt).fullBaseDailyOutput
          : benchmarksById.get(opt.id)?.fullBaseDailyOutput) ??
        1;
      if (
        verticalOut === undefined &&
        ctx.planetConstraints &&
        singleInInd &&
        term.baseCount === 1
      ) {
        const pinned = benchmarkSingleRecipe(
          ctx,
          opt,
          opt.isExtraction ? 'ext:RESOURCE_EXTRACTION#1' : `ind:${opt.expertise}#1`,
        );
        if (pinned.fullBaseDailyOutput > EPS) {
          fullOut = pinned.fullBaseDailyOutput;
        }
      }
      initDemands.set(
        term.ticker,
        term.explicitDailyOutput + term.baseCount * Math.max(1e-3, fullOut) * (1 - 1e-6),
      );
    }
  }
  const miningAttach = new Map<string, ChainRecipeOption[]>();
  const standaloneExts: ChainRecipeOption[] = [];
  for (const ext of extOpts) {
    const consumer =
      ctx.config.allowMiningMerge && !targetSet.has(ext.outputTicker)
        ? topoOrder.find(t => {
            const o = selfSet.has(t) ? activeRecipes.get(t) : undefined;
            return (
              o !== undefined &&
              !o.isExtraction &&
              o.consumesRawResources.includes(ext.outputTicker)
            );
          })
        : undefined;
    const host = consumer ? activeRecipes.get(consumer)!.expertise : undefined;
    if (host && procByInd.has(host)) {
      pushList(miningAttach, host, ext);
    } else {
      standaloneExts.push(ext);
    }
  }

  const topoRank = new Map(topoOrder.map((t, i) => [t, i]));
  const groupKeys = [...procByInd.keys()].sort(
    (a, b) =>
      Math.min(...(procByInd.get(a) ?? []).map(x => topoRank.get(x.outputTicker) ?? 999)) -
      Math.min(...(procByInd.get(b) ?? []).map(x => topoRank.get(x.outputTicker) ?? 999)),
  );

  const consumedBySelf = new Set<string>();
  for (const t of selfSet) {
    const opt = activeRecipes.get(t);
    if (opt) {
      eachIo(opt.recipe.Inputs, k => consumedBySelf.add(k), t);
    }
  }
  const pureBaseCountTerms = new Map<string, number>();
  for (const term of activeTerms) {
    if (term.baseCount > 0 && term.explicitDailyOutput === 0 && !consumedBySelf.has(term.ticker)) {
      pureBaseCountTerms.set(term.ticker, term.baseCount);
    }
  }

  let minFloor = new Map(initDemands);
  let finalBases: ChainPlannedBase[] = [];
  let finalDemands = new Map<string, number>();
  let finalProduced = new Map<string, number>();

  for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass++) {
    const demands = new Map<string, number>();
    const byproducts = new Map<string, number>();
    const produced = new Map<string, number>();
    const externalSupply = new Map<string, number>();
    const consumedPacked = new Map<string, number>();
    const externalConsumed = new Map<string, number>();
    const bases: ChainPlannedBase[] = [];
    const packed = new Set<string>();

    const recomputeDemands = () => {
      const derived = new Map<string, number>();
      for (const [t, d] of initDemands) {
        if (d > 0) {
          derived.set(t, d);
        }
      }
      for (const [t, c] of consumedPacked) {
        derived.set(t, Math.max(derived.get(t) ?? 0, (initDemands.get(t) ?? 0) + c));
      }
      for (const ticker of topoOrder) {
        const opt =
          selfSet.has(ticker) && !packed.has(ticker) ? activeRecipes.get(ticker) : undefined;
        const need = opt
          ? Math.max(
              0,
              Math.max(derived.get(ticker) ?? 0, minFloor.get(ticker) ?? 0) -
                (byproducts.get(ticker) ?? 0),
            )
          : 0;
        if (opt && need > EPS) {
          eachIo(
            opt.recipe.Inputs,
            (k, a) => addMap(derived, k, (a * need) / opt.netOutput),
            ticker,
          );
        }
      }
      demands.clear();
      for (const [k, v] of derived) {
        demands.set(k, v);
      }
      for (const [k, f] of minFloor) {
        demands.set(k, Math.max(demands.get(k) ?? 0, f));
      }
    };

    const keyOrderNum = (k: string) => {
      const i = k.lastIndexOf('#');
      const n = i >= 0 ? Number.parseInt(k.slice(i + 1), 10) : Number.NaN;
      return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
    };
    const computeRemainingGroupNeed = (
      coveredSet: ReadonlySet<string>,
      supplyBases: readonly ChainPlannedBase[],
    ) => {
      const supIn = new Map<string, number>();
      const supOut = new Map<string, number>();
      for (const b of supplyBases) {
        for (const g of b.production) {
          for (const l of g.lines) {
            if (l.dailyBatches > EPS) {
              eachIo(l.option.recipe.Inputs, (k, a) => addMap(supIn, k, a * l.dailyBatches));
              eachIo(l.option.recipe.Outputs, (k, a) => addMap(supOut, k, a * l.dailyBatches));
            }
          }
        }
      }
      const gross = new Map<string, number>();
      for (const t of coveredSet) {
        const ext = Math.max(
          0,
          (initDemands.get(t) ?? 0) + (consumedPacked.get(t) ?? 0) - (byproducts.get(t) ?? 0),
        );
        if (ext > EPS) {
          gross.set(t, ext);
        }
      }
      const rem = new Map<string, number>();
      for (const t of topoOrder) {
        if (!coveredSet.has(t)) {
          continue;
        }
        const netSup = (supOut.get(t) ?? 0) - (supIn.get(t) ?? 0);
        const need = Math.max(0, (gross.get(t) ?? 0) - netSup);
        if (need > EPS) {
          rem.set(t, need);
          const opt = activeRecipes.get(t);
          if (opt && opt.netOutput > EPS) {
            eachIo(
              opt.recipe.Inputs,
              (k, a) => coveredSet.has(k) && addMap(gross, k, (a * need) / opt.netOutput),
              t,
            );
          }
        }
      }
      return { rem, supOut };
    };

    const reconcileManualProcGroup = (
      groupBases: ChainPlannedBase[],
      industry: string,
      procOpts: readonly ChainRecipeOption[],
      expandMode: 'profit' | 'output',
    ): ChainPlannedBase[] => {
      const manualBases = groupBases.filter(b => b.isManuallyEdited);
      const autoBases = groupBases.filter(b => !b.isManuallyEdited);
      if (manualBases.length === 0) {
        return groupBases;
      }
      const coveredSet = new Set(procOpts.map(o => o.outputTicker));
      const { rem, supOut } = computeRemainingGroupNeed(coveredSet, manualBases);
      if (autoBases.length === 0) {
        // 全部基地均为手动编辑时，不为已被手动缩容的物料补建新基地；
        // 仅当存在未被任何手动基地生产、但仍有需求的同行业物料时才补建自动基地。
        for (const t of [...rem.keys()]) {
          if ((supOut.get(t) ?? 0) > EPS) {
            rem.delete(t);
          }
        }
        if (rem.size === 0) {
          return groupBases;
        }
      }
      const remTasks: PackingTask[] = [];
      const bundledTerms = new Set<string>();
      const vertInterm = new Set<string>();
      const coveredByVert = new Map<string, number>();
      for (const b of bundlesByInd.get(industry) ?? []) {
        const tNeed = rem.get(b.terminalTicker) ?? 0;
        if (tNeed <= EPS) {
          bundledTerms.add(b.terminalTicker);
          continue;
        }
        bundledTerms.add(b.terminalTicker);
        for (const m of b.members) {
          const mNeed = tNeed * m.batchPerUnit * m.option.netOutput;
          remTasks.push({
            option: m.option,
            minDailyOutput: mNeed,
            isTarget: m.isTarget,
            verticalBundleId: b.bundleId,
            verticalBatchPerUnit: m.batchPerUnit,
          });
          if (!m.isTarget) {
            vertInterm.add(m.option.outputTicker);
          }
          addMap(coveredByVert, m.option.outputTicker, mNeed);
        }
      }
      for (const opt of procOpts) {
        const t = opt.outputTicker;
        if (bundledTerms.has(t)) {
          continue;
        }
        const need = Math.max(0, (rem.get(t) ?? 0) - (coveredByVert.get(t) ?? 0));
        const forceKeep =
          ctx.config.overrides[t]?.mode === 'produce' && (supOut.get(t) ?? 0) <= EPS;
        if (need > EPS || (!vertInterm.has(t) && forceKeep)) {
          remTasks.push({ option: opt, minDailyOutput: need, isTarget: targetSet.has(t) });
        }
      }
      if (remTasks.length === 0) {
        return manualBases;
      }
      const reservedKeys = new Set(manualBases.map(b => b.key));
      const repackedAuto = packGroupIntoBases(
        ctx,
        bundleVerticalComponents(remTasks, `ind:${industry}`),
        {
          groupKey: `ind:${industry}`,
          labelPrefix: indLabel(industry),
          industry,
          isHybridMining: false,
          cogcIndustry: industry,
          experts: ctx.config.defaultExperts > 0 ? { [industry]: ctx.config.defaultExperts } : {},
          expandMode,
          startIndex: bases.length,
          reservedKeys,
        },
      );
      if (autoBases.length > 0 && repackedAuto.length > autoBases.length) {
        return groupBases;
      }
      return [...manualBases, ...repackedAuto].sort(
        (a, b) => keyOrderNum(a.key) - keyOrderNum(b.key),
      );
    };

    const commitBases = (groupBases: readonly ChainPlannedBase[], covered: readonly string[]) => {
      for (const t of covered) {
        packed.add(t);
      }
      let basesToCommit: readonly ChainPlannedBase[] = groupBases;
      if (groupBases.some(b => b.isManuallyEdited) && groupBases.some(b => !b.isManuallyEdited)) {
        const coveredSet = new Set(covered);
        const keptSup: ChainPlannedBase[] = groupBases.filter(b => b.isManuallyEdited);
        const prunedBases: ChainPlannedBase[] = [];
        for (const base of groupBases) {
          if (base.isManuallyEdited) {
            prunedBases.push(base);
            continue;
          }
          const { rem, supOut } = computeRemainingGroupNeed(coveredSet, keptSup);
          const alreadyCovered = new Set<string>();
          for (const t of coveredSet) {
            const forceKeep =
              ctx.config.overrides[t]?.mode === 'produce' && (supOut.get(t) ?? 0) <= EPS;
            if ((rem.get(t) ?? 0) <= EPS && !forceKeep) {
              alreadyCovered.add(t);
            }
          }
          if (alreadyCovered.size > 0 && base.producedTickers.some(t => alreadyCovered.has(t))) {
            const stripped = stripCoveredTerminalTargets(ctx, [base], alreadyCovered);
            for (const sBase of stripped) {
              prunedBases.push(sBase);
              keptSup.push(sBase);
            }
          } else {
            prunedBases.push(base);
            keptSup.push(base);
          }
        }
        basesToCommit = prunedBases;
      }
      for (const base of basesToCommit) {
        bases.push(base);
        const iIn = new Map<string, number>();
        const iOut = new Map<string, number>();
        const iMain = new Map<string, number>();
        const iByp = new Map<string, number>();
        for (const g of base.production) {
          for (const l of g.lines) {
            const ot = l.option.outputTicker;
            addMap(produced, ot, l.dailyNetOutput);
            addMap(iMain, ot, l.dailyNetOutput);
            const lineIn = new Map<string, number>();
            eachIo(l.option.recipe.Inputs, (k, a) => {
              addMap(iIn, k, a * l.dailyBatches);
              addMap(lineIn, k, a);
            });
            eachIo(l.option.recipe.Outputs, (k, a) => {
              addMap(iOut, k, a * l.dailyBatches);
              if (k !== ot) {
                addMap(iByp, k, a * l.dailyBatches);
                const netSec = a - (lineIn.get(k) ?? 0);
                if (netSec > EPS && l.dailyBatches > EPS) {
                  addMap(produced, k, netSec * l.dailyBatches);
                }
              }
            });
          }
        }
        for (const t of new Set([...iIn.keys(), ...iOut.keys()])) {
          const net = (iOut.get(t) ?? 0) - (iIn.get(t) ?? 0);
          if (net > EPS) {
            addMap(externalSupply, t, net);
            const byp = iByp.get(t) ?? 0;
            if (byp > EPS && (iMain.get(t) ?? 0) <= EPS) {
              addMap(byproducts, t, Math.min(net, byp));
            }
          } else if (net < -EPS) {
            addMap(consumedPacked, t, -net);
            if ((iMain.get(t) ?? 0) <= EPS) {
              addMap(externalConsumed, t, -net);
            }
          }
        }
      }
    };

    const makeTask = (
      opt: ChainRecipeOption,
      rawDem: number,
      keepZero = false,
    ): PackingTask | undefined => {
      const t = opt.outputTicker;
      const minOut = Math.max(0, rawDem - (byproducts.get(t) ?? 0));
      const isTarget = targetSet.has(t);
      const targetBaseCount = pureBaseCountTerms.get(t);
      return keepZero || isTarget || ctx.config.overrides[t]?.mode === 'produce' || minOut > EPS
        ? { option: opt, minDailyOutput: minOut, isTarget, targetBaseCount }
        : undefined;
    };

    const deferredExts: ChainRecipeOption[] = [...standaloneExts];
    for (const industry of groupKeys) {
      recomputeDemands();
      const procOpts = procByInd.get(industry) ?? [];
      const attachedMines = miningAttach.get(industry) ?? [];
      const isTargetGrp = procOpts.some(x => targetSet.has(x.outputTicker));
      const expandMode = isTargetGrp && ctx.config.mode === 'output' ? 'output' : 'profit';
      const procTasks: PackingTask[] = [];
      const bundledTerms = new Set<string>();
      const vertInterm = new Set<string>();
      const covered = new Map<string, number>();
      for (const b of bundlesByInd.get(industry) ?? []) {
        bundledTerms.add(b.terminalTicker);
        const tNeed = Math.max(
          0,
          (demands.get(b.terminalTicker) ?? 0) - (byproducts.get(b.terminalTicker) ?? 0),
        );
        for (const m of b.members) {
          const mNeed = tNeed * m.batchPerUnit * m.option.netOutput;
          procTasks.push({
            option: m.option,
            minDailyOutput: mNeed,
            isTarget: m.isTarget,
            targetBaseCount: m.isTarget ? pureBaseCountTerms.get(m.option.outputTicker) : undefined,
            verticalBundleId: b.bundleId,
            verticalBatchPerUnit: m.batchPerUnit,
          });
          if (!m.isTarget) {
            vertInterm.add(m.option.outputTicker);
          }
          addMap(covered, m.option.outputTicker, mNeed);
        }
      }
      for (const opt of procOpts) {
        const t = opt.outputTicker;
        if (bundledTerms.has(t)) {
          continue;
        }
        if (vertInterm.has(t)) {
          const extra = Math.max(
            0,
            (demands.get(t) ?? 0) - (byproducts.get(t) ?? 0) - (covered.get(t) ?? 0),
          );
          if (extra > EPS) {
            procTasks.push({ option: opt, minDailyOutput: extra, isTarget: targetSet.has(t) });
          }
        } else {
          const task = makeTask(opt, demands.get(t) ?? 0);
          if (task) {
            procTasks.push(task);
          }
        }
      }

      const splitTasks = bundleVerticalComponents(procTasks, `ind:${industry}`);
      const splitProc = reconcileManualProcGroup(
        packGroupIntoBases(ctx, splitTasks, {
          groupKey: `ind:${industry}`,
          labelPrefix: indLabel(industry),
          industry,
          isHybridMining: false,
          cogcIndustry: industry,
          experts: ctx.config.defaultExperts > 0 ? { [industry]: ctx.config.defaultExperts } : {},
          expandMode,
          startIndex: bases.length,
        }),
        industry,
        procOpts,
        expandMode,
      );
      if (attachedMines.length === 0) {
        commitBases(
          splitProc,
          procOpts.map(x => x.outputTicker),
        );
        continue;
      }

      const mineSet = new Set(attachedMines.map(m => m.outputTicker));
      const procConsumed = new Map<string, number>();
      for (const b of splitProc) {
        for (const g of b.production) {
          for (const l of g.lines) {
            eachIo(
              l.option.recipe.Inputs,
              (k, a) => mineSet.has(k) && addMap(procConsumed, k, a * l.dailyBatches),
            );
          }
        }
      }
      const splitDem = new Map(
        attachedMines.map(m => [
          m.outputTicker,
          Math.max(demands.get(m.outputTicker) ?? 0, procConsumed.get(m.outputTicker) ?? 0),
        ]),
      );
      const splitAll = [
        ...splitProc,
        ...packMineGroup(
          ctx,
          attachedMines
            .map(o => makeTask(o, splitDem.get(o.outputTicker) ?? 0))
            .filter((x): x is PackingTask => x !== undefined),
          `ind:RESOURCE_EXTRACTION:${industry}`,
          indLabel('RESOURCE_EXTRACTION'),
          bases.length + splitProc.length,
        ),
      ];
      const procHasFarm = procOpts.some(
        x => x.building.Ticker === 'FRM' || x.building.Ticker === 'ORC',
      );
      const mergeable: ChainRecipeOption[] = [];
      const unmergeable: ChainRecipeOption[] = [];
      for (const mine of attachedMines) {
        const types = Object.fromEntries(
          [...mergeable, mine].flatMap(it =>
            it.extractionResourceType ? [[it.outputTicker, it.extractionResourceType]] : [],
          ),
        ) as Record<string, ExtractableResourceType>;
        const ok =
          !ctx.planetConstraints ||
          ctx.planetConstraints.resolveSite({
            extractsResources: [...mergeable.map(x => x.outputTicker), mine.outputTicker],
            resourceTypes: Object.keys(types).length > 0 ? types : undefined,
            hasFarming: procHasFarm,
            cogcIndustry: industry,
          }) !== undefined;
        (ok ? mergeable : unmergeable).push(mine);
      }
      const keepZero = isTargetGrp && procTasks.some(t => t.isTarget && t.minDailyOutput <= EPS);
      const hybridMines = mergeable
        .map(o => makeTask(o, demands.get(o.outputTicker) ?? 0, keepZero))
        .filter((x): x is PackingTask => x !== undefined);
      if (hybridMines.length === 0) {
        commitBases(
          splitProc,
          procOpts.map(x => x.outputTicker),
        );
        deferredExts.push(...attachedMines);
        continue;
      }

      const hybridTasks = [...procTasks, ...hybridMines];
      const splits = enumerateExpertSplits(
        industry,
        'RESOURCE_EXTRACTION',
        ctx.config.defaultExperts,
      );
      const exp1 = splits[0] ?? {};
      const expMid = splits.length > 2 ? splits[1] : undefined;
      const exp2 = splits[splits.length - 1] ?? exp1;
      const trials: { cogc: string; expMap: Record<string, number> }[] = [
        { cogc: industry, expMap: exp1 },
        ...(expMid ? [{ cogc: industry, expMap: expMid }] : []),
        { cogc: 'RESOURCE_EXTRACTION', expMap: exp2 },
        ...(expMid ? [{ cogc: 'RESOURCE_EXTRACTION', expMap: expMid }] : []),
      ];
      if (ctx.planetConstraints?.hasCogcProgram) {
        for (const wf of collectBuildingWorkforceCogcs(hybridTasks.map(t => t.option.building))) {
          if (ctx.planetConstraints.hasCogcProgram(wf)) {
            for (const expMap of splits) {
              trials.push({ cogc: wf, expMap });
            }
          }
        }
      }
      const hasHybridEdit = hasEditPrefix(ctx.config.baseEdits, `hybrid:${industry}#`);
      const hasSplitEdit = hasEditPrefix(ctx.config.baseEdits, `ind:${industry}#`);
      let bestMerged: ChainPlannedBase[] | undefined;
      let bestScore = -Infinity;
      for (const { cogc, expMap } of trials) {
        const merged = packGroupIntoBases(ctx, hybridTasks, {
          groupKey: `hybrid:${industry}`,
          labelPrefix: `${indLabel(industry)}+开采`,
          industry,
          isHybridMining: true,
          cogcIndustry: cogc,
          experts: expMap,
          expandMode,
          startIndex: bases.length,
        });
        if (merged.length === 0 || (!hasHybridEdit && !merged.some(b => b.isHybridMining))) {
          continue;
        }
        const mergedConsumed = new Map<string, number>();
        if (unmergeable.length > 0) {
          const unmSet = new Set(unmergeable.map(m => m.outputTicker));
          for (const b of merged) {
            for (const g of b.production) {
              for (const l of g.lines) {
                eachIo(
                  l.option.recipe.Inputs,
                  (k, a) => unmSet.has(k) && addMap(mergedConsumed, k, a * l.dailyBatches),
                );
              }
            }
          }
        }
        const extra = unmergeable.flatMap(opt =>
          packMineGroup(
            ctx,
            [
              {
                option: opt,
                minDailyOutput: Math.max(
                  0,
                  Math.max(
                    demands.get(opt.outputTicker) ?? 0,
                    mergedConsumed.get(opt.outputTicker) ?? 0,
                  ) - (byproducts.get(opt.outputTicker) ?? 0),
                ),
                isTarget: targetSet.has(opt.outputTicker),
              },
            ],
            `ext:${opt.outputTicker}`,
            `${indLabel('RESOURCE_EXTRACTION')} · ${opt.outputTicker}`,
            bases.length + merged.length,
          ),
        );
        const s = scoreBaseSet(
          [...merged, ...extra],
          minAvg,
          minSingle,
          targetSet,
          ctx.economics,
          ctx.config.maxSurplusMarketShare,
        );
        if (s > bestScore) {
          bestScore = s;
          bestMerged = merged;
        }
      }
      if (
        bestMerged &&
        (hasHybridEdit ||
          (!hasSplitEdit &&
            bestScore >
              scoreBaseSet(
                splitAll,
                minAvg,
                minSingle,
                targetSet,
                ctx.economics,
                ctx.config.maxSurplusMarketShare,
              ) +
                EPS))
      ) {
        commitBases(
          bestMerged,
          [...procOpts, ...mergeable].map(x => x.outputTicker),
        );
        deferredExts.push(...unmergeable);
      } else {
        commitBases(
          splitProc,
          procOpts.map(x => x.outputTicker),
        );
        deferredExts.push(...attachedMines);
      }
    }

    if (deferredExts.length > 0) {
      recomputeDemands();
      const hasMergedExtEdit = hasEditPrefix(ctx.config.baseEdits, 'ext:RESOURCE_EXTRACTION#');
      const activeExts: ChainRecipeOption[] = [];
      const extTasks: PackingTask[] = [];
      for (const opt of deferredExts) {
        const task = makeTask(
          opt,
          demands.get(opt.outputTicker) ?? 0,
          hasMergedExtEdit || hasEditPrefix(ctx.config.baseEdits, `ext:${opt.outputTicker}#`),
        );
        if (task) {
          activeExts.push(opt);
          extTasks.push(task);
        }
      }
      if (extTasks.length > 0) {
        let chosenExt = packMineGroup(
          ctx,
          extTasks,
          'ext:RESOURCE_EXTRACTION',
          indLabel('RESOURCE_EXTRACTION'),
          bases.length,
        );
        if (activeExts.length > 1 && ctx.planetConstraints) {
          const hasSplitExtEdit = activeExts.some(o =>
            hasEditPrefix(ctx.config.baseEdits, `ext:${o.outputTicker}#`),
          );
          const splitExt: ChainPlannedBase[] = [];
          for (const task of extTasks) {
            splitExt.push(
              ...packMineGroup(
                ctx,
                [task],
                `ext:${task.option.outputTicker}`,
                `${indLabel('RESOURCE_EXTRACTION')} · ${task.option.outputTicker}`,
                bases.length + splitExt.length,
              ),
            );
          }
          if (
            hasSplitExtEdit ||
            (!hasMergedExtEdit &&
              scoreBaseSet(
                splitExt,
                minAvg,
                minSingle,
                targetSet,
                ctx.economics,
                ctx.config.maxSurplusMarketShare,
              ) >
                scoreBaseSet(
                  chosenExt,
                  minAvg,
                  minSingle,
                  targetSet,
                  ctx.economics,
                  ctx.config.maxSurplusMarketShare,
                ) +
                  EPS)
          ) {
            chosenExt = splitExt;
          }
        }
        commitBases(
          chosenExt,
          activeExts.map(x => x.outputTicker),
        );
      }
    }

    for (let i = 0; i < bases.length; i++) {
      bases[i].index = i;
      bases[i].isTerminal = bases[i].producedTickers.some(t => targetSet.has(t));
      bases[i].isVerticalLine = isBaseVerticalLineProduction(bases[i].production);
    }
    const editedTickers = collectProtectedTickers(bases);
    let converged = true;
    const nextFloor = new Map(minFloor);
    for (const ticker of selfSet) {
      if (!editedTickers.has(ticker)) {
        const initReq = pureBaseCountTerms.has(ticker) ? 0 : (initDemands.get(ticker) ?? 0);
        const req = initReq + (externalConsumed.get(ticker) ?? 0);
        const deficit = req - (externalSupply.get(ticker) ?? 0);
        if (deficit > 1e-3) {
          converged = false;
          const grossNeed = (produced.get(ticker) ?? 0) + deficit;
          nextFloor.set(ticker, Math.max(nextFloor.get(ticker) ?? 0, grossNeed));
        }
      }
    }
    finalBases = bases;
    finalDemands = new Map(consumedPacked);
    for (const [t, d] of initDemands) {
      addMap(finalDemands, t, d);
    }
    finalProduced = produced;
    if (converged) {
      break;
    }
    minFloor = nextFloor;
  }

  const netAll = new Map<string, number>();
  let totalRepairs = 0;
  let totalBuildCost = 0;
  let minBaseProfit = finalBases.length > 0 ? Infinity : 0;
  let minStorageCycleDays = Infinity;
  for (const b of finalBases) {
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
    ctx.economics,
    ctx.config.maxSurplusMarketShare,
  );
  const avgBaseProfit = finalBases.length > 0 ? totalDailyProfit / finalBases.length : 0;
  const meetsAvg = finalBases.length > 0 && avgBaseProfit >= minAvg - 1e-2;
  const meetsSingle = finalBases.length > 0 && minBaseProfit >= minSingle - 1e-2;
  const targetDailyOutputs = Object.fromEntries(
    terminals.map(t => [t.ticker, finalProduced.get(t.ticker) ?? 0]),
  );
  return {
    bases: finalBases,
    selfProduceSet: new Set(selfSet),
    demands: finalDemands,
    produced: finalProduced,
    targetDailyOutput: Object.values(targetDailyOutputs).reduce((a, b) => a + b, 0),
    targetDailyOutputs,
    totalDailyProfit,
    avgBaseProfit,
    minBaseProfit,
    meetsAvgProfitThreshold: meetsAvg,
    meetsSingleBaseProfitThreshold: meetsSingle,
    meetsProfitThreshold: meetsAvg && meetsSingle,
    totalBuildCost,
    minStorageCycleDays,
    plannedAddedPermits:
      ctx.config.companyHqAddedPermits !== undefined
        ? resolveConfigAddedPermits(ctx.config)
        : calcBasesAddedPermits(finalBases, ctx.config.planMode),
    verticalIntermediateCount: collectVerticalTerminalIntermediates(finalBases, targetSet).size,
  };
}

function evaluateChainAssignment(
  ctx: PackerContext,
  terminals: readonly NormTarget[],
  targetSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  topoOrder: readonly string[],
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>,
  selfSet: ReadonlySet<string>,
): EvaluatedChain {
  let activeCtx = ctx;
  let result = evaluateChainAssignmentCore(
    activeCtx,
    terminals,
    targetSet,
    activeRecipes,
    topoOrder,
    benchmarksById,
    selfSet,
  );
  // 公司总部效率按全公司已用许可证总数计算：新基地多于 1 张许可时，
  // 用整套方案的新增许可总数重新收敛效率与产出，避免按单基地 +1 高估加成。
  if (
    ctx.config.companyHq !== undefined &&
    ctx.config.companyHqAddedPermits === undefined &&
    ctx.config.planMode !== 'retrofit'
  ) {
    for (let iter = 0; iter < 2; iter++) {
      const neededPermits = calcBasesAddedPermits(result.bases, ctx.config.planMode);
      const assumedPermits = resolveConfigAddedPermits(activeCtx.config);
      if (neededPermits <= 0 || neededPermits === assumedPermits) {
        break;
      }
      activeCtx = withAddedPermits(ctx, neededPermits);
      result = evaluateChainAssignmentCore(
        activeCtx,
        terminals,
        targetSet,
        activeRecipes,
        topoOrder,
        benchmarksById,
        selfSet,
      );
    }
  }
  return result;
}

/**
 * 将同一行业组内由投入产出关系连通的配方任务合并成“垂直产线束”：
 * 每座基地按相同比例生产整条链的上下游产品，从而最大化基地内部自给、减少跨基地运输次数。
 * 无法按比例合并的任务保持原样（仍由 packer 正常拆分）。
 */
function bundleVerticalComponents(tasks: readonly PackingTask[], groupKey: string): PackingTask[] {
  if (tasks.length < 2) {
    return [...tasks];
  }
  const merged = new Map<string, PackingTask>();
  for (const t of tasks) {
    const key = `${t.option.id}|${t.verticalBundleId ?? ''}`;
    const prev = merged.get(key);
    if (prev) {
      prev.minDailyOutput += t.minDailyOutput;
      prev.isTarget = prev.isTarget || t.isTarget;
      prev.targetBaseCount = prev.targetBaseCount ?? t.targetBaseCount;
    } else {
      merged.set(key, { ...t });
    }
  }
  const list = [...merged.values()];
  if (list.length < 2) {
    return list;
  }
  const bundledOptIds = new Set<string>();
  const byOutput = new Map<string, number[]>();
  for (let i = 0; i < list.length; i++) {
    pushList(byOutput, list[i].option.outputTicker, i);
    if (list[i].verticalBundleId) {
      bundledOptIds.add(`${list[i].option.id}|${list[i].verticalBundleId}`);
    }
  }
  const parent = list.map((_, i) => i);
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]];
      cur = parent[cur];
    }
    return cur;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent[rb] = ra;
    }
  };
  for (let i = 0; i < list.length; i++) {
    const opt = list[i].option;
    const iBundle = list[i].verticalBundleId;
    for (const inp of opt.recipe.Inputs) {
      if (!inp.CommodityTicker || inp.Amount <= 0) {
        continue;
      }
      for (const j of byOutput.get(inp.CommodityTicker) ?? []) {
        if (j === i) {
          continue;
        }
        // 已有终端垂直产线束时，不把跨行业额外需求（无束的同名任务）强行并入原束，
        // 避免冲淡或污染原终端垂直产线的配比。
        if (
          iBundle !== undefined &&
          list[j].verticalBundleId === undefined &&
          bundledOptIds.has(`${list[j].option.id}|${iBundle}`)
        ) {
          continue;
        }
        union(i, j);
      }
    }
  }
  const comps = new Map<number, number[]>();
  for (let i = 0; i < list.length; i++) {
    const r = find(i);
    const arr = comps.get(r);
    if (arr) {
      arr.push(i);
    } else {
      comps.set(r, [i]);
    }
  }
  const out: PackingTask[] = [];
  for (const ids of comps.values()) {
    const members = ids.map(i => list[i]);
    if (
      ids.length < 2 ||
      members.some(
        t =>
          !Number.isFinite(t.minDailyOutput) ||
          t.minDailyOutput <= EPS ||
          !Number.isFinite(t.option.netOutput) ||
          t.option.netOutput <= EPS,
      )
    ) {
      out.push(...members);
      continue;
    }
    // 若整个连通分量已经由同一个终端垂直产线束覆盖，保留现有束及配比，
    // 只合并跨终端/跨束的任务（多终端共享中间品的场景）。
    const firstBundle = members[0].verticalBundleId;
    if (firstBundle && members.every(t => t.verticalBundleId === firstBundle)) {
      out.push(...members);
      continue;
    }
    const dedup = new Map<string, PackingTask>();
    for (const m of members) {
      const prev = dedup.get(m.option.id);
      if (prev) {
        prev.minDailyOutput += m.minDailyOutput;
        prev.isTarget = prev.isTarget || m.isTarget;
        prev.targetBaseCount = prev.targetBaseCount ?? m.targetBaseCount;
      } else {
        dedup.set(m.option.id, { ...m });
      }
    }
    const compTasks = [...dedup.values()];
    if (compTasks.length < 2) {
      out.push(...members);
      continue;
    }
    const anchor = compTasks.find(t => t.isTarget) ?? compTasks[0];
    const anchorOut = anchor.minDailyOutput;
    if (anchorOut <= EPS) {
      out.push(...members);
      continue;
    }
    const bundleId = `vcomp:${groupKey}:${hashSig(compTasks.map(t => t.option.id).join('|'))}`;
    const weights: number[] = [];
    let valid = true;
    for (const t of compTasks) {
      const w = t.minDailyOutput / anchorOut / t.option.netOutput;
      if (!Number.isFinite(w) || w <= 0) {
        valid = false;
        break;
      }
      weights.push(w);
    }
    if (!valid) {
      out.push(...members);
      continue;
    }
    for (let k = 0; k < compTasks.length; k++) {
      out.push({
        ...compTasks[k],
        verticalBundleId: bundleId,
        verticalBatchPerUnit: weights[k],
      });
    }
  }
  return out;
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

function pruneRouteToThreshold(
  ctx: PackerContext,
  terminals: readonly NormTarget[],
  targetTickers: readonly string[],
  targetSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  topoOrder: readonly string[],
  allBenches: ReadonlyMap<string, readonly ChainRecipeBenchmark[]>,
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>,
  unavailableTickers: ReadonlySet<string>,
): { plan: EvaluatedChain; pruneReasons: Map<string, ChainNodeStatus> } {
  const pruneReasons = new Map<string, ChainNodeStatus>();
  const manualSeeds = collectEditSeedTickers(ctx.config.baseEdits);
  const minSingle = safeNonNeg(ctx.config.minSingleBaseProfit, 0);
  const minAvg = safeFinite(ctx.config.minAvgBaseProfit, 0);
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
  const evalCache = new Map<string, EvaluatedChain>();
  const isLargeGraph = topoOrder.length >= LARGE_GRAPH_ROUTE_NODES;
  const maxNegEvals = isLargeGraph ? MAX_LARGE_GRAPH_PRUNE_EVALS : MAX_PRUNE_EVALS;
  const maxThreshEvals = isLargeGraph ? MAX_LARGE_GRAPH_THRESHOLD_EVALS : MAX_PRUNE_EVALS;
  let negEvals = 0;
  let threshEvals = 0;
  const evalSet = (set: Set<string>, budget?: 'neg' | 'thresh') => {
    const sig = setSig(set);
    let hit = evalCache.get(sig);
    if (!hit) {
      hit = evaluateChainAssignment(
        ctx,
        terminals,
        targetSet,
        activeRecipes,
        topoOrder,
        benchmarksById,
        set,
      );
      evalCache.set(sig, hit);
      if (budget === 'neg') {
        negEvals++;
      } else if (budget === 'thresh') {
        threshEvals++;
      }
    }
    return hit;
  };

  let curSet = cascade(initialSet, [], manualSeeds);
  let cur = evalSet(curSet);
  const applyMove = (nextSet: Set<string>, nextPlan: EvaluatedChain, reason: ChainNodeStatus) => {
    for (const t of curSet) {
      if (!nextSet.has(t)) {
        pruneReasons.set(t, reason);
      }
    }
    curSet = nextSet;
    cur = nextPlan;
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
          // 单基最低利剪枝是硬约束，不能用启发式评估预算截断；
          // 否则大图/单终端时会留下低于 minSingleBaseProfit 的基地。
          const rem = bad.producedTickers.filter(t =>
            isRemovable(t, targetSet, ctx.config.overrides, prot),
          );
          if (rem.length === 0) {
            continue;
          }
          const sorted = sortByProfit(rem, activeRecipes, benchmarksById);
          const tries: string[][] = onlyNonTerm
            ? [...(rem.length > 1 ? sorted.map(t => [t]) : []), rem]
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
            const nextPlan = evalSet(nextSet);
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
              applyMove(nextSet, nextPlan, 'bought_low_profit');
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
      // 混合开采/垂直基地里的开采与加工是配套产线，不按小需求拆掉。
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
        const nextPlan = evalSet(nextSet);
        if (nextPlan.bases.length === 0) {
          continue;
        }
        applyMove(nextSet, nextPlan, 'bought_small_demand');
        return true;
      }
    }
    return false;
  };
  const runPruneLowDemand = () => {
    for (let i = 0; i < topoOrder.length + 4 && pruneLowDemand(); i++) {
      // 小需求量上游逐个改为 CX 外购
    }
  };
  runPruneLowDemand();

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
    const ceiling = Math.max(minAvg, minSingle);
    for (const b of [...plan.bases].sort((a, b2) => a.dailyProfit - b2.dailyProfit)) {
      if (sets.length >= MAX_PRUNE_CANDS) {
        break;
      }
      if (
        b.isManuallyEdited ||
        (phase === 'negative' && b.dailyProfit > ceiling && b.producedTickers.length <= 1) ||
        (phase === 'threshold' &&
          b.dailyProfit >= ceiling &&
          (b.isTerminal || plan.meetsAvgProfitThreshold))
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
      const nextPlan = evalSet(nextSet, 'neg');
      const gain = nextPlan.totalDailyProfit - cur.totalDailyProfit;
      if (gain > 1e-2 && (!best || gain > best.gain)) {
        best = { set: nextSet, plan: nextPlan, gain };
      }
    }
    if (!best) {
      break;
    }
    applyMove(best.set, best.plan, 'bought_negative');
  }
  directPrune();
  runPruneLowDemand();

  const deficit = (p: EvaluatedChain) => ({
    viol: p.bases.filter(b => b.dailyProfit < minSingle - 1e-2).length,
    def: Math.max(0, minAvg - p.avgBaseProfit) + Math.max(0, minSingle - p.minBaseProfit),
  });
  const betterNonMeet = (a: EvaluatedChain, b: EvaluatedChain) => {
    const ka = deficit(a);
    const kb = deficit(b);
    return ka.viol !== kb.viol
      ? ka.viol < kb.viol
      : Math.abs(ka.def - kb.def) > 1e-2
        ? ka.def < kb.def
        : Math.abs(a.minBaseProfit - b.minBaseProfit) > 1e-2
          ? a.minBaseProfit > b.minBaseProfit
          : Math.abs(a.avgBaseProfit - b.avgBaseProfit) > 1e-2
            ? a.avgBaseProfit > b.avgBaseProfit
            : a.totalDailyProfit > b.totalDailyProfit + EPS;
  };

  for (
    let step = 0;
    step < 15 && !cur.meetsProfitThreshold && threshEvals < maxThreshEvals;
    step++
  ) {
    const curViol = deficit(cur).viol;
    let bestMeet: { set: Set<string>; plan: EvaluatedChain } | undefined;
    let bestImp: { set: Set<string>; plan: EvaluatedChain } | undefined;
    for (const nextSet of buildCandidates(cur, 'threshold')) {
      if (threshEvals >= maxThreshEvals) {
        break;
      }
      const nextPlan = evalSet(nextSet, 'thresh');
      if (nextPlan.meetsProfitThreshold) {
        if (
          !bestMeet ||
          nextPlan.totalDailyProfit > bestMeet.plan.totalDailyProfit + EPS ||
          (Math.abs(nextPlan.totalDailyProfit - bestMeet.plan.totalDailyProfit) <= EPS &&
            nextPlan.avgBaseProfit > bestMeet.plan.avgBaseProfit)
        ) {
          bestMeet = { set: nextSet, plan: nextPlan };
        }
      } else if (betterNonMeet(nextPlan, cur)) {
        const lostVert =
          curViol > 0 &&
          deficit(nextPlan).viol >= curViol &&
          nextPlan.verticalIntermediateCount < cur.verticalIntermediateCount &&
          cur.minBaseProfit > EPS;
        if (!lostVert && (!bestImp || betterNonMeet(nextPlan, bestImp.plan))) {
          bestImp = { set: nextSet, plan: nextPlan };
        }
      }
    }
    const chosen = bestMeet ?? bestImp;
    if (!chosen) {
      break;
    }
    applyMove(chosen.set, chosen.plan, 'bought_low_profit');
  }
  directPrune();
  runPruneLowDemand();
  return { plan: cur, pruneReasons };
}

function compareEvaluatedPlans(
  a: EvaluatedChain,
  b: EvaluatedChain,
  mode: ChainConfig['mode'],
): number {
  if (a.bases.length > 0 !== b.bases.length > 0) {
    return a.bases.length > 0 ? 1 : -1;
  }
  if (a.meetsProfitThreshold !== b.meetsProfitThreshold) {
    return a.meetsProfitThreshold ? 1 : -1;
  }
  if (!a.meetsProfitThreshold) {
    if (a.meetsSingleBaseProfitThreshold !== b.meetsSingleBaseProfitThreshold) {
      return a.meetsSingleBaseProfitThreshold ? 1 : -1;
    }
    if (mode !== 'output') {
      const aPos = a.minBaseProfit > EPS ? 1 : 0;
      const bPos = b.minBaseProfit > EPS ? 1 : 0;
      if (aPos !== bPos) {
        return aPos - bPos;
      }
      if (aPos === 1 && a.verticalIntermediateCount !== b.verticalIntermediateCount) {
        return a.verticalIntermediateCount - b.verticalIntermediateCount;
      }
    }
    return Math.abs(a.avgBaseProfit - b.avgBaseProfit) > 1
      ? a.avgBaseProfit - b.avgBaseProfit
      : Math.abs(a.minBaseProfit - b.minBaseProfit) > 1
        ? a.minBaseProfit - b.minBaseProfit
        : a.totalDailyProfit - b.totalDailyProfit;
  }
  if (mode === 'output' && Math.abs(a.targetDailyOutput - b.targetDailyOutput) > 1e-3) {
    return a.targetDailyOutput - b.targetDailyOutput;
  }
  return a.verticalIntermediateCount !== b.verticalIntermediateCount
    ? a.verticalIntermediateCount - b.verticalIntermediateCount
    : Math.abs(a.totalDailyProfit - b.totalDailyProfit) > 1
      ? a.totalDailyProfit - b.totalDailyProfit
      : Math.abs(a.avgBaseProfit - b.avgBaseProfit) > 1
        ? a.avgBaseProfit - b.avgBaseProfit
        : b.bases.length - a.bases.length;
}

function classifyMarketStatus(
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

export function planIndustrialChain(params: {
  catalog: readonly FioBuilding[];
  workforceNeeds: readonly WorkforceNeed[];
  extractableResources: ExtractableResourceMap;
  economics: ChainEconomics;
  config: ChainConfig;
  planetConstraints?: ChainPlanetConstraints;
  selectedRouteId?: string;
  onlyRouteId?: string;
}): ChainPlanResult {
  const {
    catalog,
    workforceNeeds,
    extractableResources,
    economics,
    config,
    planetConstraints,
    selectedRouteId,
    onlyRouteId,
  } = params;
  const terminals = normalizeTerminalTargets(config);
  const targetTickers = terminals.map(t => t.ticker);
  const targetSet = new Set(targetTickers);
  if (terminals.length === 0) {
    return emptyPlan([], []);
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

  const ctx = createPackerContext(
    catalog,
    workforceNeeds,
    economics,
    { ...config, targetTicker: targetTickers[0], overrides: mergedOv },
    planetConstraints,
  );
  const { index: recipeIndex, unavailableTickers } = buildChainRecipeIndex(
    catalog,
    extractableResources,
    config.extractionFactor,
    planetConstraints,
    economics,
  );
  const {
    depths: reachableDepths,
    cycles: cyclesDetected,
    expandedOptions,
  } = expandReachableMaterials(targetTickers, recipeIndex, economics, ctx.config.overrides);

  const allBenches = new Map<string, ChainRecipeBenchmark[]>();
  const benchesById = new Map<string, ChainRecipeBenchmark>();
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

  const allRoutes = enumerateCandidateRoutes(
    targetTickers,
    nonDom,
    reachableDepths,
    ctx.economics,
    ctx.config.overrides,
    config.mode,
  );
  const hitOnly = onlyRouteId !== undefined ? allRoutes.find(r => r.id === onlyRouteId) : undefined;
  const routesToEval = hitOnly ? [hitOnly] : allRoutes;
  const evalRoutes: {
    route: CandidateRoute;
    plan: EvaluatedChain;
    pruneReasons: Map<string, ChainNodeStatus>;
    summary: ChainRouteSummary;
  }[] = [];

  const maxEvalRoutes =
    (routesToEval[0]?.topoOrder.length ?? 0) >= LARGE_GRAPH_ROUTE_NODES
      ? targetTickers.length <= 1
        ? MAX_LARGE_GRAPH_ROUTES
        : MAX_LARGE_GRAPH_MULTI_ROUTES
      : routesToEval.length;
  let evaluatedRoutes = 0;
  for (const route of routesToEval) {
    if (evaluatedRoutes >= maxEvalRoutes && route.id !== selectedRouteId) {
      continue;
    }
    evaluatedRoutes++;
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
    return emptyPlan(targetTickers, cyclesDetected);
  }

  evalRoutes.sort((a, b) => compareEvaluatedPlans(b.plan, a.plan, config.mode));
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

  const topAlts = evalRoutes.slice(0, 5).map(x => x.summary);
  if (!topAlts.some(x => x.id === route.id)) {
    topAlts.push(chosen.summary);
  }
  return {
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
    marketWarnings: netSales
      .filter(x => x.marketStatus === 'overload' || (x.unabsorbableAmount ?? 0) > EPS)
      .sort((a, b) => (b.marketShare ?? 0) - (a.marketShare ?? 0)),
    unpricedTickers: [...unpriced].sort(),
    cyclesDetected,
  };
}
