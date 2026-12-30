import { COGC_PROGRAM_LABELS } from '@src/core/cogc-programs';
import { EXPERTISE_LABELS } from '@src/core/experts';
import { fixed0, fixed1, percent0 } from '@src/utils/format';
import {
  calcPaybackDays,
  calcRetrofitNetMaterialCost,
  type ChainLandedTotals,
} from '../domain/economics';
import {
  calcBuildingCogcFactor,
  calcTotalAddedPermits,
  isWorkforceCogc,
} from '../domain/efficiency';
import {
  MAX_BASE_AREA,
  type ChainBaseManualEdit,
  type ChainBaseRealEvaluation,
  type ChainBaseRetrofitPlan,
  type ChainConfig,
  type ChainEconomics,
  type ChainExistingSite,
  type ChainFlowEntry,
  type ChainMarketStatus,
  type ChainNodeOverride,
  type ChainNodeResult,
  type ChainNodeStatus,
  type ChainPlanResult,
  type ChainPlannedBase,
  type ChainRecipeBenchmark,
  type ChainRetrofitMaterialSummary,
  type ChainTerminalTarget,
} from '../domain/types';
import { summarizeRetrofitPlans } from '../solver/retrofit';

export type Tone = 'good' | 'warn' | 'danger' | 'accent' | 'neutral';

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

export const mktTone = (s?: ChainMarketStatus): Tone =>
  s === 'ok' ? 'good' : s === 'tight' ? 'warn' : s === 'overload' ? 'danger' : 'neutral';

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

export interface KpiCardView {
  title: string;
  val: string;
  sub: string;
  accent: boolean;
  cls: string;
}

export interface CogcCount {
  code: string;
  label: string;
  count: number;
}

export interface DeploymentSummary {
  selectedExistingCount: number;
  matchedExistingCount: number;
  newBaseCount: number;
  unmatchedCount: number;
  unusedExistingSiteIds: string[];
  demolishedPlatforms: number;
  addedPermits: number;
  materials: ChainRetrofitMaterialSummary;
  retrofitNetCost: number;
  newBuildCost: number;
  totalNetCapex: number;
  buildText: string;
  reclaimText: string;
  netText: string;
  preRetrofitTotalProfit: number;
  postRetrofitTotalProfit: number;
  preRetrofitAvgProfit: number;
  postRetrofitAvgProfit: number;
  retrofitAvgProfitDelta: number;
  hasPreRetrofitBaseline: boolean;
  retrofitAvgProfitBelowBaseline: boolean;
}

export interface ComputeDeploymentSummaryParams {
  bases: readonly ChainPlannedBase[];
  selectedExistingIds: readonly string[];
  existingByPlanet: ReadonlyMap<string, ChainExistingSite>;
  basePlanetMap: ReadonlyMap<string, string>;
  retrofitPlansByBase: ReadonlyMap<string, ChainBaseRetrofitPlan>;
  evalByBase?: ReadonlyMap<string, ChainBaseRealEvaluation>;
  economics: Pick<ChainEconomics, 'getBuyPrice'>;
  planetNameById?: ReadonlyMap<string, string>;
}

export interface FlowTableView {
  title: string;
  amtCol: string;
  valCol: string;
  depthCol: string;
  isSell: boolean;
  depth: boolean;
  empty: string;
  rows: readonly ChainFlowEntry[];
}

export interface NodeRowOptionView {
  value: string;
  label: string;
}

export interface NodeRowView {
  ticker: string;
  depth: number;
  status: ChainNodeResult['status'];
  statusText: string;
  statusTone: Tone;
  selectedBuilding: string | undefined;
  selectedRecipeName: string | undefined;
  overrideValue: string;
  overrideOptions: NodeRowOptionView[];
  dailyDemand: number;
  dailyProduced: number;
  dailySurplus: number;
  dailyBought: number;
  marketBadge: string;
  marketTone: Tone;
  baseKeys: readonly string[];
}

