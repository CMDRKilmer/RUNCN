<script setup lang="ts">
import FinHeader from '@src/features/XIT/FIN/FinHeader.vue';
import HistoryChart from './trend/HistoryChart.vue';
import AssetPieChart from './trend/AssetPieChart.vue';
import LocationsPieChart from './trend/LocationsPieChart.vue';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import SectionHeader from '@src/components/SectionHeader.vue';
import { charts } from './trend/charts';
import { finContextKey } from './fin-context';
import fin from './fin.module.css';

// 独立打开时由包装组件传 chartId；嵌在 XIT FIN 里时取 `XIT FIN TREND <id>` 的第二段参数。
// fill：铺满整个窗口（单独看图表时用）；否则作为整页里的一段。
const { chartId: ownChartId, fill } = defineProps<{ chartId?: string; fill?: boolean }>();
const context = inject(finContextKey, undefined);
const parameter = computed(() => (ownChartId ?? context?.subParameter.value ?? '').toUpperCase());

const finch = ref(Math.random() < 0.01);

const chartDef = computed(() => charts.value.find(x => x.value === parameter.value));
</script>

<template>
  <div :class="[$style.root, fill ? $style.fill : fin.page]">
    <template v-if="finch">
      <SectionHeader>Finch</SectionHeader>
      <img
        src="https://refined-prun.github.io/assets/finch.jpeg"
        alt="Finch"
        :class="$style.clickable"
        @click="finch = false" />
    </template>
    <template v-else-if="!parameter">
      <FinHeader>历史走势</FinHeader>
      <div :class="$style.clickable">
        <HistoryChart />
      </div>
      <FinHeader>资产分布</FinHeader>
      <div :class="$style.pies">
        <div :class="$style.pie">
          <span :class="fin.note">流动 / 非流动</span>
          <AssetPieChart
            :class="$style.clickable"
            @click="() => showBuffer('XIT FIN TREND ASSETS')" />
        </div>
        <div :class="$style.pie">
          <span :class="fin.note">按地点</span>
          <LocationsPieChart
            :class="$style.clickable"
            @click="() => showBuffer('XIT FIN TREND LOCATIONS')" />
        </div>
      </div>
    </template>
    <template v-else-if="chartDef">
      <HistoryChart :chart-def="chartDef" />
    </template>
    <template v-else>
      <AssetPieChart v-if="parameter === 'ASSETS'" fill />
      <LocationsPieChart v-else-if="parameter === 'LOCATIONS'" fill />
      <span v-else>错误：无效的图表类型</span>
    </template>
  </div>
</template>

<style module>
.root {
  display: flex;
  flex-direction: column;
}

.fill {
  position: absolute;
  inset: 0;
  margin: 5px;
}

.clickable {
  cursor: pointer;
}

/* 图表任意宽度都能读：窄屏纵向堆叠，≥ 640 两张饼并排。 */
.pies {
  display: grid;
  gap: 12px;
  grid-template-columns: minmax(0, 1fr);
}

@container fin (min-width: 640px) {
  .pies {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

.pie {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
</style>
