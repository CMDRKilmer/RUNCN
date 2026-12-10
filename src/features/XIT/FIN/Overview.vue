<script setup lang="ts">
import FinHeader from './FinHeader.vue';
import EmptyState from './parts/EmptyState.vue';
import RatioBar from './parts/RatioBar.vue';
import SourceDot from './parts/SourceDot.vue';
import StackBar, { type StackSegment } from './parts/StackBar.vue';
import StatCard from './parts/StatCard.vue';
import fin from './fin.module.css';
import { useTier } from './fin-context';
import { money } from './format';
import { formatChange } from './balance-sheet/utils';
import { cash, ratios } from '@src/core/finance/model';
import { calculateLocationAssets } from '@src/core/financials';
import { liveBalanceSheet } from '@src/core/balance/balance-sheet-live';
import {
  calcEquity,
  calcTotalAssets,
  calcTotalBuildings,
  calcTotalCashAndCashEquivalents,
  calcTotalInventory,
  calcTotalLiabilities,
  calcTotalLoansReceivable,
  calcTotalNonCurrentAssets,
} from '@src/core/balance/balance-sheet-summary';
import { lastBalance } from '@src/store/user-data-balance';
import { userData } from '@src/store/user-data';
import { fixed0, fixed1, fixed2, percent0, percent1, percent2 } from '@src/utils/format';

const tier = useTier();
const narrow = computed(() => tier.value === 'xs');

const values = computed(() => ratios());
const cashReport = computed(() => cash());
const locations = computed(() => calculateLocationAssets() ?? []);

// 余额为 0 的币种不占卡片；本位币排最前。
const currencies = computed(() => {
  const own = cashReport.value.ownCurrency;
  return cashReport.value.byCurrency
    .filter(x => x.amount !== 0)
    .sort((a, b) => Number(b.currency === own) - Number(a.currency === own));
});

// 较上周：上周末的历史快照 vs 当前值。快照里没有的项为 undefined，不显示涨跌。
function change(now: number | undefined, then: number | undefined) {
  if (now === undefined || then === undefined || then === 0) {
    return undefined;
  }
  return (now - then) / Math.abs(then);
}

function deltaText(value: number | undefined) {
  if (value === undefined || !isFinite(value)) {
    return '较上周 —';
  }
  const arrow = value > 0.0001 ? '▲ ' : value < -0.0001 ? '▼ ' : '';
  return `${arrow}${formatChange(value)} 较上周`;
}

function deltaClass(value: number | undefined, invert = false) {
  if (value === undefined || !isFinite(value)) {
    return undefined;
  }
  const good = invert ? value < 0 : value > 0;
  const bad = invert ? value > 0 : value < 0;
  return { [C.ColoredValue.positive]: good, [C.ColoredValue.negative]: bad };
}

const equityChange = computed(() =>
  change(values.value.equity.value, lastBalance.value ? calcEquity(lastBalance.value) : undefined),
);
const assetsChange = computed(() =>
  change(
    values.value.totalAssets.value,
    lastBalance.value ? calcTotalAssets(lastBalance.value) : undefined,
  ),
);
const liabilitiesChange = computed(() =>
  change(
    values.value.totalLiabilities.value,
    lastBalance.value ? calcTotalLiabilities(lastBalance.value) : undefined,
  ),
);

function formatRatio(ratio: number | undefined) {
  if (ratio === undefined) {
    return '—';
  }
  if (!isFinite(ratio)) {
    return 'N/A';
  }
  const absRatio = Math.abs(ratio);
  if (absRatio > 1000) {
    return ratio > 0 ? '> 1,000' : '< -1,000';
  }
  if (absRatio > 100) {
    return fixed0(ratio);
  }
  if (absRatio > 10) {
    return fixed1(ratio);
  }
  return fixed2(ratio);
}

function formatPercentage(ratio: number | undefined) {
  if (ratio === undefined) {
    return '—';
  }
  if (!isFinite(ratio)) {
    return 'N/A';
  }
  const absRatio = Math.abs(ratio);
  if (absRatio > 10) {
    return ratio > 0 ? '> 1,000%' : '< -1,000%';
  }
  if (absRatio > 1) {
    return percent0(ratio);
  }
  if (absRatio > 0.1) {
    return percent1(ratio);
  }
  return percent2(ratio);
}

