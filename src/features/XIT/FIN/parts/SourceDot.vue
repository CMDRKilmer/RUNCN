<script setup lang="ts">
import Tooltip from '@src/components/Tooltip.vue';
import type { Figure, Source } from '@src/core/finance/reconcile';
import { money } from '@src/features/XIT/FIN/format';

const { figure } = defineProps<{ figure: Figure }>();

const SOURCE_TEXT: Record<Source, string> = {
  native: '来源：游戏原生会计账',
  derived: '来源：扩展估值',
  merged: '来源：原生与估值合并',
};

const tooltip = computed(() => {
  const text = SOURCE_TEXT[figure.source];
  const mismatch = figure.mismatch;
  if (mismatch === undefined) {
    return text;
  }
  return `${text}；两源不一致：原生 ${money(mismatch.native)}，估值 ${money(mismatch.derived)}`;
});
</script>

<template>
  <Tooltip :tooltip="tooltip" position="top" no-icon>
    <span
      :class="[
        $style.dot,
        $style[figure.source],
        figure.mismatch !== undefined && $style.mismatch,
      ]" />
  </Tooltip>
</template>

<style module>
.dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  box-sizing: border-box;
  border: 1.5px solid currentColor;
  border-radius: 50%;
  vertical-align: middle;
  opacity: 0.6;
}

/* 原生 = 实心，估值 = 空心，合并 = 半实心。 */
.native {
  background-image: linear-gradient(currentColor, currentColor);
}

.derived {
  background-image: none;
}

.merged {
  background-image: linear-gradient(to right, currentColor 50%, transparent 50%);
}

.mismatch {
  color: var(--fin-warn, #f0ad4e);
  opacity: 1;
}
</style>
