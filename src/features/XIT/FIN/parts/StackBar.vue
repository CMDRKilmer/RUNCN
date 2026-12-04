<script setup lang="ts">
import { chartColors } from '@src/utils/chart-theme';
import fin from '@src/features/XIT/FIN/fin.module.css';

// 堆叠条：任意宽度都可读；图例换行，金额用完整 locale 格式。
export interface StackSegment {
  label: string;
  value: number;
  text: string;
}

const { segments } = defineProps<{ segments: StackSegment[] }>();

const colors = computed(() => chartColors().series);
const visible = computed(() => segments.filter(x => x.value > 0));
const total = computed(() => visible.value.reduce((sum, x) => sum + x.value, 0));

function color(index: number) {
  const list = colors.value;
  const value = list[index % list.length];
  return `linear-gradient(${value}, ${value})`;
}
</script>

<template>
  <div v-if="total > 0">
    <div :class="fin.stack">
      <div
        v-for="(segment, i) in visible"
        :key="segment.label"
        :class="fin.stackPart"
        :style="{ flexGrow: segment.value, backgroundImage: color(i) }" />
    </div>
    <div :class="fin.legend">
      <span v-for="(segment, i) in visible" :key="segment.label" :class="fin.legendItem">
        <span :class="fin.swatch" :style="{ backgroundImage: color(i) }" />
        {{ segment.label }} {{ segment.text }}
      </span>
    </div>
  </div>
</template>
