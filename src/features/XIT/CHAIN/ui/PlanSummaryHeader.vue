<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import { showTileOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { userData } from '@src/store/user-data';
import { fixed0, fixed1 } from '@src/utils/format';
import { computeLandedTotals } from '../domain/economics';
import type {
  ChainBaseRealEvaluation,
  ChainBaseRetrofitPlan,
  ChainPriceMode,
} from '../domain/types';
import { evaluateBaseOnPlanet } from '../solver/planet-pool';
import { computeBaseRetrofitPlan } from '../solver/retrofit';
import { aggregateChainNetConstructionMaterials } from '../state/export';
import {
  buildCogcCounts,
  buildKpiCards,
  computeDeploymentSummary,
  type Tone,
} from '../state/selectors';
import { useChainStoreContext } from '../state/use-chain-store';
import GenerateChainActDialog from './GenerateChainActDialog.vue';
import { fmtMktWarn, fmtProfit, formatChainDiagnostic } from './formatters';
import s from './CHAIN.module.css';

interface BannerItem {
  tone: Tone;
  text: string;
  showAllowNewBasesCue?: boolean;
}

const store = useChainStoreContext();
const {
  plan,
  rec,
  settledPlanRequest,
  activeCfg,
  activeIsPureRetrofit,
  activeEconomics,
  activeTargets,
  activeExchange,
  activePriceMode,
  activeExchangeCurrency,
  dirty,
  priceStale,
  finPricingMismatch,
  committedBasePlanetMap,
  committedEffectiveBaseMap,
  existingSiteByPlanet,
  bldMap,
  planCatalogMap,
  planetData,
  planExportTag,
  hasAnyEditing,
  hasAnyPlanetConflict,
  hasAnyRetrofitMissing,
  hasAnyPlanetShift,
  globalConstructionMaterialEntries,
} = store;

const hasRetrofitNetMaterials = computed(
  () =>
    Object.keys(
      aggregateChainNetConstructionMaterials(globalConstructionMaterialEntries.value, {
        scope: 'retrofit_only',
      }).materials,
    ).length > 0,
);

const retrofitActDisabled = computed(
  () =>
    hasAnyEditing.value ||
    hasAnyPlanetConflict.value ||
    hasAnyRetrofitMissing.value ||
    hasAnyPlanetShift.value ||
    !hasRetrofitNetMaterials.value,
);

const retrofitActTooltip = computed(() => {
  if (hasAnyEditing.value) {
    return '请先完成或取消正在编辑的基地配置';
  }
  if (hasAnyPlanetConflict.value) {
    return '存在星球冲突（多座基地落到同一星球），请先解决冲突或点击「规划」重算';
  }
  if (hasAnyRetrofitMissing.value) {
    return '纯改造模式下存在未匹配现有基地的方案，请先调整配置或开启允许新建补齐';
  }
  if (hasAnyPlanetShift.value) {
    return '存在基地修改后的产线与当前落点星球不兼容，请先点击「规划」重算';
  }
  if (!hasRetrofitNetMaterials.value) {
    return '当前改造基地无正净需求建材';
  }
  return '按改造建材净需求生成 XIT ACT 采购包（弹窗内可切换全链范围或跨基地抵扣余料）';
});

function openRetrofitMaterialsAct(ev: Event) {
  const entries = globalConstructionMaterialEntries.value;
  const retrofitCount = entries.filter(e => e.isRetrofit).length;
  const newCount = entries.length - retrofitCount;
  showTileOverlay(ev, GenerateChainActDialog, {
    title: '生成建材净需求 ACT 包',
    summaryLabel: `${planExportTag.value} 产业链（${retrofitCount} 改造${newCount > 0 ? ` / ${newCount} 新建` : ''}）`,
    defaultPackageName: `GOUCAI CHAIN ${planExportTag.value}`,
    defaultExchange: activeExchange.value,
    entries,
    initialScope: newCount > 0 ? 'retrofit_only' : 'all',
    isGlobal: true,
  });
}

const toneClass = (t?: Tone) =>
  t === 'good'
    ? s.tGood
    : t === 'warn'
      ? s.tWarn
      : t === 'danger'
        ? s.tDanger
        : t === 'accent'
          ? s.tAccent
          : '';

const sameLiveCogc = (a?: readonly string[], b?: readonly string[]) => {
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) {
    return false;
  }
  for (let i = 0; i < lenA; i++) {
    if (a![i] !== b![i]) {
      return false;
    }
  }
  return true;
};

