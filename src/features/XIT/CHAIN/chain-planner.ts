import { EXPERTISE_LABELS } from '@src/core/experts';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import {
  benchmarkSingleRecipe,
  createPackerContext,
  enumerateExpertSplits,
  packGroupIntoBases,
  type PackerContext,
  type PackingTask,
} from './chain-packer';
import { buildChainRecipeIndex, expandReachableMaterials } from './chain-recipes';
import type {
  ChainConfig,
  ChainEconomics,
  ChainFlowEntry,
  ChainNodeResult,
  ChainNodeStatus,
  ChainPlanResult,
  ChainPlannedBase,
  ChainRecipeBenchmark,
  ChainRecipeOption,
  ChainRouteSummary,
  ExtractableResourceType,
} from './chain-types';

const EPS = 1e-6;
const MAX_ROUTES = 12;
const MAX_FIXED_POINT_PASSES = 3;
const ROUTE_SEARCH_BUDGET_MS = 250;
const MAX_PRUNE_CANDIDATES_PER_STEP = 6;

interface EvaluatedChain {
  bases: ChainPlannedBase[];
  selfProduceSet: Set<string>;
  demands: Map<string, number>;
  produced: Map<string, number>;
  targetDailyOutput: number;
  totalDailyProfit: number;
  avgBaseProfit: number;
  meetsProfitThreshold: boolean;
  totalBuildCost: number;
  minStorageCycleDays: number;
}

function industryShortLabel(industry: string): string {
  return EXPERTISE_LABELS[industry] ?? (industry === 'GENERAL' ? '通用' : industry);
}

/**
 * 选出某个物料的非劣候选配方集合：
 * 保留利润最高、产量最高、各商会最优与可原矿合并的最优配方，避免无意义的组合爆炸。
 */
function selectNonDominatedCandidates(
  ticker: string,
  benchmarks: readonly ChainRecipeBenchmark[],
  config: ChainConfig,
): ChainRecipeBenchmark[] {
  const override = config.overrides[ticker];
  if (override?.mode === 'buy') {
    return [];
  }
  if (override?.recipeId !== undefined) {
    const exact = benchmarks.find(x => x.option.id === override.recipeId);
    return exact !== undefined ? [exact] : [];
  }

  const valid = benchmarks.filter(x => x.fullBaseBuildings > 0);
  if (valid.length <= 1) {
    return valid;
  }

  const picked = new Map<string, ChainRecipeBenchmark>();
  const keep = (item: ChainRecipeBenchmark | undefined) => {
    if (item !== undefined) {
      picked.set(item.option.id, item);
    }
  };

  // 1. 满编利润最高
  keep(valid.reduce((a, b) => (b.fullBaseDailyProfit > a.fullBaseDailyProfit ? b : a)));
  // 2. 满编产量最高
  keep(valid.reduce((a, b) => (b.fullBaseDailyOutput > a.fullBaseDailyOutput ? b : a)));
  // 3. 每个商会各留满编利润最高者（便于跨层同商会合并省许可）
  const byExpertise = new Map<string, ChainRecipeBenchmark>();
  for (const item of valid) {
    const exp = item.option.expertise;
    const prev = byExpertise.get(exp);
    if (prev === undefined || item.fullBaseDailyProfit > prev.fullBaseDailyProfit) {
      byExpertise.set(exp, item);
    }
  }
  for (const item of byExpertise.values()) {
    keep(item);
  }
  // 4. 若存在直接消耗原矿的配方，留最优者（便于开采+原矿处理合并）
  const rawConsumers = valid.filter(x => x.option.consumesRawResources.length > 0);
  if (rawConsumers.length > 0) {
    keep(rawConsumers.reduce((a, b) => (b.fullBaseDailyProfit > a.fullBaseDailyProfit ? b : a)));
  }

  return [...picked.values()]
    .sort((a, b) => b.fullBaseDailyProfit - a.fullBaseDailyProfit)
    .slice(0, 4);
}

/**
 * 针对给定配方表提取当前无环可达子图，并返回从下游到上游的拓扑序。
 */
function buildAcyclicRoute(
  targetTicker: string,
  rawChoiceMap: ReadonlyMap<string, ChainRecipeOption>,
  candidatesByTicker: ReadonlyMap<string, readonly ChainRecipeBenchmark[]>,
): {
  activeRecipes: Map<string, ChainRecipeOption>;
  topoOrder: string[];
  depths: Map<string, number>;
} {
  const activeRecipes = new Map<string, ChainRecipeOption>();
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function dfs(ticker: string, depth: number) {
    const prevDepth = depths.get(ticker);
    if (prevDepth === undefined || depth < prevDepth) {
      depths.set(ticker, depth);
    }
    if (visited.has(ticker) || visiting.has(ticker)) {
      return;
    }
    visiting.add(ticker);

    const preferred = rawChoiceMap.get(ticker);
    const allCands = candidatesByTicker.get(ticker) ?? [];
    const ordered: ChainRecipeOption[] = [];
    if (preferred !== undefined) {
      ordered.push(preferred);
    }
    for (const c of allCands) {
      if (c.option.id !== preferred?.id) {
        ordered.push(c.option);
      }
    }

    // 选第一个不引入环路的配方
    let chosen: ChainRecipeOption | undefined;
    for (const opt of ordered) {
      const createsCycle = opt.recipe.Inputs.some(
        inp => inp.CommodityTicker && inp.Amount > 0 && visiting.has(inp.CommodityTicker),
      );
      if (!createsCycle) {
        chosen = opt;
        break;
      }
    }

    if (chosen !== undefined) {
      activeRecipes.set(ticker, chosen);
      for (const inp of chosen.recipe.Inputs) {
        if (!inp.CommodityTicker || inp.Amount <= 0 || inp.CommodityTicker === ticker) {
          continue;
        }
        dfs(inp.CommodityTicker, depth + 1);
      }
    }

    visiting.delete(ticker);
    visited.add(ticker);
  }

  dfs(targetTicker, 0);

  // Kahn 拓扑排序（下游 → 上游）
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const ticker of visited) {
    inDegree.set(ticker, 0);
    adj.set(ticker, []);
  }
  for (const [ticker, opt] of activeRecipes) {
    const seen = new Set<string>();
    for (const inp of opt.recipe.Inputs) {
      const dep = inp.CommodityTicker;
      if (!dep || inp.Amount <= 0 || dep === ticker || !visited.has(dep) || seen.has(dep)) {
        continue;
      }
      seen.add(dep);
      adj.get(ticker)!.push(dep);
      inDegree.set(dep, (inDegree.get(dep) ?? 0) + 1);
    }
  }

  const queue: string[] = [];
  for (const [ticker, deg] of inDegree) {
    if (deg === 0) {
      queue.push(ticker);
    }
  }
  const topoOrder: string[] = [];
  while (queue.length > 0) {
    queue.sort((a, b) => (depths.get(a) ?? 0) - (depths.get(b) ?? 0));
    const cur = queue.shift()!;
    topoOrder.push(cur);
    for (const dep of adj.get(cur) ?? []) {
      const nextDeg = (inDegree.get(dep) ?? 1) - 1;
      inDegree.set(dep, nextDeg);
      if (nextDeg === 0) {
        queue.push(dep);
      }
    }
  }
  // 兜底任何残留节点
  for (const ticker of visited) {
    if (!topoOrder.includes(ticker)) {
      topoOrder.push(ticker);
    }
  }

  return { activeRecipes, topoOrder, depths };
}

