<script setup lang="ts">
import PlanetHeader from '@src/features/XIT/BURN/PlanetHeader.vue';
import MaterialList from '@src/features/XIT/BURN/MaterialList.vue';
import { useTileState } from '@src/features/XIT/BURN/tile-state';
import type { BurnReportSection } from '@src/features/XIT/BURN/utils';

const { burn, canMinimize } = defineProps<{
  burn: BurnReportSection;
  canMinimize?: boolean;
  showAct?: boolean;
}>();

const expand = useTileState('expand');

const naturalId = computed(() => burn.naturalId);
const isMinimized = computed(() => canMinimize && !expand.value.includes(naturalId.value));

const onHeaderClick = () => {
  if (!canMinimize) {
    return;
  }
  if (isMinimized.value) {
    expand.value = [...expand.value, naturalId.value];
  } else {
    expand.value = expand.value.filter(x => x !== naturalId.value);
  }
};
</script>

<template>
  <tbody>
    <PlanetHeader
      :has-minimize="canMinimize"
      :burn="burn"
      :minimized="isMinimized"
      :show-act="showAct"
      :on-click="onHeaderClick" />
  </tbody>
  <tbody v-if="!isMinimized">
    <MaterialList :burn="burn" />
  </tbody>
</template>
