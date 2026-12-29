import { EXPERTISE_LABELS } from '@src/core/experts';
import { formatBaseKey, parseBaseKey } from '../domain/base-key';
import { calcNetFlowProfits } from '../domain/economics';
import {
  calcTotalAddedPermits,
  collectBuildingWorkforceCogcs,
  enumerateExpertSplits,
  resolveConfigAddedPermits,
  resolvePlanetBaseCogc,
  resolveSiteCorporateHq,
} from '../domain/efficiency';
import type {
  ChainBaseManualEdit,
  ChainExistingSite,
  ChainPlannedBase,
  ChainRecipeBenchmark,
  ChainRecipeOption,
  ExtractableResourceType,
} from '../domain/types';
import {
  benchmarkSingleRecipe,
  getOrCreatePermitContext,
  packAndFillSingleBase,
  type PackerContext,
  type PackingTask,
} from './base-packer';
import { packGroupIntoBases } from './group-packer';
import {
  hasManualBaseEdit,
  isBaseVerticalLineProduction,
  stripCoveredTerminalTargets,
} from './manual-edits';
import { compareBaseSets, type BaseSetEvalOptions } from './objective';
import {
  buildTerminalVerticalBundles,
  bundleVerticalComponents,
  collectVerticalTerminalIntermediates,
  type VerticalBundle,
} from './vertical-bundles';

const EPS = 1e-6;
const MAX_FIXED_POINT_PASSES = 2;

export interface NormTarget {
  ticker: string;
  baseCount: number;
  explicitDailyOutput: number;
  recipeId?: string;
}

