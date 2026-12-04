<script setup lang="ts">
import Tooltip from '@src/components/Tooltip.vue';
import type { Figure } from '@src/core/finance/reconcile';
import SourceDot from './SourceDot.vue';
import fin from '@src/features/XIT/FIN/fin.module.css';

const { label, value, sub, tooltip, figure, hero, valueClass } = defineProps<{
  label: string;
  value: string;
  sub?: string;
  tooltip?: string;
  figure?: Figure;
  hero?: boolean;
  valueClass?: unknown;
}>();
</script>

<template>
  <div :class="[fin.card, hero && fin.hero]">
    <div :class="fin.cardLabel">
      {{ label }}
      <Tooltip v-if="tooltip" :tooltip="tooltip" position="bottom" :class="$style.tooltip" />
    </div>
    <div :class="[fin.cardValue, valueClass]">{{ value }}</div>
    <div v-if="sub" :class="fin.cardSub">
      <slot name="sub">{{ sub }}</slot>
    </div>
    <slot />
    <span v-if="figure" :class="fin.cardDot"><SourceDot :figure="figure" /></span>
  </div>
</template>

<style module>
.tooltip {
  padding: 0;
}
</style>
