<script setup lang="ts">
import { useTile } from '@src/hooks/use-tile';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { closeTileWindow } from '@src/infrastructure/prun-ui/utils/close-prun-window';
import GenerateSupplyActDialog from './GenerateSupplyActDialog.vue';
import { fioBuildingsStore } from './fio-buildings';
import { resolvePlanActLaunchEntry } from './plan-act-launch';
import { calculatePlanSupplyData, type PlanSupplyData } from './plan-supply-data';
import { workforceNeedsStore } from './workforce-needs';

const tile = useTile();
const parameters = useXitParameters();
const entry = computed(() => resolvePlanActLaunchEntry('BUJI', parameters));
const plan = computed(() => entry.value?.plan);
const version = computed(() => entry.value?.version ?? 0);
const data = ref<PlanSupplyData>();
const loading = ref(false);
const failed = ref(false);

let requestSequence = 0;

watch(
  [plan, () => fioBuildingsStore.buildings, () => workforceNeedsStore.fetched],
  async ([newPlan]) => {
    const request = ++requestSequence;
    data.value = undefined;
    failed.value = false;
    loading.value = newPlan !== undefined;
    if (!newPlan) {
      return;
    }
    try {
      const result = await calculatePlanSupplyData(newPlan);
      if (request !== requestSequence) {
        return;
      }
      if (result) {
        data.value = result;
      } else {
        failed.value = true;
      }
    } catch {
      if (request === requestSequence) {
        failed.value = true;
      }
    } finally {
      if (request === requestSequence) {
        loading.value = false;
      }
    }
  },
  { immediate: true },
);

function onClose() {
  closeTileWindow(tile);
}
</script>

<template>
  <div v-if="!plan" :class="$style.notice">
    找不到计划，可能计划已删除或窗口来自旧会话。请从 JH 或 BPLAN 重新打开。
  </div>
  <div v-else-if="loading" :class="$style.notice">正在计算补给，请稍候...</div>
  <div v-else-if="failed || !data" :class="$style.notice">
    载入建筑或劳动力数据失败，无法计算补给。请稍后从 JH 或 BPLAN 重新打开。
  </div>
  <GenerateSupplyActDialog
    v-else
    :key="version"
    :production-inputs="data.productionInputs"
    :production-outputs="data.productionOutputs"
    :workforce-inputs="data.workforceInputs"
    :default-exchange="plan.exchange"
    :planet="plan.planet"
    :has-workforce-need="data.hasWorkforceNeed"
    :workforce-ready="data.workforceReady"
    @close="onClose" />
</template>

<style module>
.notice {
  margin: 8px;
}
</style>