const acidTone = computed(() => {
  const ratio = values.value.acidTestRatio.value;
  return ratio !== undefined && ratio < 1 ? 'warn' : 'ok';
});

const debtTone = computed(() => {
  const ratio = values.value.debtRatio.value;
  if (ratio === undefined) {
    return 'ok';
  }
  return ratio > 1 ? 'bad' : ratio > 0.8 ? 'warn' : 'ok';
});

const secondary = computed(() => {
  const value = values.value;
  return [
    {
      label: '速动资产',
      figure: value.quickAssets,
      tooltip:
        '速动资产包括现金及现金等价物、流动应收账款和流动应收贷款。' +
        '这些资产流动性较高，用于计算速动比率。',
    },
    { label: '流动资产', figure: value.currentAssets },
    {
      label: '速动负债',
      figure: value.quickLiabilities,
      tooltip: '速动负债包括流动应付账款和流动应付贷款，代表即时的财务义务。',
    },
    { label: '流动负债', figure: value.currentLiabilities },
    {
      label: '清算价值',
      figure: value.liquidationValue,
      hidden: !userData.fullEquityMode,
      tooltip:
        '公司所有可直接变现资产的市场价值。不包括飞船、总部升级和 ARC 等无法在市场上出售的资产。',
    },
  ].filter(x => !x.hidden);
});

// 资产分布：只给大类，细项在资产负债表里展开。估值未就绪时不画空条。
const assetSegments = computed<StackSegment[] | undefined>(() => {
  const sheet = liveBalanceSheet;
  if (calcTotalAssets(sheet) === undefined) {
    return undefined;
  }
  const cashValue = calcTotalCashAndCashEquivalents(sheet) ?? 0;
  const inventory = calcTotalInventory(sheet) ?? 0;
  const receivables =
    (sheet.assets?.current?.accountsReceivable ?? 0) + (calcTotalLoansReceivable(sheet) ?? 0);
  const buildings = calcTotalBuildings(sheet) ?? 0;
  const otherNonCurrent = (calcTotalNonCurrentAssets(sheet) ?? 0) - buildings;
  return [
    { label: '现金及等价物', value: cashValue },
    { label: '库存', value: inventory },
    { label: '应收', value: receivables },
    { label: '建筑（净值）', value: buildings },
    { label: '其他非流动', value: otherNonCurrent },
  ].map(x => ({ ...x, text: money(x.value) }));
});

const LOCATION_LIMIT = 5;
const showAllLocations = ref(false);
const shownLocations = computed(() =>
  showAllLocations.value ? locations.value : locations.value.slice(0, LOCATION_LIMIT),
);
const maxLocation = computed(() =>
  locations.value.reduce((max, x) => Math.max(max, Math.abs(x.total)), 0),
);

function share(value: number) {
  return maxLocation.value > 0 ? `${(Math.abs(value) / maxLocation.value) * 100}%` : '0%';
}

// 只有一条数据源都没就绪时才显示骨架；任一数据源可用就先渲染可用部分。
const loading = computed(
  () =>
    values.value.totalAssets.value === undefined &&
    cashReport.value.byCurrency.length === 0 &&
    locations.value.length === 0,
);
</script>

