import { COGC_PROGRAM_LABELS } from '@src/core/cogc-programs';
import { EXPERT_BONUSES, EXPERTISE_LABELS } from '@src/core/experts';
import type { TickerPriceInfo } from '@src/infrastructure/fio/cx';
import { fixed0, fixed1, percent0, percent1 } from '@src/utils/format';
import { BUILDING_NAMES_ZH } from '@src/features/XIT/PLAN/building-names-zh';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import {
  calcRequiredPermits,
  HQ_BONUSES,
  planEfficiencyBreakdown,
} from '@src/features/XIT/PLAN/plan-production';
import type { PlanetDetail, SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import {
  calcBuildingCogcFactor,
  calcChainEfficiencyBreakdown,
  computeGroupRecipeRatios,
  isWorkforceCogc,
  resolveConfigAddedPermits,
  WORKFORCE_COGC_CODES,
} from './chain-packer';
import { calcNetFlowProfits } from './chain-planner';
import { estimateResourceFactor, getPlanetActiveCogcIndustries } from './chain-planets';
import {
  EXTRACTION_BASE_DAILY,
  RESOURCE_TYPE_LABELS,
  RESOURCE_TYPE_TO_BUILDING,
} from './chain-recipes';
import {
  DEFAULT_CHAIN_QUEUE_SLOTS,
  MAX_BASE_AREA,
  type ChainBaseManualEdit,
  type ChainBaseProductionGroup,
  type ChainBaseRealEvaluation,
  type ChainConfig,
  type ChainEconomics,
  type ChainFlowEntry,
  type ChainManualProductionGroup,
  type ChainMarketLiquidity,
  type ChainMarketStatus,
  type ChainNodeStatus,
  type ChainPlanetCandidate,
  type ChainPlanResult,
  type ChainPlannedBase,
  type ChainPriceMode,
  type ChainRecipeBenchmark,
  type ChainTerminalTarget,
  type ExtractableResourceMap,
  type ExtractableResourceType,
} from './chain-types';

export type Tone = 'good' | 'warn' | 'danger' | 'accent' | 'neutral';
export interface PillItem {
  text: string;
  tone?: Tone;
  title?: string;
}
export interface ProdRowView {
  key: string;
  gi: number;
  li: number;
  bldg: string;
  count: number;
  lineCount: number;
  optionId: string;
  outputTicker: string;
  recipeName: string;
  isByproduct: boolean;
  ratioPart: number;
  ratioText: string;
  ratioTitle: string;
  orderShare?: number;
  dailyNetOutput?: number;
  requiredDailyOutput?: number;
}

const toOpts = (pairs: readonly [string, string][]) =>
  pairs.map(([value, label]) => ({ value, label }));
export const HAB_TICKERS = ['HB1', 'HB2', 'HB3', 'HB4', 'HB5', 'HBB', 'HBC', 'HBM', 'HBL'] as const;
export const MODE_OPTIONS = toOpts([
  ['profit', '利润最大（默认）'],
  ['output', '产量最大'],
]);
export const PLAN_MODE_OPTIONS = toOpts([
  ['new', '规划模式（新基地）'],
  ['retrofit', '改造模式（现有基地）'],
]);
export const MARKET_SHARE_OPTIONS = toOpts([
  ['0.2', '20% 日成交'],
  ['0.3', '30% 日成交'],
  ['0.5', '50% 日成交（默认）'],
  ['0.8', '80% 日成交'],
  ['1', '100% 日成交'],
  ['0', '不限（忽略市场）'],
]);
export const PRICE_MODE_OPTIONS = toOpts([
  ['DEFAULT', '跟随默认（7日优先）'],
  ['VWAP7D', '7 日均价'],
  ['VWAP30D', '30 日均价'],
  ['AVG', '日均价'],
  ['ASK', '实时卖一 (ASK)'],
  ['BID', '实时买一 (BID)'],
  ['ASK_BID', '买一/卖一（保守）'],
]);
export const COGC_EDIT_OPTIONS = [
  { value: '', label: '无 CoGC' },
  ...Object.entries(EXPERTISE_LABELS).map(([value, l]) => ({ value, label: `${l} (+25%)` })),
  ...WORKFORCE_COGC_CODES.map(value => ({
    value,
    label: `教育：${COGC_PROGRAM_LABELS[value] ?? value} (+10%)`,
  })),
];
export const BUILDING_TO_EXT_TYPE: Readonly<Record<string, ExtractableResourceType>> =
  Object.fromEntries(
    Object.entries(RESOURCE_TYPE_TO_BUILDING).map(([k, v]) => [v, k as ExtractableResourceType]),
  );
export const NODE_STATUS_META: Readonly<Record<ChainNodeStatus, { text: string; tone: Tone }>> = {
  produced: { text: '自产', tone: 'good' },
  bought_low_profit: { text: '外购（低于最低利润已剪枝）', tone: 'warn' },
  bought_small_demand: { text: '外购（需求量小）', tone: 'warn' },
  bought_negative: { text: '外购（自产亏损）', tone: 'danger' },
  bought_no_recipe: { text: '外购（无配方）', tone: 'neutral' },
  bought_no_planet: { text: '外购（当前筛选无含矿/可耕星）', tone: 'warn' },
  bought_manual: { text: '外购（手动锁定）', tone: 'neutral' },
  bought_unpriced: { text: '外购（缺价）', tone: 'warn' },
};

export const clampInt = (raw: unknown, min: number, max: number, fb: number) => {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fb;
};
export const nonNeg = (v: number | undefined) =>
  v !== undefined && Number.isFinite(v) ? Math.max(0, v) : 0;
export const fmtProfit = (v: number) => {
  if (!Number.isFinite(v)) {
    return '—';
  }
  const n = Math.abs(v) < 0.5 ? 0 : v;
  return `${n > 0 ? '+' : ''}${fixed0(n)}`;
};
export const fmtMatQty = (v: number) =>
  Math.abs(v - Math.round(v)) < 1e-6 ? fixed0(v) : fixed1(v);
export const fmtMaterialBag = (bag: Readonly<Record<string, number>> | undefined): string => {
  const items = Object.entries(bag ?? {})
    .filter(([, v]) => Math.abs(v) >= 1e-6)
    .sort(([a], [b]) => a.localeCompare(b));
  return items.length > 0
    ? items.map(([ticker, amount]) => `${ticker}×${fmtMatQty(amount)}`).join('、')
    : '无';
};
export const fmtDays = (d: number | undefined) =>
  d !== undefined && Number.isFinite(d) ? `${fixed1(d)} 天` : '∞';
export const expName = (c: string) => EXPERTISE_LABELS[c] ?? (c === 'GENERAL' ? '通用' : c);
export const cogcShortName = (c: string) =>
  isWorkforceCogc(c) ? `教育 ${COGC_PROGRAM_LABELS[c] ?? c}` : expName(c);
export const bldgLabel = (t: string) => (BUILDING_NAMES_ZH[t] ? `${t} ${BUILDING_NAMES_ZH[t]}` : t);
export const mktTone = (s?: ChainMarketStatus): Tone =>
  s === 'ok' ? 'good' : s === 'tight' ? 'warn' : s === 'overload' ? 'danger' : 'neutral';

export function fmtHqSummary(hq: ChainConfig['companyHq'], addedPermits = 1): string {
  if (!hq) {
    return '未检测到总部';
  }
  const f = hq.faction ?? 'OUT';
  const safeAdded = Math.max(0, Math.floor(addedPermits));
  const parts = Object.entries(HQ_BONUSES[f] ?? {})
    .filter(([, r]) => r !== undefined && r > 0)
    .map(
      ([i]) =>
        [
          i,
          planEfficiencyBreakdown(i, {}, '', { companyHq: hq, addedPermits: safeAdded }).companyHq,
        ] as const,
    )
    .filter(([, e]) => e > 1 + 1e-6)
    .map(([i, e]) => `${expName(i)} +${percent1(e - 1)}`);
  return parts.length > 0 ? `${f} · ${parts.join(' / ')}` : `${f} · 无行业加成`;
}

const numOr = (v: number | null | undefined, pos: boolean) =>
  typeof v === 'number' && Number.isFinite(v) && (pos ? v > 0 : v >= 0) ? v : undefined;
const addOpt = (a: number | undefined, b: number | undefined) =>
  b !== undefined ? (a ?? 0) + b : a;
const pickPrice = (i: TickerPriceInfo | undefined, mode: ChainPriceMode, side: 'buy' | 'sell') => {
  if (!i) {
    return undefined;
  }
  // 与 FIN 的 getPrice 保持同口径：DEFAULT 走 nullish 回退链，0 是有效报价不再跳过。
  const p = (v: number | null | undefined, pos = false) => numOr(v, pos);
  if (mode === 'DEFAULT') {
    return p(i.VWAP7D) ?? p(i.VWAP30D) ?? p(i.PriceAverage) ?? p(i.Ask) ?? p(i.Bid);
  }
  if (mode === 'ASK_BID') {
    return p(side === 'buy' ? i.Ask : i.Bid) ?? p(i.VWAP7D) ?? p(i.VWAP30D) ?? p(i.PriceAverage);
  }
  return p(
    { ASK: i.Ask, BID: i.Bid, AVG: i.PriceAverage, VWAP7D: i.VWAP7D, VWAP30D: i.VWAP30D }[mode],
  );
};

const pickFallbackPrice = (
  i: TickerPriceInfo | undefined,
  mode: ChainPriceMode,
  side: 'buy' | 'sell',
) => {
  if (!i) {
    return undefined;
  }
  const p = (v: number | null | undefined, pos = false) => numOr(v, pos);
  if (mode === 'BID' || (mode === 'ASK_BID' && side === 'sell')) {
    return p(i.VWAP7D) ?? p(i.VWAP30D) ?? p(i.PriceAverage) ?? p(i.Bid);
  }
  if (mode === 'ASK' || (mode === 'ASK_BID' && side === 'buy')) {
    return p(i.VWAP7D) ?? p(i.VWAP30D) ?? p(i.PriceAverage) ?? p(i.Ask);
  }
  return pickPrice(i, 'DEFAULT', side);
};

export function createChainEconomics(
  cxPrices: Map<string, Map<string, TickerPriceInfo>> | undefined,
  cxCode: string,
  mode: ChainPriceMode,
  ignored: ReadonlySet<string>,
  mm: ReadonlySet<string>,
  massMap: ReadonlyMap<string, { weight: number; volume: number }>,
): ChainEconomics {
  const cxMap = cxPrices?.get(cxCode);
  const uniMap = cxPrices?.get('UNIVERSE');
  const pc = {
    buy: new Map<string, number | undefined>(),
    sell: new Map<string, number | undefined>(),
  };
  const lc = new Map<string, ChainMarketLiquidity | undefined>();
  const get = (m: Map<string, TickerPriceInfo> | undefined, t: string, u: string) =>
    m?.get(u) ?? m?.get(t);
  const price = (t: string, side: 'buy' | 'sell') => {
    const u = t.toUpperCase();
    if (pc[side].has(u)) {
      return pc[side].get(u);
    }
    const loc = get(cxMap, t, u);
    const uni = get(uniMap, t, u);
    const val = ignored.has(u)
      ? 0
      : mm.has(u)
        ? (numOr(loc?.MMBuy, true) ??
          numOr(uni?.MMBuy, true) ??
          pickPrice(loc, 'DEFAULT', side) ??
          pickPrice(uni, 'DEFAULT', side))
        : (pickPrice(loc, mode, side) ??
          pickFallbackPrice(loc, mode, side) ??
          pickPrice(uni, mode, side) ??
          pickFallbackPrice(uni, mode, side));
    pc[side].set(u, val);
    return val;
  };
  const liq = (t: string): ChainMarketLiquidity | undefined => {
    const u = t.toUpperCase();
    if (lc.has(u)) {
      return lc.get(u);
    }
    const maps = !cxPrices
      ? []
      : cxCode === 'UNIVERSE'
        ? [...cxPrices.entries()].filter(([c]) => c !== 'UNIVERSE').map(([, m]) => m)
        : cxMap
          ? [cxMap]
          : [];
    let d7: number | undefined;
    let d30: number | undefined;
    let daily: number | undefined;
    let dem: number | undefined;
    let sup: number | undefined;
    let mmBuy = false;
    for (const m of maps) {
      const info = get(m, t, u);
      if (!info) {
        continue;
      }
      const t7 = numOr(info.Traded7D, false);
      const v7 = numOr(info.AverageTraded7D, false) ?? (t7 !== undefined ? t7 / 7 : undefined);
      const t30 = numOr(info.Traded30D, false);
      const v30 = numOr(info.AverageTraded30D, false) ?? (t30 !== undefined ? t30 / 30 : undefined);
      d7 = addOpt(d7, v7);
      d30 = addOpt(d30, v30);
      daily = addOpt(daily, v7 !== undefined && v7 > 0 ? v7 : (v30 ?? v7));
      dem = addOpt(dem, numOr(info.Demand, false));
      sup = addOpt(sup, numOr(info.Supply, false));
      mmBuy = mmBuy || numOr(info.MMBuy, true) !== undefined;
    }
    const res =
      daily !== undefined || dem !== undefined || sup !== undefined || mmBuy
        ? {
            dailyTraded7D: d7,
            dailyTraded30D: d30,
            dailyMarketVolume: daily,
            orderBookDemand: dem,
            orderBookSupply: sup,
            hasMmBuy: mmBuy,
          }
        : undefined;
    lc.set(u, res);
    return res;
  };
  return {
    getBuyPrice: t => price(t, 'buy'),
    getSellPrice: t => price(t, 'sell'),
    getMaterialMass: t => massMap.get(t) ?? massMap.get(t.toUpperCase()),
    getMarketLiquidity: liq,
  };
}

export const cloneBaseEdit = (e: ChainBaseManualEdit): ChainBaseManualEdit => ({
  ...(e.productionGroups
    ? {
        productionGroups: e.productionGroups.map(g => ({
          ...g,
          lines: g.lines.map(l => ({ ...l })),
        })),
      }
    : {}),
  ...(e.buildingCounts ? { buildingCounts: { ...e.buildingCounts } } : {}),
  ...(e.recipeRatios ? { recipeRatios: { ...e.recipeRatios } } : {}),
  ...(e.housingCounts ? { housingCounts: { ...e.housingCounts } } : {}),
  ...(e.stoCount !== undefined ? { stoCount: e.stoCount } : {}),
  ...(e.cogcIndustry !== undefined ? { cogcIndustry: e.cogcIndustry } : {}),
  ...(e.experts ? { experts: { ...e.experts } } : {}),
});

export function snapshotGroups(
  base: ChainPlannedBase,
  edit?: ChainBaseManualEdit,
): ChainManualProductionGroup[] {
  if (edit?.productionGroups) {
    return edit.productionGroups.map(g => ({ ...g, lines: g.lines.map(l => ({ ...l })) }));
  }
  return base.production.map(g => {
    const auto = computeGroupRecipeRatios(g.lines, DEFAULT_CHAIN_QUEUE_SLOTS);
    return {
      buildingTicker: g.building.Ticker,
      count: edit?.buildingCounts?.[g.building.Ticker] ?? g.count,
      lines: g.lines.map((l, i) => ({
        optionId: l.option.id,
        ratio: edit?.recipeRatios?.[l.option.id] ?? auto[i] ?? 1,
      })),
    };
  });
}

const fmtRatio = (ratios: number[], i: number, share?: number) => {
  const tot = ratios.reduce((s, c) => s + c, 0);
  return ratios.length <= 1
    ? { text: '100%', title: '单一配方，占全部产能 100%' }
    : {
        text:
          tot > 0
            ? `${ratios[i]}/${tot}${share !== undefined ? ` (${percent0(share)})` : ''}`
            : '0%',
        title: `队列配比 ${ratios.join(':')}（占 ${ratios[i]}/${tot} 批）${share !== undefined ? `，工时 ${percent0(share)}` : ''}`,
      };
};

export function buildProdRows(
  base: ChainPlannedBase,
  isEd: boolean,
  edit?: ChainBaseManualEdit,
): ProdRowView[] {
  const groups = isEd
    ? snapshotGroups(base, edit).map(g => ({
        bldg: g.buildingTicker,
        count: g.count,
        src: base.production.find(p => p.building.Ticker === g.buildingTicker),
        lines: g.lines.map(l => ({
          id: l.optionId,
          ratio: clampInt(l.ratio, 0, DEFAULT_CHAIN_QUEUE_SLOTS, 0),
        })),
      }))
    : base.production.map(g => {
        const auto = computeGroupRecipeRatios(g.lines, DEFAULT_CHAIN_QUEUE_SLOTS);
        const editGroup = edit?.productionGroups?.find(
          eg => eg.buildingTicker === g.building.Ticker,
        );
        return {
          bldg: g.building.Ticker,
          count: g.count,
          src: g,
          lines: g.lines.map((l, i) => ({
            id: l.option.id,
            ratio: clampInt(
              editGroup?.lines.find(el => el.optionId === l.option.id)?.ratio ??
                edit?.recipeRatios?.[l.option.id] ??
                auto[i],
              0,
              DEFAULT_CHAIN_QUEUE_SLOTS,
              1,
            ),
          })),
        };
      });
  return groups.flatMap((g, gi) => {
    const ratios = g.lines.map(l => l.ratio);
    return g.lines.map((l, li) => {
      const m = g.src?.lines.find(el => el.option.id === l.id);
      const col = l.id.lastIndexOf(':');
      const r = fmtRatio(ratios, li, isEd ? undefined : m?.orderShare);
      return {
        key: `${isEd ? 'e' : 'v'}-${g.bldg}-${gi}-${l.id}-${li}`,
        gi,
        li,
        bldg: g.bldg,
        count: g.count,
        lineCount: g.lines.length,
        optionId: l.id,
        outputTicker: m?.option.outputTicker ?? (col >= 0 ? l.id.slice(col + 1) : ''),
        recipeName: m?.option.recipe.RecipeName ?? '',
        isByproduct: m?.option.isByproduct ?? false,
        ratioPart: ratios[li] ?? 1,
        ratioText: r.text,
        ratioTitle: r.title,
        orderShare: m?.orderShare,
        dailyNetOutput: m?.dailyNetOutput,
        requiredDailyOutput: m?.requiredDailyOutput,
      };
    });
  });
}

export function buildNonExtRecipes(buildings: readonly FioBuilding[], econ: ChainEconomics) {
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
          optionId: `${b.Ticker}#${ri}:${item.t}`,
          label: idx === 0 ? r.RecipeName : `${r.RecipeName} [${item.t}]`,
        });
      }
    }
    map.set(b.Ticker, list);
  }
  return map;
}

