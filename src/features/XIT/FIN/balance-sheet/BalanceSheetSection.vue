<script setup lang="ts">
import { formatChange } from './utils';
import { SectionData } from './section';
import { PartialBalanceSheet } from '@src/core/balance/balance-sheet';
import BalanceSheetRow from './BalanceSheetRow.vue';
import { formatCurrency } from '@src/utils/format';
import ChartButtonCell from './ChartButtonCell.vue';
import { useSheetColumns } from './columns';

const { current, last, previous, section } = defineProps<{
  current: PartialBalanceSheet;
  last?: PartialBalanceSheet;
  previous?: PartialBalanceSheet;
  section: SectionData;
}>();

const columns = useSheetColumns();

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

const totalClass = computed(() => {
  if (!section.coloredChange) {
    return undefined;
  }
  const change = calculateChange(section.value);
  if (change === undefined) {
    return undefined;
  }

  return {
    [C.ColoredValue.positive]: change > 0,
    [C.ColoredValue.negative]: change < 0,
  };
});
</script>

<template>
  <tbody>
    <tr>
      <th :colspan="columns.count.value">{{ section.name }}</th>
    </tr>
    <BalanceSheetRow
      v-for="row in section.children"
      :key="row.name"
      :current="current"
      :last="last"
      :previous="previous"
      :row="row"
      :indent="0"
      :excluded="row.excluded" />
    <tr :class="C.IncomeStatementPanel.totals">
      <td :class="C.IncomeStatementPanel.number">合计</td>
      <td>{{ formatCurrency(calculate(current, section.value)) }}</td>
      <td v-if="columns.showLast.value">{{ formatCurrency(calculate(last, section.value)) }}</td>
      <td v-if="columns.showPrevious.value">
        {{ formatCurrency(calculate(previous, section.value)) }}
      </td>
      <td :class="totalClass">{{ formatChange(calculateChange(section.value)) }}</td>
      <ChartButtonCell v-if="columns.showChart.value" :chart-id="section.chartId" />
    </tr>
  </tbody>
</template>

<style scoped>
tbody tr > :not(:first-child) {
  text-align: right;
}
</style>
