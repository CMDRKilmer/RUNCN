<script setup lang="ts">
import { PartialBalanceSheet } from '@src/core/balance/balance-sheet';
import { SectionData } from './section';
import { formatAmount, formatChange } from './utils';
import RowExpandButton from '@src/components/RowExpandButton.vue';
import Tooltip from '@src/components/Tooltip.vue';
import ChartButtonCell from './ChartButtonCell.vue';
import SourceDot from '@src/features/XIT/FIN/parts/SourceDot.vue';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { useSheetColumns } from './columns';
import fin from '@src/features/XIT/FIN/fin.module.css';

const { current, indent, last, previous, row, excluded } = defineProps<{
  current: PartialBalanceSheet;
  indent: number;
  last?: PartialBalanceSheet;
  previous?: PartialBalanceSheet;
  row: SectionData;
  excluded?: boolean;
}>();

const $style = useCssModule();

const excludedClass = computed(() => (excluded ? $style.excluded : null));
const columns = useSheetColumns();
// XS 档没有图表列，改由行名称打开图表。
const chartViaName = computed(() => !columns.showChart.value);

const expanded = ref(false);

function openChart() {
  showBuffer(`XIT FIN TREND ${row.chartId}`);
}

function formatRowAmount(sheet: PartialBalanceSheet | undefined, row: SectionData) {
  const amount = calculate(sheet, row.value);
  if (amount === undefined) {
    return '--';
  }
  const formatted = formatAmount(amount);
  return row.less ? `(${formatted})` : formatted;
}

/** 当前列：模型给了取值就优先用它，否则从估值快照算。 */
function formatCurrentAmount() {
  const amount = row.figure !== undefined ? row.figure().value : calculate(current, row.value);
  if (amount === undefined) {
    return '--';
  }
  const formatted = formatAmount(amount);
  return row.less ? `(${formatted})` : formatted;
}

function calculate(
  sheet: PartialBalanceSheet | undefined,
  selector: (x: PartialBalanceSheet) => number | undefined,
) {
  return sheet !== undefined ? selector(sheet) : undefined;
}

function calculateChange(selector: (x: PartialBalanceSheet) => number | undefined) {
  const fromLast = calculate(last, selector);
  const fromPrevious = calculate(previous, selector);
  if (fromLast === undefined || fromPrevious === undefined || fromPrevious === 0) {
    return undefined;
  }
  return (fromLast - fromPrevious) / fromPrevious;
}

// 窄屏隐藏的列放进气泡，不丢数据。
const hiddenTip = computed(() => {
  const parts: string[] = [];
  if (!columns.showLast.value) {
    parts.push(`上周 ${formatRowAmount(last, row)}`);
  }
  if (!columns.showPrevious.value) {
    parts.push(`再上周 ${formatRowAmount(previous, row)}`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
});
</script>

<template>
  <tr :class="excludedClass">
    <td>
      <template v-if="indent > 0">
        <RowExpandButton v-for="i in indent" :key="i" :class="$style.hidden" />
      </template>
      <RowExpandButton v-model="expanded" :class="!row.children ? $style.hidden : null" />
      <template v-if="row.less"> 减项：</template>
      <button v-if="chartViaName" type="button" :class="fin.linkButton" @click="openChart">
        {{ row.name }}
      </button>
      <template v-else>{{ row.name }}</template>
      <Tooltip
        v-if="row.excluded"
        tooltip="此条目未包含在权益计算中。
         要包含它，请在 XIT SET FIN 中开启完整权益模式。"
        :class="$style.tooltip" />
      <Tooltip v-else-if="row.tooltip" :tooltip="row.tooltip" :class="$style.tooltip" />
      <SourceDot v-if="row.figure" :figure="row.figure()" />
    </td>
    <td v-floating-tip="hiddenTip">{{ formatCurrentAmount() }}</td>
    <td v-if="columns.showLast.value">{{ formatRowAmount(last, row) }}</td>
    <td v-if="columns.showPrevious.value">{{ formatRowAmount(previous, row) }}</td>
    <td>{{ formatChange(calculateChange(row.value)) }}</td>
    <ChartButtonCell v-if="columns.showChart.value" :chart-id="row.chartId" />
  </tr>
  <template v-if="row.children && expanded">
    <BalanceSheetRow
      v-for="child in row.children"
      :key="child.name"
      :current="current"
      :last="last"
      :previous="previous"
      :row="child"
      :indent="indent + 1"
      :excluded="excluded || child.excluded" />
  </template>
</template>

<style module>
.hidden {
  visibility: hidden;
}

.excluded {
  opacity: 0.7;
}

.tooltip {
  padding: 0;
}
</style>

<style scoped>
tbody tr > :not(:first-child) {
  text-align: right;
}
</style>
