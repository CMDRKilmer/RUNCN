<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunLink from '@src/components/PrunLink.vue';
import { mountNativeCargo, type CargoPaneState } from './native-cargo';

const { name, registration } = defineProps<{ name: string; registration: string }>();
const command = `SHPI ${registration}`;
const host = useTemplateRef<HTMLElement>('host');
const status = shallowRef<CargoPaneState>('loading');
const $style = useCssModule();
let dispose: (() => void) | undefined;

onMounted(() => {
  if (host.value) {
    dispose = mountNativeCargo(host.value, command, $style.hiddenControls, status);
  }
});

onBeforeUnmount(() => dispose?.());
</script>

<template>
  <div :class="$style.container">
    <div ref="host" :class="$style.host" />
    <div v-if="status !== 'ready'" :class="$style.placeholder">
      <PrunLink inline :command="command">{{ name }} {{ registration }}</PrunLink>
      <LoadingSpinner v-if="status === 'loading'" />
      <p v-else>货舱暂未打开。</p>
    </div>
  </div>
</template>

<style module>
.container {
  position: relative;
  flex: 1;
  min-height: 0;
}

.host {
  height: 100%;
}

.host > * {
  position: relative !important;
  inset: auto !important;
  width: 100% !important;
  height: 100% !important;
  min-height: 0 !important;
  margin: 0 !important;
}

.hiddenControls {
  display: none !important;
}

.placeholder {
  position: absolute;
  inset: 4px;
}
</style>