function routeSignature(activeRecipes: ReadonlyMap<string, ChainRecipeOption>): string {
  return [...activeRecipes.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([t, o]) => `${t}=${o.id}`)
    .join('|');
}

/**
 * 生成最多 MAX_ROUTES 条代表性配方路线（覆盖最大利润、最大产量、同商会聚合、原矿合并与关键分支扰动）。
 */
function enumerateCandidateRoutes(
  targetTicker: string,
  candidatesByTicker: ReadonlyMap<string, readonly ChainRecipeBenchmark[]>,
  reachableDepths: ReadonlyMap<string, number>,
): {
  id: string;
  label: string;
  activeRecipes: Map<string, ChainRecipeOption>;
  topoOrder: string[];
  depths: Map<string, number>;
}[] {
  const routes: {
    id: string;
    label: string;
    activeRecipes: Map<string, ChainRecipeOption>;
    topoOrder: string[];
    depths: Map<string, number>;
  }[] = [];
  const seen = new Set<string>();

  const addRoute = (label: string, rawMap: Map<string, ChainRecipeOption>) => {
    if (routes.length >= MAX_ROUTES) {
      return;
    }
    const built = buildAcyclicRoute(targetTicker, rawMap, candidatesByTicker);
    const sig = routeSignature(built.activeRecipes);
    if (seen.has(sig)) {
      return;
    }
    seen.add(sig);
    routes.push({
      id: `route-${routes.length + 1}`,
      label,
      ...built,
    });
  };

  // 基础策略 1：各节点单基地满编利润最大
  const profitMap = new Map<string, ChainRecipeOption>();
  for (const [ticker, cands] of candidatesByTicker) {
    if (cands.length > 0) {
      const best = cands.reduce((a, b) => (b.fullBaseDailyProfit > a.fullBaseDailyProfit ? b : a));
      profitMap.set(ticker, best.option);
    }
  }
  addRoute('利润优先路线', profitMap);

  // 基础策略 2：各节点单基地满编产量最大
  const outputMap = new Map<string, ChainRecipeOption>();
  for (const [ticker, cands] of candidatesByTicker) {
    if (cands.length > 0) {
      const best = cands.reduce((a, b) => (b.fullBaseDailyOutput > a.fullBaseDailyOutput ? b : a));
      outputMap.set(ticker, best.option);
    }
  }
  addRoute('产量优先路线', outputMap);

  // 基础策略 3：优先与目标产物同商会（便于合并进同一基地）
  const targetExpertise = profitMap.get(targetTicker)?.expertise;
  if (targetExpertise !== undefined) {
    const sameCogcMap = new Map<string, ChainRecipeOption>();
    for (const [ticker, cands] of candidatesByTicker) {
      if (cands.length === 0) {
        continue;
      }
      const same = cands.filter(x => x.option.expertise === targetExpertise);
      const pool = same.length > 0 ? same : cands;
      const best = pool.reduce((a, b) => (b.fullBaseDailyProfit > a.fullBaseDailyProfit ? b : a));
      sameCogcMap.set(ticker, best.option);
    }
    addRoute('同商会聚合路线', sameCogcMap);
  }

  // 基础策略 4：优先直接消耗原矿的路线（便于开采+处理原矿合并）
  const rawMergeMap = new Map<string, ChainRecipeOption>();
  for (const [ticker, cands] of candidatesByTicker) {
    if (cands.length === 0) {
      continue;
    }
    const rawPool = cands.filter(x => x.option.consumesRawResources.length > 0);
    const pool = rawPool.length > 0 ? rawPool : cands;
    const best = pool.reduce((a, b) => (b.fullBaseDailyProfit > a.fullBaseDailyProfit ? b : a));
    rawMergeMap.set(ticker, best.option);
  }
  addRoute('原矿直连路线', rawMergeMap);

  // 分支扰动：对核心多配方节点（按深度从浅到深）逐一替换备选配方
  const baseRoute = routes[0];
  if (baseRoute !== undefined) {
    const branchingNodes = [...baseRoute.activeRecipes.keys()]
      .filter(t => (candidatesByTicker.get(t)?.length ?? 0) > 1)
      .sort((a, b) => (reachableDepths.get(a) ?? 99) - (reachableDepths.get(b) ?? 99));

    for (const node of branchingNodes) {
      if (routes.length >= MAX_ROUTES) {
        break;
      }
      const cands = candidatesByTicker.get(node) ?? [];
      for (const cand of cands) {
        if (cand.option.id === profitMap.get(node)?.id) {
          continue;
        }
        const mutated = new Map(profitMap);
        mutated.set(node, cand.option);
        addRoute(`${node} 改用 ${cand.option.building.Ticker}`, mutated);
      }
    }

    // 对前 3 个最浅的多配方节点做两两组合遍历
    const topBranch = branchingNodes.slice(0, 3);
    for (let i = 0; i < topBranch.length && routes.length < MAX_ROUTES; i++) {
      for (let j = i + 1; j < topBranch.length && routes.length < MAX_ROUTES; j++) {
        const n1 = topBranch[i];
        const n2 = topBranch[j];
        for (const c1 of (candidatesByTicker.get(n1) ?? []).slice(0, 2)) {
          for (const c2 of (candidatesByTicker.get(n2) ?? []).slice(0, 2)) {
            const mutated = new Map(profitMap);
            mutated.set(n1, c1.option);
            mutated.set(n2, c2.option);
            addRoute(
              `${n1}:${c1.option.building.Ticker} + ${n2}:${c2.option.building.Ticker}`,
              mutated,
            );
          }
        }
      }
    }
  }

  return routes;
}

/**
 * 给定固定配方路线与自产集合，执行：
 * 1) 拓扑需求展开；
 * 2) 同商会分组 + 开采/原矿处理联合择优合并；
 * 3) 每座基地 ≤ 500 面积尽可能填满 + 自动配 STO；
 * 4) 模式 A：填满产生的余量原料需求真实传递到更上游（轻量不动点收敛）。
 */
