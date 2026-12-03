<script setup lang="ts">
const { danger, good, warning } = defineProps<{
  danger?: boolean;
  good?: boolean;
  max: number;
  value: number;
  warning?: boolean;
}>();

const $style = useCssModule();

const primary = computed(() => !good && !warning && !danger);

const progressClass = computed(() => ({
  [C.ProgressBar.primary]: primary.value,
  [$style.good]: good,
  [$style.warning]: warning,
  [$style.danger]: danger,
}));
</script>

<template>
  <progress
    :class="[C.ProgressBar.progress, $style.bar, progressClass]"
    :value="value"
    :max="max" />
</template>

<style module>
.bar {
  appearance: none;
  -webkit-appearance: none;
  border-radius: 999px;
  overflow: hidden;
  background-color: var(--rp-progress-track);
  border: 1px solid var(--rp-progress-border);
}

.bar::-webkit-progress-bar {
  background-color: var(--rp-progress-track);
  border-radius: 999px;
}

.bar::-webkit-progress-value {
  border-radius: 999px;
  transition: width 180ms ease;
}

.bar::-moz-progress-bar {
  border-radius: 999px;
  transition: width 180ms ease;
}

.good::-webkit-progress-value {
  background-color: var(--rp-progress-good);
}

.good::-moz-progress-bar {
  background-color: var(--rp-progress-good);
}

.warning::-webkit-progress-value {
  background-color: var(--rp-progress-warning);
}

.warning::-moz-progress-bar {
  background-color: var(--rp-progress-warning);
}

.danger::-webkit-progress-value {
  background-color: var(--rp-progress-danger);
}

.danger::-moz-progress-bar {
  background-color: var(--rp-progress-danger);
}
</style>