export function buildExtRecipes(
  ticker: string,
  extractable: ExtractableResourceMap,
  planet?: SearchPlanet,
  detail?: PlanetDetail,
  env?: PlanetEnvironment,
) {
  const extType = BUILDING_TO_EXT_TYPE[ticker];
  if (!extType) {
    return [];
  }
  const onP: { optionId: string; label: string; f: number }[] = [];
  const rest: { optionId: string; label: string }[] = [];
  const sl = RESOURCE_TYPE_LABELS[extType];
  for (const [rt, raw] of extractable) {
    const ok =
      typeof raw === 'string'
        ? raw === extType
        : raw instanceof Set
          ? raw.has(extType)
          : (raw as readonly ExtractableResourceType[]).includes(extType);
    if (!ok) {
      continue;
    }
    const optionId = `${ticker}#EXT:${rt}`;
    const f = planet ? estimateResourceFactor(planet, rt, detail, env, extType) : undefined;
    if (f !== undefined && f > 0) {
      onP.push({
        optionId,
        label: `开采 ${rt}·${sl} (${Math.round(f * EXTRACTION_BASE_DAILY[extType])}/天 · ${percent0(f)} · 本星)`,
        f,
      });
    } else {
      rest.push({ optionId, label: `开采 ${rt}·${sl}` });
    }
  }
  return [
    ...onP.sort((a, b) => b.f - a.f).map(({ optionId, label }) => ({ optionId, label })),
    ...rest.sort((a, b) => a.optionId.localeCompare(b.optionId)),
  ];
}

