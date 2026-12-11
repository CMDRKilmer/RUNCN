<script setup lang="ts">
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import {
  calculateSiteProfitabilityDetail,
  type SiteProfitabilityDetail,
} from '@src/core/profitability';
import { estimatedDailyProfit } from '@src/core/finance/model';
import { useTileState } from '@src/store/user-data-tiles';
import { sumBy } from '@src/utils/sum-by';
import { fixed0, formatCurrency, percent2 } from '@src/utils/format';
import EmptyState from './parts/EmptyState.vue';
import EstimateBanner from './parts/EstimateBanner.vue';
import StatCard from './parts/StatCard.vue';
import FinHeader from './FinHeader.vue';
import SiteProfitDetail, { type SiteOption } from './operations/SiteProfitDetail.vue';
import fin from './fin.module.css';
import { useFinContext } from './fin-context';

const context = useFinContext();
const tier = context.tier;
const compactList = computed(() => tier.value === 'xs' || tier.value === 's');

const estimated = computed(() =>
  sitesStore.all.value?.map(x => calculateSiteProfitabilityDetail(x)),
);
const entries = computed<SiteProfitabilityDetail[]>(
  () => estimated.value?.filter(x => x !== undefined).sort((a, b) => b.profit - a.profit) ?? [],
);
// 缺少劳动力或价格数据的基地估算不出来；合计只含可估算的部分，不能当成 0。
const unevaluable = computed(() => estimated.value?.filter(x => x === undefined).length ?? 0);
const totalsAvailable = computed(() => entries.value.length > 0);

const selectedSiteId = useTileState<string | undefined>('opsSite', undefined);

// 支持 `XIT FIN OPS <星球ID/名称>` 直达对应基地明细；已消费参数存于 tile state，避免切页签重挂载时覆盖用户选择。
const appliedSubParam = useTileState<string | undefined>('opsAppliedParam', undefined);
watch(
  [() => context.subParameter.value, entries],
  ([param, list]) => {
    if (!param || param === appliedSubParam.value || list.length === 0) {
      return;
    }
    const target = param.trim().toLowerCase();
    const match = list.find(
      x =>
        x.naturalId.toLowerCase() === target ||
        x.name.toLowerCase() === target ||
        x.siteId.toLowerCase() === target,
    );
    if (match) {
      selectedSiteId.value = match.siteId;
      appliedSubParam.value = param;
    }
  },
  { immediate: true },
);

const selectedDetail = computed(() => {
  const id = selectedSiteId.value;
  if (!id) {
    return undefined;
  }
  return entries.value.find(x => x.siteId === id);
});

const siteOptions = computed<SiteOption[]>(() =>
  entries.value.map(x => ({
    siteId: x.siteId,
    label: x.naturalId && x.naturalId !== x.name ? `${x.name} (${x.naturalId})` : x.name,
  })),
);

function openDetail(siteId: string) {
  selectedSiteId.value = siteId;
}

function closeDetail() {
  selectedSiteId.value = undefined;
}

const dailyWorkforceCost = computed(() => sumBy(entries.value, x => x.workforceCost));
const dailyMaterialCost = computed(() => sumBy(entries.value, x => x.materialCost));
const dailyRepairs = computed(() => sumBy(entries.value, x => x.repairs));
const dailyRevenue = computed(() => sumBy(entries.value, x => x.revenue));
const dailyProfit = computed(() => estimatedDailyProfit());
const dailyMargin = computed(() => {
  const revenue = dailyRevenue.value;
  const profit = dailyProfit.value.value;
  // 收入为 0 时利润率没有定义，不能显示成 0%。
  if (revenue === undefined || profit === undefined || revenue === 0) {
    return undefined;
  }
  return profit / revenue;
});

function totalText(value: number) {
  return totalsAvailable.value ? formatCurrency(value) : '—';
}

const profitText = computed(() => {
  const value = dailyProfit.value.value;
  return value === undefined ? '—' : formatCurrency(value);
});

const marginText = computed(() => {
  const value = dailyMargin.value;
  return totalsAvailable.value && value !== undefined ? percent2(value) : '—';
});

function profitClass(value: number | undefined) {
  if (value === undefined) {
    return undefined;
  }
  return {
    [C.ColoredValue.positive]: value > 0,
    [C.ColoredValue.negative]: value < 0,
  };
}

const loading = computed(() => sitesStore.all.value === undefined);
</script>