export interface BuildKpiCardsParams {
  plan: ChainPlanResult;
  landed: (ChainLandedTotals & { productionFeesText?: string }) | undefined;
  targets: readonly ChainTerminalTarget[];
  config: ChainConfig;
  profitOk: boolean;
  rec?: { anchorCx: string; avgCxJumps?: number };
  deployment?: DeploymentSummary;
  existingByPlanet?: ReadonlyMap<string, Pick<ChainExistingSite, 'investedPermits'>>;
  basePlanetMap?: ReadonlyMap<string, string>;
  detailsBusy?: boolean;
  positiveClass?: string;
  negativeClass?: string;
}

/**
 * Pure projection computing the unified deployment summary across matched existing
 * sites (retrofit) and newly recommended planets (new build).
 * Unmatched bases (no assigned planet) are tracked strictly in `unmatchedCount`
 * and never miscounted as new bases.
 */
export function computeDeploymentSummary(
  params: ComputeDeploymentSummaryParams,
): DeploymentSummary {
  const {
    bases,
    selectedExistingIds,
    existingByPlanet,
    basePlanetMap,
    retrofitPlansByBase,
    evalByBase,
    economics,
    planetNameById,
  } = params;

  const matchedRetrofitPlans: ChainBaseRetrofitPlan[] = [];
  const matchedExistingPlanetIds = new Set<string>();
  let matchedExistingCount = 0;
  let newBaseCount = 0;
  let unmatchedCount = 0;
  let newBuildCost = 0;
  let preRetrofitTotalProfit = 0;
  let postRetrofitTotalProfit = 0;
  let hasPreRetrofitBaseline = false;

  for (const base of bases) {
    const pid = basePlanetMap.get(base.key);
    const upper = pid?.trim().toUpperCase();
    const existing = upper ? existingByPlanet.get(upper) : undefined;
    const retrofitPlan = retrofitPlansByBase.get(base.key);

    if (existing && upper) {
      matchedExistingCount++;
      matchedExistingPlanetIds.add(upper);
      if (retrofitPlan) {
        matchedRetrofitPlans.push(retrofitPlan);
      }
      if (
        existing.currentDailyProfit !== undefined &&
        Number.isFinite(existing.currentDailyProfit)
      ) {
        hasPreRetrofitBaseline = true;
        preRetrofitTotalProfit += existing.currentDailyProfit;
      }
      const ev = evalByBase?.get(base.key);
      const postProfit =
        ev?.effectiveDailyProfit !== undefined && Number.isFinite(ev.effectiveDailyProfit)
          ? ev.effectiveDailyProfit
          : ev?.dailyProfit !== undefined && Number.isFinite(ev.dailyProfit)
            ? ev.dailyProfit
            : base.dailyProfit;
      postRetrofitTotalProfit += Number.isFinite(postProfit) ? postProfit : 0;
    } else if (upper) {
      newBaseCount++;
      newBuildCost += evalByBase?.get(base.key)?.buildCost ?? base.buildCost;
    } else {
      unmatchedCount++;
    }
  }

  const materials = summarizeRetrofitPlans(matchedRetrofitPlans);
  const retrofitNetCost = calcRetrofitNetMaterialCost(materials.net, economics);
  const normalizedSelected = [
    ...new Set(selectedExistingIds.map(id => id.trim().toUpperCase()).filter(Boolean)),
  ];
  const unusedExistingSiteIds = normalizedSelected
    .filter(id => !matchedExistingPlanetIds.has(id))
    .map(id => planetNameById?.get(id) ?? id);

  const demolishedPlatforms = matchedRetrofitPlans.reduce(
    (sum, p) => sum + p.demolishedPlatformIds.length,
    0,
  );
  const addedPermits = calcTotalAddedPermits(bases, existingByPlanet, basePlanetMap);

  const preRetrofitAvgProfit =
    matchedExistingCount > 0 ? preRetrofitTotalProfit / matchedExistingCount : 0;
  const postRetrofitAvgProfit =
    matchedExistingCount > 0 ? postRetrofitTotalProfit / matchedExistingCount : 0;
  const retrofitAvgProfitDelta = postRetrofitAvgProfit - preRetrofitAvgProfit;
  const retrofitAvgProfitBelowBaseline =
    matchedExistingCount > 0 &&
    hasPreRetrofitBaseline &&
    postRetrofitAvgProfit <= preRetrofitAvgProfit + 1e-6;

  return {
    selectedExistingCount: normalizedSelected.length,
    matchedExistingCount,
    newBaseCount,
    unmatchedCount,
    unusedExistingSiteIds,
    demolishedPlatforms,
    addedPermits,
    materials,
    retrofitNetCost,
    newBuildCost,
    totalNetCapex: retrofitNetCost + newBuildCost,
    buildText: fmtMaterialBag(materials.build),
    reclaimText: fmtMaterialBag(materials.reclaim),
    netText: fmtMaterialBag(materials.net),
    preRetrofitTotalProfit,
    postRetrofitTotalProfit,
    preRetrofitAvgProfit,
    postRetrofitAvgProfit,
    retrofitAvgProfitDelta,
    hasPreRetrofitBaseline,
    retrofitAvgProfitBelowBaseline,
  };
}

