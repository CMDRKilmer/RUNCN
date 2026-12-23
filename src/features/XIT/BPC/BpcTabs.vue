<script setup lang="ts" generic="T extends string">
// 与 FLEET / CONTS / FIN 的顶部页签保持同一套原生 Tabs 外观：
// 选中态由 C.Tabs.tabActive + toggleIndicator 下划线表达，不使用自定义蓝色填充。
const { tabs, domIdPrefix, ariaLabel } = defineProps<{
  tabs: { id: T; label: string }[];
  domIdPrefix: string;
  ariaLabel?: string;
}>();
const model = defineModel<T>({ required: true });

function select(id: T) {
  model.value = id;
}

function tabDomId(id: T): string {
  return `${domIdPrefix}-tab-${id}`;
}

function onKeydown(event: KeyboardEvent, index: number) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    if (!event.repeat) {
      const tab = tabs.at(index);
      if (tab !== undefined) {
        select(tab.id);
      }
    }
    return;
  }
  let target: number | undefined;
  if (event.key === 'ArrowRight') {
    target = (index + 1) % tabs.length;
  } else if (event.key === 'ArrowLeft') {
    target = (index - 1 + tabs.length) % tabs.length;
  } else if (event.key === 'Home') {
    target = 0;
  } else if (event.key === 'End') {
    target = tabs.length - 1;
  }
  if (target === undefined) {
    return;
  }
  event.preventDefault();
  const tab = tabs[target];
  if (tab === undefined) {
    return;
  }
  select(tab.id);
  const id = tabDomId(tab.id);
  void nextTick(() => document.getElementById(id)?.focus());
}
</script>

<template>
  <div :class="[C.Tabs.tabs, $style.tabs]" role="tablist" :aria-label="ariaLabel">
    <div
      v-for="(tab, index) in tabs"
      :id="tabDomId(tab.id)"
      :key="tab.id"
      :class="[C.Tabs.header, $style.header]"
      role="tab"
      :tabindex="model === tab.id ? 0 : -1"
      :aria-selected="model === tab.id"
      @click="select(tab.id)"
      @keydown="onKeydown($event, index)">
      <a
        :class="[
          C.Tabs.tab,
          model === tab.id && C.Tabs.tabActive,
          C.fonts.fontRegular,
          C.type.typeRegular,
          $style.tab,
        ]">
        {{ tab.label }}
      </a>
      <div
        :class="[
          C.Tabs.toggleIndicator,
          model === tab.id && C.Tabs.toggleIndicatorActive,
          model === tab.id && C.effects.shadowPrimary,
        ]" />
    </div>
  </div>
</template>

<style module>
.tabs {
  flex: 0 0 auto;
  flex-wrap: nowrap;
  align-items: stretch;
  width: max-content;
  min-width: 0;
  margin-bottom: 0;
  border-bottom: none;
}

.header {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
}

.tab {
  display: inline-flex;
  align-items: center;
  flex: 1 1 auto;
  white-space: nowrap;
  cursor: pointer;
}
</style>
