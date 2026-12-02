<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunLink from '@src/components/PrunLink.vue';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import { mountNativeInventory, type NativeInventoryState } from './native-inventory';

const {
  command,
  label,
  unavailableText = '库存暂未打开。',
  inlineTitle,
  inlineBadge,
  statusTag,
  eta,
  etaTooltip,
  shipRegistration,
  canUnload = true,
} = defineProps<{
  command: string;
  label: string;
  unavailableText?: string;
  inlineTitle?: string;
  inlineBadge?: string;
  statusTag?: string;
  eta?: string;
  etaTooltip?: string;
  shipRegistration?: string;
  canUnload?: boolean;
}>();

const host = useTemplateRef<HTMLElement>('host');
const status = shallowRef<NativeInventoryState>('loading');
const $style = useCssModule();
let dispose: (() => void) | undefined;

function onUnloadClick() {
  const centered = host.value ? _$(host.value, C.StoreView.centered) : undefined;
  const button = centered?.querySelector('button') as HTMLButtonElement | null | undefined;
  button?.click();
}

function onFlightClick() {
  if (shipRegistration) {
    void showBuffer(`SFC ${shipRegistration}`);
  }
}

onMounted(() => {
  if (host.value) {
    dispose = mountNativeInventory(host.value, command, $style.hiddenControls, status);
  }
});

onBeforeUnmount(() => dispose?.());
</script>

<template>
  <div :class="$style.container">
    <div v-if="inlineTitle" :class="$style.inlineBar">
      <span v-if="statusTag" :class="[$style.badge, $style.statusTag]">{{ statusTag }}</span>
      <span v-if="inlineBadge" :class="$style.badge">{{ inlineBadge }}</span>
      <PrunLink
        v-floating-tip.bottom="shipRegistration"
        inline
        :command="command"
        :class="$style.title">
        {{ inlineTitle }}
      </PrunLink>
      <div v-if="shipRegistration" :class="$style.actions">
        <button
          v-if="eta"
          v-floating-tip.bottom="etaTooltip"
          type="button"
          :class="$style.eta"
          @click="onFlightClick">
          {{ eta }}
        </button>
        <button
          v-if="canUnload && status === 'ready'"
          v-floating-tip.bottom="'卸货'"
          type="button"
          data-rp-shpi-action="unload"
          :class="[$style.actionButton, $style.unload]"
          @click="onUnloadClick">
          ⭳
        </button>
        <button
          v-floating-tip.bottom="`打开 SFC ${shipRegistration}`"
          type="button"
          data-rp-shpi-action="flight"
          :class="[$style.actionButton, $style.flight]"
          @click="onFlightClick">
          ✈
        </button>
      </div>
    </div>
    <div :class="$style.body">
      <div ref="host" :class="$style.host" />
      <div v-if="status !== 'ready'" :class="$style.placeholder">
        <PrunLink v-if="!inlineTitle" inline :command="command">{{ label }}</PrunLink>
        <LoadingSpinner v-if="status === 'loading'" />
        <p v-else :class="$style.message">{{ unavailableText }}</p>
      </div>
    </div>
  </div>
</template>

<style module>
.container {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}

.inlineBar {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  padding: 2px 6px 0;
}

.badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  max-width: 10rem;
  height: 15px;
  box-sizing: border-box;
  padding: 0 4px;
  overflow: hidden;
  border: 1px solid var(--rp-skin-border-strong, rgba(255, 255, 255, 0.28));
  border-radius: 2px;
  font-size: 10px;
  line-height: 1;
  text-overflow: ellipsis;
  white-space: nowrap;
  opacity: 0.9;
}

.statusTag {
  color: var(--rp-skin-action-unload, #ffa53a);
  border-color: currentColor;
  font-weight: bold;
  opacity: 1;
}

.title {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.actions {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: auto;
  flex: 0 0 auto;
}

.eta {
  padding: 0 2px;
  border: 0;
  background: transparent;
  color: inherit;
  font-size: 11px;
  line-height: 1;
  white-space: nowrap;
  opacity: 0.85;
  cursor: pointer;
}

.eta:hover {
  opacity: 1;
  text-decoration: underline;
}

.actionButton {
  width: 18px;
  height: 18px;
  padding: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  line-height: 1;
  color: #fff;
  cursor: pointer;
  box-sizing: border-box;
  border: 1px solid rgba(0, 0, 0, 0.18);
  border-radius: 2px;
  text-shadow: none;
}

.actionButton:hover {
  filter: brightness(1.12);
}

.unload {
  background-color: var(--rp-skin-action-unload, #f7a600);
}

.flight {
  background-color: var(--rp-skin-action-flight, #5cb85c);
}

.body {
  position: relative;
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
}

.host {
  flex: 1;
  width: 100%;
  min-height: 0;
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
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 8px;
  text-align: center;
}

.message {
  margin: 0;
  opacity: 0.75;
}
</style>