export const isDualInd = (
  b: ChainPlannedBase,
  bldMap: ReadonlyMap<string, FioBuilding>,
  edit?: ChainBaseManualEdit,
) =>
  edit?.productionGroups
    ? new Set(
        edit.productionGroups
          .filter(g => g.count > 0)
          .map(g => bldMap.get(g.buildingTicker)?.Expertise)
          .filter(e => e && e !== 'GENERAL'),
      ).size > 1
    : b.isHybridMining || b.industries.filter(i => i && i !== 'GENERAL').length > 1;

export function cogcOptionsFor(
  b: ChainPlannedBase,
  bldMap: ReadonlyMap<string, FioBuilding>,
  planet?: SearchPlanet,
  env?: PlanetEnvironment,
  edit?: ChainBaseManualEdit,
  liveCogcPrograms?: readonly string[],
  retrofitMode = false,
) {
  if ((!retrofitMode && !isDualInd(b, bldMap, edit)) || !planet) {
    return COGC_EDIT_OPTIONS;
  }
  const ex = getPlanetActiveCogcIndustries(planet, env, liveCogcPrograms);
  const rawCur = edit?.cogcIndustry ?? b.cogcIndustry;
  const cur = rawCur === 'GENERAL' ? '' : rawCur;
  if (retrofitMode) {
    const opts =
      ex.length > 0
        ? ex.map(c => ({
            value: c,
            label: isWorkforceCogc(c)
              ? `教育：${COGC_PROGRAM_LABELS[c] ?? c} (+10% · 现有基地固定)`
              : `${expName(c)} (+25% · 现有基地固定)`,
          }))
        : [{ value: '', label: '无 CoGC（该现有基地无生效 CoGC）' }];
    if (cur && !ex.includes(cur)) {
      opts.unshift({
        value: cur,
        label: `${cogcShortName(cur)}（落星无此 CoGC，未生效）`,
      });
    } else if (cur === '' && ex.length > 0) {
      opts.unshift({ value: '', label: '无 CoGC' });
    }
    return opts;
  }
  const opts = [
    { value: '', label: ex.length === 0 ? '无 CoGC（该星无可用 CoGC）' : '无 CoGC' },
    ...ex.map(c => ({
      value: c,
      label: isWorkforceCogc(c)
        ? `教育：${COGC_PROGRAM_LABELS[c] ?? c} (+10% · 本星现有)`
        : `${expName(c)} (+25% · 本星现有)`,
    })),
  ];
  if (cur && !ex.includes(cur)) {
    opts.splice(1, 0, {
      value: cur,
      label: `${cogcShortName(cur)}（落星无此 CoGC，未生效）`,
    });
  }
  return opts;
}

