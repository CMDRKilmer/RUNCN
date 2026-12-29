<script setup lang="ts">
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import GenerateConstructionActDialog from './GenerateConstructionActDialog.vue';
import { resolvePlanActLaunchEntry } from './plan-act-launch';

const parameters = useXitParameters();
const entry = computed(() => resolvePlanActLaunchEntry('GOUCAI', parameters));
const plan = computed(() => entry.value?.plan);
const version = computed(() => entry.value?.version ?? 0);
</script>

<template>
  <div v-if="!plan" :class="$style.notice">
    找不到计划，可能计划已删除或窗口来自旧会话。请从 JH 或 BPLAN 重新打开。
  </div>
  <GenerateConstructionActDialog v-else :key="version" :plan="plan" />
</template>

<style module>
.notice {
  margin: 8px;
}
</style>
