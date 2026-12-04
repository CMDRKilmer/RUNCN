<script setup lang="ts">
import fin from '@src/features/XIT/FIN/fin.module.css';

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
</script>

<template>
  <div ref="strip" :class="$style.strip" role="tablist">
    <div :class="[C.Tabs.tabs, $style.row]">
      <template v-for="{ tab, separated } in items" :key="tab.id">
        <span v-if="separated" :class="$style.separator" aria-hidden="true" />
        <div
          :class="C.Tabs.header"
          role="tab"
          :aria-selected="model === tab.id"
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