export const expertIndsFor = (
  b: ChainPlannedBase,
  bldMap: ReadonlyMap<string, FioBuilding>,
  edit?: ChainBaseManualEdit,
) => [
  ...new Set(
    [
      ...(edit?.productionGroups
        ? edit.productionGroups
            .filter(g => g.count > 0)
            .map(g => bldMap.get(g.buildingTicker)?.Expertise)
        : b.industries),
      !isWorkforceCogc(edit?.cogcIndustry ?? b.cogcIndustry)
        ? (edit?.cogcIndustry ?? b.cogcIndustry)
        : '',
      ...Object.keys(edit?.experts ?? b.experts),
    ].filter((i): i is string => Boolean(i) && i !== 'GENERAL'),
  ),
];

export function buildBonusPills(
  base: ChainPlannedBase,
  config: ChainConfig,
  useHq: boolean,
  hq: ChainConfig['companyHq'],
  picked?: { resourceFactors: Record<string, number> },
  realEval?: ChainBaseRealEvaluation,
  addedPermitsOverride?: number,
): PillItem[] {
  const realActiveCogc = realEval?.activeCogc;
  const effCogcForBuilding = (b?: ChainBaseProductionGroup['building']) => {
    if (realActiveCogc !== undefined) {
      let bestCode = '';
      let bestFactor = 1;
      for (const code of realActiveCogc) {
        const factor = calcBuildingCogcFactor(b, code);
        if (factor > bestFactor) {
          bestFactor = factor;
          bestCode = code;
        }
      }
      return bestCode;
    }
    return realEval?.cogcMatched === false ? '' : base.cogcIndustry;
  };
  const seen = new Set<string>();
  const slots: {
    label: string;
    exp: string;
    b?: ChainBaseProductionGroup['building'];
    farm: boolean;
    cogc: string;
  }[] = [];
  for (const g of base.production) {
    if (g.count > 0) {
      const exp = g.building.Expertise ?? 'GENERAL';
      const farm = g.building.Ticker === 'FRM' || g.building.Ticker === 'ORC';
      const cogc = effCogcForBuilding(g.building);
      const k = `${exp}|${farm ? 1 : 0}|${calcBuildingCogcFactor(g.building, cogc) > 1 ? 1 : 0}`;
      if (!seen.has(k)) {
        seen.add(k);
        slots.push({ label: expName(exp), exp, b: g.building, farm, cogc });
      }
    }
  }
  if (slots.length === 0) {
    slots.push({
      label: expName(base.industry),
      exp: base.industry,
      farm: base.hasFarming,
      cogc: effCogcForBuilding(undefined),
    });
  }
  const expCounts = new Map<string, number>();
  for (const s of slots) {
    expCounts.set(s.exp, (expCounts.get(s.exp) ?? 0) + 1);
  }
  for (const s of slots) {
    if ((expCounts.get(s.exp) ?? 0) > 1 && s.b) {
      s.label = `${expName(s.exp)}(${s.b.Ticker})`;
    }
  }
  const realFert = realEval ? Math.max(0, realEval.fertilityFactor) : null;
  const corpHqActive = realEval?.corporateHqActive ?? base.hasCorporateHq === true;
  const addedPermits =
    addedPermitsOverride !== undefined && Number.isFinite(addedPermitsOverride)
      ? Math.max(0, Math.floor(addedPermitsOverride))
      : resolveConfigAddedPermits(config);
  const bds = slots.map(s => {
    const useRealFert = s.farm && realFert !== null;
    const bd = calcChainEfficiencyBreakdown(
      s.exp,
      s.cogc,
      base.experts,
      s.b,
      s.farm ? (useRealFert ? undefined : base.plannedFertility) : undefined,
      config.companyHq,
      corpHqActive,
      config.buildingCondition ?? 1,
      addedPermits,
    );
    return {
      s,
      bd: {
        ...bd,
        total: useRealFert ? bd.total * realFert : bd.total,
      },
    };
  });
  const pills: PillItem[] = [
    {
      text: `总效率 ${bds.length === 1 ? percent1(bds[0].bd.total) : bds.map(x => `${x.s.label} ${percent1(x.bd.total)}`).join(' / ')}`,
      tone: 'good',
    },
  ];
  const appliedRealCogc = [...new Set(slots.map(s => s.cogc).filter(Boolean))];
  if (realActiveCogc !== undefined && appliedRealCogc.length > 0) {
    for (const code of appliedRealCogc) {
      const wf = isWorkforceCogc(code);
      const nm = wf ? `教育：${COGC_PROGRAM_LABELS[code] ?? code}` : expName(code);
      pills.push({ text: `CoGC ${nm} ${wf ? '+10%' : '+25%'}`, tone: 'good' });
    }
  } else if (base.cogcIndustry && base.cogcIndustry !== 'GENERAL') {
    const wf = isWorkforceCogc(base.cogcIndustry);
    const applies = slots.some(
      s => calcChainEfficiencyBreakdown(s.exp, base.cogcIndustry, {}, s.b).cogc > 1 + 1e-6,
    );
    const mis = realEval !== undefined && !realEval.cogcMatched;
    const nm = wf
      ? `教育：${COGC_PROGRAM_LABELS[base.cogcIndustry] ?? base.cogcIndustry}`
      : expName(base.cogcIndustry);
    pills.push({
      text: mis
        ? `CoGC ${nm}（落星无此CoGC，未生效）`
        : !applies
          ? `CoGC ${nm}（对本基无加成）`
          : `CoGC ${nm} ${wf ? '+10%' : '+25%'}`,
      tone: mis || !applies ? 'warn' : 'good',
    });
  }
  const exps = Object.entries(base.experts).filter(([, c]) => c > 0);
  if (exps.length > 0) {
    pills.push({
      text: `专家 ${exps.map(([i, c]) => `${expName(i)}×${clampInt(c, 0, 5, 0)} (+${percent1(EXPERT_BONUSES[clampInt(c, 0, 5, 0)] ?? 0)})`).join(' / ')}`,
    });
  }
  if (useHq && hq) {
    const parts = [
      ...new Map(bds.filter(x => x.bd.companyHq > 1 + 1e-6).map(x => [x.s.exp, x])).values(),
    ].map(x =>
      bds.length > 1
        ? `${x.s.label} +${percent1(x.bd.companyHq - 1)}`
        : `+${percent1(x.bd.companyHq - 1)}`,
    );
    if (parts.length > 0) {
      pills.push({ text: `公司总部 ${hq.faction ?? 'OUT'} ${parts.join(' / ')}`, tone: 'good' });
    }
  }
  if (corpHqActive) {
    pills.push({ text: '集团总部 +10%', tone: 'good' });
  }
  if (base.hasFarming) {
    const fg = base.production.find(
      g => g.building.Ticker === 'FRM' || g.building.Ticker === 'ORC',
    );
    pills.push({
      text: `农业肥力 ${percent1(realEval?.fertilityFactor ?? fg?.fertilityFactor ?? 1)}`,
      tone: 'good',
    });
  }
  const condition = config.buildingCondition ?? 1;
  if (Math.abs(condition - 1) > 1e-6) {
    pills.push({
      text: `建筑状况 ${percent1(condition)}`,
      tone: condition < 0.5 ? 'danger' : 'warn',
    });
  }
  for (const t of base.extractsResources) {
    const f =
      realEval?.resourceFactors[t] ?? picked?.resourceFactors[t] ?? base.plannedResourceFactors[t];
    const ok = f !== undefined && f > 0;
    pills.push({
      text: `矿藏 ${t} ${ok ? `${Math.round(f * (EXTRACTION_BASE_DAILY[base.extractResourceTypes?.[t] ?? 'MINERAL'] ?? 70))}/天 (${percent0(f)})` : '缺矿'}`,
      tone: ok ? 'good' : 'danger',
    });
  }
  return pills;
}