// Committed landed evaluations (never depends on per-card `draftEdit` or `planetDraft`)
const committedRealEvals = computed(() => {
  const out = new Map<string, ChainBaseRealEvaluation>();
  const currentPlan = plan.value;
  if (!currentPlan) {
    return out;
  }
  const byId = planetData.planetByIdUpper.value;
  const req = settledPlanRequest.value;
  const landedEvalByBase = (
    rec.value as { landedEvalByBase?: ReadonlyMap<string, ChainBaseRealEvaluation> } | undefined
  )?.landedEvalByBase;
  for (const base of currentPlan.bases) {
    const pid = committedBasePlanetMap.value.get(base.key);
    const planet = pid ? byId.get(pid.toUpperCase()) : undefined;
    if (!planet) {
      continue;
    }
    const upper = planet.id.toUpperCase();
    const recPicked = rec.value?.selectedByBase.get(base.key);
    const precomputed = landedEvalByBase?.get(base.key);
    const curDetail = planetData.details.value[planet.id];
    const curEnv = planetData.envOf(planet.id);
    const curLiveCogc = planetData.liveCogcOf(planet.id);
    const reqEnv = req?.planetEnvs[upper] ?? req?.planetEnvs[planet.id];
    const reqLiveCogc = req?.liveCogcByPlanet[upper] ?? req?.liveCogcByPlanet[planet.id];
    if (
      precomputed &&
      recPicked &&
      recPicked.planet.id.toUpperCase() === upper &&
      req &&
      curDetail === req.details[planet.id] &&
      curEnv === reqEnv &&
      sameLiveCogc(curLiveCogc, reqLiveCogc)
    ) {
      out.set(base.key, precomputed);
      continue;
    }
    out.set(
      base.key,
      evaluateBaseOnPlanet({
        base,
        planet,
        detail: curDetail,
        planetEnv: curEnv,
        liveCogcPrograms: curLiveCogc,
        marketCurrency: activeExchangeCurrency.value,
        allowAnyFeeCurrency: activeExchange.value === 'UNIVERSE',
        buildingByTicker: bldMap.value,
        economics: activeEconomics.value,
        config: activeCfg.value,
        addedPermits: currentPlan.plannedAddedPermits,
        includeRealFertility: true,
      }),
    );
  }
  return out;
});

const committedRetrofitPlans = computed(() => {
  const out = new Map<string, ChainBaseRetrofitPlan>();
  const currentPlan = plan.value;
  if (!currentPlan) {
    return out;
  }
  const byId = planetData.planetByIdUpper.value;
  const reqEnvs = settledPlanRequest.value?.planetEnvs;
  for (const base of currentPlan.bases) {
    const pid = committedBasePlanetMap.value.get(base.key);
    if (!pid) {
      continue;
    }
    const upper = pid.toUpperCase();
    const existing = existingSiteByPlanet.value.get(upper);
    if (!existing) {
      continue;
    }
    const planet = byId.get(upper);
    const effectiveBase = committedEffectiveBaseMap.value.get(base.key) ?? base;
    const envKey = planet?.id ?? upper;
    out.set(
      base.key,
      computeBaseRetrofitPlan({
        base: effectiveBase,
        existing,
        planet,
        planetEnv: planetData.envOf(envKey) ?? reqEnvs?.[upper],
        liveCogcPrograms: planetData.liveCogcOf(envKey),
        planetId: planet?.id ?? existing.planetId,
        buildingByTicker: planCatalogMap.value,
      }),
    );
  }
  return out;
});