function evaluateChainAssignment(
  ctx: PackerContext,
  targetTicker: string,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  topoOrder: readonly string[],
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>,
  selfProduceSet: ReadonlySet<string>,
): EvaluatedChain {
  const targetOption = activeRecipes.get(targetTicker);
  if (targetOption === undefined || !selfProduceSet.has(targetTicker)) {
    return {
      bases: [],
      selfProduceSet: new Set(selfProduceSet),
      demands: new Map([[targetTicker, ctx.config.targetDailyOutput ?? 0]]),
      produced: new Map(),
      targetDailyOutput: 0,
      totalDailyProfit: 0,
      avgBaseProfit: 0,
      meetsProfitThreshold: false,
      totalBuildCost: 0,
      minStorageCycleDays: Infinity,
    };
  }

  const targetBenchmark = benchmarksById.get(targetOption.id);
  const userTargetOut = ctx.config.targetDailyOutput;
  const hasExplicitTarget =
    userTargetOut !== undefined && Number.isFinite(userTargetOut) && userTargetOut > 0;

  // 若目标产物本身是消耗原矿的处理品且启用开采合并，允许终产物与原矿在 1 座混合基地内平衡填满；
  // 否则留空目标产量时默认以终产物 1 座满编基地产出为锚点。
  const targetCanMergeRaw =
    ctx.config.allowMiningMerge &&
    targetOption.consumesRawResources.some(
      r => selfProduceSet.has(r) && activeRecipes.get(r)?.isExtraction,
    );

  const initialTargetDemand = hasExplicitTarget
    ? userTargetOut
    : targetCanMergeRaw
      ? 0
      : Math.max(1e-3, targetBenchmark?.fullBaseDailyOutput ?? 1);

  // 决定每个自产原矿是否绑定到某个处理原矿组作为合并候选
  const procByIndustry = new Map<string, ChainRecipeOption[]>();
  const extractionOptions: ChainRecipeOption[] = [];

  for (const ticker of topoOrder) {
    if (!selfProduceSet.has(ticker)) {
      continue;
    }
    const opt = activeRecipes.get(ticker);
    if (opt === undefined) {
      continue;
    }
    if (opt.isExtraction) {
      extractionOptions.push(opt);
    } else {
      const list = procByIndustry.get(opt.expertise) ?? [];
      list.push(opt);
      procByIndustry.set(opt.expertise, list);
    }
  }

  // 把每项自产原矿映射到消费它的处理商会组（若允许合并）
  const miningAttachments = new Map<string, ChainRecipeOption[]>();
  const standaloneExtractions: ChainRecipeOption[] = [];

  if (ctx.config.allowMiningMerge) {
    for (const extOpt of extractionOptions) {
      const resourceTicker = extOpt.outputTicker;
      // 找直接消耗该原矿的处理组（优先含目标产物或最下游的组）
      let hostIndustry: string | undefined;
      for (const ticker of topoOrder) {
        if (!selfProduceSet.has(ticker)) {
          continue;
        }
        const opt = activeRecipes.get(ticker);
        if (
          opt !== undefined &&
          !opt.isExtraction &&
          opt.consumesRawResources.includes(resourceTicker)
        ) {
          hostIndustry = opt.expertise;
          break;
        }
      }
      if (hostIndustry !== undefined && procByIndustry.has(hostIndustry)) {
        const list = miningAttachments.get(hostIndustry) ?? [];
        list.push(extOpt);
        miningAttachments.set(hostIndustry, list);
      } else {
        standaloneExtractions.push(extOpt);
      }
    }
  } else {
    standaloneExtractions.push(...extractionOptions);
  }

  // 构建组执行顺序（按组内最下游物料在 topoOrder 中的位置从下游到上游排）
  const topoRank = new Map<string, number>();
  for (let i = 0; i < topoOrder.length; i++) {
    topoRank.set(topoOrder[i], i);
  }
  const groupKeys = [...procByIndustry.keys()].sort((a, b) => {
    const minA = Math.min(
      ...(procByIndustry.get(a) ?? []).map(x => topoRank.get(x.outputTicker) ?? 999),
    );
    const minB = Math.min(
      ...(procByIndustry.get(b) ?? []).map(x => topoRank.get(x.outputTicker) ?? 999),
    );
    return minA - minB;
  });

  // 不动点迭代：处理同商会跨层依赖与填满基地后的真实上游原料需求传递（模式 A）
  let minFloorDemands = new Map<string, number>([[targetTicker, initialTargetDemand]]);
  let finalBases: ChainPlannedBase[] = [];
  let finalDemands = new Map<string, number>();
  let finalProduced = new Map<string, number>();

  for (let pass = 0; pass < MAX_FIXED_POINT_PASSES; pass++) {
    const demands = new Map<string, number>(minFloorDemands);
    const byproducts = new Map<string, number>();
    const produced = new Map<string, number>();
    const bases: ChainPlannedBase[] = [];

    // 每轮采用「已打包基地真实对外输入 + 未打包节点按理论展开」，避免重复叠加
    const actualConsumedFromPacked = new Map<string, number>();
    const recomputePendingDemands = (packedTickers: ReadonlySet<string>) => {
      const next = new Map<string, number>();
      if (initialTargetDemand > 0) {
        next.set(targetTicker, initialTargetDemand);
      }
      for (const [t, floor] of minFloorDemands) {
        next.set(t, Math.max(next.get(t) ?? 0, floor));
      }
      for (const [t, consumed] of actualConsumedFromPacked) {
        next.set(t, Math.max(next.get(t) ?? 0, consumed));
      }
      // 对未打包节点沿拓扑序向下游→上游展开理论需求
      for (const ticker of topoOrder) {
        if (!selfProduceSet.has(ticker) || packedTickers.has(ticker)) {
          continue;
        }
        const opt = activeRecipes.get(ticker);
        if (opt === undefined) {
          continue;
        }
        const need = Math.max(0, (next.get(ticker) ?? 0) - (byproducts.get(ticker) ?? 0));
        if (need <= EPS) {
          continue;
        }
        const batches = need / opt.netOutput;
        for (const inp of opt.recipe.Inputs) {
          if (!inp.CommodityTicker || inp.Amount <= 0 || inp.CommodityTicker === ticker) {
            continue;
          }
          next.set(
            inp.CommodityTicker,
            (next.get(inp.CommodityTicker) ?? 0) + inp.Amount * batches,
          );
        }
      }
      demands.clear();
      for (const [k, v] of next) {
        demands.set(k, v);
      }
    };

    const packedTickers = new Set<string>();
    const commitBases = (
      groupBases: readonly ChainPlannedBase[],
      coveredTickers: readonly string[],
    ) => {
      for (const t of coveredTickers) {
        packedTickers.add(t);
      }
      for (const base of groupBases) {
        bases.push(base);
        for (const group of base.production) {
          for (const line of group.lines) {
            const t = line.option.outputTicker;
            produced.set(t, (produced.get(t) ?? 0) + line.dailyNetOutput);
            for (const out of line.option.recipe.Outputs) {
              if (out.CommodityTicker && out.CommodityTicker !== t && out.Amount > 0) {
                byproducts.set(
                  out.CommodityTicker,
                  (byproducts.get(out.CommodityTicker) ?? 0) + out.Amount * line.dailyBatches,
                );
              }
            }
          }
        }
        // 只把配方原料消耗计入上游产业链需求（劳动力消耗品按外购补给算，避免食物/日用品把产业链无限展开）
        const recipeInputDemand = new Map<string, number>();
        const intraBaseOutput = new Map<string, number>();
        for (const group of base.production) {
          for (const line of group.lines) {
            for (const inp of line.option.recipe.Inputs) {
              if (inp.CommodityTicker && inp.Amount > 0) {
                recipeInputDemand.set(
                  inp.CommodityTicker,
                  (recipeInputDemand.get(inp.CommodityTicker) ?? 0) +
                    inp.Amount * line.dailyBatches,
                );
              }
            }
            for (const out of line.option.recipe.Outputs) {
              if (out.CommodityTicker && out.Amount > 0) {
                intraBaseOutput.set(
                  out.CommodityTicker,
                  (intraBaseOutput.get(out.CommodityTicker) ?? 0) + out.Amount * line.dailyBatches,
                );
              }
            }
          }
        }
        for (const [ticker, inpAmt] of recipeInputDemand) {
          const externalNeed = inpAmt - (intraBaseOutput.get(ticker) ?? 0);
          if (externalNeed > EPS) {
            actualConsumedFromPacked.set(
              ticker,
              (actualConsumedFromPacked.get(ticker) ?? 0) + externalNeed,
            );
          }
        }
      }
    };

    const deferredExtractions: ChainRecipeOption[] = [...standaloneExtractions];

    // 逐个商会组打包（下游 → 上游）
    for (const industry of groupKeys) {
      recomputePendingDemands(packedTickers);
      const procOpts = procByIndustry.get(industry) ?? [];
      const attachedMines = miningAttachments.get(industry) ?? [];
      const isTargetGroup = procOpts.some(x => x.outputTicker === targetTicker);
      const expandMode = isTargetGroup && ctx.config.mode === 'output' ? 'output' : 'profit';

      const makeTasks = (opts: readonly ChainRecipeOption[]): PackingTask[] =>
        opts.map(opt => {
          const rawNeed = demands.get(opt.outputTicker) ?? 0;
          const byp = byproducts.get(opt.outputTicker) ?? 0;
          return {
            option: opt,
            minDailyOutput: Math.max(0, rawNeed - byp),
            isTarget: opt.outputTicker === targetTicker,
          };
        });

      const procTasks = makeTasks(procOpts);
      const singleExperts: Record<string, number> =
        ctx.config.defaultExperts > 0 ? { [industry]: ctx.config.defaultExperts } : {};

      // 方案 A：独立打包处理组（若带开采附件，则开采附件独立打包到 RESOURCE_EXTRACTION）
      const splitProcBases = packGroupIntoBases(ctx, procTasks, {
        groupKey: `ind:${industry}`,
        labelPrefix: industryShortLabel(industry),
        industry,
        isHybridMining: false,
        cogcIndustry: industry,
        experts: singleExperts,
        expandMode,
        startIndex: bases.length,
      });

      if (attachedMines.length === 0) {
        commitBases(
          splitProcBases,
          procOpts.map(x => x.outputTicker),
        );
        continue;
      }

      // 计算处理组独立运行后对附属原矿的真实消耗量，用于公平对比「合并」与「拆分」
      const procConsumedMine = new Map<string, number>();
      const attachedMineSet = new Set(attachedMines.map(m => m.outputTicker));
      for (const b of splitProcBases) {
        for (const g of b.production) {
          for (const line of g.lines) {
            for (const inp of line.option.recipe.Inputs) {
              if (attachedMineSet.has(inp.CommodityTicker)) {
                procConsumedMine.set(
                  inp.CommodityTicker,
                  (procConsumedMine.get(inp.CommodityTicker) ?? 0) + inp.Amount * line.dailyBatches,
                );
              }
            }
          }
        }
      }
      const splitMineDemand = new Map<string, number>();
      for (const m of attachedMines) {
        splitMineDemand.set(
          m.outputTicker,
          Math.max(demands.get(m.outputTicker) ?? 0, procConsumedMine.get(m.outputTicker) ?? 0),
        );
      }
      const splitMineTasks: PackingTask[] = attachedMines.map(opt => ({
        option: opt,
        minDailyOutput: Math.max(
          0,
          (splitMineDemand.get(opt.outputTicker) ?? 0) - (byproducts.get(opt.outputTicker) ?? 0),
        ),
        isTarget: false,
      }));
      const mineExperts: Record<string, number> =
        ctx.config.defaultExperts > 0 ? { RESOURCE_EXTRACTION: ctx.config.defaultExperts } : {};
      const splitMineBases = packGroupIntoBases(ctx, splitMineTasks, {
        groupKey: `ind:RESOURCE_EXTRACTION:${industry}`,
        labelPrefix: industryShortLabel('RESOURCE_EXTRACTION'),
        industry: 'RESOURCE_EXTRACTION',
        isHybridMining: false,
        cogcIndustry: 'RESOURCE_EXTRACTION',
        experts: mineExperts,
        expandMode: 'profit',
        startIndex: bases.length + splitProcBases.length,
      });

      const splitAll = [...splitProcBases, ...splitMineBases];

      // 方案 B & C：开采与处理原矿合并进同一基地（分别试算 CoGC 给处理行业 / 给开采行业 + 专家最优配比）
      const hybridTasks: PackingTask[] = [...procTasks, ...makeTasks(attachedMines)];
      const expertSplits = enumerateExpertSplits(
        industry,
        'RESOURCE_EXTRACTION',
        ctx.config.defaultExperts,
      );

      let bestMerged: ChainPlannedBase[] | undefined;
      let bestMergedScore = -Infinity;

      for (const cogc of [industry, 'RESOURCE_EXTRACTION']) {
        for (const expMap of expertSplits) {
          const mergedBases = packGroupIntoBases(ctx, hybridTasks, {
            groupKey: `hybrid:${industry}`,
            labelPrefix: `${industryShortLabel(industry)}+开采`,
            industry,
            isHybridMining: true,
            cogcIndustry: cogc,
            experts: expMap,
            expandMode,
            startIndex: bases.length,
          });
          if (mergedBases.length === 0) {
            continue;
          }
          const totalP = mergedBases.reduce((s, x) => s + x.dailyProfit, 0);
          const avgP = totalP / mergedBases.length;
          const ok = avgP >= ctx.config.minAvgBaseProfit ? 1 : 0;
          const score = ok * 1e12 + totalP + avgP * 0.01;
          if (score > bestMergedScore) {
            bestMergedScore = score;
            bestMerged = mergedBases;
          }
        }
      }

      // 对比「最优合并」与「拆开独立」
      const splitProfit = splitAll.reduce((s, x) => s + x.dailyProfit, 0);
      const splitAvg = splitAll.length > 0 ? splitProfit / splitAll.length : -Infinity;
      const splitOk = splitAvg >= ctx.config.minAvgBaseProfit ? 1 : 0;
      const splitScore = splitOk * 1e12 + splitProfit + splitAvg * 0.01;

      if (bestMerged !== undefined && bestMergedScore >= splitScore - EPS) {
        commitBases(bestMerged, [
          ...procOpts.map(x => x.outputTicker),
          ...attachedMines.map(x => x.outputTicker),
        ]);
      } else {
        // 选择拆分：处理组先落定，开采附件放进独立开采组与其他剩余原矿统一归类
        commitBases(
          splitProcBases,
          procOpts.map(x => x.outputTicker),
        );
        deferredExtractions.push(...attachedMines);
      }
    }

    // 处理独立的开采任务组（未与处理组融合的原矿）
    if (deferredExtractions.length > 0) {
      recomputePendingDemands(packedTickers);
      const extTasks: PackingTask[] = deferredExtractions.map(opt => ({
        option: opt,
        minDailyOutput: Math.max(
          0,
          (demands.get(opt.outputTicker) ?? 0) - (byproducts.get(opt.outputTicker) ?? 0),
        ),
        isTarget: opt.outputTicker === targetTicker,
      }));
      const extExperts: Record<string, number> =
        ctx.config.defaultExperts > 0 ? { RESOURCE_EXTRACTION: ctx.config.defaultExperts } : {};
      const extBases = packGroupIntoBases(ctx, extTasks, {
        groupKey: 'ind:RESOURCE_EXTRACTION',
        labelPrefix: industryShortLabel('RESOURCE_EXTRACTION'),
        industry: 'RESOURCE_EXTRACTION',
        isHybridMining: false,
        cogcIndustry: 'RESOURCE_EXTRACTION',
        experts: extExperts,
        expandMode:
          deferredExtractions.some(x => x.outputTicker === targetTicker) &&
          ctx.config.mode === 'output'
            ? 'output'
            : 'profit',
        startIndex: bases.length,
      });
      commitBases(
        extBases,
        deferredExtractions.map(x => x.outputTicker),
      );
    }

    // 统一重新编号基地 index
    for (let i = 0; i < bases.length; i++) {
      bases[i].index = i;
    }

    // 检查不动点收敛：所有自产物料的真实产量（含副产品）是否覆盖全链真实配方消耗
    let converged = true;
    const nextFloor = new Map<string, number>(minFloorDemands);
    for (const ticker of selfProduceSet) {
      const consumed = actualConsumedFromPacked.get(ticker) ?? 0;
      const required = ticker === targetTicker ? Math.max(initialTargetDemand, consumed) : consumed;
      const actualSupply = (produced.get(ticker) ?? 0) + (byproducts.get(ticker) ?? 0);
      if (required > actualSupply + 1e-3) {
        converged = false;
        nextFloor.set(ticker, Math.max(nextFloor.get(ticker) ?? 0, required));
      }
    }

    finalBases = bases;
    finalDemands = new Map(actualConsumedFromPacked);
    finalDemands.set(
      targetTicker,
      Math.max(initialTargetDemand, finalDemands.get(targetTicker) ?? 0),
    );
    finalProduced = produced;

    if (converged) {
      break;
    }
    minFloorDemands = nextFloor;
  }

  // 按全链对外真实净现金流核算总日净利润（单价口径下严格等于 sum(base.dailyProfit)；
  // ASK_BID 保守价模式下自动加回链内自产自销免去的买卖价差，保证总利润与 Tab 3 净现金流完全一致）
  const consolidatedNet = new Map<string, number>();
  let totalDailyRepairs = 0;
  for (const b of finalBases) {
    totalDailyRepairs += b.dailyRepairs;
    for (const [ticker, net] of b.netFlows) {
      consolidatedNet.set(ticker, (consolidatedNet.get(ticker) ?? 0) + net);
    }
  }
  let totalDailyProfit = -totalDailyRepairs;
  for (const [ticker, net] of consolidatedNet) {
    if (net > EPS) {
      totalDailyProfit += net * (ctx.economics.getSellPrice(ticker) ?? 0);
    } else if (net < -EPS) {
      totalDailyProfit += net * (ctx.economics.getBuyPrice(ticker) ?? 0);
    }
  }
  const avgBaseProfit = finalBases.length > 0 ? totalDailyProfit / finalBases.length : 0;
  const totalBuildCost = finalBases.reduce((s, b) => s + b.buildCost, 0);
  const targetDailyOutput = finalProduced.get(targetTicker) ?? 0;
  const minStorageCycleDays =
    finalBases.length > 0 ? Math.min(...finalBases.map(b => b.storage.cycleDays)) : Infinity;

  return {
    bases: finalBases,
    selfProduceSet: new Set(selfProduceSet),
    demands: finalDemands,
    produced: finalProduced,
    targetDailyOutput,
    totalDailyProfit,
    avgBaseProfit,
    meetsProfitThreshold:
      finalBases.length > 0 && avgBaseProfit >= ctx.config.minAvgBaseProfit - 1e-2,
    totalBuildCost,
    minStorageCycleDays,
  };
}