export function buildProfitView(
  base: ChainPlannedBase,
  ev?: ChainBaseRealEvaluation,
  overrideBuildCost?: number,
) {
  const unabs = ev ? (ev.unabsorbableSurplusValue ?? 0) : (base.unabsorbableSurplusValue ?? 0);
  const revenue = ev ? ev.revenue : (base.grossRevenue ?? base.revenue + unabs);
  const dailyProfit = ev ? ev.dailyProfit : (base.finDailyProfit ?? base.dailyProfit + unabs);
  const buildCost = overrideBuildCost ?? ev?.buildCost ?? base.buildCost;
  const paybackDays =
    overrideBuildCost !== undefined
      ? dailyProfit > 0
        ? buildCost > 1e-6
          ? buildCost / dailyProfit
          : 0
        : undefined
      : ev
        ? ev.paybackDays
        : dailyProfit > 0 && buildCost > 0
          ? buildCost / dailyProfit
          : undefined;
  return {
    revenue,
    materialCost: ev?.materialCost ?? base.materialCost,
    workforceCost: ev?.workforceCost ?? base.workforceCost,
    dailyRepairs: ev?.dailyRepairs ?? base.dailyRepairs,
    dailyProfit,
    effectiveDailyProfit: ev ? ev.effectiveDailyProfit : dailyProfit - unabs,
    unabsorbableSurplusValue: unabs,
    margin: ev ? ev.margin : revenue !== 0 ? dailyProfit / revenue : 0,
    buildCost,
    paybackDays,
    productionFeesText:
      ev && ev.productionFees.length > 0
        ? ev.productionFees.map(f => `${fixed0(f.dailyAmount)} ${f.currency}/日`).join(' · ')
        : ev && ev.dailyProductionFee > 0
          ? `${fixed0(ev.dailyProductionFee)}/日`
          : undefined,
  };
}