/**
 * Pure projection building unified KPI cards for pure new, pure retrofit, and hybrid plans.
 */
export function buildKpiCards(params: BuildKpiCardsParams): KpiCardView[] {
  const {
    plan,
    landed,
    targets,
    config,
    profitOk,
    rec,
    deployment,
    existingByPlanet,
    basePlanetMap,
    detailsBusy = false,
    positiveClass = '',
    negativeClass = '',
  } = params;

  const totP = landed ? landed.dailyProfit : plan.totalDailyProfit;
  const avgP = landed ? landed.avgBaseProfit : plan.avgBaseProfit;
  const minP = landed ? landed.minBaseProfit : plan.minBaseProfit;
  const minC = landed ? landed.minStorageCycleDays : plan.minStorageCycleDays;

  const totalBases = plan.bases.length;
  const matchedExisting = deployment?.matchedExistingCount ?? 0;
  const newBases = deployment?.newBaseCount ?? totalBases;
  const unmatched = deployment?.unmatchedCount ?? 0;
  const isMixed = matchedExisting > 0 && newBases > 0;
  const isPureRetrofit = matchedExisting > 0 && newBases === 0;

  const addedPermits =
    deployment !== undefined
      ? deployment.addedPermits
      : calcTotalAddedPermits(plan.bases, existingByPlanet, basePlanetMap);

  const basesVal = isMixed
    ? `${totalBases} 座 · ${matchedExisting} 改造 / ${newBases} 新建${unmatched > 0 ? ` / ${unmatched} 未匹配` : ''}`
    : isPureRetrofit
      ? `${totalBases} 座（改造${unmatched > 0 ? ` · ${unmatched} 未匹配` : ''}）`
      : unmatched > 0
        ? `${totalBases} 座（${unmatched} 未匹配）`
        : `${totalBases} 座`;

  const allSinglePermit = plan.bases.every(b => b.area <= MAX_BASE_AREA);
  const basesSub =
    addedPermits > 0
      ? `新增 ${addedPermits} 许可${allSinglePermit ? '' : ` · 含超 ${MAX_BASE_AREA}㎡ 基地`}`
      : `新增 0 许可（沿用现有许可）`;

  const outCard =
    plan.targetTickers.length <= 1
      ? {
          title: `${plan.targetTicker} 日产量`,
          val: `${fixed1(plan.targetDailyOutput)} / 天`,
          sub:
            targets[0]?.dailyOutput !== undefined
              ? `目标 ≥ ${fixed1(targets[0].dailyOutput)}`
              : `终端 ${targets[0]?.baseCount ?? 1} 座满编基地`,
        }
      : {
          title: `终端产物产出 (${plan.targetTickers.length} 种)`,
          val: `${plan.targetTickers
            .slice(0, 3)
            .map(t => `${t} ${fixed0(plan.targetDailyOutputs[t] ?? 0)}`)
            .join(
              ' · ',
            )}${plan.targetTickers.length > 3 ? ` 等${plan.targetTickers.length}种` : ''}`,
          sub: `合计 ${fixed1(plan.targetDailyOutput)} / 天 · 共享上游合并规划`,
        };

  const totalCapex =
    deployment !== undefined
      ? deployment.totalNetCapex
      : landed !== undefined
        ? landed.buildCost
        : plan.totalBuildCost;

  const paybackDays =
    deployment !== undefined
      ? calcPaybackDays(totalCapex, totP, isPureRetrofit)
      : landed !== undefined
        ? landed.paybackDays
        : plan.paybackDays;

  const capexTitle = isMixed
    ? '预估净投入（改造+新建）/ 回本'
    : isPureRetrofit
      ? '预估改造净投入 / 回本'
      : '预估建造投入 / 回本';

  const unlandedNoticeCount = landed ? landed.unlandedCount : unmatched;
  const capexSub = isMixed
    ? `回本 ${fmtDays(paybackDays)} · 改造净建材 ${fixed0(deployment!.retrofitNetCost)} + 新建 ${fixed0(deployment!.newBuildCost)}${unmatched > 0 ? `（${unmatched}座未匹配）` : ''}`
    : isPureRetrofit
      ? `回本 ${fmtDays(paybackDays)} · 仅计净需求建材${unlandedNoticeCount > 0 ? `（${unlandedNoticeCount}座未匹配）` : ''}`
      : `回本 ${fmtDays(paybackDays)}${landed ? ` · ${landed.unlandedCount > 0 ? `含环境建材（${landed.unlandedCount}座未落星）` : '含星球环境建材'}` : ''}`;

  const productionFeesText =
    landed?.productionFeesText ??
    (landed && landed.productionFees.length > 0
      ? landed.productionFees.map(f => `${fixed0(f.dailyAmount)} ${f.currency}/日`).join(' · ')
      : undefined);

  return [
    {
      title: '总基地 / 新增许可',
      val: basesVal,
      sub: basesSub,
      accent: false,
      cls: '',
    },
    { ...outCard, accent: true, cls: '' },
    {
      title: landed ? '全链日总净利润（FIN口径）' : '全链日总净利润（理论）',
      val: `${fmtProfit(totP)} / 天`,
      sub: landed
        ? `与 FIN 统一（不含生产费）${landed.dailyProfit - landed.effectiveDailyProfit > 1 ? ` · 扣滞销 ${fmtProfit(landed.effectiveDailyProfit)}` : ''}${productionFeesText ? ` · 生产费参考 ${productionFeesText}` : ''}`
        : '按标准星球估值',
      accent: true,
      cls: totP >= 0 ? positiveClass : negativeClass,
    },
    {
      title: '全局平均单基地有效日利润',
      val: `${fmtProfit(avgP)} / 基`,
      sub: `均利 ≥ ${fixed0(config.minAvgBaseProfit)} · 最低单基 ${fmtProfit(minP)}（门槛 ≥ ${fixed0(config.minSingleBaseProfit ?? 0)}）${
        deployment && deployment.matchedExistingCount > 0 && deployment.hasPreRetrofitBaseline
          ? ` · 改造均利 Δ ${fmtProfit(deployment.retrofitAvgProfitDelta)}/天`
          : ''
      }`,
      accent: false,
      cls: profitOk && !deployment?.retrofitAvgProfitBelowBaseline ? positiveClass : negativeClass,
    },
    {
      title: '最短库存周期',
      val: fmtDays(minC),
      sub: `目标 ≥ ${config.minStorageDays} 天`,
      accent: false,
      cls: minC >= config.minStorageDays ? positiveClass : negativeClass,
    },
    {
      title: capexTitle,
      val: fixed0(totalCapex),
      sub: capexSub,
      accent: false,
      cls: '',
    },
    ...(rec
      ? [
          {
            title: '推荐星域 / 距 CX',
            val: `${rec.anchorCx} 星域`,
            sub: `均距 ${rec.avgCxJumps !== undefined ? `${fixed1(rec.avgCxJumps)} 跳` : '—'}${detailsBusy ? ' · 拉丰度中…' : ''}`,
            accent: false,
            cls: '',
          },
        ]
      : []),
  ];
}

