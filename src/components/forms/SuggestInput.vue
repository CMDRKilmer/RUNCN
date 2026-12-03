<script setup lang="ts">
import { useId, type CSSProperties } from 'vue';
import { vFloatingTip } from '@src/utils/floating-tooltip';

export interface SuggestOption {
  value: string;
  label?: string;
}

defineOptions({ inheritAttrs: false });

const model = defineModel<string>();

const props = withDefaults(
  defineProps<{
    options: SuggestOption[];
    placeholder?: string;
    tooltip?: string;
    minMenuWidth?: number;
    disabled?: boolean;
  }>(),
  { placeholder: '', tooltip: undefined, minMenuWidth: 200, disabled: false },
);

const VIEWPORT_GAP = 8;
const MENU_GAP = 3;
const MAX_MENU_HEIGHT = 260;
const HIDDEN_MENU_STYLE: CSSProperties = { visibility: 'hidden', top: '-9999px', left: '0' };

const instanceId = useId();
const listboxId = `rp-suggest-list-${instanceId}`;
const rootRef = ref<HTMLElement | null>(null);
const inputRef = ref<HTMLInputElement | null>(null);
const menuRef = ref<HTMLUListElement | null>(null);
const open = ref(false);
const activeIndex = ref(-1);
const menuStyle = ref<CSSProperties>(HIDDEN_MENU_STYLE);

const isMenuVisible = computed(() => open.value && !props.disabled && props.options.length > 0);

function optionId(index: number) {
  return `${listboxId}-opt-${index}`;
}

const activeOptionId = computed(() => {
  if (!isMenuVisible.value || activeIndex.value < 0 || activeIndex.value >= props.options.length) {
    return undefined;
  }
  return optionId(activeIndex.value);
});