<template>
  <div :class="fin.page">
    <EmptyState v-if="loading" loading />
    <template v-else>
      <div :class="fin.heroGrid">
        <StatCard
          hero
          label="权益"
          :value="money(values.equity.value)"
          :figure="values.equity"
          :sub="deltaText(equityChange)">
          <template #sub>
            <span :class="deltaClass(equityChange)">{{ deltaText(equityChange) }}</span>
          </template>
        </StatCard>
        <StatCard
          label="总资产"
          :value="money(values.totalAssets.value)"
          :figure="values.totalAssets"
          :sub="deltaText(assetsChange)">
          <template #sub>
            <span :class="deltaClass(assetsChange)">{{ deltaText(assetsChange) }}</span>
          </template>
        </StatCard>
        <StatCard
          label="总负债"
          :value="money(values.totalLiabilities.value)"
          :figure="values.totalLiabilities"
          :sub="deltaText(liabilitiesChange)">
          <template #sub>
            <span :class="deltaClass(liabilitiesChange, true)">
              {{ deltaText(liabilitiesChange) }}
            </span>
          </template>
        </StatCard>
      </div>

      <div :class="fin.grid">
        <RatioBar
          label="速动比率"
          :value-text="formatRatio(values.acidTestRatio.value)"
          :ratio="values.acidTestRatio.value"
          :max="2"
          :marker="1"
          :tone="acidTone"
          tooltip="速动资产与速动负债之比，判断是否有足够现金支付即时负债。1.0 以上通常表示能覆盖短期债务。" />
        <RatioBar
          label="负债比率"
          :value-text="formatPercentage(values.debtRatio.value)"
          :ratio="values.debtRatio.value"
          :max="1.5"
          :marker="1"
          :tone="debtTone"
          tooltip="总负债与总资产的比率。超过 100% 表示负债超过资产。" />
      </div>

      <div :class="fin.grid">
        <StatCard
          v-for="item in secondary"
          :key="item.label"
          :label="item.label"
          :value="money(item.figure.value)"
          :figure="item.figure"
          :tooltip="item.tooltip" />
      </div>

      <div :class="fin.split">
        <div :class="fin.section">
          <div :class="fin.sectionHead">
            <FinHeader>现金</FinHeader>
            <SourceDot :figure="cashReport.total" />
          </div>
          <div v-if="currencies.length > 0" :class="fin.grid">
            <StatCard
              v-for="entry in currencies"
              :key="entry.currency"
              :label="entry.currency"
              :value="money(entry.amount)"
              :sub="entry.currency === cashReport.ownCurrency ? '本位币' : undefined" />
          </div>
          <EmptyState v-else>{{
            cashReport.byCurrency.length === 0
              ? '尚未收到现金余额：打开一次原生 FIN 后回来即可。'
              : '各币种现金余额均为 0。'
          }}</EmptyState>
          <p :class="fin.note">各币种分别显示，不换汇；未加载或余额为 0 的币种不显示。</p>

          <FinHeader>资产分布</FinHeader>
          <StackBar v-if="assetSegments !== undefined" :segments="assetSegments" />
          <EmptyState v-else>资产估值尚未就绪。</EmptyState>
        </div>

        <div :class="fin.section">
          <FinHeader>资产按地点</FinHeader>
          <div v-if="locations.length > 0" :class="fin.tableWrap">
            <table :class="fin.table">
              <thead>
                <tr>
                  <th>地点</th>
                  <template v-if="!narrow">
                    <th :class="fin.num">流动资产</th>
                    <th :class="fin.num">固定资产</th>
                  </template>
                  <th :class="fin.num">总资产</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="location in shownLocations" :key="location.name">
                  <td>
                    <div>{{ location.name }}</div>
                    <div v-if="narrow" :class="$style.locSub">
                      流动 {{ money(location.current) }} · 固定 {{ money(location.nonCurrent) }}
                    </div>
                  </td>
                  <template v-if="!narrow">
                    <td :class="fin.num">{{ money(location.current) }}</td>
                    <td :class="fin.num">{{ money(location.nonCurrent) }}</td>
                  </template>
                  <td :class="[fin.num, fin.dataBar]" :style="{ '--share': share(location.total) }">
                    {{ money(location.total) }}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          <EmptyState v-else>暂无地点资产数据。</EmptyState>
          <button
            v-if="locations.length > LOCATION_LIMIT"
            type="button"
            :class="fin.linkButton"
            @click="showAllLocations = !showAllLocations">
            {{ showAllLocations ? '收起' : `展开全部（${locations.length}）` }}
          </button>
        </div>
      </div>
    </template>
  </div>
</template>

<style module>
.locSub {
  font-size: 0.85em;
  opacity: 0.8;
  font-variant-numeric: tabular-nums;
}
</style>