export const buildHeaderPills = (
  base: ChainPlannedBase,
  hasMan: boolean,
  pv: ReturnType<typeof buildProfitView>,
  st: ChainPlannedBase['storage'],
  cfg: ChainConfig,
): PillItem[] => [
  ...(base.isTerminal ? [{ text: '终端基地', tone: 'accent' as Tone }] : []),
  ...(base.isVerticalLine ? [{ text: '垂直产线', tone: 'good' as Tone }] : []),
  ...(hasMan ? [{ text: '已手动编辑', tone: 'warn' as Tone }] : []),
  {
    text: `面积 ${base.area}/${base.maxArea}`,
    tone: base.area > base.maxArea ? 'danger' : 'neutral',
  },
  {
    text: `库存 ${fmtDays(st.cycleDays)}（${st.cycleLimiting}）`,
    tone: st.meetsTargetCycle ? 'good' : 'warn',
  },
  {
    text: `日净利 ${fmtProfit(pv.dailyProfit)}`,
    tone:
      pv.effectiveDailyProfit < (cfg.minSingleBaseProfit ?? 0)
        ? 'danger'
        : pv.effectiveDailyProfit >= cfg.minAvgBaseProfit
          ? 'good'
          : 'warn',
    title:
      'FIN 统一口径：日收入 - 原料 - 人口 - 生产建筑日折旧（含星球环境建材，不含本地生产费）；门槛颜色按有效利润（扣不可消化余量）判定',
  },
  ...(pv.unabsorbableSurplusValue > 1
    ? [
        {
          text: `滞销风险 -${fixed0(pv.unabsorbableSurplusValue)}/天（有效 ${fmtProfit(pv.effectiveDailyProfit)}）`,
          tone: 'warn' as Tone,
        },
      ]
    : []),
  ...(base.editWarnings ?? []).map(text => ({ text, tone: 'danger' as Tone })),
];

export const buildPlanetPills = (p?: ChainPlanetCandidate): PillItem[] =>
  !p
    ? []
    : [
        { text: `环境 ${p.envTags.join(' / ')}`, tone: p.isNormalEnv ? 'good' : 'warn' },
        {
          text: `CoGC ${
            (p.activeCogc ?? []).length > 0
              ? (p.activeCogc ?? []).map(cogcShortName).join('/')
              : '无'
          }${(p.activeCogc ?? []).length > 0 && !p.cogcMatched ? '（不匹配）' : ''}`,
          tone: p.cogcMatched ? 'good' : 'warn',
        },
        { text: `空地 ${p.freePlots}` },
        { text: `距 ${p.cxCode} ${p.cxJumps ?? '?'} 跳` },
        ...(p.terminalJumps !== undefined ? [{ text: `距终端 ${p.terminalJumps} 跳` }] : []),
        ...(p.chainAvgJumps !== undefined
          ? [{ text: `邻链均距 ${fixed1(p.chainAvgJumps)} 跳` }]
          : []),
        ...p.warnings.map(text => ({ text, tone: 'warn' as Tone })),
      ];