/**
 * 从自产集合中移除指定物料集合，并级联移除不再被任何剩余自产节点需要的上游节点。
 */
function removeWithCascade(
  targetTicker: string,
  selfProduceSet: ReadonlySet<string>,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  toRemove: readonly string[],
  overrides: Readonly<Record<string, { mode: string }>>,
): Set<string> {
  const next = new Set(selfProduceSet);
  for (const t of toRemove) {
    if (t !== targetTicker && overrides[t]?.mode !== 'produce') {
      next.delete(t);
    }
  }
  // 从 targetTicker 可达的保留自产节点才继续保留（级联裁剪悬空上游）
  const reachable = new Set<string>();
  const queue = [targetTicker];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (!next.has(cur) || reachable.has(cur)) {
      continue;
    }
    reachable.add(cur);
    const opt = activeRecipes.get(cur);
    if (opt === undefined) {
      continue;
    }
    for (const inp of opt.recipe.Inputs) {
      if (inp.CommodityTicker && inp.Amount > 0 && next.has(inp.CommodityTicker)) {
        queue.push(inp.CommodityTicker);
      }
    }
  }
  return reachable;
}

function setSignature(set: ReadonlySet<string>): string {
  return [...set].sort().join(',');
}

/**
 * 对单条配方路线执行：
 * 1) 剔除自产反而不如外购的负贡献上游；
 * 2) 若全局平均单基地日利润 < 10 万，迭代裁剪拉低均值的上游环节，在达标前提下追求总日利润最大。
 */
