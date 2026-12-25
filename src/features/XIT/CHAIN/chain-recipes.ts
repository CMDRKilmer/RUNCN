import type { FioBuilding, FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import type {
  ChainEconomics,
  ChainNodeOverride,
  ChainRecipeOption,
  ExtractableResourceType,
} from './chain-types';

const DAY_MS = 86_400_000;

const EXTRACTION_BASE_DAILY: Record<ExtractableResourceType, number> = {
  MINERAL: 70,
  LIQUID: 70,
  GASEOUS: 60,
};

const EXTRACTION_CYCLE_SHARE: Record<ExtractableResourceType, number> = {
  MINERAL: 0.5, // EXT: 12h
  LIQUID: 0.2, // RIG: 4h48m
  GASEOUS: 0.25, // COL: 6h
};

export const RESOURCE_TYPE_TO_BUILDING: Record<ExtractableResourceType, string> = {
  MINERAL: 'EXT',
  LIQUID: 'RIG',
  GASEOUS: 'COL',
};

/**
 * 标准 PrUn 可开采资源兜底表。
 * 实际运行时优先合并 PSEARCH 全宇宙星球索引和游戏内材料分类，保证新资源也能自动识别。
 */
const FALLBACK_EXTRACTABLE_RESOURCES: Record<string, ExtractableResourceType> = {
  // 矿石与矿物 (EXT)
  ALO: 'MINERAL',
  AUO: 'MINERAL',
  BER: 'MINERAL',
  BOR: 'MINERAL',
  CLI: 'MINERAL',
  CUO: 'MINERAL',
  FEO: 'MINERAL',
  GAL: 'MINERAL',
  HAL: 'MINERAL',
  LIO: 'MINERAL',
  LST: 'MINERAL',
  MAG: 'MINERAL',
  MG: 'MINERAL',
  SCR: 'MINERAL',
  SIO: 'MINERAL',
  TCO: 'MINERAL',
  TIO: 'MINERAL',
  TS: 'MINERAL',
  ZIR: 'MINERAL',
  // 液体 (RIG)
  BTS: 'LIQUID',
  H2O: 'LIQUID',
  HEX: 'LIQUID',
  LES: 'LIQUID',
  // 气体 (COL)
  AMM: 'GASEOUS',
  AR: 'GASEOUS',
  F: 'GASEOUS',
  H: 'GASEOUS',
  HE: 'GASEOUS',
  HE3: 'GASEOUS',
  N: 'GASEOUS',
  NE: 'GASEOUS',
  O: 'GASEOUS',
};

export function inferExtractableResources(
  planets?: readonly SearchPlanet[],
  categories?: readonly PrunApi.MaterialCategory[],
): Map<string, ExtractableResourceType> {
  const result = new Map<string, ExtractableResourceType>(
    Object.entries(FALLBACK_EXTRACTABLE_RESOURCES),
  );

  // 1. 游戏内材料分类补充（精确识别 mat.resource === true）
  for (const cat of categories ?? []) {
    const name = cat.name.toLowerCase();
    let inferred: ExtractableResourceType | undefined;
    if (name.includes('gas')) {
      inferred = 'GASEOUS';
    } else if (name.includes('liquid')) {
      inferred = 'LIQUID';
    } else if (name.includes('mineral') || name.includes('ore')) {
      inferred = 'MINERAL';
    }
    if (inferred === undefined) {
      continue;
    }
    for (const mat of cat.materials) {
      if (mat.resource) {
        result.set(mat.ticker, inferred);
      }
    }
  }

  // 2. PSEARCH 全宇宙星球索引（权威矿藏类型，覆盖所有兜底）
  for (const planet of planets ?? []) {
    for (const res of planet.resources) {
      if (res.type === 'MINERAL' || res.type === 'LIQUID' || res.type === 'GASEOUS') {
        result.set(res.ticker, res.type);
      }
    }
  }

  return result;
}

export function buildExtractionRecipe(
  ticker: string,
  resourceType: ExtractableResourceType,
  factor: number,
): FioRecipe {
  const safeFactor = Math.max(0.01, factor);
  const dailyExtraction = safeFactor * EXTRACTION_BASE_DAILY[resourceType];
  const share = EXTRACTION_CYCLE_SHARE[resourceType];
  const amount = Math.max(1, Math.trunc(Math.ceil(dailyExtraction * share)));
  const durationMs = Math.max(1, Math.round(amount * (DAY_MS / dailyExtraction)));
  return {
    RecipeName: `开采 ${ticker} (${Math.round(safeFactor * 100)}%)`,
    DurationMs: durationMs,
    Inputs: [],
    Outputs: [{ CommodityTicker: ticker, Amount: amount }],
  };
}

export function buildChainRecipeIndex(
  catalog: readonly FioBuilding[],
  extractableResources: ReadonlyMap<string, ExtractableResourceType>,
  extractionFactor: number,
): Map<string, ChainRecipeOption[]> {
  const index = new Map<string, ChainRecipeOption[]>();
  const buildingByTicker = new Map<string, FioBuilding>();
  for (const b of catalog) {
    buildingByTicker.set(b.Ticker, b);
  }

  function pushOption(option: ChainRecipeOption) {
    const list = index.get(option.outputTicker) ?? [];
    list.push(option);
    index.set(option.outputTicker, list);
  }

  // 1. 常规 FIO 生产配方
  for (const building of catalog) {
    for (const [recipeIdx, recipe] of building.Recipes.entries()) {
      if (!Number.isFinite(recipe.DurationMs) || recipe.DurationMs <= 0) {
        continue;
      }
      const outputs = new Map<string, number>();
      for (const item of recipe.Outputs) {
        if (item.CommodityTicker && item.Amount > 0) {
          outputs.set(item.CommodityTicker, (outputs.get(item.CommodityTicker) ?? 0) + item.Amount);
        }
      }
      const rawInputs = [
        ...new Set(
          recipe.Inputs.filter(
            x => x.CommodityTicker && x.Amount > 0 && extractableResources.has(x.CommodityTicker),
          ).map(x => x.CommodityTicker),
        ),
      ];
      for (const [outputTicker, produced] of outputs) {
        const ownInput = recipe.Inputs.reduce(
          (sum, x) => sum + (x.CommodityTicker === outputTicker ? x.Amount : 0),
          0,
        );
        const netOutput = produced - ownInput;
        if (netOutput <= 0) {
          continue;
        }
        pushOption({
          id: `${building.Ticker}#${recipeIdx}:${outputTicker}`,
          outputTicker,
          building,
          recipe,
          recipeIdx,
          isExtraction: false,
          expertise: building.Expertise ?? 'GENERAL',
          netOutput,
          consumesRawResources: rawInputs,
        });
      }
    }
  }

  // 2. 开采类虚拟配方（EXT / RIG / COL）
  for (const [ticker, resType] of extractableResources) {
    const buildingTicker = RESOURCE_TYPE_TO_BUILDING[resType];
    const building = buildingByTicker.get(buildingTicker);
    if (building === undefined) {
      continue;
    }
    const recipe = buildExtractionRecipe(ticker, resType, extractionFactor);
    const amount = recipe.Outputs[0].Amount;
    pushOption({
      id: `${buildingTicker}#EXT:${ticker}`,
      outputTicker: ticker,
      building,
      recipe,
      recipeIdx: -1,
      isExtraction: true,
      extractionResourceType: resType,
      expertise: building.Expertise ?? 'RESOURCE_EXTRACTION',
      netOutput: amount,
      consumesRawResources: [],
    });
  }

  return index;
}

function quickBatchScore(
  option: ChainRecipeOption,
  economics: ChainEconomics,
): { revenue: number; inputCost: number; marginPerHour: number; outputPerHour: number } {
  let revenue = 0;
  let inputCost = 0;
  for (const out of option.recipe.Outputs) {
    if (out.CommodityTicker && out.Amount > 0) {
      revenue += (economics.getSellPrice(out.CommodityTicker) ?? 0) * out.Amount;
    }
  }
  for (const inp of option.recipe.Inputs) {
    if (inp.CommodityTicker && inp.Amount > 0) {
      inputCost += (economics.getBuyPrice(inp.CommodityTicker) ?? 0) * inp.Amount;
    }
  }
  const hours = Math.max(0.01, option.recipe.DurationMs / 3_600_000);
  return {
    revenue,
    inputCost,
    marginPerHour: (revenue - inputCost) / hours,
    outputPerHour: option.netOutput / hours,
  };
}

/**
 * 过滤掉像焚化炉(INC)拿昂贵成品烧碳这类明显极端亏损的冗余配方分支，
 * 避免递归展开时把全宇宙 250+ 无关物料全部拖入配方图导致卡顿。
 */
function selectOptionsToExpand(
  ticker: string,
  options: readonly ChainRecipeOption[],
  economics?: ChainEconomics,
  overrides?: Readonly<Record<string, ChainNodeOverride>>,
): ChainRecipeOption[] {
  const ov = overrides?.[ticker];
  if (ov?.mode === 'buy') {
    return [];
  }
  if (ov?.recipeId !== undefined) {
    const exact = options.find(x => x.id === ov.recipeId);
    return exact !== undefined ? [exact] : [];
  }
  if (options.length <= 4 || economics === undefined) {
    return [...options];
  }

  const scored = options.map(opt => ({
    opt,
    ...quickBatchScore(opt, economics),
  }));

  const picked = new Map<string, ChainRecipeOption>();
  const keep = (opt: ChainRecipeOption) => picked.set(opt.id, opt);

  // 1. 开采配方始终保留
  for (const s of scored) {
    if (s.opt.isExtraction) {
      keep(s.opt);
    }
  }

  // 2. 毛利为正或不过度亏损（产出市价 ≥ 原料成本 50%）的合理配方，按时均毛利取前 6
  const viable = scored
    .filter(s => s.inputCost <= 0 || s.revenue >= s.inputCost * 0.5)
    .sort((a, b) => b.marginPerHour - a.marginPerHour);
  for (const s of viable.slice(0, 6)) {
    keep(s.opt);
  }

  // 3. 合理配方中时均产量最高的保留前 2（支撑「产量最大」模式）
  const byOutput = [...viable].sort((a, b) => b.outputPerHour - a.outputPerHour);
  for (const s of byOutput.slice(0, 2)) {
    keep(s.opt);
  }

  // 4. 若全都不满足 50% 门槛（例如行情倒挂），至少保留时均毛利最靠前的 3 个
  if (picked.size === 0) {
    const fallback = [...scored].sort((a, b) => b.marginPerHour - a.marginPerHour);
    for (const s of fallback.slice(0, 3)) {
      keep(s.opt);
    }
  }

  return [...picked.values()];
}

/**
 * 从目标产物递归展开合理可达物料与有向依赖（带环检测与极端亏损分支防爆裁剪）。
 */
export function expandReachableMaterials(
  targetTicker: string,
  recipeIndex: ReadonlyMap<string, ChainRecipeOption[]>,
  economics?: ChainEconomics,
  overrides?: Readonly<Record<string, ChainNodeOverride>>,
): {
  depths: Map<string, number>;
  cycles: string[];
  expandedOptions: Map<string, ChainRecipeOption[]>;
} {
  const depths = new Map<string, number>();
  const cycles = new Set<string>();
  const expandedOptions = new Map<string, ChainRecipeOption[]>();
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function dfs(ticker: string, depth: number) {
    const prevDepth = depths.get(ticker);
    if (prevDepth === undefined || depth < prevDepth) {
      depths.set(ticker, depth);
    }
    if (visiting.has(ticker)) {
      cycles.add(ticker);
      return;
    }
    if (visited.has(ticker) || depth > 12) {
      return;
    }
    visiting.add(ticker);
    const allOpts = recipeIndex.get(ticker) ?? [];
    const options = selectOptionsToExpand(ticker, allOpts, economics, overrides);
    expandedOptions.set(ticker, options);
    for (const opt of options) {
      for (const inp of opt.recipe.Inputs) {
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
  return { depths, cycles: [...cycles], expandedOptions };
}