<template>
  <div :class="fin.page">
    <EstimateBanner>
      模型估算，不是已入账数据：按基地当前产量与市场价推出的日速率，仅供决策参考。
    </EstimateBanner>
    <EmptyState v-if="loading" loading />
    <div v-else :class="[fin.estimate, fin.section]">
      <SiteProfitDetail
        v-if="selectedDetail"
        :detail="selectedDetail"
        :site-options="siteOptions"
        @back="closeDetail"
        @select="openDetail" />
      <template v-else>
        <FinHeader>生产概览</FinHeader>
        <div :class="fin.grid">
          <StatCard
            hero
            label="估算日利润"
            :value="profitText"
            :figure="dailyProfit"
            :value-class="profitClass(dailyProfit.value)" />
          <StatCard label="每日收入" :value="totalText(dailyRevenue)" />
          <StatCard label="每日劳动力" :value="totalText(dailyWorkforceCost)" />
          <StatCard label="每日材料" :value="totalText(dailyMaterialCost)" />
          <StatCard label="每日维修" :value="totalText(dailyRepairs)" />
          <StatCard
            label="每日利润率"
            :value="marginText"
            :value-class="profitClass(dailyMargin)" />
        </div>
        <p v-if="totalsAvailable && unevaluable > 0" :class="fin.note">
          另有 {{ unevaluable }} 个基地缺少劳动力或价格数据，无法估算；以上合计只含可估算的
          {{ entries.length }} 个基地。
        </p>

        <FinHeader>
          按星球分布
          <template #right>
            <span v-if="entries.length > 0" :class="fin.note">点击星球查看详细分析</span>
          </template>
        </FinHeader>
        <EmptyState v-if="entries.length === 0">
          暂无可估算的基地{{
            unevaluable > 0 ? `（${unevaluable} 个基地缺少劳动力或价格数据）` : ''
          }}。
        </EmptyState>
        <div v-else-if="compactList" :class="$style.list">
          <button
            v-for="entry in entries"
            :key="entry.siteId"
            type="button"
            :class="[fin.card, $style.siteCard]"
            @click="openDetail(entry.siteId)">
            <div :class="$style.summary">
              <span :class="$style.name">{{ entry.name }}</span>
              <span :class="[fin.num, profitClass(entry.profit)]">
                {{ entry.profit < 0 ? '▼ ' : '' }}{{ fixed0(entry.profit) }}
              </span>
            </div>
            <div :class="$style.cardMeta">
              <span>收入 {{ fixed0(entry.revenue) }}</span>
              <span :class="profitClass(entry.margin)">{{ percent2(entry.margin) }}</span>
              <span :class="$style.chevron">详细 ›</span>
            </div>
          </button>
        </div>
        <div v-else :class="fin.tableWrap">
          <table :class="fin.table">
            <thead>
              <tr>
                <th>名称</th>
                <th :class="fin.num">劳动力</th>
                <th :class="fin.num">材料</th>
                <th :class="fin.num">维修</th>
                <th :class="fin.num">收入</th>
                <th :class="fin.num">日利润</th>
                <th :class="fin.num">日利润率</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="entry in entries"
                :key="entry.siteId"
                :class="[fin.clickable, $style.siteRow]"
                @click="openDetail(entry.siteId)">
                <td>
                  <button
                    type="button"
                    :class="[fin.linkButton, $style.siteLink]"
                    @click.stop="openDetail(entry.siteId)">
                    {{ entry.name }}
                    <span :class="$style.chevron">›</span>
                  </button>
                </td>
                <td :class="fin.num">{{ fixed0(entry.workforceCost) }}</td>
                <td :class="fin.num">{{ fixed0(entry.materialCost) }}</td>
                <td :class="fin.num">{{ fixed0(entry.repairs) }}</td>
                <td :class="fin.num">{{ fixed0(entry.revenue) }}</td>
                <td :class="[fin.num, profitClass(entry.profit)]">{{ fixed0(entry.profit) }}</td>
                <td :class="[fin.num, profitClass(entry.margin)]">{{ percent2(entry.margin) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>
    </div>
  </div>
</template>

<style module>
.list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.siteCard {
  width: 100%;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.siteCard:hover {
  border-color: var(--fin-warn);
}

.summary {
  display: flex;
  justify-content: space-between;
  gap: 8px;
}

.name {
  overflow-wrap: anywhere;
  font-weight: 600;
}

.cardMeta {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.85em;
  opacity: 0.85;
  font-variant-numeric: tabular-nums;
}

.chevron {
  margin-left: auto;
  opacity: 0.7;
}

.siteRow:hover {
  background-image: linear-gradient(var(--fin-fill), var(--fin-fill));
}

.siteLink {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
</style>