const deployment = computed(() => {
  const currentPlan = plan.value;
  if (!currentPlan) {
    return undefined;
  }
  const planetNameById = new Map<string, string>();
  for (const p of planetData.planets.value) {
    planetNameById.set(p.id.toUpperCase(), p.id);
  }
  return computeDeploymentSummary({
    bases: currentPlan.bases,
    selectedExistingIds: activeCfg.value.existingSiteIds ?? [],
    existingByPlanet: existingSiteByPlanet.value,
    basePlanetMap: committedBasePlanetMap.value,
    retrofitPlansByBase: committedRetrofitPlans.value,
    evalByBase: committedRealEvals.value,
    economics: activeEconomics.value,
    planetNameById,
  });
});

const landed = computed(() => {
  const currentPlan = plan.value;
  if (!currentPlan) {
    return undefined;
  }
  const dep = deployment.value;
  const totals = computeLandedTotals(
    currentPlan,
    committedRealEvals.value,
    activeEconomics.value,
    activeCfg.value,
    dep !== undefined && (dep.matchedExistingCount > 0 || activeIsPureRetrofit.value)
      ? dep.totalNetCapex
      : undefined,
  );
  if (!totals) {
    return undefined;
  }
  return {
    ...totals,
    productionFeesText:
      totals.productionFees.length > 0
        ? totals.productionFees.map(f => `${fixed0(f.dailyAmount)} ${f.currency}/日`).join(' · ')
        : undefined,
  };
});

const profitOk = computed(() => {
  const currentPlan = plan.value;
  if (!currentPlan) {
    return true;
  }
  return landed.value
    ? landed.value.avgBaseProfit >= activeCfg.value.minAvgBaseProfit - 1e-2 &&
        landed.value.minBaseProfit >= (activeCfg.value.minSingleBaseProfit ?? 0) - 1e-2
    : currentPlan.meetsProfitThreshold;
});

const banners = computed<BannerItem[]>(() => {
  const p = plan.value;
  if (!p) {
    return [];
  }
  const items: BannerItem[] = [];
  const seenText = new Set<string>();
  const pushUnique = (item: BannerItem) => {
    if (!seenText.has(item.text)) {
      seenText.add(item.text);
      items.push(item);
    }
  };

  // Detailed banners already cover cycle_detected, market_overload, unpriced_materials
  const detailedHandledCodes = new Set(['cycle_detected', 'market_overload', 'unpriced_materials']);
  let hasBaseLimitExceeded = false;
  let hasRetrofitBaselineBanner = false;
  for (const diag of p.diagnostics ?? []) {
    if (detailedHandledCodes.has(diag.code)) {
      continue;
    }
    const isExceeded = diag.code === 'base_limit_exceeded';
    const isBelowBaseline = diag.code === 'retrofit_avg_profit_below_baseline';
    if (isExceeded) {
      hasBaseLimitExceeded = true;
    }
    if (isBelowBaseline) {
      hasRetrofitBaselineBanner = true;
    }
    pushUnique({
      tone: isExceeded || isBelowBaseline ? 'danger' : 'warn',
      text: formatChainDiagnostic(diag),
      showAllowNewBasesCue: (isExceeded || isBelowBaseline) && activeIsPureRetrofit.value,
    });
  }

  if (deployment.value?.retrofitAvgProfitBelowBaseline && !hasRetrofitBaselineBanner) {
    hasRetrofitBaselineBanner = true;
    pushUnique({
      tone: 'danger',
      text: formatChainDiagnostic({
        code: 'retrofit_avg_profit_below_baseline',
        params: {
          preAvg: deployment.value.preRetrofitAvgProfit,
          postAvg: deployment.value.postRetrofitAvgProfit,
          delta: deployment.value.retrofitAvgProfitDelta,
          matchedCount: deployment.value.matchedExistingCount,
        },
      }),
      showAllowNewBasesCue: activeIsPureRetrofit.value,
    });
  }

  for (const diag of rec.value?.diagnostics ?? []) {
    if (diag.code === 'base_limit_exceeded' && !hasBaseLimitExceeded) {
      hasBaseLimitExceeded = true;
      pushUnique({
        tone: 'danger',
        text: formatChainDiagnostic(diag),
        showAllowNewBasesCue: activeIsPureRetrofit.value,
      });
    }
  }

  for (const text of rec.value?.warnings ?? []) {
    pushUnique({ tone: 'warn', text });
  }

  if (finPricingMismatch.value) {
    const pricing = userData.settings.pricing;
    pushUnique({
      tone: 'warn',
      text: `当前 CHAIN 行情口径（${activeExchange.value} · ${activePriceMode.value}）与 FIN 设置（${pricing.exchange} · ${(pricing.method as ChainPriceMode | undefined) ?? 'DEFAULT'}）不同，日利润不可直接比较。`,
    });
  }

  if (dirty.value) {
    pushUnique({
      tone: 'warn',
      text: priceStale.value
        ? '行情数据已更新，当前方案仍按上次计算时的价格；点击上方「规划」按最新价格重新计算以对齐 FIN。'
        : '参数或微调已修改，尚未重新计算；点击上方「规划」应用最新配置。',
    });
  }

  if (!profitOk.value) {
    const l = landed.value;
    pushUnique({
      tone: 'danger',
      text: `警告：未满足利润门槛（均利 ${fmtProfit(l ? l.avgBaseProfit : p.avgBaseProfit)} / 门槛 ${fixed0(activeCfg.value.minAvgBaseProfit)}；最低单基 ${fmtProfit(l ? l.minBaseProfit : p.minBaseProfit)} / 门槛 ${fixed0(activeCfg.value.minSingleBaseProfit ?? 0)}），以下展示参考方案。`,
    });
  }

  if (p.cyclesDetected.length > 0) {
    pushUnique({
      tone: 'warn',
      text: `成环依赖提醒：已自动断开闭环 —— ${p.cyclesDetected.join('、')}`,
    });
  }

  if (p.marketWarnings.length > 0) {
    pushUnique({
      tone: 'warn',
      text: `市场消化提醒（${activeExchange.value}）：${p.marketWarnings.map(fmtMktWarn).join('；')}`,
    });
  }

  if (p.unpricedTickers.length > 0) {
    pushUnique({
      tone: 'warn',
      text: `缺价提醒（${activeExchange.value}）：${p.unpricedTickers.join('、')}`,
    });
  }

  return items;
});