export interface EvaluatedChain {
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

export interface AssignmentSiteContext {
  existingByPlanet?: ReadonlyMap<string, Pick<ChainExistingSite, 'investedPermits'>>;
  basePlanetMap?: ReadonlyMap<string, string>;
  verticalProbeCache?: Map<string, number | null>;
  /** Mutable warm-start hint for HQ added-permit convergence (1 pass instead of 2–3 when unchanged). */
  warmAddedPermits?: number;
  /** Per-permit full-base output cache for terminal recipes during HQ convergence. */
  fullOutCache?: Map<string, number>;
  /** When true, evaluates at `warmAddedPermits` without running multi-pass HQ permit convergence (for pruning probes). */
  skipHqConvergence?: boolean;
}

type IoItem = { CommodityTicker: string; Amount: number };
type EditsMap = Readonly<Record<string, ChainBaseManualEdit>> | undefined;

const safeFinite = (v: number | undefined, fallback: number) =>
  v !== undefined && Number.isFinite(v) ? v : fallback;
const safeNonNeg = (v: number | undefined, fallback = 0) => Math.max(0, safeFinite(v, fallback));
const safeQueueSlots = (v: number | undefined) => Math.max(1, Math.floor(safeFinite(v, 20)));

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

const indLabel = (ind: string) => EXPERTISE_LABELS[ind] ?? (ind === 'GENERAL' ? '通用' : ind);

const hasEditForGroup = (edits: EditsMap, groupKey: string): boolean => {
  if (!edits) {
    return false;
  }
  const parsedGroup = parseBaseKey(groupKey);
  return Object.entries(edits).some(([k, v]) => {
    if (!hasManualBaseEdit(v)) {
      return false;
    }
    if (parsedGroup) {
      const pk = parseBaseKey(k);
      return (
        pk !== undefined &&
        pk.kind === parsedGroup.kind &&
        pk.scope === parsedGroup.scope &&
        pk.slot !== undefined
      );
    }
    return k.startsWith(`${groupKey}#`);
  });
};

const isPureRetrofitConfig = (ctx: PackerContext): boolean =>
  ctx.config.planMode === 'retrofit' ||
  ((ctx.config.existingSiteIds?.length ?? 0) > 0 && ctx.config.allowNewBases === false);

const keyOrderNum = (key: string): number => {
  const parsed = parseBaseKey(key);
  if (parsed?.slot !== undefined) {
    return parsed.slot;
  }
  const idx = key.lastIndexOf('#');
  const n = idx >= 0 ? Number.parseInt(key.slice(idx + 1), 10) : Number.NaN;
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
};

const collectProtectedTickers = (bases: readonly ChainPlannedBase[]): Set<string> =>
  new Set(
    bases
      .filter(b => b.isManuallyEdited)
      .flatMap(b => b.production.flatMap(g => g.lines.map(l => l.option.outputTicker))),
  );

function packMineGroup(
  ctx: PackerContext,
  tasks: PackingTask[],
  groupKey: string,
  labelPrefix: string,
  startIndex: number,
): ChainPlannedBase[] {
  return packGroupIntoBases(ctx, tasks, {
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
}

function probeVerticalBundleFullBaseOutput(
  ctx: PackerContext,
  bundle: VerticalBundle,
  probeCache: Map<string, number | null>,
  baseKey?: string,
): number | undefined {
  const mode: 'profit' | 'output' = ctx.config.mode === 'output' ? 'output' : 'profit';
  const permits = resolveConfigAddedPermits(ctx.config);
  const key = `${permits}|${bundle.industry}|${mode}|${baseKey ?? ''}|${bundle.members
    .map(m => `${m.option.id}@${m.batchPerUnit.toFixed(4)}`)
    .join('+')}`;
  const cached = probeCache.get(key);
  if (cached !== undefined) {
    return cached ?? undefined;
  }
  const farm = bundle.members.some(
    m => m.option.building.Ticker === 'FRM' || m.option.building.Ticker === 'ORC',
  );
  const retrofitMode = isPureRetrofitConfig(ctx);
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
          retrofitMode || site.maxArea !== undefined,
        )
      : bundle.industry;
  const probed = packAndFillSingleBase(
    ctx,
    bundle.members.map(m => ({
      option: m.option,
      minDailyOutput: 0,
      isTarget: m.isTarget,
      verticalBundleId: bundle.bundleId,
      verticalBundleKind: bundle.kind,
      verticalBatchPerUnit: m.batchPerUnit,
    })),
    {
      key: baseKey ?? formatBaseKey({ kind: 'bench', scope: bundle.bundleId }),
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
      maxArea: site?.maxArea,
    },
    mode,
  );
  const out = probed?.production
    .flatMap(p => p.lines)
    .find(l => l.option.outputTicker === bundle.terminalTicker)?.dailyNetOutput;
  probeCache.set(key, out ?? null);
  return out;
}

function buildInitialDemands(params: {
  ctx: PackerContext;
  activeTerms: readonly NormTarget[];
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>;
  selfSet: ReadonlySet<string>;
  procByInd: ReadonlyMap<string, ChainRecipeOption[]>;
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>;
  verticalBundles: Map<string, VerticalBundle>;
  probeCache: Map<string, number | null>;
  fullOutCache: Map<string, number>;
}): {
  initDemands: Map<string, number>;
  bundlesByInd: Map<string, VerticalBundle[]>;
} {
  const {
    ctx,
    activeTerms,
    activeRecipes,
    selfSet,
    procByInd,
    benchmarksById,
    verticalBundles,
    probeCache,
    fullOutCache,
  } = params;
  const extGroupKey = formatBaseKey({ kind: 'extraction', scope: 'RESOURCE_EXTRACTION' });
  const termsPerInd = new Map<string, number>();
  for (const term of activeTerms) {
    const opt = activeRecipes.get(term.ticker)!;
    addMap(termsPerInd, opt.isExtraction ? extGroupKey : opt.expertise, 1);
  }

  const initDemands = new Map<string, number>();
  const bundlesByInd = new Map<string, VerticalBundle[]>();
  const defaultPermits = isPureRetrofitConfig(ctx) ? 0 : 1;
  const curPermits = resolveConfigAddedPermits(ctx.config);
  const cachedBenchFullOut = (opt: ChainRecipeOption, slotKey?: string): number => {
    const key = `${curPermits}|${opt.id}|${slotKey ?? ''}`;
    const hit = fullOutCache.get(key);
    if (hit !== undefined) {
      return hit;
    }
    const out = benchmarkSingleRecipe(ctx, opt, slotKey).fullBaseDailyOutput;
    fullOutCache.set(key, out);
    return out;
  };

  for (const term of activeTerms) {
    const opt = activeRecipes.get(term.ticker)!;
    const singleInInd =
      (termsPerInd.get(opt.isExtraction ? extGroupKey : opt.expertise) ?? 0) === 1;
    const firstSlotKey = opt.isExtraction
      ? formatBaseKey({ kind: 'extraction', scope: 'RESOURCE_EXTRACTION', slot: 1 })
      : formatBaseKey({ kind: 'industry', scope: opt.expertise, slot: 1 });

    let bundle = verticalBundles.get(term.ticker);
    let verticalOut: number | undefined;
    if (bundle) {
      verticalOut = probeVerticalBundleFullBaseOutput(
        ctx,
        bundle,
        probeCache,
        singleInInd && term.baseCount === 1 ? firstSlotKey : undefined,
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
      const hqPermitChanged = ctx.config.companyHq !== undefined && curPermits !== defaultPermits;
      let fullOut =
        verticalOut ??
        (hqPermitChanged
          ? cachedBenchFullOut(opt)
          : benchmarksById.get(opt.id)?.fullBaseDailyOutput) ??
        1;
      if (
        verticalOut === undefined &&
        ctx.planetConstraints &&
        singleInInd &&
        term.baseCount === 1
      ) {
        const pinnedOut = cachedBenchFullOut(opt, firstSlotKey);
        if (pinnedOut > EPS) {
          fullOut = pinnedOut;
        }
      }
      initDemands.set(
        term.ticker,
        term.explicitDailyOutput + term.baseCount * Math.max(1e-3, fullOut) * (1 - 1e-6),
      );
    }
  }

  return { initDemands, bundlesByInd };
}

function attachMiningToIndustries(params: {
  ctx: PackerContext;
  extOpts: readonly ChainRecipeOption[];
  targetSet: ReadonlySet<string>;
  topoOrder: readonly string[];
  selfSet: ReadonlySet<string>;
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>;
  procByInd: ReadonlyMap<string, ChainRecipeOption[]>;
}): {
  miningAttach: Map<string, ChainRecipeOption[]>;
  standaloneExts: ChainRecipeOption[];
} {
  const { ctx, extOpts, targetSet, topoOrder, selfSet, activeRecipes, procByInd } = params;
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
  return { miningAttach, standaloneExts };
}

function computeAddedPermitsForBases(
  ctx: PackerContext,
  bases: readonly ChainPlannedBase[],
  siteCtx?: AssignmentSiteContext,
): number {
  if (siteCtx?.existingByPlanet && siteCtx.basePlanetMap && siteCtx.basePlanetMap.size > 0) {
    return calcTotalAddedPermits(bases, siteCtx.existingByPlanet, siteCtx.basePlanetMap);
  }
  if (isPureRetrofitConfig(ctx)) {
    return 0;
  }
  return calcTotalAddedPermits(bases);
}

export function evaluateChainAssignmentCore(
  ctx: PackerContext,
  terminals: readonly NormTarget[],
  targetSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  topoOrder: readonly string[],
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>,
  selfSet: ReadonlySet<string>,
  siteCtx?: AssignmentSiteContext,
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

  const probeCache = siteCtx?.verticalProbeCache ?? new Map<string, number | null>();
  const fullOutCache = siteCtx?.fullOutCache ?? new Map<string, number>();
  const minSingle = safeNonNeg(ctx.config.minSingleBaseProfit, 0);
  const minAvg = safeFinite(ctx.config.minAvgBaseProfit, 0);
  const queueSlots = safeQueueSlots(ctx.config.queueSlots);
  const baseSetEvalOpts: BaseSetEvalOptions = {
    targetTickers: targetSet,
    economics: ctx.economics,
    maxSurplusMarketShare: ctx.config.maxSurplusMarketShare,
    mode: ctx.config.mode,
    minAvgBaseProfit: minAvg,
    minSingleBaseProfit: minSingle,
    maxBaseBudget: ctx.config.maxBaseBudget,
  };

  const verticalBundles = buildTerminalVerticalBundles(
    {
      economics: ctx.economics,
      overrides: ctx.config.overrides,
      coreArea: ctx.coreArea,
    },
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

  const { initDemands, bundlesByInd } = buildInitialDemands({
    ctx,
    activeTerms,
    activeRecipes,
    selfSet,
    procByInd,
    benchmarksById,
    verticalBundles,
    probeCache,
    fullOutCache,
  });

  const { miningAttach, standaloneExts } = attachMiningToIndustries({
    ctx,
    extOpts,
    targetSet,
    topoOrder,
    selfSet,
    activeRecipes,
    procByInd,
  });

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

    const computeRemainingGroupNeed = (
      coveredSet: ReadonlySet<string>,
      supplyBases: readonly ChainPlannedBase[],
    ) => {
      const supIn = new Map<string, number>();
      const supOut = new Map<string, number>();
      const supBaseCount = new Map<string, number>();
      for (const b of supplyBases) {
        const bIn = new Map<string, number>();
        const bOut = new Map<string, number>();
        for (const g of b.production) {
          for (const l of g.lines) {
            if (l.dailyBatches > EPS) {
              eachIo(l.option.recipe.Inputs, (k, a) => {
                addMap(supIn, k, a * l.dailyBatches);
                addMap(bIn, k, a * l.dailyBatches);
              });
              eachIo(l.option.recipe.Outputs, (k, a) => {
                addMap(supOut, k, a * l.dailyBatches);
                addMap(bOut, k, a * l.dailyBatches);
              });
            }
          }
        }
        for (const [k, outAmt] of bOut) {
          if (outAmt - (bIn.get(k) ?? 0) > EPS) {
            addMap(supBaseCount, k, 1);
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
        let need = Math.max(0, (gross.get(t) ?? 0) - netSup);
        const reqBases = pureBaseCountTerms.get(t);
        if (reqBases !== undefined && reqBases > 0) {
          const remBases = Math.max(0, reqBases - (supBaseCount.get(t) ?? 0));
          if (remBases > 0) {
            const perBaseNeed = (initDemands.get(t) ?? 0) / reqBases;
            need = Math.max(need, remBases * Math.max(perBaseNeed, 1e-3));
          }
        }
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
      return { rem, supOut, supBaseCount };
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
      const { rem, supOut, supBaseCount } = computeRemainingGroupNeed(coveredSet, manualBases);
      if (autoBases.length === 0) {
        for (const t of [...rem.keys()]) {
          const reqBases = pureBaseCountTerms.get(t);
          const stillNeedsBases = reqBases !== undefined && (supBaseCount.get(t) ?? 0) < reqBases;
          if (!stillNeedsBases && (supOut.get(t) ?? 0) > EPS) {
            rem.delete(t);
          }
        }
        if (rem.size === 0) {
          return groupBases;
        }
      }
      const remainingBaseCountFor = (ticker: string): number | undefined => {
        const reqBases = pureBaseCountTerms.get(ticker);
        if (reqBases === undefined) {
          return undefined;
        }
        const left = reqBases - (supBaseCount.get(ticker) ?? 0);
        return left > 0 ? left : undefined;
      };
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
            targetBaseCount: m.isTarget ? remainingBaseCountFor(m.option.outputTicker) : undefined,
            verticalBundleId: b.bundleId,
            verticalBundleKind: b.kind,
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
          remTasks.push({
            option: opt,
            minDailyOutput: need,
            isTarget: targetSet.has(t),
            targetBaseCount: targetSet.has(t) ? remainingBaseCountFor(t) : undefined,
          });
        }
      }
      if (remTasks.length === 0) {
        return manualBases;
      }
      const groupKey = formatBaseKey({ kind: 'industry', scope: industry });
      const reservedKeys = new Set(manualBases.map(b => b.key));
      const repackedAuto = packGroupIntoBases(ctx, bundleVerticalComponents(remTasks, groupKey), {
        groupKey,
        labelPrefix: indLabel(industry),
        industry,
        isHybridMining: false,
        cogcIndustry: industry,
        experts: ctx.config.defaultExperts > 0 ? { [industry]: ctx.config.defaultExperts } : {},
        expandMode,
        startIndex: bases.length,
        reservedKeys,
      });
      const { supBaseCount: groupSupBaseCount } = computeRemainingGroupNeed(coveredSet, groupBases);
      let groupMeetsBaseCounts = true;
      for (const t of coveredSet) {
        const reqBases = pureBaseCountTerms.get(t);
        if (reqBases !== undefined && (groupSupBaseCount.get(t) ?? 0) < reqBases) {
          groupMeetsBaseCounts = false;
          break;
        }
      }
      if (autoBases.length > 0 && groupMeetsBaseCounts && repackedAuto.length > autoBases.length) {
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
      const indGroupKey = formatBaseKey({ kind: 'industry', scope: industry });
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
            verticalBundleKind: b.kind,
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

      const splitTasks = bundleVerticalComponents(procTasks, indGroupKey);
      const splitProc = reconcileManualProcGroup(
        packGroupIntoBases(ctx, splitTasks, {
          groupKey: indGroupKey,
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
          formatBaseKey({ kind: 'industry', scope: `RESOURCE_EXTRACTION:${industry}` }),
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

      const hybridGroupKey = formatBaseKey({ kind: 'hybrid', scope: industry });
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
      const hasHybridEdit = hasEditForGroup(ctx.config.baseEdits, hybridGroupKey);
      const hasSplitEdit = hasEditForGroup(ctx.config.baseEdits, indGroupKey);
      let bestMerged: ChainPlannedBase[] | undefined;
      let bestMergedAll: ChainPlannedBase[] | undefined;

      for (const { cogc, expMap } of trials) {
        const merged = packGroupIntoBases(ctx, hybridTasks, {
          groupKey: hybridGroupKey,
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
            formatBaseKey({ kind: 'extraction', scope: opt.outputTicker }),
            `${indLabel('RESOURCE_EXTRACTION')} · ${opt.outputTicker}`,
            bases.length + merged.length,
          ),
        );
        const candidateAll = [...merged, ...extra];
        if (!bestMergedAll || compareBaseSets(candidateAll, bestMergedAll, baseSetEvalOpts) > 0) {
          bestMerged = merged;
          bestMergedAll = candidateAll;
        }
      }

      if (
        bestMerged &&
        bestMergedAll &&
        (hasHybridEdit ||
          (!hasSplitEdit && compareBaseSets(bestMergedAll, splitAll, baseSetEvalOpts) > 0))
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
      const mergedExtGroupKey = formatBaseKey({
        kind: 'extraction',
        scope: 'RESOURCE_EXTRACTION',
      });
      const hasMergedExtEdit = hasEditForGroup(ctx.config.baseEdits, mergedExtGroupKey);
      const activeExts: ChainRecipeOption[] = [];
      const extTasks: PackingTask[] = [];
      for (const opt of deferredExts) {
        const optGroupKey = formatBaseKey({ kind: 'extraction', scope: opt.outputTicker });
        const task = makeTask(
          opt,
          demands.get(opt.outputTicker) ?? 0,
          hasMergedExtEdit || hasEditForGroup(ctx.config.baseEdits, optGroupKey),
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
          mergedExtGroupKey,
          indLabel('RESOURCE_EXTRACTION'),
          bases.length,
        );
        if (activeExts.length > 1 && ctx.planetConstraints) {
          const hasSplitExtEdit = activeExts.some(o =>
            hasEditForGroup(
              ctx.config.baseEdits,
              formatBaseKey({ kind: 'extraction', scope: o.outputTicker }),
            ),
          );
          const splitExt: ChainPlannedBase[] = [];
          for (const task of extTasks) {
            splitExt.push(
              ...packMineGroup(
                ctx,
                [task],
                formatBaseKey({ kind: 'extraction', scope: task.option.outputTicker }),
                `${indLabel('RESOURCE_EXTRACTION')} · ${task.option.outputTicker}`,
                bases.length + splitExt.length,
              ),
            );
          }
          if (
            hasSplitExtEdit ||
            (!hasMergedExtEdit && compareBaseSets(splitExt, chosenExt, baseSetEvalOpts) > 0)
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
  const plannedAddedPermits =
    ctx.config.companyHqAddedPermits !== undefined
      ? resolveConfigAddedPermits(ctx.config)
      : computeAddedPermitsForBases(ctx, finalBases, siteCtx);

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
    plannedAddedPermits,
    verticalIntermediateCount: collectVerticalTerminalIntermediates(finalBases, targetSet).size,
  };
}

/**
 * Evaluates a self-produce assignment with unified Company HQ permit convergence via
 * `calcTotalAddedPermits` (works uniformly for pure new, pure retrofit, and hybrid plans).
 */
export function evaluateChainAssignment(
  ctx: PackerContext,
  terminals: readonly NormTarget[],
  targetSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  topoOrder: readonly string[],
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>,
  selfSet: ReadonlySet<string>,
  siteCtx?: AssignmentSiteContext,
): EvaluatedChain {
  const scopedSiteCtx: AssignmentSiteContext = {
    ...siteCtx,
    verticalProbeCache: siteCtx?.verticalProbeCache ?? new Map<string, number | null>(),
    fullOutCache: siteCtx?.fullOutCache ?? new Map<string, number>(),
  };
  const hqConverges =
    ctx.config.companyHq !== undefined && ctx.config.companyHqAddedPermits === undefined;
  let activeCtx =
    hqConverges &&
    siteCtx?.warmAddedPermits !== undefined &&
    Number.isFinite(siteCtx.warmAddedPermits) &&
    siteCtx.warmAddedPermits >= 0
      ? getOrCreatePermitContext(ctx, siteCtx.warmAddedPermits)
      : ctx;
  let result = evaluateChainAssignmentCore(
    activeCtx,
    terminals,
    targetSet,
    activeRecipes,
    topoOrder,
    benchmarksById,
    selfSet,
    scopedSiteCtx,
  );

  // Company HQ efficiency scales with total company permits: converge added permits across
  // all matched existing + new bases unless explicitly overridden by `companyHqAddedPermits`
  // or skipped during fixed-permit pruning candidate probes.
  if (hqConverges && !siteCtx?.skipHqConvergence) {
    for (let iter = 0; iter < 2; iter++) {
      const neededPermits = computeAddedPermitsForBases(ctx, result.bases, scopedSiteCtx);
      const assumedPermits = resolveConfigAddedPermits(activeCtx.config);
      if (neededPermits === assumedPermits) {
        break;
      }
      if (
        neededPermits <= 0 &&
        !(
          scopedSiteCtx.existingByPlanet !== undefined &&
          scopedSiteCtx.basePlanetMap !== undefined &&
          scopedSiteCtx.basePlanetMap.size > 0
        )
      ) {
        break;
      }
      activeCtx = getOrCreatePermitContext(ctx, neededPermits);
      result = evaluateChainAssignmentCore(
        activeCtx,
        terminals,
        targetSet,
        activeRecipes,
        topoOrder,
        benchmarksById,
        selfSet,
        scopedSiteCtx,
      );
    }
    if (siteCtx) {
      siteCtx.warmAddedPermits = result.plannedAddedPermits;
    }
  }
  return result;
}
