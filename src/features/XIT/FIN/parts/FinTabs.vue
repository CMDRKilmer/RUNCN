<script setup lang="ts">
import fin from '@src/features/XIT/FIN/fin.module.css';
import { finPanelId, finTabId, useFinContext } from '@src/features/XIT/FIN/fin-context';

// 沿用原生 Tabs 的外观（C.Tabs.*），增加分组与横向滑动：
// 窄 tile 下标签条横向滚动，激活标签自动滚入视野。
export interface FinTab {
  id: string;
  label: string;
  group: string;
  /** 预测 / 估算类标签：文字后带常驻「估」角标。 */
  estimate?: boolean;
}

const { tabs } = defineProps<{ tabs: FinTab[] }>();
const model = defineModel<string>({ required: true });
const { domIdPrefix } = useFinContext();

const items = computed(() =>
  tabs.map((tab, i) => ({ tab, separated: i > 0 && tabs[i - 1].group !== tab.group })),
);

const strip = useTemplateRef<HTMLDivElement>('strip');

function revealActive() {
  nextTick(() => {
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
  void nextTick(() => document.getElementById(finTabId(domIdPrefix, tab.id))?.focus());
}

// 左右方向键在标签间移动，Home / End 跳到两端；与 ARIA tabs 模式一致。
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
      <template v-for="{ tab, separated } in items" :key="tab.id">
        <span v-if="separated" :class="$style.separator" aria-hidden="true" />
        <div
          :id="finTabId(domIdPrefix, tab.id)"
          :class="C.Tabs.header"
          role="tab"
          :tabindex="model === tab.id ? 0 : -1"
          :aria-selected="model === tab.id"
          :aria-controls="model === tab.id ? finPanelId(domIdPrefix, tab.id) : undefined"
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
            {{ tab.label }}
            <span v-if="tab.estimate" :class="fin.tag">估</span>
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
}

.row {
  min-width: max-content;
}

.tab {
  white-space: nowrap;
  cursor: pointer;
}

.separator {
  align-self: stretch;
  flex: none;
  width: 1px;
  margin: 4px 8px;
  background-image: linear-gradient(rgba(128, 128, 128, 0.5), rgba(128, 128, 128, 0.5));
}
</style>
