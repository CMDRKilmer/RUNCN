<script setup lang="ts">
const {
  max = 100,
  min = 0,
  step = 1,
} = defineProps<{ max?: number; min?: number; step?: number; onChange?: () => void }>();

const model = defineModel<number>();

const fillPercent = computed(() => {
  const span = max - min;
  if (span <= 0) {
    return '0%';
  }
  const raw = typeof model.value === 'number' ? model.value : Number(model.value ?? min);
  if (!Number.isFinite(raw)) {
    return '0%';
  }
  const ratio = Math.max(0, Math.min(1, (raw - min) / span));
  return `${Math.round(ratio * 1000) / 10}%`;
});
</script>

<template>
  <div>
    <input
      v-model="model"
      :class="$style.input"
      :style="{ '--rp-range-pct': fillPercent }"
      type="range"
      :min="min"
      :max="max"
      :step="step"
      @change="onChange" />
  </div>
</template>

<style module>
.input {
  appearance: none;
  -webkit-appearance: none;
  width: 100%;
  height: 18px;
  margin: 0;
  padding: 0;
  border: 0 !important;
  background: transparent !important;
  cursor: pointer;
}

.input:focus {
  outline: none;
}

.input::-webkit-slider-runnable-track {
  width: 100%;
  height: 6px;
  box-sizing: border-box;
  border-radius: 999px;
  border: 1px solid var(--rp-pop-border-subtle);
  cursor: pointer;
  background: linear-gradient(
    to right,
    var(--rp-ctrl-thumb) 0%,
    var(--rp-ctrl-thumb) var(--rp-range-pct, 0%),
    var(--rp-ctrl-track) var(--rp-range-pct, 0%),
    var(--rp-ctrl-track) 100%
  );
}

.input::-moz-range-track {
  width: 100%;
  height: 6px;
  box-sizing: border-box;
  border-radius: 999px;
  border: 1px solid var(--rp-pop-border-subtle);
  cursor: pointer;
  background-color: var(--rp-ctrl-track);
}

.input::-moz-range-progress {
  height: 6px;
  border-radius: 999px;
  background-color: var(--rp-ctrl-thumb);
}

.input::-webkit-slider-thumb {
  margin-left: 0;
  margin-top: -5px;
  width: 14px;
  height: 14px;
  box-sizing: border-box;
  cursor: pointer;
  border-radius: 999px;
  border: 2px solid var(--rp-ctrl-thumb);
  background-color: var(--rp-ctrl-bg);
  box-shadow: 0 1px 3px color-mix(in srgb, var(--rp-ctrl-text) 25%, transparent);
  transition:
    transform 110ms ease,
    box-shadow 110ms ease;
  z-index: 2;
  appearance: none;
  -webkit-appearance: none;
}

.input::-moz-range-thumb {
  width: 14px;
  height: 14px;
  box-sizing: border-box;
  cursor: pointer;
  border-radius: 999px;
  border: 2px solid var(--rp-ctrl-thumb);
  background-color: var(--rp-ctrl-bg);
  box-shadow: 0 1px 3px color-mix(in srgb, var(--rp-ctrl-text) 25%, transparent);
  transition:
    transform 110ms ease,
    box-shadow 110ms ease;
}

.input:hover::-webkit-slider-thumb {
  transform: scale(1.1);
}

.input:hover::-moz-range-thumb {
  transform: scale(1.1);
}

.input:focus-visible::-webkit-slider-thumb {
  box-shadow: 0 0 0 3px var(--rp-ctrl-ring);
}

.input:focus-visible::-moz-range-thumb {
  box-shadow: 0 0 0 3px var(--rp-ctrl-ring);
}
</style>
