<script setup lang="ts">
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { calculateSiteProfitability } from '@src/core/profitability';
import { estimatedDailyProfit } from '@src/core/finance/model';
import { sumBy } from '@src/utils/sum-by';
import { fixed0, formatCurrency, percent2 } from '@src/utils/format';
import EmptyState from './parts/EmptyState.vue';
import EstimateBanner from './parts/EstimateBanner.vue';
import StatCard from './parts/StatCard.vue';
import FinHeader from './FinHeader.vue';
import fin from './fin.module.css';
import { useTier } from './fin-context';

const tier = useTier();
const compactList = computed(() => tier.value === 'xs' || tier.value === 's');

const estimated = computed(() => sitesStore.all.value?.map(x => calculateSiteProfitability(x)));
const entries = computed(
  () => estimated.value?.filter(x => x !== undefined).sort((a, b) => b.profit - a.profit) ?? [],
);
// 缺少劳动力或价格数据的基地估算不出来；合计只含可估算的部分，不能当成 0。
const unevaluable = computed(() => estimated.value?.filter(x => x === undefined).length ?? 0);
const totalsAvailable = computed(() => entries.value.length > 0);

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
        <StatCard label="每日利润率" :value="marginText" :value-class="profitClass(dailyMargin)" />
      </div>
      <p v-if="totalsAvailable && unevaluable > 0" :class="fin.note">
        另有 {{ unevaluable }} 个基地缺少劳动力或价格数据，无法估算；以上合计只含可估算的
        {{ entries.length }} 个基地。
      </p>

      <FinHeader>按星球分布</FinHeader>
      <EmptyState v-if="entries.length === 0">
        暂无可估算的基地{{
          unevaluable > 0 ? `（${unevaluable} 个基地缺少劳动力或价格数据）` : ''
        }}。
      </EmptyState>
      <div v-else-if="compactList" :class="$style.list">
        <details v-for="entry in entries" :key="entry.name" :class="fin.card">
          <summary :class="$style.summary">
            <span :class="$style.name">{{ entry.name }}</span>
            <span :class="[fin.num, profitClass(entry.profit)]">
              {{ entry.profit < 0 ? '▼ ' : '' }}{{ fixed0(entry.profit) }}
            </span>
          </summary>
          <dl :class="$style.detail">
            <dt>收入</dt>
            <dd>{{ fixed0(entry.revenue) }}</dd>
            <dt>劳动力</dt>
            <dd>{{ fixed0(entry.workforceCost) }}</dd>
            <dt>材料</dt>
            <dd>{{ fixed0(entry.materialCost) }}</dd>
            <dt>维修</dt>
            <dd>{{ fixed0(entry.repairs) }}</dd>
            <dt>日利润率</dt>
            <dd :class="profitClass(entry.margin)">{{ percent2(entry.margin) }}</dd>
          </dl>
        </details>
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
            <tr v-for="entry in entries" :key="entry.name">
              <td>{{ entry.name }}</td>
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
    </div>
  </div>
</template>

<style module>
.list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.summary {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
}

.name {
  overflow-wrap: anywhere;
}

.detail {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 2px 12px;
  margin: 4px 0 0;
}

.detail dt {
  opacity: 0.85;
}

.detail dd {
  margin: 0;
  text-align: right;
  font-variant-numeric: tabular-nums;
}
</style>