export const fmtPlanetOpt = (c: ChainPlanetCandidate) =>
  `${c.isManualSelection ? '[手动] ' : ''}${c.planet.id}${c.planet.name !== c.planet.id ? ` ${c.planet.name}` : ''} · ${c.cxCode} ${c.cxJumps ?? '?'}跳${c.chainAvgJumps !== undefined ? ` · 链均${fixed1(c.chainAvgJumps)}跳` : ''} · ${c.envTags.join('/')} · CoGC ${
    (c.activeCogc ?? []).length > 0 ? (c.activeCogc ?? []).map(cogcShortName).join('/') : '无'
  }${(c.activeCogc ?? []).length > 0 && !c.cogcMatched ? '（不匹配）' : ''}`;

export function computeLandedTotals(
  plan: ChainPlanResult,
  evalMap: ReadonlyMap<string, ChainBaseRealEvaluation>,
  econ: ChainEconomics,
  cfg: ChainConfig,
  retrofitBuildCosts?: number | ReadonlyMap<string, number>,
) {
  if (evalMap.size === 0) {
    return undefined;
  }
  const netMap = new Map<string, number>();
  const fees = new Map<string, number>();
  let repairs = 0;
  let buildCost = 0;
  let minBaseProfit = Infinity;
  let minStorageCycleDays = Infinity;
  const useRetrofitCost = cfg.planMode === 'retrofit' && retrofitBuildCosts !== undefined;
  const useAggregatedRetrofitCost = useRetrofitCost && typeof retrofitBuildCosts === 'number';
  if (useAggregatedRetrofitCost) {
    buildCost = Math.max(0, retrofitBuildCosts);
  }
  for (const b of plan.bases) {
    const ev = evalMap.get(b.key);
    for (const [t, n] of ev?.netFlows ?? b.netFlows) {
      netMap.set(t, (netMap.get(t) ?? 0) + n);
    }
    repairs += ev?.dailyRepairs ?? b.dailyRepairs;
    if (!useAggregatedRetrofitCost) {
      buildCost +=
        useRetrofitCost && typeof retrofitBuildCosts !== 'number'
          ? (retrofitBuildCosts.get(b.key) ?? 0)
          : (ev?.buildCost ?? b.buildCost);
    }
    // 门槛判定使用有效利润口径（扣不可消化余量），与规划器剪枝口径一致。
    minBaseProfit = Math.min(minBaseProfit, ev?.effectiveDailyProfit ?? b.dailyProfit);
    minStorageCycleDays = Math.min(
      minStorageCycleDays,
      ev?.storage.cycleDays ?? b.storage.cycleDays,
    );
    for (const f of ev?.productionFees ?? []) {
      fees.set(f.currency, (fees.get(f.currency) ?? 0) + f.dailyAmount);
    }
  }
  const { finProfit: dailyProfit, effectiveProfit: effectiveDailyProfit } = calcNetFlowProfits(
    netMap,
    repairs,
    new Set(plan.targetTickers),
    econ,
    cfg.maxSurplusMarketShare,
  );
  const n = plan.bases.length;
  const paybackDays = useRetrofitCost
    ? dailyProfit > 0
      ? buildCost > 1e-6
        ? buildCost / dailyProfit
        : 0
      : undefined
    : dailyProfit > 0 && buildCost > 0
      ? buildCost / dailyProfit
      : undefined;
  return {
    dailyProfit,
    effectiveDailyProfit,
    avgBaseProfit: n > 0 ? effectiveDailyProfit / n : 0,
    minBaseProfit: Number.isFinite(minBaseProfit) ? minBaseProfit : 0,
    minStorageCycleDays,
    buildCost,
    paybackDays,
    productionFeesText:
      fees.size > 0
        ? [...fees]
            .sort((a, b) => b[1] - a[1])
            .map(([c, a]) => `${fixed0(a)} ${c}/日`)
            .join(' · ')
        : undefined,
    unlandedCount: Math.max(0, n - evalMap.size),
  };
}

