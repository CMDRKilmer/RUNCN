<script setup lang="ts">
// 通用的右键菜单。定位在鼠标处（fixed），点外部 / Esc / 滚动即关闭。
// 之所以做成通用组件：INV 右键后续还要加别的功能（拆分组、生成合同、发到
// 购物车……），菜单本身不该和某一个动作绑死。
export interface ContextMenuItem {
  id: string;
  label: string;
  /** 次要说明，例如「3 种物料」「AIR × 456」。 */
  hint?: string;
  disabled?: boolean;
  onSelect: () => void;
}

const props = defineProps<{
  x: number;
  y: number;
  items: ContextMenuItem[];
  title?: string;
}>();

const emit = defineEmits<{ close: [] }>();

const menu = useTemplateRef<HTMLElement>('menu');
const position = ref({ left: props.x, top: props.y });

onMounted(() => {
  const el = menu.value;
  if (!el) {
    return;
  }
  // 贴着窗口右/下边缘时翻到鼠标另一侧，避免菜单出屏。
  const rect = el.getBoundingClientRect();
  const left = props.x + rect.width > window.innerWidth ? props.x - rect.width : props.x;
  const top = props.y + rect.height > window.innerHeight ? props.y - rect.height : props.y;
  position.value = { left: Math.max(4, left), top: Math.max(4, top) };

  const onPointerDown = (event: PointerEvent) => {
    if (!el.contains(event.target as Node)) {
      emit('close');
    }
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      emit('close');
    }
  };
  const onScroll = () => emit('close');
  // 捕获阶段：游戏里的滚动容器很多，冒泡阶段收不全。
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('keydown', onKey, true);
  window.addEventListener('scroll', onScroll, true);
  onUnmounted(() => {
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
  });
});

function pick(item: ContextMenuItem) {
  if (item.disabled) {
    return;
  }
  item.onSelect();
  emit('close');
}
</script>

<template>
  <Teleport to="body">
    <div
      ref="menu"
      :class="$style.menu"
      :style="{ left: `${position.left}px`, top: `${position.top}px` }"
      @contextmenu.prevent>
      <div v-if="title" :class="$style.title">{{ title }}</div>
      <button
        v-for="item in items"
        :key="item.id"
        type="button"
        :class="$style.item"
        :disabled="item.disabled"
        @click="pick(item)">
        <span :class="$style.label">{{ item.label }}</span>
        <span v-if="item.hint" :class="$style.hint">{{ item.hint }}</span>
      </button>
    </div>
  </Teleport>
</template>

<style module>
.menu {
  position: fixed;
  z-index: 10000;
  min-width: 180px;
  padding: 4px;
  border: 1px solid var(--rp-pop-border, rgba(128, 138, 148, 0.45));
  border-radius: 3px;
  background: var(--rp-pop-bg, #2b2f33);
  box-shadow: var(--rp-pop-shadow, 0 4px 14px rgba(0, 0, 0, 0.4));
  font-size: 12px;
  color: var(--rp-pop-text, #dfe4e8);
}

.title {
  padding: 4px 8px 6px;
  opacity: 0.65;
  font-size: 11px;
  white-space: nowrap;
}

.item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border: 0;
  border-radius: 2px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  white-space: nowrap;
}

.item:hover:not(:disabled) {
  background: var(--rp-pop-hover, rgba(255, 255, 255, 0.09));
}

.item:disabled {
  opacity: 0.45;
  cursor: default;
}

.label {
  flex: 1 1 auto;
}

.hint {
  opacity: 0.6;
  font-variant-numeric: tabular-nums;
}
</style>