/** Aggregates CoGC distribution across planned bases. */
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

/** Projects net sales, production purchases, and workforce purchases into flow table view-models. */
export function buildFlowTables(
  plan: Pick<ChainPlanResult, 'netSales' | 'netPurchases' | 'workforcePurchases'> | undefined,
): FlowTableView[] {
  if (!plan) {
    return [];
  }
  return [
    {
      title: '对外销售（终产物 + 填满余量 + 副产品）',
      amtCol: '日外销',
      valCol: '有效日销售额',
      depthCol: '实时买单',
      isSell: true,
      depth: true,
      empty: '当前方案暂无对外销售项。',
      rows: plan.netSales,
    },
    {
      title: '外部采购 — 生产原料',
      amtCol: '日采购',
      valCol: '日支出',
      depthCol: '实时卖单',
      isSell: false,
      depth: true,
      empty: '所有生产原料已由链内自给。',
      rows: plan.netPurchases,
    },
    {
      title: '外部采购 — 全链人口消耗品',
      amtCol: '日消耗',
      valCol: '日支出',
      depthCol: '',
      isSell: false,
      depth: false,
      empty: '当前方案无外部采购人口消耗品。',
      rows: plan.workforcePurchases,
    },
  ];
}

/** Builds a concise single-line cashflow summary equation for the Flows tab. */
export function buildFlowSummary(
  plan:
    | Pick<
        ChainPlanResult,
        'netSales' | 'netPurchases' | 'workforcePurchases' | 'bases' | 'totalDailyProfit'
      >
    | undefined,
): string {
  if (!plan) {
    return '';
  }
  const sumVal = (xs: readonly { dailyValue: number }[]) =>
    fixed0(xs.reduce((a, x) => a + x.dailyValue, 0));
  const repairs = fixed0(plan.bases.reduce((a, b) => a + b.dailyRepairs, 0));
  return `日销售 +${sumVal(plan.netSales)} − 外购原料 ${sumVal(plan.netPurchases)} − 人口消耗 ${sumVal(plan.workforcePurchases)} − 日折旧 ${repairs} = 日净利 ${fmtProfit(plan.totalDailyProfit)}`;
}