function pruneRouteToThreshold(
  ctx: PackerContext,
  targetTicker: string,
  activeRecipes: ReadonlyMap<string, ChainRecipeOption>,
  topoOrder: readonly string[],
  benchmarksById: ReadonlyMap<string, ChainRecipeBenchmark>,
  deadlineMs: number,
): {
  plan: EvaluatedChain;
  pruneReasons: Map<string, ChainNodeStatus>;
} {
  const pruneReasons = new Map<string, ChainNodeStatus>();
  const initialSet = new Set<string>();

  for (const ticker of topoOrder) {
    const ov = ctx.config.overrides[ticker];
    if (ov?.mode === 'buy' && ticker !== targetTicker) {
      pruneReasons.set(ticker, 'bought_manual');
      continue;
    }
    const opt = activeRecipes.get(ticker);
    if (opt === undefined) {
      pruneReasons.set(ticker, 'bought_no_recipe');
      continue;
    }
    const bench = benchmarksById.get(opt.id);
    if (
      bench !== undefined &&
      bench.unpricedTickers.length > 0 &&
      ticker !== targetTicker &&
      ov?.mode !== 'produce'
    ) {
      pruneReasons.set(ticker, 'bought_unpriced');
      continue;
    }
    // 批量预裁剪明显亏损的上游节点（不涉原矿合并且满编即亏），大幅减少阶段 A 迭代次数
    if (
      bench !== undefined &&
      bench.fullBaseDailyProfit <= 0 &&
      ticker !== targetTicker &&
      ov?.mode !== 'produce' &&
      !opt.isExtraction
    ) {
      pruneReasons.set(ticker, 'bought_negative');
      continue;
    }
    initialSet.add(ticker);
  }

  // 仅保留从 targetTicker 出发可达的自产节点
  let currentSet = removeWithCascade(
    targetTicker,
    initialSet,
    activeRecipes,
    [],
    ctx.config.overrides,
  );
  let current = evaluateChainAssignment(
    ctx,
    targetTicker,
    activeRecipes,
    topoOrder,
    benchmarksById,
    currentSet,
  );

  const evalCache = new Map<string, EvaluatedChain>([[setSignature(currentSet), current]]);
  const evaluateSet = (set: Set<string>): EvaluatedChain => {
    const sig = setSignature(set);
    const cached = evalCache.get(sig);
    if (cached !== undefined) {
      return cached;
    }
    const res = evaluateChainAssignment(
      ctx,
      targetTicker,
      activeRecipes,
      topoOrder,
      benchmarksById,
      set,
    );
    evalCache.set(sig, res);
    return res;
  };

  // 构建针对性的候选裁剪动作：按基地利润从低到高排序，仅探测拉低利润/均利的节点与基地（避免 O(N^3) 爆炸）
  const buildTargetedRemovalCandidates = (
    plan: EvaluatedChain,
    phase: 'negative' | 'threshold',
  ): string[][] => {
    const moves: string[][] = [];
    const seenSigs = new Set<string>();
    const currentSig = setSignature(plan.selfProduceSet);

    const addMove = (tickers: string[]) => {
      if (moves.length >= MAX_PRUNE_CANDIDATES_PER_STEP) {
        return;
      }
      const removable = tickers.filter(
        t => t !== targetTicker && ctx.config.overrides[t]?.mode !== 'produce',
      );
      if (removable.length === 0) {
        return;
      }
      const nextSet = removeWithCascade(
        targetTicker,
        plan.selfProduceSet,
        activeRecipes,
        removable,
        ctx.config.overrides,
      );
      const sig = setSignature(nextSet);
      if (sig === currentSig || seenSigs.has(sig)) {
        return;
      }
      seenSigs.add(sig);
      moves.push(removable);
    };

    const sortedBases = [...plan.bases].sort((a, b) => a.dailyProfit - b.dailyProfit);
    for (const base of sortedBases) {
      if (moves.length >= MAX_PRUNE_CANDIDATES_PER_STEP) {
        break;
      }
      // 阶段 A 只查亏损或低于门槛的基地；阶段 B 只有利润低于当前门槛/均利的基地才可能拉高均值
      if (phase === 'negative' && base.dailyProfit > ctx.config.minAvgBaseProfit) {
        continue;
      }
      if (phase === 'threshold' && base.dailyProfit >= ctx.config.minAvgBaseProfit) {
        continue;
      }
      if (!base.producedTickers.includes(targetTicker)) {
        addMove(base.producedTickers);
      }
      const sortedTickers = [...base.producedTickers].sort((a, b) => {
        const pa = benchmarksById.get(activeRecipes.get(a)?.id ?? '')?.fullBaseDailyProfit ?? 0;
        const pb = benchmarksById.get(activeRecipes.get(b)?.id ?? '')?.fullBaseDailyProfit ?? 0;
        return pa - pb;
      });
      for (const t of sortedTickers) {
        addMove([t]);
      }
    }
    return moves;
  };

  // 阶段 A：移除自产不如外购的负贡献上游（删除后总利润不降反升）
  for (let step = 0; step < 12; step++) {
    if (Date.now() > deadlineMs) {
      break;
    }
    const moves = buildTargetedRemovalCandidates(current, 'negative');
    if (moves.length === 0) {
      break;
    }
    let bestMove: { set: Set<string>; plan: EvaluatedChain; gain: number } | undefined;
    for (const move of moves) {
      const nextSet = removeWithCascade(
        targetTicker,
        currentSet,
        activeRecipes,
        move,
        ctx.config.overrides,
      );
      const nextPlan = evaluateSet(nextSet);
      const gain = nextPlan.totalDailyProfit - current.totalDailyProfit;
      if (gain > 1e-2 && (bestMove === undefined || gain > bestMove.gain)) {
        bestMove = { set: nextSet, plan: nextPlan, gain };
      }
    }
    if (bestMove === undefined) {
      break;
    }
    for (const t of currentSet) {
      if (!bestMove.set.has(t)) {
        pruneReasons.set(t, 'bought_negative');
      }
    }
    currentSet = bestMove.set;
    current = bestMove.plan;
  }

  // 阶段 B：满足「全局平均单基地日利润 ≥ minAvgBaseProfit」门槛
  for (let step = 0; step < 15; step++) {
    if (current.meetsProfitThreshold || Date.now() > deadlineMs) {
      break;
    }
    const moves = buildTargetedRemovalCandidates(current, 'threshold');
    if (moves.length === 0) {
      break;
    }

    let bestMeeting: { set: Set<string>; plan: EvaluatedChain } | undefined;
    let bestImproving: { set: Set<string>; plan: EvaluatedChain } | undefined;

    for (const move of moves) {
      const nextSet = removeWithCascade(
        targetTicker,
        currentSet,
        activeRecipes,
        move,
        ctx.config.overrides,
      );
      const nextPlan = evaluateSet(nextSet);

      if (nextPlan.meetsProfitThreshold) {
        if (
          bestMeeting === undefined ||
          nextPlan.totalDailyProfit > bestMeeting.plan.totalDailyProfit + EPS ||
          (Math.abs(nextPlan.totalDailyProfit - bestMeeting.plan.totalDailyProfit) <= EPS &&
            nextPlan.avgBaseProfit > bestMeeting.plan.avgBaseProfit)
        ) {
          bestMeeting = { set: nextSet, plan: nextPlan };
        }
      } else if (nextPlan.avgBaseProfit > current.avgBaseProfit + 1e-2) {
        if (
          bestImproving === undefined ||
          nextPlan.avgBaseProfit > bestImproving.plan.avgBaseProfit + EPS ||
          (Math.abs(nextPlan.avgBaseProfit - bestImproving.plan.avgBaseProfit) <= EPS &&
            nextPlan.totalDailyProfit > bestImproving.plan.totalDailyProfit)
        ) {
          bestImproving = { set: nextSet, plan: nextPlan };
        }
      }
    }

    const chosen = bestMeeting ?? bestImproving;
    if (chosen === undefined) {
      break;
    }
    for (const t of currentSet) {
      if (!chosen.set.has(t)) {
        pruneReasons.set(t, 'bought_low_profit');
      }
    }
    currentSet = chosen.set;
    current = chosen.plan;
  }

  return { plan: current, pruneReasons };
}

