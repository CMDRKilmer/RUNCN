import { COGC_PROGRAM_LABELS } from '@src/core/cogc-programs';
import { EXPERT_BONUSES, EXPERTISE_LABELS } from '@src/core/experts';
import { fixed0, fixed1, percent0, percent1 } from '@src/utils/format';
import { BUILDING_NAMES_ZH } from '@src/features/XIT/PLAN/building-names-zh';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import { HQ_BONUSES, planEfficiencyBreakdown } from '@src/features/XIT/PLAN/plan-production';
import type { PlanetDetail, SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import { calcPaybackDays } from '../domain/economics';
import {
  calcBuildingCogcFactor,
  calcChainEfficiencyBreakdown,
  isWorkforceCogc,
  resolveConfigAddedPermits,
  WORKFORCE_COGC_CODES,
} from '../domain/efficiency';
import {
  BUILDING_TO_EXT_TYPE,
  EXTRACTION_BASE_DAILY,
  RESOURCE_TYPE_LABELS,
} from '../domain/recipes';
import {
  DEFAULT_CHAIN_QUEUE_SLOTS,
  type ChainBaseManualEdit,
  type ChainBaseProductionGroup,
  type ChainBaseRealEvaluation,
  type ChainConfig,
  type ChainDiagnostic,
  type ChainFlowEntry,
  type ChainManualProductionGroup,
  type ChainMarketStatus,
  type ChainNodeStatus,
  type ChainPlanetCandidate,
  type ChainPlannedBase,
  type ChainRecipeBenchmark,
  type ExtractableResourceMap,
  type ExtractableResourceType,
} from '../domain/types';
import type { UnifiedPlanetCandidate } from '../solver/planet-matcher';
import { estimateResourceFactor, getPlanetActiveCogcIndustries } from '../solver/planet-pool';
import { computeGroupRecipeRatios } from '../solver/queue-quantizer';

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

export const MODE_OPTIONS = toOpts([
  ['profit', '利润最大（默认）'],
  ['output', '产量最大'],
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

export const NODE_STATUS_META: Readonly<Record<ChainNodeStatus, { text: string; tone: Tone }>> = {
  produced: { text: '自产', tone: 'good' },
  bought_low_profit: { text: '外购（低于最低利润已剪枝）', tone: 'warn' },
  bought_small_demand: { text: '外购（需求量小）', tone: 'warn' },
  bought_negative: { text: '外购（自产亏损）', tone: 'danger' },
  bought_no_recipe: { text: '外购（无配方）', tone: 'neutral' },
  bought_no_planet: { text: '外购（当前筛选无含矿/可耕星）', tone: 'warn' },
  bought_manual: { text: '外购（手动锁定）', tone: 'neutral' },
  bought_unpriced: { text: '外购（缺价）', tone: 'warn' },
  bought_base_limit: { text: '基地上限外购', tone: 'warn' },
};

export const clampInt = (raw: unknown, min: number, max: number, fb: number): number => {
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fb;
};

export const nonNeg = (v: number | undefined): number =>
  v !== undefined && Number.isFinite(v) ? Math.max(0, v) : 0;

export const fmtProfit = (v: number): string => {
  if (!Number.isFinite(v)) {
    return '—';
  }
  const n = Math.abs(v) < 0.5 ? 0 : v;
  return `${n > 0 ? '+' : ''}${fixed0(n)}`;
};

export const fmtMatQty = (v: number): string =>
  Math.abs(v - Math.round(v)) < 1e-6 ? fixed0(v) : fixed1(v);

export const fmtMaterialBag = (bag: Readonly<Record<string, number>> | undefined): string => {
  const items = Object.entries(bag ?? {})
    .filter(([, v]) => Math.abs(v) >= 1e-6)
    .sort(([a], [b]) => a.localeCompare(b));
  return items.length > 0
    ? items.map(([ticker, amount]) => `${ticker}×${fmtMatQty(amount)}`).join('、')
    : '无';
};

export const fmtDays = (d: number | undefined): string =>
  d !== undefined && Number.isFinite(d) ? `${fixed1(d)} 天` : '∞';

export const expName = (c: string): string => EXPERTISE_LABELS[c] ?? (c === 'GENERAL' ? '通用' : c);

export const cogcShortName = (c: string): string =>
  isWorkforceCogc(c) ? `教育 ${COGC_PROGRAM_LABELS[c] ?? c}` : expName(c);

export const bldgLabel = (t: string): string =>
  BUILDING_NAMES_ZH[t] ? `${t} ${BUILDING_NAMES_ZH[t]}` : t;

export const mktTone = (s?: ChainMarketStatus): Tone =>
  s === 'ok' ? 'good' : s === 'tight' ? 'warn' : s === 'overload' ? 'danger' : 'neutral';

/** Maps structured solver/domain diagnostics to Chinese UI messages. */
export function formatChainDiagnostic(diag: ChainDiagnostic): string {
  const p = diag.params ?? {};
  const str = (key: string, fb = '') => (p[key] !== undefined ? String(p[key]) : fb);
  const planetPrefix = p.planetId !== undefined ? `${String(p.planetId)} ` : '';

  switch (diag.code) {
    case 'area_exceeded':
      return p.area !== undefined && p.maxArea !== undefined
        ? `基地占地 ${str('area')}m² 超过上限 ${str('maxArea')}m²`
        : '基地占地超过可用面积上限';
    case 'housing_insufficient':
      return '住房人口不足，部分建筑无法满载运行';
    case 'experts_exceeded':
      return p.total !== undefined
        ? `专家总数（${str('total')} 名）超过单基地上限（5 名）`
        : '专家总数超过单基地上限（5 名）';
    case 'missing_building_data':
      return p.ticker !== undefined
        ? `缺少建筑 ${str('ticker')} 数据，未计入建材需求`
        : '缺少部分建筑数据，未计入建材需求';
    case 'missing_planet_env':
      return `${planetPrefix}缺少星球环境参数，新建建材暂未计入环境建材`;
    case 'retrofit_area_exceeded':
      return p.targetArea !== undefined && p.existingArea !== undefined
        ? `${planetPrefix}目标占地 ${str('targetArea')}m² 超过现有基地面积 ${str('existingArea')}m²（需扩地）`
        : `${planetPrefix}目标占地超过现有基地面积（需扩地）`;
    case 'retrofit_permits_exceeded':
      return p.requiredPermits !== undefined && p.maximumPermits !== undefined
        ? `${planetPrefix}所需许可 ${str('requiredPermits')} 超过本星上限 ${str('maximumPermits')}`
        : `${planetPrefix}所需许可超过本星上限`;
    case 'missing_resource':
      return `${planetPrefix}缺少矿藏 ${str('resource', '目标资源')}`;
    case 'resource_type_mismatch':
      return `${planetPrefix}矿藏 ${str('resource', '目标资源')} 形态不匹配目标开采建筑`;
    case 'planet_infertile':
      return `${planetPrefix}所在星球不可耕作`;
    case 'cogc_mismatch': {
      const active = str('activeCogc');
      const formatted = active
        ? active
            .split('/')
            .map(c => cogcShortName(c.trim()))
            .join('/')
        : '未知';
      return `${planetPrefix}CoGC（${formatted}）与目标产线不匹配，无 CoGC 加成`;
    }
    case 'cogc_none':
      return `${planetPrefix}无生效 CoGC，目标产线无 CoGC 加成`;
    case 'base_limit_exceeded':
      return p.baseCount !== undefined && p.siteCount !== undefined
        ? `规划需要 ${str('baseCount')} 座基地，超过已选现有基地数（${str('siteCount')} 座）；可开启「允许自动新建补齐」或补选现有基地`
        : '规划基地数超过已选现有基地上限；可开启「允许自动新建补齐」或补选现有基地';
    case 'base_limit_pruned':
      return p.count !== undefined
        ? `受限于基地数上限${p.maxBaseBudget !== undefined ? `（${str('maxBaseBudget')} 座）` : ''}，已自动将 ${str('count')} 项低价值上游转为外购`
        : '受限于基地数上限，已自动将部分低价值上游转为外购';
    case 'unmatched_bases':
      return p.count !== undefined
        ? `有 ${str('count')} 座目标基地未匹配到可用星球`
        : '部分目标基地未匹配到可用星球';
    case 'no_matching_planet':
      return p.baseLabel !== undefined
        ? `目标基地「${str('baseLabel')}」在当前筛选条件下无匹配星球`
        : '目标基地在当前筛选条件下无匹配星球';
    case 'cycle_detected':
      return p.cycles !== undefined
        ? `成环依赖提醒：已自动断开闭环 —— ${str('cycles')}`
        : '检测到成环依赖，已自动断开闭环';
    case 'unpriced_materials':
      return p.tickers !== undefined
        ? `以下物料缺少价格数据：${str('tickers')}`
        : '部分物料缺少价格数据';
    case 'market_overload':
      return p.tickers !== undefined
        ? `以下物料外销量超过市场消化上限：${str('tickers')}`
        : '部分产物外销量超过市场消化上限';
    default: {
      const _exhaustive: never = diag.code;
      return String(_exhaustive);
    }
  }
}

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

export const fmtCandLabel = (c: ChainRecipeBenchmark): string => {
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
}): string =>
  i.hasMmBuy === true
    ? 'MM 无限收'
    : i.marketStatus === 'unknown' || i.marketShare === undefined
      ? '无成交数据'
      : !Number.isFinite(i.marketShare)
        ? '近期 0 成交 · 吃不下'
        : `占日成交 ${percent0(i.marketShare)} · ${i.marketStatus === 'overload' ? '吃不下' : i.marketStatus === 'tight' ? '偏高' : '可吃下'}`;

export const fmtMktWarn = (i: ChainFlowEntry): string => {
  const share =
    i.marketShare !== undefined && Number.isFinite(i.marketShare)
      ? `占日均成交 ${percent0(i.marketShare)}`
      : '近期 0 成交';
  const vol =
    i.dailyMarketVolume !== undefined ? `日均成交 ${fixed1(i.dailyMarketVolume)}` : '无日成交';
  const dem = i.orderBookDepth !== undefined ? `，实时买单 ${fixed0(i.orderBookDepth)}` : '';
  return `${i.ticker}(${i.isTerminalSale === true ? '终产物' : '多余产物'} 日外销 ${fixed1(i.dailyAmount)} / ${vol}，${share}${dem})`;
};

export const fmtPlanetOpt = (c: ChainPlanetCandidate | UnifiedPlanetCandidate): string => {
  const unified = c as UnifiedPlanetCandidate;
  const manualTag = c.isManualSelection ? '[手动] ' : '';
  const kindTag = c.isExistingSite ? '[改造]' : '[新建]';
  const namePart = c.planet.name !== c.planet.id ? ` ${c.planet.name}` : '';
  const cogcList = c.activeCogc ?? [];
  const cogcText = cogcList.length > 0 ? cogcList.map(cogcShortName).join('/') : '无';
  const cogcWarn = cogcList.length > 0 && !c.cogcMatched ? '（不匹配）' : '';

  const econParts: string[] = [];
  if (unified.estimatedDailyProfit !== undefined && Number.isFinite(unified.estimatedDailyProfit)) {
    econParts.push(`日利 ${fmtProfit(unified.estimatedDailyProfit)}`);
  }
  if (unified.estimatedNetCapex !== undefined && Number.isFinite(unified.estimatedNetCapex)) {
    const saveText =
      unified.capexSavings !== undefined &&
      Number.isFinite(unified.capexSavings) &&
      unified.capexSavings > 1
        ? `（省 ${fixed0(unified.capexSavings)}）`
        : '';
    econParts.push(`净投入 ${fixed0(unified.estimatedNetCapex)}${saveText}`);
  }

  return `${manualTag}${kindTag} ${c.planet.id}${namePart} · ${c.cxCode} ${c.cxJumps ?? '?'}跳${
    c.chainAvgJumps !== undefined ? ` · 链均${fixed1(c.chainAvgJumps)}跳` : ''
  } · ${c.envTags.join('/')} · CoGC ${cogcText}${cogcWarn}${
    econParts.length > 0 ? ` · ${econParts.join(' · ')}` : ''
  }`;
};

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

export function buildExtRecipes(
  ticker: string,
  extractable: ExtractableResourceMap,
  planet?: SearchPlanet,
  detail?: PlanetDetail,
  env?: PlanetEnvironment,
): { optionId: string; label: string }[] {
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
): boolean =>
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
  isExistingSite = false,
): { value: string; label: string }[] {
  if ((!isExistingSite && !isDualInd(b, bldMap, edit)) || !planet) {
    return COGC_EDIT_OPTIONS;
  }
  const ex = getPlanetActiveCogcIndustries(planet, env, liveCogcPrograms);
  const rawCur = edit?.cogcIndustry ?? b.cogcIndustry;
  const cur = rawCur === 'GENERAL' ? '' : rawCur;
  if (isExistingSite) {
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
): string[] => [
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

export interface ProfitView {
  revenue: number;
  materialCost: number;
  workforceCost: number;
  dailyRepairs: number;
  dailyProfit: number;
  effectiveDailyProfit: number;
  unabsorbableSurplusValue: number;
  margin: number;
  buildCost: number;
  paybackDays: number | undefined;
  productionFeesText: string | undefined;
}

export function buildProfitView(
  base: ChainPlannedBase,
  ev?: ChainBaseRealEvaluation,
  overrideBuildCost?: number,
): ProfitView {
  const unabs = ev ? (ev.unabsorbableSurplusValue ?? 0) : (base.unabsorbableSurplusValue ?? 0);
  const revenue = ev ? ev.revenue : (base.grossRevenue ?? base.revenue + unabs);
  const dailyProfit = ev ? ev.dailyProfit : (base.finDailyProfit ?? base.dailyProfit + unabs);
  const buildCost = overrideBuildCost ?? ev?.buildCost ?? base.buildCost;
  const paybackDays =
    overrideBuildCost !== undefined
      ? calcPaybackDays(buildCost, dailyProfit, true)
      : ev
        ? ev.paybackDays
        : calcPaybackDays(buildCost, dailyProfit);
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
  pv: ProfitView,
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