/** Projects chain DAG nodes + current overrides into NodeTreeTab view-models. */
export function buildNodeRows(
  nodes: readonly ChainNodeResult[],
  nodeOverrides: Readonly<Record<string, ChainNodeOverride>>,
): NodeRowView[] {
  return nodes.map(node => {
    const meta = NODE_STATUS_META[node.status];
    const ov = nodeOverrides[node.ticker];
    const overrideValue =
      ov === undefined || ov.mode === 'auto'
        ? 'auto'
        : ov.mode === 'buy'
          ? 'buy'
          : (ov.recipeId ?? 'auto');
    const overrideOptions: NodeRowOptionView[] = [
      { value: 'auto', label: '自动' },
      { value: 'buy', label: '强制外购' },
      ...node.candidates.map(c => ({
        value: c.option.id,
        label: fmtCandLabel(c),
      })),
    ];
    return {
      ticker: node.ticker,
      depth: node.depth,
      status: node.status,
      statusText: meta.text,
      statusTone: meta.tone,
      selectedBuilding: node.selectedBuilding,
      selectedRecipeName: node.selectedRecipeName,
      overrideValue,
      overrideOptions,
      dailyDemand: node.dailyDemand,
      dailyProduced: node.dailyProduced,
      dailySurplus: node.dailySurplus,
      dailyBought: node.dailyBought,
      marketBadge: fmtMktBadge({
        marketShare: node.surplusMarketShare,
        marketStatus: node.surplusMarketStatus,
      }),
      marketTone: mktTone(node.surplusMarketStatus),
      baseKeys: node.baseKeys,
    };
  });
}
