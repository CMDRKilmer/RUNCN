<script setup lang="ts">
import { computed } from 'vue';
import { getProgressClass } from '@src/features/XIT/CONTS/utils';

const props = defineProps<{
  current: number;
  total: number;
  showText?: boolean;
}>();

const progress = computed(() => {
  if (props.total === 0) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round((props.current / props.total) * 100)));
});

const progressClass = computed(() => getProgressClass(progress.value));

const displayText = computed(() => `${props.current}/${props.total}`);
</script>

<template>
  <div :class="$style.container">
    <div :class="$style.track">
      <div :class="[$style.fill, $style[progressClass]]" :style="{ width: progress + '%' }"></div>
    </div>
    <span v-if="showText" :class="$style.progressText">{{ displayText }}</span>
  </div>
</template>

<style module>
.container {
  display: flex;
  align-items: center;
  gap: 6px;
}

.track {
  flex: 1;
  height: 6px;
  min-width: 40px;
  border-radius: 999px;
  overflow: hidden;
  background-color: var(--rp-progress-track);
  border: 1px solid var(--rp-progress-border);
  box-sizing: border-box;
}

.fill {
  height: 100%;
  border-radius: 999px;
  background-color: var(--rp-progress-good);
  transition: width 220ms ease;
}

.fill.active {
  background-color: var(--rp-progress-warning);
}

.fill.pending {
  background-color: var(--rp-ctrl-muted);
}

.progressText {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
</style>
