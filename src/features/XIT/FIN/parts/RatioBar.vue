<script setup lang="ts">
import Tooltip from '@src/components/Tooltip.vue';
import fin from '@src/features/XIT/FIN/fin.module.css';

// 比率条：条只是辅助，数值始终以文字给出。
// ratio 缺失时只显示 `—`，不画条。marker 是刻度线位置（与 ratio 同单位），max 是满条。
const { label, valueText, ratio, max, marker, tone, tooltip } = defineProps<{
  label: string;
  valueText: string;
  ratio: number | undefined;
  max: number;
  marker?: number;
  tone?: 'ok' | 'warn' | 'bad';
  tooltip?: string;
}>();

function pct(value: number) {
  return `${Math.min(Math.max(value / max, 0), 1) * 100}%`;
}

const fillWidth = computed(() =>
  ratio === undefined || !isFinite(ratio) ? (ratio === undefined ? '0%' : '100%') : pct(ratio),
);
const fillClass = computed(() =>
  tone === 'warn' ? fin.warn : tone === 'bad' ? fin.bad : undefined,
);
</script>

<template>
  <div :class="fin.card">
    <div :class="fin.cardLabel">
      {{ label }}
      <Tooltip v-if="tooltip" :tooltip="tooltip" position="bottom" :class="$style.tooltip" />
    </div>
    <div :class="fin.cardValue">{{ valueText }}</div>
    <div v-if="ratio !== undefined" :class="fin.bar">
      <div :class="[fin.barFill, fillClass]" :style="{ width: fillWidth }" />
      <div v-if="marker !== undefined" :class="fin.barMark" :style="{ left: pct(marker) }" />
    </div>
  </div>
</template>

<style module>
.tooltip {
  padding: 0;
}
</style>
