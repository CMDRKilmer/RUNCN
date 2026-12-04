<script setup lang="ts">
import { liveBalanceSheet } from '@src/core/balance/balance-sheet-live';
import { lastBalance, previousBalance } from '@src/store/user-data-balance';
import { ddmmyyyy } from '@src/utils/format';
import BalanceSheetSection from './BalanceSheetSection.vue';
import { useSheetColumns } from './columns';
import type { SectionData } from './section';

const { sections } = defineProps<{ sections: SectionData[] }>();

const columns = useSheetColumns();
</script>

<template>
  <table :class="$style.table">
    <thead>
      <tr>
        <th>&nbsp;</th>
        <th>当前</th>
        <th v-if="columns.showLast.value">
          上周
          <small v-if="lastBalance" :class="$style.date">{{
            ddmmyyyy(lastBalance.timestamp)
          }}</small>
        </th>
        <th v-if="columns.showPrevious.value">
          再上周
          <small v-if="previousBalance" :class="$style.date">
            {{ ddmmyyyy(previousBalance.timestamp) }}
          </small>
        </th>
        <th>变化</th>
        <th v-if="columns.showChart.value" />
      </tr>
    </thead>
    <BalanceSheetSection
      v-for="section in sections"
      :key="section.name"
      :current="liveBalanceSheet"
      :last="lastBalance"
      :previous="previousBalance"
      :section="section" />
  </table>
</template>

<style module>
.table {
  width: 100%;
}

.date {
  display: block;
  font-weight: normal;
  opacity: 0.75;
}
</style>

<style scoped>
table tr > :not(:first-child) {
  text-align: right;
}
</style>
