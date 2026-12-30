import type { FioBuilding, FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import type {
  ChainEconomics,
  ChainNodeOverride,
  ChainPlanetConstraints,
  ChainRecipeOption,
  ExtractableResourceMap,
  ExtractableResourceType,
  RecipeRef,
} from './types';

const DAY_MS = 86_400_000;
const CYCLE_SHARE: Record<ExtractableResourceType, number> = {
  MINERAL: 0.5,
  LIQUID: 0.2,
  GASEOUS: 0.25,
};
export const EXTRACTION_BASE_DAILY: Record<ExtractableResourceType, number> = {
  MINERAL: 70,
  LIQUID: 70,
  GASEOUS: 60,
};
/**
 * 规划器启发式阈值（非游戏机制）：多产物配方中，单批产值低于主产物该比例的次要产出
 * 归类为副产物，不作为主产配方优先展开。
 */
const BYPRODUCT_PRIMARY_VALUE_RATIO = 0.5;
/**
 * 规划器启发式阈值（非游戏机制）：候选配方展开预筛时，产值至少达到原料成本该比例的
 * 配方视为可行候选（避免在多配方物料上展开明显严重倒挂的方案）。
 */
const MIN_VIABLE_RECIPE_REVENUE_COST_RATIO = 0.5;
export const RESOURCE_TYPE_TO_BUILDING: Record<ExtractableResourceType, string> = {
  MINERAL: 'EXT',
  LIQUID: 'RIG',
  GASEOUS: 'COL',
};
export const BUILDING_TO_EXT_TYPE: Readonly<Record<string, ExtractableResourceType>> =
  Object.fromEntries(
    Object.entries(RESOURCE_TYPE_TO_BUILDING).map(([k, v]) => [v, k as ExtractableResourceType]),
  );
export const RESOURCE_TYPE_LABELS: Record<ExtractableResourceType, string> = {
  MINERAL: '岩态',
  LIQUID: '液态',
  GASEOUS: '气态',
};

const FALLBACK_GROUPS: readonly [ExtractableResourceType, string][] = [
  ['MINERAL', 'ALO AUO BER BOR CLI CUO FEO GAL HAL LIO LST MAG MG SCR SIO TCO TIO TS ZIR'],
  ['LIQUID', 'BTS H2O HEX LES'],
  ['GASEOUS', 'AMM AR F H HE HE3 N NE O'],
];
const DIGITS_RE = /^\d+$/;
const isResType = (v: string): v is ExtractableResourceType =>
  v === 'MINERAL' || v === 'LIQUID' || v === 'GASEOUS';

export function formatRecipeRef(ref: RecipeRef): string {
  return ref.kind === 'extraction'
    ? `${ref.buildingTicker}#EXT:${ref.resourceTicker}`
    : `${ref.buildingTicker}#${ref.recipeIdx}:${ref.outputTicker}`;
}

export function parseRecipeRef(id: string): RecipeRef | undefined {
  const hashIdx = id.indexOf('#');
  if (hashIdx <= 0) {
    return undefined;
  }
  const buildingTicker = id.slice(0, hashIdx);
  const colonIdx = id.indexOf(':', hashIdx + 1);
  if (colonIdx <= hashIdx + 1 || colonIdx >= id.length - 1) {
    return undefined;
  }
  const mid = id.slice(hashIdx + 1, colonIdx);
  const ticker = id.slice(colonIdx + 1);
  if (mid === 'EXT') {
    return { kind: 'extraction', buildingTicker, resourceTicker: ticker };
  }
  if (DIGITS_RE.test(mid)) {
    return {
      kind: 'production',
      buildingTicker,
      recipeIdx: Number.parseInt(mid, 10),
      outputTicker: ticker,
    };
  }
  return undefined;
}

export const normalizeExtractableResourceTypes = (
  value:
    | ExtractableResourceType
    | readonly ExtractableResourceType[]
    | ReadonlySet<ExtractableResourceType>,
): ExtractableResourceType[] => (typeof value === 'string' ? [value] : [...new Set(value)]);

export function inferExtractableResources(
  planets?: readonly SearchPlanet[],
  categories?: readonly PrunApi.MaterialCategory[],
): Map<string, ExtractableResourceType> {
  const res = new Map<string, ExtractableResourceType>(
    FALLBACK_GROUPS.flatMap(([type, list]) => list.split(' ').map(t => [t, type] as const)),
  );
  for (const cat of categories ?? []) {
    const n = cat.name.toLowerCase();
    const t: ExtractableResourceType | undefined = n.includes('gas')
      ? 'GASEOUS'
      : n.includes('liquid')
        ? 'LIQUID'
        : n.includes('mineral') || n.includes('ore')
          ? 'MINERAL'
          : undefined;
    if (t) {
      for (const m of cat.materials) {
        if (m.resource) {
          res.set(m.ticker, t);
        }
      }
    }
  }
  for (const p of planets ?? []) {
    for (const r of p.resources) {
      if (isResType(r.type)) {
        res.set(r.ticker, r.type);
      }
    }
  }
  res.delete('C');
  return res;
}

export function inferExtractableResourceTypes(
  planets?: readonly SearchPlanet[],
  categories?: readonly PrunApi.MaterialCategory[],
): Map<string, ExtractableResourceType[]> {
  const byP = new Map<string, Set<ExtractableResourceType>>();
  for (const p of planets ?? []) {
    for (const r of p.resources) {
      if (isResType(r.type) && r.ticker !== 'C') {
        const s = byP.get(r.ticker) ?? new Set<ExtractableResourceType>();
        s.add(r.type);
        byP.set(r.ticker, s);
      }
    }
  }
  const out = new Map<string, ExtractableResourceType[]>([...byP].map(([t, s]) => [t, [...s]]));
  for (const [t, type] of inferExtractableResources(planets, categories)) {
    if (t !== 'C' && !out.has(t)) {
      out.set(t, [type]);
    }
  }
  return out;
}

export function buildExtractionRecipe(
  ticker: string,
  resType: ExtractableResourceType,
  factor: number,
): FioRecipe {
  const safe = Number.isFinite(factor) && factor > 0 ? Math.max(1e-4, factor) : 0.01;
  const daily = safe * EXTRACTION_BASE_DAILY[resType];
  const amount = Math.max(1, Math.trunc(Math.ceil(daily * CYCLE_SHARE[resType])));
  return {
    RecipeName: `开采 ${ticker}·${RESOURCE_TYPE_LABELS[resType]} (${Math.round(daily)}/天 · ${Math.round(safe * 100)}%)`,
    DurationMs: Math.max(1, Math.round(amount * (DAY_MS / daily))),
    Inputs: [],
    Outputs: [{ CommodityTicker: ticker, Amount: amount }],
  };
}

export function createExtractionRecipeOption(
  building: FioBuilding,
  ticker: string,
  resType: ExtractableResourceType,
  factor: number,
  id = formatRecipeRef({
    kind: 'extraction',
    buildingTicker: building.Ticker,
    resourceTicker: ticker,
  }),
): ChainRecipeOption {
  const recipe = buildExtractionRecipe(ticker, resType, factor);
  return {
    id,
    outputTicker: ticker,
    building,
    recipe,
    recipeIdx: -1,
    isExtraction: true,
    extractionResourceType: resType,
    expertise: building.Expertise ?? 'RESOURCE_EXTRACTION',
    netOutput: recipe.Outputs[0].Amount,
    isMultiOutput: false,
    isByproduct: false,
    primaryOutputTicker: ticker,
    outputValueShare: 1,
    consumesRawResources: [],
  };
}

export function buildProductionRecipeOptions(
  building: FioBuilding,
  recipe: FioRecipe,
  recipeIdx: number,
  economics?: ChainEconomics,
  extractableResources?: ExtractableResourceMap,
): ChainRecipeOption[] {
  const outs = new Map<string, number>();
  for (const o of recipe.Outputs) {
    if (o.CommodityTicker && o.Amount > 0) {
      outs.set(o.CommodityTicker, (outs.get(o.CommodityTicker) ?? 0) + o.Amount);
    }
  }
  const nets = [...outs]
    .map(([ticker, prod]) => {
      const net =
        prod - recipe.Inputs.reduce((s, x) => s + (x.CommodityTicker === ticker ? x.Amount : 0), 0);
      return { ticker, net, value: Math.max(0, economics?.getSellPrice(ticker) ?? 0) * net };
    })
    .filter(x => x.net > 0);
  if (nets.length === 0) {
    return [];
  }
  const totVal = nets.reduce((s, x) => s + x.value, 0);
  const primary = totVal > 0 ? nets.reduce((a, b) => (b.value > a.value ? b : a)) : nets[0];
  const rawInputs = extractableResources
    ? [
        ...new Set(
          recipe.Inputs.filter(
            x => x.CommodityTicker && x.Amount > 0 && extractableResources.has(x.CommodityTicker),
          ).map(x => x.CommodityTicker),
        ),
      ]
    : [];
  const multi = nets.length > 1;
  return nets.map(e => ({
    id: formatRecipeRef({
      kind: 'production',
      buildingTicker: building.Ticker,
      recipeIdx,
      outputTicker: e.ticker,
    }),
    outputTicker: e.ticker,
    building,
    recipe,
    recipeIdx,
    isExtraction: false,
    expertise: building.Expertise ?? 'GENERAL',
    netOutput: e.net,
    isMultiOutput: multi,
    isByproduct:
      multi &&
      e.ticker !== primary.ticker &&
      (totVal > 0 ? e.value < primary.value * BYPRODUCT_PRIMARY_VALUE_RATIO : true),
    primaryOutputTicker: primary.ticker,
    outputValueShare: multi ? (totVal > 0 ? e.value / totVal : 1 / nets.length) : 1,
    consumesRawResources: rawInputs,
  }));
}

export function buildNonExtRecipes(
  buildings: readonly FioBuilding[],
  econ: ChainEconomics,
): Map<string, { optionId: string; label: string }[]> {
  const map = new Map<string, { optionId: string; label: string }[]>();
  for (const b of buildings) {
    if (b.Ticker in BUILDING_TO_EXT_TYPE || b.Recipes.length === 0) {
      continue;
    }
    const list: { optionId: string; label: string }[] = [];
    for (const [ri, r] of b.Recipes.entries()) {
      const outs = new Map<string, number>();
      for (const o of r.Outputs) {
        if (o.CommodityTicker && o.Amount > 0) {
          outs.set(o.CommodityTicker, (outs.get(o.CommodityTicker) ?? 0) + o.Amount);
        }
      }
      const ranked = [...outs]
        .map(([t, a]) => ({
          t,
          net: a - r.Inputs.reduce((s, x) => s + (x.CommodityTicker === t ? x.Amount : 0), 0),
        }))
        .filter(x => x.net > 0)
        .sort(
          (a, b2) =>
            b2.net * (econ.getSellPrice(b2.t) ?? 0) - a.net * (econ.getSellPrice(a.t) ?? 0),
        );
      for (const [idx, item] of ranked.entries()) {
        list.push({
          optionId: formatRecipeRef({
            kind: 'production',
            buildingTicker: b.Ticker,
            recipeIdx: ri,
            outputTicker: item.t,
          }),
          label: idx === 0 ? r.RecipeName : `${r.RecipeName} [${item.t}]`,
        });
      }
    }
    map.set(b.Ticker, list);
  }
  return map;
}

export function buildChainRecipeIndex(
  catalog: readonly FioBuilding[],
  extractableResources: ExtractableResourceMap,
  extractionFactor: number,
  planetConstraints?: ChainPlanetConstraints,
  economics?: ChainEconomics,
): { index: Map<string, ChainRecipeOption[]>; unavailableTickers: Set<string> } {
  const index = new Map<string, ChainRecipeOption[]>();
  const unavailableTickers = new Set<string>();
  const byT = new Map(catalog.map(b => [b.Ticker, b]));
  const hasFertile = !planetConstraints
    ? true
    : planetConstraints.hasFertilePlanet
      ? planetConstraints.hasFertilePlanet()
      : planetConstraints.resolveSite({
          extractsResources: [],
          hasFarming: true,
          cogcIndustry: 'AGRICULTURE',
        }) !== undefined;
  const push = (opt: ChainRecipeOption) => {
    const l = index.get(opt.outputTicker);
    if (l) {
      l.push(opt);
    } else {
      index.set(opt.outputTicker, [opt]);
    }
  };

  for (const b of catalog) {
    const farm = b.Ticker === 'FRM' || b.Ticker === 'ORC';
    for (const [idx, recipe] of b.Recipes.entries()) {
      if (!Number.isFinite(recipe.DurationMs) || recipe.DurationMs <= 0) {
        continue;
      }
      if (farm && !hasFertile) {
        for (const o of recipe.Outputs) {
          if (o.CommodityTicker && o.Amount > 0) {
            unavailableTickers.add(o.CommodityTicker);
          }
        }
        continue;
      }
      for (const opt of buildProductionRecipeOptions(
        b,
        recipe,
        idx,
        economics,
        extractableResources,
      )) {
        push(opt);
      }
    }
  }

  for (const [ticker, rawTypes] of extractableResources) {
    let any = false;
    let sawBuilding = false;
    for (const rt of normalizeExtractableResourceTypes(rawTypes)) {
      const building = byT.get(RESOURCE_TYPE_TO_BUILDING[rt]);
      if (!building) {
        continue;
      }
      sawBuilding = true;
      let f = extractionFactor;
      if (planetConstraints) {
        if (planetConstraints.hasResource) {
          if (!planetConstraints.hasResource(ticker, rt)) {
            continue;
          }
        } else {
          const site = planetConstraints.resolveSite({
            extractsResources: [ticker],
            resourceTypes: { [ticker]: rt },
            hasFarming: false,
            cogcIndustry: 'RESOURCE_EXTRACTION',
          });
          const sf = site?.resourceFactors[ticker];
          if (!site || sf === undefined || sf <= 0) {
            continue;
          }
          f = sf;
        }
      }
      any = true;
      push(createExtractionRecipeOption(building, ticker, rt, f));
    }
    if (sawBuilding && !any && planetConstraints) {
      unavailableTickers.add(ticker);
    }
  }
  // 存在其他可用配方（如 HYF 替代 FRM，或化工合成替代开采）的物料不得记为无星不可产。
  for (const ticker of index.keys()) {
    unavailableTickers.delete(ticker);
  }
  return { index, unavailableTickers };
}

export function withExtractionFactor(
  option: ChainRecipeOption,
  factor: number | undefined,
): ChainRecipeOption {
  if (
    !option.isExtraction ||
    !option.extractionResourceType ||
    factor === undefined ||
    !Number.isFinite(factor) ||
    factor <= 0
  ) {
    return option;
  }
  const recipe = buildExtractionRecipe(option.outputTicker, option.extractionResourceType, factor);
  return { ...option, recipe, netOutput: recipe.Outputs[0].Amount };
}

export function selectOptionsToExpand(
  ticker: string,
  options: readonly ChainRecipeOption[],
  econ?: ChainEconomics,
  overrides?: Readonly<Record<string, ChainNodeOverride>>,
): ChainRecipeOption[] {
  const ov = overrides?.[ticker];
  if (ov?.mode === 'buy') {
    return [];
  }
  if (ov?.recipeId !== undefined) {
    const exact = options.find(x => x.id === ov.recipeId);
    if (exact) {
      return [exact];
    }
  }
  const nonByp = options.filter(o => !o.isByproduct);
  const pool = nonByp.length > 0 ? nonByp : options;
  if (pool.length <= 4 || !econ) {
    return [...pool];
  }
  const scored = pool.map(opt => {
    let unpriced = false;
    const sum = (items: readonly { CommodityTicker: string; Amount: number }[], buy: boolean) =>
      items.reduce((t, it) => {
        if (!it.CommodityTicker || it.Amount <= 0) {
          return t;
        }
        const p = buy
          ? econ.getBuyPrice(it.CommodityTicker)
          : econ.getSellPrice(it.CommodityTicker);
        if (p === undefined) {
          unpriced = true;
          return t;
        }
        return t + p * it.Amount;
      }, 0);
    const rev = sum(opt.recipe.Outputs, false);
    const cost = sum(opt.recipe.Inputs, true);
    const hrs = Math.max(0.01, opt.recipe.DurationMs / 3_600_000);
    const raw = (rev - cost) / hrs;
    return {
      opt,
      rev,
      cost,
      mph:
        opt.isMultiOutput && opt.outputTicker !== opt.primaryOutputTicker && raw > 0
          ? raw * opt.outputValueShare
          : raw,
      oph: opt.netOutput / hrs,
      unpriced,
    };
  });
  const picked = new Map<string, ChainRecipeOption>(
    scored.filter(s => s.opt.isExtraction).map(s => [s.opt.id, s.opt]),
  );
  const priced = scored.filter(s => !s.unpriced);
  const viable = priced
    .filter(s => s.cost <= 0 || s.rev >= s.cost * MIN_VIABLE_RECIPE_REVENUE_COST_RATIO)
    .sort((a, b) => b.mph - a.mph);
  for (const s of [
    ...viable.slice(0, 6),
    ...[...viable].sort((a, b) => b.oph - a.oph).slice(0, 2),
  ]) {
    picked.set(s.opt.id, s.opt);
  }
  if (picked.size === 0) {
    for (const s of [...(priced.length > 0 ? priced : scored)]
      .sort((a, b) => b.mph - a.mph)
      .slice(0, 3)) {
      picked.set(s.opt.id, s.opt);
    }
  }
  return [...picked.values()];
}

export function expandReachableMaterials(
  targetTickers: string | readonly string[],
  recipeIndex: ReadonlyMap<string, ChainRecipeOption[]>,
  economics?: ChainEconomics,
  overrides?: Readonly<Record<string, ChainNodeOverride>>,
): {
  depths: Map<string, number>;
  cycles: string[];
  expandedOptions: Map<string, ChainRecipeOption[]>;
} {
  const roots = [
    ...new Set(
      (typeof targetTickers === 'string' ? [targetTickers] : targetTickers)
        .map(t => t.trim().toUpperCase())
        .filter(Boolean),
    ),
  ];
  const depths = new Map<string, number>();
  const cycles = new Set<string>();
  const expandedOptions = new Map<string, ChainRecipeOption[]>();
  const visiting = new Set<string>();
  const dfs = (ticker: string, depth: number) => {
    if (visiting.has(ticker)) {
      cycles.add(ticker);
      return;
    }
    const prev = depths.get(ticker);
    if (depth > 12 || (prev !== undefined && prev <= depth)) {
      return;
    }
    depths.set(ticker, depth);
    visiting.add(ticker);
    const opts =
      expandedOptions.get(ticker) ??
      selectOptionsToExpand(ticker, recipeIndex.get(ticker) ?? [], economics, overrides);
    expandedOptions.set(ticker, opts);
    for (const opt of opts) {
      for (const inp of opt.recipe.Inputs) {
        if (inp.CommodityTicker && inp.Amount > 0 && inp.CommodityTicker !== ticker) {
          dfs(inp.CommodityTicker, depth + 1);
        }
      }
    }
    visiting.delete(ticker);
  };
  for (const r of roots) {
    dfs(r, 0);
  }
  return { depths, cycles: [...cycles], expandedOptions };
}