function compareEvaluatedPlans(
  a: EvaluatedChain,
  b: EvaluatedChain,
  mode: ChainConfig['mode'],
): number {
  // 1. 达标优先于未达标
  if (a.meetsProfitThreshold !== b.meetsProfitThreshold) {
    return a.meetsProfitThreshold ? 1 : -1;
  }
  // 2. 若都未达标，优先平均单基地利润更高者
  if (!a.meetsProfitThreshold && !b.meetsProfitThreshold) {
    if (Math.abs(a.avgBaseProfit - b.avgBaseProfit) > 1) {
      return a.avgBaseProfit - b.avgBaseProfit;
    }
    return a.totalDailyProfit - b.totalDailyProfit;
  }
  // 3. 均达标时按规划模式排序
  if (mode === 'output') {
    if (Math.abs(a.targetDailyOutput - b.targetDailyOutput) > 1e-3) {
      return a.targetDailyOutput - b.targetDailyOutput;
    }
  }
  if (Math.abs(a.totalDailyProfit - b.totalDailyProfit) > 1) {
    return a.totalDailyProfit - b.totalDailyProfit;
  }
  if (Math.abs(a.avgBaseProfit - b.avgBaseProfit) > 1) {
    return a.avgBaseProfit - b.avgBaseProfit;
  }
  return b.bases.length - a.bases.length;
}

