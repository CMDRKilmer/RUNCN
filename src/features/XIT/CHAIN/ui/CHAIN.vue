<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunButton from '@src/components/PrunButton.vue';
import { showTileOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { fioBuildingsStore, loadFioBuildings } from '@src/features/XIT/PLAN/fio-buildings';
import { loadWorkforceNeeds, workforceNeedsStore } from '@src/features/XIT/PLAN/workforce-needs';
import { BUILDING_TO_EXT_TYPE } from '../domain/recipes';
import { buildFlowSummary, buildFlowTables } from '../state/selectors';
import { provideChainStore, useChainStore } from '../state/use-chain-store';
import BaseCard from './BaseCard.vue';
import ControlDeck from './ControlDeck.vue';
import ExistingSitesBar from './ExistingSitesBar.vue';
import FlowsTab from './FlowsTab.vue';
import GenerateChainActDialog from './GenerateChainActDialog.vue';
import NodeTreeTab from './NodeTreeTab.vue';
import PlanSummaryHeader from './PlanSummaryHeader.vue';
import { bldgLabel } from './formatters';
import s from './CHAIN.module.css';

const store = useChainStore();
provideChainStore(store);

const {
  planetData,
  uiConfig,
  targets,
  exportTag,
  existingSiteIds,
  isPureRetrofit,
  activeIsPureRetrofit,
  nodeOverrides,
  baseOverrides,
  hasAnyEditing,
  committedBasePlanetMap,
  committedPlanetUseCount,
  hasAnyPlanetConflict,
  hasAnyRetrofitMissing,
  hasAnyPlanetShift,
  tab,
  busyExport,
  notice,
  isLoading,
  planRequest,
  planningBusy,
  plan,
  rec,
  activeExchange,
  planExportTag,
  globalConstructionMaterialEntries,
  hasAnyGlobalNetMaterials,
} = store;

const tabs = computed(() => [
  { id: 'bases' as const, label: `基地蓝图与选址 (${plan.value?.bases.length ?? 0})` },
  { id: 'tree' as const, label: `产业链结构 (${plan.value?.nodes.length ?? 0})` },
  { id: 'flows' as const, label: '全链净物流与采购' },
]);

const bldgOpts = computed(() =>
  (fioBuildingsStore.buildings ?? [])
    .filter(b => b.Recipes.length > 0 || b.Ticker in BUILDING_TO_EXT_TYPE)
    .map(b => ({ ticker: b.Ticker, label: `${bldgLabel(b.Ticker)} (${b.AreaCost}m²)` }))
    .sort((a, b) => a.ticker.localeCompare(b.ticker)),
);

const flowTables = computed(() => buildFlowTables(plan.value));
const flowSummary = computed(() => buildFlowSummary(plan.value));

const sortedBases = computed(() => {
  const current = plan.value;
  if (!current || current.bases.length <= 1) {
    return current?.bases ?? [];
  }
  const targetRank = new Map(current.targetTickers.map((t, i) => [t, i]));
  const rankOf = (base: (typeof current.bases)[number]): number => {
    if (!base.isTerminal) {
      return Number.MAX_SAFE_INTEGER;
    }
    let best = current.targetTickers.length;
    for (const ticker of base.producedTickers) {
      const r = targetRank.get(ticker);
      if (r !== undefined && r < best) {
        best = r;
      }
    }
    return best;
  };
  return [...current.bases].sort((a, b) => rankOf(a) - rankOf(b));
});

const isPlanetConflicted = (baseKey: string): boolean => {
  const pid = committedBasePlanetMap.value.get(baseKey);
  return pid !== undefined && (committedPlanetUseCount.value.get(pid.toUpperCase()) ?? 0) > 1;
};

const batchExportDisabled = computed(
  () =>
    busyExport.value ||
    hasAnyEditing.value ||
    hasAnyPlanetConflict.value ||
    hasAnyRetrofitMissing.value,
);

const globalActDisabled = computed(
  () =>
    hasAnyEditing.value ||
    hasAnyPlanetConflict.value ||
    hasAnyRetrofitMissing.value ||
    hasAnyPlanetShift.value ||
    !hasAnyGlobalNetMaterials.value,
);

const globalActTooltip = computed(() => {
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
  if (!hasAnyGlobalNetMaterials.value) {
    return '当前方案没有需要采购的正净需求建材';
  }
  return '按全链各基地建材净需求（含改造净需求与新建基地建材）生成 XIT ACT 采购包';
});

function openGlobalMaterialsAct(ev: Event) {
  const entries = globalConstructionMaterialEntries.value;
  const retrofitCount = entries.filter(e => e.isRetrofit).length;
  const newCount = entries.length - retrofitCount;
  showTileOverlay(ev, GenerateChainActDialog, {
    title: '生成全链建材净需求 ACT 包',
    summaryLabel: `${planExportTag.value} 产业链（共 ${entries.length} 座基地：${retrofitCount} 改造 / ${newCount} 新建）`,
    defaultPackageName: `GOUCAI CHAIN ${planExportTag.value}`,
    defaultExchange: activeExchange.value,
    entries,
    initialScope: 'all',
    isGlobal: true,
  });
}
</script>

<template>
  <div :class="s.root">
    <ControlDeck />

    <div v-if="notice.err" :class="[s.banner, s.tDanger]">{{ notice.err }}</div>
    <div v-if="notice.warn" :class="[s.banner, s.tWarn]">{{ notice.warn }}</div>
    <div v-if="notice.ok" :class="[s.banner, s.tGood]">{{ notice.ok }}</div>

    <ExistingSitesBar />

    <div v-if="isLoading" :class="s.row">
      <LoadingSpinner />
      <span :class="s.muted">正在加载建筑、人口消耗、物料、行情与星球数据…</span>
    </div>
    <div v-else-if="fioBuildingsStore.error" :class="[s.banner, s.tDanger]">
      FIO 建筑数据加载失败。
      <PrunButton dark @click="loadFioBuildings">重试</PrunButton>
    </div>
    <div
      v-else-if="!workforceNeedsStore.loading && workforceNeedsStore.needs === undefined"
      :class="[s.banner, s.tDanger]">
      人口消耗数据加载失败。
      <PrunButton dark @click="loadWorkforceNeeds">重试</PrunButton>
    </div>
    <div
      v-else-if="planetData.idxErr.value && planetData.planets.value.length === 0"
      :class="[s.banner, s.tDanger]">
      星球索引加载失败（{{ planetData.idxErr.value }}）。
      <PrunButton dark @click="planetData.ensureIdx(true)">重试</PrunButton>
    </div>
    <div v-else-if="targets.length === 0" :class="s.empty">
      请在上方「终端产物基地」中添加至少 1 个终端产物（例如 <code>HCB</code>、<code>RAT</code>、
      <code>FE</code>、<code>SF</code>），点击「规划」后将统一规划上游供应链并剪枝低利润基地。
    </div>
    <div v-else-if="!planRequest" :class="s.empty">
      参数已就绪。点击上方「<strong>规划</strong>」按钮开始计算产业链方案（修改配置或微调后也需再次点击「规划」才会重新计算）。
      <template v-if="existingSiteIds.length > 0">
        {{
          isPureRetrofit
            ? `当前为纯改造模式，仅使用已选的 ${existingSiteIds.length} 座现有基地。`
            : `当前为混合扩展模式，已选 ${existingSiteIds.length} 座现有基地与候选新星同台竞争。`
        }}
      </template>
    </div>
    <div v-else-if="planningBusy && !plan" :class="s.row">
      <LoadingSpinner />
      <span :class="s.muted">正在计算产业链规划与选址方案…</span>
    </div>
    <div v-else-if="!plan || plan.bases.length === 0" :class="[s.banner, s.tWarn]">
      <template v-if="activeIsPureRetrofit">
        未找到
        <strong>{{ exportTag }}</strong>
        的可生产方案，或所选现有基地无法容纳目标基地（可能是无配方、所选基地缺少矿藏/肥力，或现有基地数量不足）。
      </template>
      <template v-else>
        未找到
        <strong>{{ exportTag }}</strong>
        的可生产方案（可能是无配方、代码有误，或当前星球筛选条件下缺少对应矿藏/可耕星）。
      </template>
      <div v-for="(w, i) in rec?.warnings ?? []" :key="`warn-${i}`">{{ w }}</div>
      <div :class="s.row">
        <PrunButton
          v-if="activeIsPureRetrofit"
          primary
          @click="store.enableAllowNewBasesAndReplan()">
          开启「允许自动新建补齐」并重新规划
        </PrunButton>
        <PrunButton
          v-if="uiConfig.reqUnemp"
          dark
          :disabled="planetData.busy.popr"
          @click="store.refreshPoprData()">
          {{ planetData.busy.popr ? '查失业人口…' : '拉取候选星失业人口' }}
        </PrunButton>
      </div>
    </div>

    <template v-else>
      <PlanSummaryHeader />

      <div :class="[s.tabBar, s.row, s.between]">
        <div :class="s.row" role="tablist" aria-label="产业链规划视图">
          <PrunButton
            v-for="t in tabs"
            :key="t.id"
            role="tab"
            :aria-selected="tab === t.id"
            :primary="tab === t.id"
            :dark="tab !== t.id"
            @click="tab = t.id">
            {{ t.label }}
          </PrunButton>
        </div>
        <div :class="s.row">
          <PrunButton
            primary
            :disabled="batchExportDisabled"
            title="将拆分后的每座单基地分别导出为 BPLAN 基地计划至 XIT JH（可在 XIT BMAT 汇总建材）"
            @click="store.exportAllToJh()">
            {{ busyExport ? '保存中…' : '导出各基地至 JH' }}
          </PrunButton>
          <PrunButton
            dark
            :disabled="globalActDisabled"
            :title="globalActTooltip"
            @click="openGlobalMaterialsAct($event)">
            全链购材 ACT
          </PrunButton>
          <PrunButton dark :disabled="planetData.busy.idx" @click="planetData.ensureIdx(true)">
            {{ planetData.busy.idx ? '更新星图…' : '刷新星球索引' }}
          </PrunButton>
          <PrunButton
            v-if="rec"
            dark
            :disabled="planetData.busy.popr"
            @click="store.refreshPoprData()">
            {{ planetData.busy.popr ? '查失业人口…' : '拉取候选星失业人口' }}
          </PrunButton>
        </div>
      </div>

      <div v-if="tab === 'bases'" :class="s.col">
        <div v-if="planetData.idxErr.value" :class="[s.banner, s.tWarn]">
          星球索引刷新失败（{{ planetData.idxErr.value }}），当前沿用本地缓存数据。
        </div>
        <BaseCard
          v-for="base in sortedBases"
          :key="base.key"
          :base="base"
          :base-state="baseOverrides[base.key]"
          :planet-conflict="isPlanetConflicted(base.key)"
          :bldg-opts="bldgOpts" />
      </div>

      <NodeTreeTab
        v-else-if="tab === 'tree'"
        :nodes="plan.nodes"
        :target-tickers="plan.targetTickers"
        :bases="plan.bases"
        :node-overrides="nodeOverrides"
        :active-exchange="activeExchange"
        @override="store.setNodeOverride" />

      <FlowsTab
        v-else
        :flow-tables="flowTables"
        :flow-summary="flowSummary"
        @open-cbuy="store.openCbuyQuote" />
    </template>
  </div>
</template>
