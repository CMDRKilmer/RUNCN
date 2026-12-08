<script setup lang="ts" generic="T extends string">
// 与 CONTS（ContsTabs）/ FIN（FinTabs）同构的页签条：外观走游戏原生 C.Tabs.*，
// 主题引擎因此能给选中指示器做对比度兜底（浅色主题下选中态依然清晰）。
export interface FleetTabItem<Id extends string = string> {
  id: Id;
  label: string;
  /** 计数徽标：不传或 undefined 时不显示。 */
  badge?: number;
  /** 徽标语义色：success 用于「运行中」这类状态计数。 */
  badgeTone?: 'default' | 'success';
}

const { tabs, domIdPrefix, ariaLabel } = defineProps<{
  tabs: FleetTabItem<T>[];
  domIdPrefix: string;
  ariaLabel?: string;
}>();
const model = defineModel<T>({ required: true });
const emit = defineEmits<{ select: [id: T] }>();

const strip = useTemplateRef<HTMLDivElement>('strip');

function tabDomId(id: T): string {
  return `${domIdPrefix}-tab-${id}`;
}

function panelDomId(id: T): string {
  return `${domIdPrefix}-panel-${id}`;
}

// 激活页签在窄磁贴里可能横向溢出，切换后自动滚入视野。
function revealActive() {
  void nextTick(() => {
    const active = strip.value?.querySelector<HTMLElement>('[data-active="true"]');
    active?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  });
}

watch(model, revealActive);
onMounted(revealActive);

function activate(id: T) {
  model.value = id;
  emit('select', id);
}

function selectAt(index: number) {
  const tab = tabs.at(index);
  if (tab === undefined) {
    return;
  }
  activate(tab.id);
  void nextTick(() => document.getElementById(tabDomId(tab.id))?.focus());
}

function focusedTabIndex(e: KeyboardEvent): number {
  const tabEl = e.target instanceof Element ? e.target.closest<HTMLElement>('[role="tab"]') : null;
  if (tabEl !== null) {
    const idx = tabs.findIndex(x => tabDomId(x.id) === tabEl.id);
    if (idx >= 0) {
      return idx;
    }
  }
  return tabs.findIndex(x => x.id === model.value);
}

// 左右方向键在页签间移动，Home / End 跳到两端；与 ARIA tabs 模式一致。
function onKeyDown(e: KeyboardEvent) {
  const index = focusedTabIndex(e);
  if (index < 0) {
    return;
  }
  const current = tabs.at(index);
  if (current === undefined) {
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
    // 页签是 div[role=tab]，浏览器不会像 button 那样把 Enter / 空格转成点击，
    // 这里自己补上：激活当前获得焦点的页签（重复激活「运行中」即可重试校准），
    // 并忽略长按产生的自动重复事件以免连续发起校准请求。
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (!e.repeat) {
        activate(current.id);
      }
    }
    return;
  }
  e.preventDefault();
  selectAt(target);
}
</script>

<template>
  <div
    ref="strip"
    :class="$style.strip"
    role="tablist"
    :aria-label="ariaLabel"
    @keydown="onKeyDown">
    <div :class="[C.Tabs.tabs, $style.row]">
      <div
        v-for="tab in tabs"
        :id="tabDomId(tab.id)"
        :key="tab.id"
        :class="C.Tabs.header"
        role="tab"
        :tabindex="model === tab.id ? 0 : -1"
        :aria-selected="model === tab.id"
        :aria-controls="model === tab.id ? panelDomId(tab.id) : undefined"
        :data-active="model === tab.id"
        @click="activate(tab.id)">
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
            :class="[$style.badge, tab.badgeTone === 'success' && $style.badgeSuccess]">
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
    </div>
  </div>
</template>

<style module>
.strip {
  flex: 0 1 auto;
  min-width: 0;
  padding-bottom: 4px;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: thin;
}

/* FLEET 的页签条嵌在顶部融合栏里，行分隔线由栏自身承担：
   原生 Tabs 自带的 border-bottom 会与之重叠成两条线，故去掉。 */
.row {
  flex-wrap: nowrap;
  align-items: stretch;
  width: max-content;
  min-width: 100%;
  border-bottom: none;
}

.tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  white-space: nowrap;
  cursor: pointer;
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

.badgeSuccess {
  border-color: var(--rp-cc-status-success-text, #2f6b48);
  color: var(--rp-cc-status-success-text, #2f6b48);
}
</style>