/**
 * 产业链规划主入口：纯函数，给定目录/行情/配置即可同步算出完整产业链方案。
 */
export function planIndustrialChain(params: {
  catalog: readonly FioBuilding[];
  workforceNeeds: readonly WorkforceNeed[];
  extractableResources: ReadonlyMap<string, ExtractableResourceType>;
  economics: ChainEconomics;
  config: ChainConfig;
  selectedRouteId?: string;
}): ChainPlanResult {
  const { catalog, workforceNeeds, extractableResources, economics, config, selectedRouteId } =
    params;
  const targetTicker = config.targetTicker.trim().toUpperCase();
  const ctx = createPackerContext(catalog, workforceNeeds, economics, {
    ...config,
    targetTicker,
  });

  const recipeIndex = buildChainRecipeIndex(catalog, extractableResources, config.extractionFactor);
  const {
    depths: reachableDepths,
    cycles: cyclesDetected,
    expandedOptions,
  } = expandReachableMaterials(targetTicker, recipeIndex, economics, ctx.config.overrides);

  // 只对通过初筛的合理配方跑单基地满编基准（避免像 INC 35+ 烧垃圾配方白算）
  const allBenchmarksByTicker = new Map<string, ChainRecipeBenchmark[]>();
  const nonDominatedByTicker = new Map<string, ChainRecipeBenchmark[]>();
  const benchmarksById = new Map<string, ChainRecipeBenchmark>();
  const unpricedSet = new Set<string>();

  for (const ticker of reachableDepths.keys()) {
    const opts = expandedOptions.get(ticker) ?? recipeIndex.get(ticker) ?? [];
    const benches = opts.map(opt => {
      const bench = benchmarkSingleRecipe(ctx, opt);
      benchmarksById.set(opt.id, bench);
      return bench;
    });
    benches.sort((a, b) => b.fullBaseDailyProfit - a.fullBaseDailyProfit);
    allBenchmarksByTicker.set(ticker, benches);
    nonDominatedByTicker.set(ticker, selectNonDominatedCandidates(ticker, benches, ctx.config));
  }

  const routes = enumerateCandidateRoutes(targetTicker, nonDominatedByTicker, reachableDepths);

  // 时间预算熔断：必定完整评估前 2 条主路线（利润优先 + 产量优先），
  // 其余扰动路线仅在时间预算内评估，彻底杜绝极端复杂配方图导致页面卡死。
  const startedAt = Date.now();
  const evaluatedRoutes: {
    route: (typeof routes)[number];
    plan: EvaluatedChain;
    pruneReasons: Map<string, ChainNodeStatus>;
    summary: ChainRouteSummary;
  }[] = [];

  for (let idx = 0; idx < routes.length; idx++) {
    const route = routes[idx];
    if (
      idx >= 2 &&
      route.id !== selectedRouteId &&
      Date.now() - startedAt > ROUTE_SEARCH_BUDGET_MS
    ) {
      break;
    }
    const pruned = pruneRouteToThreshold(
      ctx,
      targetTicker,
      route.activeRecipes,
      route.topoOrder,
      benchmarksById,
      idx < 2 ? startedAt + 800 : startedAt + ROUTE_SEARCH_BUDGET_MS + 150,
    );
    const recipeMapObj: Record<string, string> = {};
    for (const [t, opt] of route.activeRecipes) {
      recipeMapObj[t] = opt.id;
    }
    const summary: ChainRouteSummary = {
      id: route.id,
      label: route.label,
      recipeMap: recipeMapObj,
      baseCount: pruned.plan.bases.length,
      targetDailyOutput: pruned.plan.targetDailyOutput,
      totalDailyProfit: pruned.plan.totalDailyProfit,
      avgBaseProfit: pruned.plan.avgBaseProfit,
      meetsProfitThreshold: pruned.plan.meetsProfitThreshold,
      minStorageCycleDays: pruned.plan.minStorageCycleDays,
    };
    evaluatedRoutes.push({ route, ...pruned, summary });
  }

  evaluatedRoutes.sort((a, b) => compareEvaluatedPlans(b.plan, a.plan, config.mode));

  const chosen =
    (selectedRouteId !== undefined
      ? evaluatedRoutes.find(x => x.route.id === selectedRouteId)
      : undefined) ?? evaluatedRoutes[0];

  if (chosen === undefined) {
    return {
      targetTicker,
      bases: [],
      nodes: [],
      alternatives: [],
      selectedRouteId: '',
      targetDailyOutput: 0,
      totalDailyProfit: 0,
      avgBaseProfit: 0,
      meetsProfitThreshold: false,
      totalBuildCost: 0,
      paybackDays: undefined,
      minStorageCycleDays: Infinity,
      netPurchases: [],
      workforcePurchases: [],
      netSales: [],
      unpricedTickers: [],
      cyclesDetected,
    };
  }

  const { route, plan, pruneReasons } = chosen;

  // 统计每项物料的归属基地、真实需求、真实产出与外部采销
  const baseKeysByTicker = new Map<string, string[]>();
  const totalChainRecipeInput = new Map<string, number>();
  const totalChainOutput = new Map<string, number>();
  const totalWorkforceNeed = new Map<string, number>();
  const netAcrossChain = new Map<string, number>();

  for (const base of plan.bases) {
    for (const t of base.producedTickers) {
      const list = baseKeysByTicker.get(t) ?? [];
      list.push(base.key);
      baseKeysByTicker.set(t, list);
    }
    for (const g of base.production) {
      for (const line of g.lines) {
        for (const inp of line.option.recipe.Inputs) {
          if (inp.CommodityTicker && inp.Amount > 0) {
            totalChainRecipeInput.set(
              inp.CommodityTicker,
              (totalChainRecipeInput.get(inp.CommodityTicker) ?? 0) +
                inp.Amount * line.dailyBatches,
            );
          }
        }
        for (const out of line.option.recipe.Outputs) {
          if (out.CommodityTicker && out.Amount > 0) {
            totalChainOutput.set(
              out.CommodityTicker,
              (totalChainOutput.get(out.CommodityTicker) ?? 0) + out.Amount * line.dailyBatches,
            );
          }
        }
      }
    }
    for (const [ticker, net] of base.netFlows) {
      netAcrossChain.set(ticker, (netAcrossChain.get(ticker) ?? 0) + net);
    }
    // 记录全链劳动力消耗总量
    for (const [ticker, net] of base.netFlows) {
      if (net < 0) {
        const recipeUse = base.production
          .flatMap(g => g.lines)
          .reduce(
            (s, line) =>
              s +
              line.option.recipe.Inputs.reduce(
                (rs, inp) =>
                  rs + (inp.CommodityTicker === ticker ? inp.Amount * line.dailyBatches : 0),
                0,
              ),
            0,
          );
        const recipeOut = base.production
          .flatMap(g => g.lines)
          .reduce(
            (s, line) =>
              s +
              line.option.recipe.Outputs.reduce(
                (rs, out) =>
                  rs + (out.CommodityTicker === ticker ? out.Amount * line.dailyBatches : 0),
                0,
              ),
            0,
          );
        const wfAmt = Math.max(0, -net - Math.max(0, recipeUse - recipeOut));
        if (wfAmt > EPS) {
          totalWorkforceNeed.set(ticker, (totalWorkforceNeed.get(ticker) ?? 0) + wfAmt);
        }
      }
    }
  }

  // 构建产业链节点列表（包含所有自产节点 + 直接被自产节点消耗的外购物料）
  const activeNodeTickers = new Set<string>([targetTicker, ...plan.selfProduceSet]);
  for (const ticker of plan.selfProduceSet) {
    const opt = route.activeRecipes.get(ticker);
    if (opt === undefined) {
      continue;
    }
    for (const inp of opt.recipe.Inputs) {
      if (inp.CommodityTicker && inp.Amount > 0) {
        activeNodeTickers.add(inp.CommodityTicker);
      }
    }
  }

  const nodes: ChainNodeResult[] = [];
  for (const ticker of activeNodeTickers) {
    const isProduced = plan.selfProduceSet.has(ticker);
    const opt = route.activeRecipes.get(ticker);
    const allCands = allBenchmarksByTicker.get(ticker) ?? [];
    const demand =
      ticker === targetTicker
        ? Math.max(config.targetDailyOutput ?? 0, totalChainRecipeInput.get(ticker) ?? 0)
        : (totalChainRecipeInput.get(ticker) ?? 0);
    const prod = totalChainOutput.get(ticker) ?? 0;
    const surplus = Math.max(0, prod - demand);
    const bought = Math.max(0, demand - prod);

    let status: ChainNodeStatus = 'produced';
    if (!isProduced) {
      status =
        pruneReasons.get(ticker) ??
        (allCands.length === 0 ? 'bought_no_recipe' : 'bought_low_profit');
    }

    if (isProduced && opt !== undefined) {
      const bench = benchmarksById.get(opt.id);
      for (const u of bench?.unpricedTickers ?? []) {
        unpricedSet.add(u);
      }
    } else if (bought > EPS && economics.getBuyPrice(ticker) === undefined) {
      unpricedSet.add(ticker);
    }

    nodes.push({
      ticker,
      depth: route.depths.get(ticker) ?? reachableDepths.get(ticker) ?? 0,
      status,
      selectedRecipeId: isProduced ? opt?.id : undefined,
      selectedBuilding: isProduced ? opt?.building.Ticker : undefined,
      selectedRecipeName: isProduced ? opt?.recipe.RecipeName : undefined,
      candidates: allCands,
      dailyDemand: demand,
      dailyProduced: prod,
      dailySurplus: surplus,
      dailyBought: bought,
      baseKeys: baseKeysByTicker.get(ticker) ?? [],
    });
  }
  nodes.sort((a, b) => {
    if (a.depth !== b.depth) {
      return a.depth - b.depth;
    }
    if (a.status !== b.status && (a.status === 'produced' || b.status === 'produced')) {
      return a.status === 'produced' ? -1 : 1;
    }
    return b.dailyDemand - a.dailyDemand;
  });

  // 汇总净外购（生产原料 vs 劳动力消耗品）与净外销
  const netPurchases: ChainFlowEntry[] = [];
  const workforcePurchases: ChainFlowEntry[] = [];
  const netSales: ChainFlowEntry[] = [];

  const toEntry = (
    ticker: string,
    amount: number,
    side: 'buy' | 'sell',
    isWorkforce: boolean,
  ): ChainFlowEntry => {
    const unitPrice =
      side === 'buy' ? (economics.getBuyPrice(ticker) ?? 0) : (economics.getSellPrice(ticker) ?? 0);
    const mass = economics.getMaterialMass(ticker);
    return {
      ticker,
      dailyAmount: amount,
      unitPrice,
      dailyValue: amount * unitPrice,
      dailyWeight: amount * (mass?.weight ?? 0),
      dailyVolume: amount * (mass?.volume ?? 0),
      isWorkforce,
    };
  };

  for (const [ticker, net] of netAcrossChain) {
    if (net > EPS) {
      netSales.push(toEntry(ticker, net, 'sell', false));
    } else if (net < -EPS) {
      const totalBuy = -net;
      const wfPart = Math.min(totalBuy, totalWorkforceNeed.get(ticker) ?? 0);
      const rawPart = Math.max(0, totalBuy - wfPart);
      if (rawPart > EPS) {
        netPurchases.push(toEntry(ticker, rawPart, 'buy', false));
      }
      if (wfPart > EPS) {
        workforcePurchases.push(toEntry(ticker, wfPart, 'buy', true));
      }
    }
  }

  netPurchases.sort((a, b) => b.dailyValue - a.dailyValue);
  workforcePurchases.sort((a, b) => b.dailyValue - a.dailyValue);
  netSales.sort((a, b) => b.dailyValue - a.dailyValue);

  return {
    targetTicker,
    bases: plan.bases,
    nodes,
    alternatives: evaluatedRoutes.slice(0, 5).map(x => x.summary),
    selectedRouteId: route.id,
    targetDailyOutput: plan.targetDailyOutput,
    totalDailyProfit: plan.totalDailyProfit,
    avgBaseProfit: plan.avgBaseProfit,
    meetsProfitThreshold: plan.meetsProfitThreshold,
    totalBuildCost: plan.totalBuildCost,
    paybackDays:
      plan.totalDailyProfit > 0 && plan.totalBuildCost > 0
        ? plan.totalBuildCost / plan.totalDailyProfit
        : undefined,
    minStorageCycleDays: plan.minStorageCycleDays,
    netPurchases,
    workforcePurchases,
    netSales,
    unpricedTickers: [...unpricedSet].sort(),
    cyclesDetected,
  };
}
