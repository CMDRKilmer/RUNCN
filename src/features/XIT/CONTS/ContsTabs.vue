<script setup lang="ts">
import type { ContsTabId } from '@src/features/XIT/CONTS/conts-tabs';
import { contsPanelId, contsTabId } from '@src/features/XIT/CONTS/conts-tabs';

export interface ContsTabItem {
  id: ContsTabId;
  label: string;
  badge?: number;
  warn?: boolean;
  separated?: boolean;
}

const { tabs, domIdPrefix } = defineProps<{ tabs: ContsTabItem[]; domIdPrefix: string }>();
const model = defineModel<ContsTabId>({ required: true });

const strip = useTemplateRef<HTMLDivElement>('strip');

function revealActive() {
  void nextTick(() => {
    const active = strip.value?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  });
}

watch(model, revealActive);
onMounted(revealActive);

function selectAt(index: number) {
  const tab = tabs.at(index);
  if (tab === undefined) {
    return;
  }
  model.value = tab.id;
  void nextTick(() => document.getElementById(contsTabId(domIdPrefix, tab.id))?.focus());
}

function onKeyDown(e: KeyboardEvent) {
  const index = tabs.findIndex(x => x.id === model.value);
  if (index < 0) {
    return;
  }
  let target: number | undefined;
  if (e.key === 'ArrowRight') {
    target = (index + 1) % tabs.length;
  } else if (e.key === 'ArrowLeft') {
    target = (index - 1 + tabs.length) % tabs.length;
  } else if (e.key === 'Home') {
    target = 0;
  } else if (e.key === 'End') {
    target = tabs.length - 1;
  }
  if (target === undefined) {
    return;
  }
  e.preventDefault();
  selectAt(target);
}
</script>

<template>
  <div ref="strip" :class="$style.strip" role="tablist" @keydown="onKeyDown">
    <div :class="[C.Tabs.tabs, $style.row]">
      <template v-for="tab in tabs" :key="tab.id">
        <span v-if="tab.separated" :class="$style.separator" aria-hidden="true" />
        <div
          :id="contsTabId(domIdPrefix, tab.id)"
          :class="C.Tabs.header"
          role="tab"
          :tabindex="model === tab.id ? 0 : -1"
          :aria-selected="model === tab.id"
          :aria-controls="model === tab.id ? contsPanelId(domIdPrefix, tab.id) : undefined"
          :data-active="model === tab.id"
          @click="model = tab.id">
          <a
            :class="[
              model === tab.id && C.Tabs.tabActive,
              C.Tabs.tab,
              C.fonts.fontRegular,
              C.type.typeRegular,
              $style.tab,
            ]">
            <span>{{ tab.label }}</span>
            <span
              v-if="tab.badge !== undefined"
              :class="[$style.badge, tab.warn && tab.badge > 0 && $style.badgeWarn]">
              {{ tab.badge }}
            </span>
          </a>
          <div
            :class="[
              C.Tabs.toggleIndicator,
              model === tab.id && C.Tabs.toggleIndicatorActive,
              model === tab.id && C.effects.shadowPrimary,
            ]" />
        </div>
      </template>
    </div>
  </div>
</template>

<style module>
.strip {
  flex: none;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: thin;
  border-bottom: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
}

.row {
  flex-wrap: nowrap;
  align-items: stretch;
  width: max-content;
  min-width: 100%;
}

.separator {
  align-self: center;
  width: 1px;
  height: 14px;
  margin: 0 4px;
  background-image: linear-gradient(rgba(128, 128, 128, 0.45), rgba(128, 128, 128, 0.45));
  flex: none;
}

.tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
}

.badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 16px;
  padding: 0 4px;
  border-radius: 999px;
  border: 1px solid rgba(128, 128, 128, 0.4);
  font-size: 0.85em;
  line-height: 1.3;
  font-variant-numeric: tabular-nums;
}

.badgeWarn {
  border-color: var(--rp-cc-status-warning-text, #f0ad4e);
  color: var(--rp-cc-status-warning-text, #f0ad4e);
}
</style>