const showDeploymentStrip = computed(
  () =>
    deployment.value !== undefined &&
    (deployment.value.selectedExistingCount > 0 || deployment.value.matchedExistingCount > 0),
);

const cogcCounts = computed(() => (plan.value ? buildCogcCounts(plan.value.bases) : []));

const kpis = computed(() =>
  plan.value
    ? buildKpiCards({
        plan: plan.value,
        landed: landed.value,
        targets: activeTargets.value,
        config: activeCfg.value,
        profitOk: profitOk.value,
        rec: rec.value,
        deployment: deployment.value,
        existingByPlanet: existingSiteByPlanet.value,
        basePlanetMap: committedBasePlanetMap.value,
        detailsBusy: planetData.busy.detCnt > 0,
        positiveClass: C.ColoredValue.positive,
        negativeClass: C.ColoredValue.negative,
      })
    : [],
);
</script>

<template>
  <template v-if="plan">
    <div
      v-for="(b, i) in banners"
      :key="i"
      :class="[
        s.banner,
        toneClass(b.tone),
        b.showAllowNewBasesCue && s.row,
        b.showAllowNewBasesCue && s.between,
      ]">
      <span>{{ b.text }}</span>
      <PrunButton
        v-if="b.showAllowNewBasesCue"
        primary
        @click="store.enableAllowNewBasesAndReplan()">
        开启「允许自动新建补齐」并重新规划
      </PrunButton>
    </div>

    <div v-if="showDeploymentStrip && deployment" :class="[s.strip, s.col, s.retrofitSummary]">
      <div :class="[s.row, s.between]">
        <span :class="s.row">
          <strong>{{ activeIsPureRetrofit ? '改造汇总：' : '部署汇总：' }}</strong>
          <span v-if="deployment.selectedExistingCount > 0" :class="s.pill">
            已选现有基地 {{ deployment.selectedExistingCount }}
          </span>
          <span :class="[s.pill, deployment.matchedExistingCount > 0 ? s.tGood : s.tWarn]">
            改造现有基地 {{ deployment.matchedExistingCount }}
          </span>
          <span v-if="deployment.newBaseCount > 0" :class="[s.pill, s.tAccent]">
            新建基地 {{ deployment.newBaseCount }}
          </span>
          <span v-if="deployment.unmatchedCount > 0" :class="[s.pill, s.tDanger]">
            未匹配 {{ deployment.unmatchedCount }}
          </span>
          <span v-if="deployment.demolishedPlatforms > 0" :class="[s.pill, s.tWarn]">
            拆除平台 {{ deployment.demolishedPlatforms }}
          </span>
          <span :class="[s.pill, deployment.addedPermits > 0 ? s.tWarn : '']">
            新增许可 {{ deployment.addedPermits }}
          </span>
          <span
            v-if="deployment.matchedExistingCount > 0 && deployment.hasPreRetrofitBaseline"
            :class="[s.pill, deployment.retrofitAvgProfitBelowBaseline ? s.tDanger : s.tGood]">
            改造前均利 {{ fmtProfit(deployment.preRetrofitAvgProfit) }} → 改造后均利
            {{ fmtProfit(deployment.postRetrofitAvgProfit) }}/天（Δ
            {{ fmtProfit(deployment.retrofitAvgProfitDelta) }}/天）
          </span>
        </span>
        <span v-if="deployment.unusedExistingSiteIds.length > 0" :class="[s.pill, s.tWarn]">
          未使用现有基地 {{ deployment.unusedExistingSiteIds.join('、') }}
        </span>
      </div>
      <template v-if="deployment.matchedExistingCount > 0">
        <div :class="s.row">
          <span><strong>改造新建建材：</strong>{{ deployment.buildText }}</span>
        </div>
        <div :class="s.row">
          <span><strong>拆旧回收：</strong>{{ deployment.reclaimText }}</span>
        </div>
        <div :class="s.row">
          <span>
            <strong>改造建材净需求：</strong>{{ deployment.netText }}
            <span :class="s.muted">（正数需补充，负数表示回收有余）</span>
          </span>
          <span :class="[s.pill, s.tAccent]">
            改造净建材成本 {{ fixed0(deployment.retrofitNetCost) }}
          </span>
          <span v-if="deployment.newBaseCount > 0" :class="s.pill">
            新建基地投入 {{ fixed0(deployment.newBuildCost) }} · 总净投入
            {{ fixed0(deployment.totalNetCapex) }}
          </span>
          <PrunButton
            dark
            :disabled="retrofitActDisabled"
            :title="retrofitActTooltip"
            @click="openRetrofitMaterialsAct($event)">
            购材 ACT
          </PrunButton>
        </div>
        <div :class="s.muted">
          BPLAN / JH 只导出竣工目标建筑，不包含拆旧动作；请先按下方各基地清单拆旧。
        </div>
      </template>
    </div>

    <div :class="s.kpiGrid">
      <div v-for="k in kpis" :key="k.title" :class="[s.kpiCard, k.accent && s.kpiAccent]">
        <span :class="s.kpiTitle">{{ k.title }}</span>
        <span :class="[s.kpiVal, k.cls]">{{ k.val }}</span>
        <span :class="s.kpiSub">{{ k.sub }}</span>
      </div>
    </div>

    <div v-if="cogcCounts.length > 0" :class="[s.strip, s.row]">
      <strong :class="s.lbl">各基地 CoGC 统计：</strong>
      <span
        v-for="c in cogcCounts"
        :key="c.code"
        :class="[s.pill, c.code === 'NONE' ? s.tWarn : s.tGood]">
        {{ c.label }} ×{{ c.count }}
      </span>
    </div>

    <div v-if="plan.alternatives.length > 1" :class="s.row">
      <span :class="s.lbl">备选配方路线：</span>
      <button
        v-for="a in plan.alternatives"
        :key="a.id"
        type="button"
        :aria-pressed="a.id === plan.selectedRouteId"
        :class="[s.routeChip, a.id === plan.selectedRouteId && s.routeChipActive]"
        @click="store.selectRoute(a.id)">
        {{ a.label }}（{{ a.baseCount }}基 · 均利 {{ fixed0(a.avgBaseProfit) }} · 产
        {{ fixed1(a.targetDailyOutput) }}）
      </button>
    </div>
  </template>
</template>