export function buildKpiCards(
  pl: ChainPlanResult,
  l: ReturnType<typeof computeLandedTotals>,
  targets: readonly ChainTerminalTarget[],
  cfg: ChainConfig,
  profitOk: boolean,
  rec: { anchorCx: string; avgCxJumps?: number } | undefined,
  detBusy: boolean,
  pos: string,
  neg: string,
) {
  const totP = l ? l.dailyProfit : pl.totalDailyProfit;
  const avgP = l ? l.avgBaseProfit : pl.avgBaseProfit;
  const minP = l ? l.minBaseProfit : pl.minBaseProfit;
  const minC = l ? l.minStorageCycleDays : pl.minStorageCycleDays;
  const outCard =
    pl.targetTickers.length <= 1
      ? {
          title: `${pl.targetTicker} 日产量`,
          val: `${fixed1(pl.targetDailyOutput)} / 天`,
          sub:
            targets[0]?.dailyOutput !== undefined
              ? `目标 ≥ ${fixed1(targets[0].dailyOutput)}`
              : `终端 ${targets[0]?.baseCount ?? 1} 座满编基地`,
        }
      : {
          title: `终端产物产出 (${pl.targetTickers.length} 种)`,
          val: `${pl.targetTickers
            .slice(0, 3)
            .map(t => `${t} ${fixed0(pl.targetDailyOutputs[t] ?? 0)}`)
            .join(' · ')}${pl.targetTickers.length > 3 ? ` 等${pl.targetTickers.length}种` : ''}`,
          sub: `合计 ${fixed1(pl.targetDailyOutput)} / 天 · 共享上游合并规划`,
        };
  const totalPermits = pl.bases.reduce((sum, b) => sum + calcRequiredPermits(b.area), 0);
  const allSinglePermit = pl.bases.every(b => b.area <= MAX_BASE_AREA);
  return [
    {
      title: '总基地 / 许可数',
      val: allSinglePermit
        ? `${pl.bases.length} 座`
        : `${pl.bases.length} 座 / ${totalPermits} 许可`,
      sub: allSinglePermit
        ? `全部 ≤ 1 许可 (≤ ${MAX_BASE_AREA} 面积)`
        : `含超 ${MAX_BASE_AREA}㎡ 基地（共需 ${totalPermits} 许可）`,
      accent: false,
      cls: '',
    },
    { ...outCard, accent: true, cls: '' },
    {
      title: l ? '全链日总净利润（FIN口径）' : '全链日总净利润（理论）',
      val: `${fmtProfit(totP)} / 天`,
      sub: l
        ? `与 FIN 统一（不含生产费）${l.dailyProfit - l.effectiveDailyProfit > 1 ? ` · 扣滞销 ${fmtProfit(l.effectiveDailyProfit)}` : ''}${l.productionFeesText ? ` · 生产费参考 ${l.productionFeesText}` : ''}`
        : '按标准星球估值',
      accent: true,
      cls: totP >= 0 ? pos : neg,
    },
    {
      title: '全局平均单基地有效日利润',
      val: `${fmtProfit(avgP)} / 基`,
      sub: `均利 ≥ ${fixed0(cfg.minAvgBaseProfit)} · 最低单基 ${fmtProfit(minP)}（门槛 ≥ ${fixed0(cfg.minSingleBaseProfit ?? 0)}）`,
      accent: false,
      cls: profitOk ? pos : neg,
    },
    {
      title: '最短库存周期',
      val: fmtDays(minC),
      sub: `目标 ≥ ${cfg.minStorageDays} 天`,
      accent: false,
      cls: minC >= cfg.minStorageDays ? pos : neg,
    },
    {
      title: cfg.planMode === 'retrofit' ? '预估改造投入 / 回本' : '预估建造投入 / 回本',
      val: fixed0(
        cfg.planMode === 'retrofit' ? (l ? l.buildCost : 0) : l ? l.buildCost : pl.totalBuildCost,
      ),
      sub:
        cfg.planMode === 'retrofit'
          ? `回本 ${fmtDays(l?.paybackDays)} · 仅计净需求建材${l && l.unlandedCount > 0 ? `（${l.unlandedCount}座未匹配）` : ''}`
          : `回本 ${fmtDays(l ? l.paybackDays : pl.paybackDays)}${l ? ` · ${l.unlandedCount > 0 ? `含环境建材（${l.unlandedCount}座未落星）` : '含星球环境建材'}` : ''}`,
      accent: false,
      cls: '',
    },
    ...(rec
      ? [
          {
            title: '推荐星域 / 距 CX',
            val: `${rec.anchorCx} 星域`,
            sub: `均距 ${rec.avgCxJumps !== undefined ? `${fixed1(rec.avgCxJumps)} 跳` : '—'}${detBusy ? ' · 拉丰度中…' : ''}`,
            accent: false,
            cls: '',
          },
        ]
      : []),
  ];
}

export const fmtCandLabel = (c: ChainRecipeBenchmark) => {
  const o = c.option;
  const h = `${o.building.Ticker} · ${o.recipe.RecipeName}`;
  return o.isByproduct
    ? `${h} [副产·主产${o.primaryOutputTicker}]（归属利 ${fixed0(c.attributedDailyProfit)}）`
    : o.isMultiOutput && o.outputTicker !== o.primaryOutputTicker
      ? `${h} [联产 ${percent0(o.outputValueShare)}]（归属利 ${fixed0(c.attributedDailyProfit)}）`
      : `${h}（单基利 ${fixed0(c.attributedDailyProfit)}）`;
};
export const fmtMktBadge = (i: {
  hasMmBuy?: boolean;
  marketShare?: number;
  marketStatus?: ChainMarketStatus;
}) =>
  i.hasMmBuy === true
    ? 'MM 无限收'
    : i.marketStatus === 'unknown' || i.marketShare === undefined
      ? '无成交数据'
      : !Number.isFinite(i.marketShare)
        ? '近期 0 成交 · 吃不下'
        : `占日成交 ${percent0(i.marketShare)} · ${i.marketStatus === 'overload' ? '吃不下' : i.marketStatus === 'tight' ? '偏高' : '可吃下'}`;
export interface CogcCount {
  code: string;
  label: string;
  count: number;
}

/** 统计规划结果中每类 CoGC 需要的基地数量。 */
export function buildCogcCounts(bases: readonly ChainPlannedBase[]): CogcCount[] {
  const counts = new Map<string, number>();
  for (const b of bases) {
    const raw = (b.cogcIndustry ?? '').trim();
    const candidate = raw && raw !== 'GENERAL' ? raw : '';
    const activeBlds = b.production.filter(g => g.count > 0).map(g => g.building);
    const applies =
      candidate !== '' &&
      (activeBlds.length === 0 ||
        activeBlds.some(bld => calcBuildingCogcFactor(bld, candidate) > 1 + 1e-6));
    const code = applies ? candidate : '';
    counts.set(code, (counts.get(code) ?? 0) + 1);
  }
  return [...counts]
    .map(([code, count]) => ({
      code: code || 'NONE',
      label:
        code === ''
          ? '无 CoGC'
          : isWorkforceCogc(code)
            ? `教育 CoGC · ${COGC_PROGRAM_LABELS[code] ?? code}`
            : `CoGC ${expName(code)}`,
      count,
    }))
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.label.localeCompare(b.label)));
}

export const fmtMktWarn = (i: ChainFlowEntry) => {
  const share =
    i.marketShare !== undefined && Number.isFinite(i.marketShare)
      ? `占日均成交 ${percent0(i.marketShare)}`
      : '近期 0 成交';
  const vol =
    i.dailyMarketVolume !== undefined ? `日均成交 ${fixed1(i.dailyMarketVolume)}` : '无日成交';
  const dem = i.orderBookDepth !== undefined ? `，实时买单 ${fixed0(i.orderBookDepth)}` : '';
  return `${i.ticker}(${i.isTerminalSale === true ? '终产物' : '多余产物'} 日外销 ${fixed1(i.dailyAmount)} / ${vol}，${share}${dem})`;
};
