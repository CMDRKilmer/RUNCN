<script setup lang="ts">
import { PAIRS, splitPair } from './pairs';

// 6 个货币对按钮：点选只切换基准/报价货币（ticker），方向交给 FXPO 的买入/卖出按钮。
const { current, onPick } = defineProps<{
  current: string;
  onPick: (pair: string) => void;
}>();
</script>

<template>
  <div :class="$style.pairs">
    <button
      v-for="p in PAIRS"
      :key="p"
      type="button"
      :class="[$style.pair, p === current ? $style.pairActive : null]"
      @click="onPick(p)">
      <span :class="$style.base">{{ splitPair(p).base }}</span>
      <span :class="$style.arrow">⇄</span>
      <span :class="$style.quote">{{ splitPair(p).quote }}</span>
    </button>
  </div>
</template>

<style module>
.pairs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 4px;
}

.pair {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: 2px 0;
  font-size: 11px;
  white-space: nowrap;
  cursor: pointer;
  background: transparent;
  border: 1px solid var(--rp-ctrl-border, rgba(128, 128, 128, 0.4));
  border-radius: var(--rp-ctrl-radius, 2px);
  color: inherit;
}

.pair:hover {
  border-color: var(--rp-ctrl-focus, rgba(128, 180, 220, 0.8));
}

.pairActive {
  background: var(--rp-ctrl-checked, rgba(60, 120, 170, 0.35));
  border-color: var(--rp-ctrl-focus, rgba(128, 180, 220, 0.8));
}

.base {
  font-weight: 700;
}

.arrow {
  opacity: 0.55;
  font-size: 10px;
}

.quote {
  opacity: 0.75;
}
</style>
