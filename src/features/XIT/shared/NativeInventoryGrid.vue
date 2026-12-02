<script setup lang="ts">
import NativeInventoryPane from './NativeInventoryPane.vue';

export interface NativeInventoryEntry {
  key: string;
  command: string;
  label: string;
  badge?: string;
  statusTag?: string;
  eta?: string;
  etaTooltip?: string;
  inlineTitle?: string;
  shipRegistration?: string;
  canUnload?: boolean;
}

const { items, emptyText, unavailableText } = defineProps<{
  items: NativeInventoryEntry[];
  emptyText: string;
  unavailableText?: string;
}>();

function badgeStyle(item: NativeInventoryEntry) {
  return item.badge && !item.inlineTitle
    ? { '--rp-inv-badge': JSON.stringify(item.badge) }
    : undefined;
}
</script>

<template>
  <p v-if="items.length === 0" :class="$style.empty">{{ emptyText }}</p>
  <div v-else :class="$style.panel" data-rp-embedded-inv>
    <div :class="[$style.layout, items.length === 1 && $style.single]">
      <section
        v-for="item in items"
        :key="item.key"
        :class="[$style.pane, item.badge && !item.inlineTitle && $style.inlineBadge]"
        :style="badgeStyle(item)">
        <NativeInventoryPane
          :key="item.command"
          :command="item.command"
          :label="item.label"
          :inline-title="item.inlineTitle"
          :inline-badge="item.inlineTitle ? item.badge : undefined"
          :status-tag="item.statusTag"
          :eta="item.eta"
          :eta-tooltip="item.etaTooltip"
          :ship-registration="item.shipRegistration"
          :can-unload="item.canUnload"
          :unavailable-text="unavailableText" />
      </section>
    </div>
  </div>
</template>

<style module>
.empty {
  margin: 0;
  padding: 12px;
  opacity: 0.75;
}

.panel {
  container-type: size;
  width: 100%;
  height: 100%;
  min-height: 0;
}

.layout {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 16rem), 1fr));
  grid-auto-rows: minmax(min(100%, 12rem), 1fr);
  gap: 1px;
  width: 100%;
  height: 100%;
  background: var(--rp-skin-border-strong, rgba(255, 255, 255, 0.14));
  overflow: auto;
}

.single {
  grid-template-columns: minmax(0, 1fr);
  grid-auto-rows: minmax(0, 1fr);
  gap: 0;
  background: transparent;
}

@container (orientation: portrait) {
  .layout {
    grid-template-columns: minmax(0, 1fr);
  }
}

.pane {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background-color: var(--rp-skin-panel, transparent);
}

.pane [class*='TileFrame__header'],
.pane [class*='ContextControls__container'] {
  display: none !important;
}

.inlineBadge [class*='StoreView__column'] > [class*='StoreView__capacity']:first-child {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  padding-right: 64px;
}

.inlineBadge [class*='StoreView__column'] > [class*='StoreView__capacity']:first-child::before {
  content: var(--rp-inv-badge);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 auto;
  height: 15px;
  box-sizing: border-box;
  padding: 0 4px;
  border: 1px solid var(--rp-skin-border-strong, rgba(255, 255, 255, 0.28));
  border-radius: 2px;
  font-size: 10px;
  line-height: 1;
  opacity: 0.9;
}

/* Override theme standard scrollbar so thin 4px webkit scrollbars render cleanly. */
.layout,
.layout * {
  scrollbar-width: auto !important;
  scrollbar-color: auto !important;
}

.layout::-webkit-scrollbar,
.layout *::-webkit-scrollbar {
  width: 4px;
  height: 4px;
  background: transparent;
}

.layout::-webkit-scrollbar-track,
.layout *::-webkit-scrollbar-track {
  background: transparent;
}

.layout::-webkit-scrollbar-thumb,
.layout *::-webkit-scrollbar-thumb {
  background-color: var(--rp-skin-scroll-thumb, #b6c1cb) !important;
  border: 0 !important;
  border-radius: 3px;
}
</style>