function updatePosition() {
  const input = inputRef.value;
  if (!input) {
    return;
  }
  const rect = input.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_GAP;
  const spaceAbove = rect.top - VIEWPORT_GAP;
  const naturalHeight = menuRef.value?.scrollHeight ?? 0;
  const estHeight = Math.min(MAX_MENU_HEIGHT, naturalHeight > 0 ? naturalHeight + 8 : 200);
  const openAbove = spaceBelow < Math.min(estHeight, 160) && spaceAbove > spaceBelow;
  const available = Math.max(80, openAbove ? spaceAbove - MENU_GAP : spaceBelow - MENU_GAP);
  const maxHeight = Math.min(MAX_MENU_HEIGHT, available);
  const minWidth = Math.max(Math.round(rect.width), props.minMenuWidth);
  const maxWidth = Math.max(minWidth, Math.min(360, window.innerWidth - VIEWPORT_GAP * 2));
  const menuWidth = Math.min(maxWidth, Math.max(minWidth, menuRef.value?.offsetWidth ?? minWidth));
  const left = Math.max(
    VIEWPORT_GAP,
    Math.min(Math.round(rect.left), window.innerWidth - menuWidth - VIEWPORT_GAP),
  );

  if (openAbove) {
    menuStyle.value = {
      left: `${left}px`,
      bottom: `${Math.round(window.innerHeight - rect.top + MENU_GAP)}px`,
      minWidth: `${minWidth}px`,
      maxWidth: `${maxWidth}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
    };
  } else {
    menuStyle.value = {
      left: `${left}px`,
      top: `${Math.round(rect.bottom + MENU_GAP)}px`,
      minWidth: `${minWidth}px`,
      maxWidth: `${maxWidth}px`,
      maxHeight: `${Math.round(maxHeight)}px`,
    };
  }
}

function scrollActiveIntoView() {
  const menu = menuRef.value;
  if (!menu || activeIndex.value < 0) {
    return;
  }
  const item = menu.children.item(activeIndex.value) as HTMLElement | null;
  item?.scrollIntoView({ block: 'nearest' });
}

function openMenu() {
  if (props.disabled) {
    return;
  }
  if (!open.value) {
    activeIndex.value = -1;
    menuStyle.value = HIDDEN_MENU_STYLE;
    open.value = true;
  }
}

function closeMenu() {
  open.value = false;
  activeIndex.value = -1;
}

function selectOption(optionValue: string) {
  if (props.disabled) {
    closeMenu();
    return;
  }
  model.value = optionValue;
  closeMenu();
  inputRef.value?.focus();
}

function onFocus() {
  openMenu();
}

function onClick() {
  openMenu();
}

function onInput() {
  activeIndex.value = -1;
  openMenu();
}

function onBlur() {
  // 菜单未显示时全局监听未绑定，失焦须复位 open，防止异步候选到达后自行弹出；
  // 菜单已显示时交由文档级 mousedown/focusin 关闭，避免拖动列表滚动条触发失焦误关。
  if (!isMenuVisible.value) {
    closeMenu();
  }
}

function onKeyDown(e: KeyboardEvent) {
  if (props.disabled || e.isComposing || e.keyCode === 229) {
    return;
  }
  const count = props.options.length;
  if (e.key === 'ArrowDown') {
    if (count === 0) {
      return;
    }
    e.preventDefault();
    if (!open.value) {
      openMenu();
      activeIndex.value = 0;
      return;
    }
    activeIndex.value = (activeIndex.value + 1) % count;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (e.key === 'ArrowUp') {
    if (count === 0) {
      return;
    }
    e.preventDefault();
    if (!open.value) {
      openMenu();
      activeIndex.value = count - 1;
      return;
    }
    activeIndex.value = activeIndex.value <= 0 ? count - 1 : activeIndex.value - 1;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (e.key === 'Enter' && isMenuVisible.value) {
    e.preventDefault();
    const picked = activeIndex.value >= 0 ? props.options.at(activeIndex.value) : undefined;
    if (picked !== undefined) {
      selectOption(picked.value);
    } else {
      closeMenu();
    }
    return;
  }
  if (e.key === 'Escape' && open.value) {
    e.preventDefault();
    closeMenu();
    return;
  }
  if (e.key === 'Tab' && open.value) {
    closeMenu();
  }
}

function onDocumentMouseDown(e: MouseEvent) {
  const target = e.target as Node | null;
  if (!target) {
    return;
  }
  if (rootRef.value?.contains(target) || menuRef.value?.contains(target)) {
    return;
  }
  const labels = inputRef.value?.labels;
  if (labels !== null && labels !== undefined) {
    for (const label of labels) {
      if (label.contains(target)) {
        return;
      }
    }
  }
  closeMenu();
}

function onDocumentFocusIn(e: FocusEvent) {
  const target = e.target as Node | null;
  if (!target) {
    return;
  }
  if (rootRef.value?.contains(target) || menuRef.value?.contains(target)) {
    return;
  }
  closeMenu();
}

function onWindowScroll(e: Event) {
  const target = e.target as Node | null;
  if (target && (rootRef.value?.contains(target) || menuRef.value?.contains(target))) {
    return;
  }
  closeMenu();
}

function bindGlobalListeners() {
  document.addEventListener('mousedown', onDocumentMouseDown, true);
  document.addEventListener('focusin', onDocumentFocusIn, true);
  window.addEventListener('scroll', onWindowScroll, true);
  window.addEventListener('resize', closeMenu);
}

function unbindGlobalListeners() {
  document.removeEventListener('mousedown', onDocumentMouseDown, true);
  document.removeEventListener('focusin', onDocumentFocusIn, true);
  window.removeEventListener('scroll', onWindowScroll, true);
  window.removeEventListener('resize', closeMenu);
}

watch(isMenuVisible, visible => {
  if (visible) {
    menuStyle.value = HIDDEN_MENU_STYLE;
    bindGlobalListeners();
    void nextTick(() => {
      updatePosition();
      scrollActiveIntoView();
    });
  } else {
    unbindGlobalListeners();
  }
});

watch(
  () => props.options,
  options => {
    if (activeIndex.value >= options.length) {
      activeIndex.value = -1;
    }
    if (isMenuVisible.value) {
      void nextTick(updatePosition);
    }
  },
);

watch(
  () => props.disabled,
  isDisabled => {
    if (isDisabled && open.value) {
      closeMenu();
    }
  },
);

onBeforeUnmount(() => {
  unbindGlobalListeners();
});
</script>

<template>
  <span ref="rootRef" :class="$style.wrapper">
    <input
      ref="inputRef"
      v-bind="$attrs"
      v-model="model"
      v-floating-tip="tooltip"
      type="text"
      role="combobox"
      aria-autocomplete="list"
      :aria-expanded="isMenuVisible"
      aria-haspopup="listbox"
      :aria-controls="isMenuVisible ? listboxId : undefined"
      :aria-activedescendant="activeOptionId"
      :placeholder="placeholder"
      :disabled="disabled"
      autocomplete="off"
      data-1p-ignore="true"
      data-lpignore="true"
      @focus="onFocus"
      @click="onClick"
      @input="onInput"
      @blur="onBlur"
      @keydown="onKeyDown" />
    <Teleport to="body">
      <ul
        v-if="isMenuVisible"
        :id="listboxId"
        ref="menuRef"
        role="listbox"
        class="rp-select-menu"
        :style="menuStyle">
        <li
          v-for="(option, idx) in options"
          :id="optionId(idx)"
          :key="`${idx}-${option.value}`"
          role="option"
          class="rp-select-option"
          :aria-selected="option.value === model"
          :data-rp-active="idx === activeIndex ? 'on' : undefined"
          @mousedown.left.prevent="selectOption(option.value)"
          @mouseenter="activeIndex = idx">
          <span class="rp-select-value">{{ option.value }}</span>
          <span v-if="option.label" class="rp-select-sub">{{ option.label }}</span>
        </li>
      </ul>
    </Teleport>
  </span>
</template>

<style module>
.wrapper {
  display: inline-flex;
  align-items: center;
  min-width: 0;
}
</style>
