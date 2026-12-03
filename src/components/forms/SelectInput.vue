<script setup lang="ts">
import { useId, type CSSProperties } from 'vue';

const model = defineModel<string>();

type Option =
  | string
  | {
      label: string;
      value: string;
    };

const props = withDefaults(
  defineProps<{
    options: Option[];
    width?: number | string;
    disabled?: boolean;
    ariaLabel?: string;
  }>(),
  { width: 158, disabled: false, ariaLabel: undefined },
);

const VIEWPORT_GAP = 8;
const MENU_GAP = 3;
const MAX_MENU_HEIGHT = 260;
const HIDDEN_MENU_STYLE: CSSProperties = { visibility: 'hidden', top: '-9999px', left: '0px' };

const instanceId = useId();
const listboxId = `rp-select-list-${instanceId}`;
const rootRef = ref<HTMLElement | null>(null);
const triggerRef = ref<HTMLButtonElement | null>(null);
const menuRef = ref<HTMLUListElement | null>(null);
const open = ref(false);
const activeIndex = ref(-1);
const menuStyle = ref<CSSProperties>(HIDDEN_MENU_STYLE);

const normalizedOptions = computed(() =>
  props.options.map(x => (typeof x === 'string' ? { label: x, value: x } : x)),
);

const selectedIndex = computed(() =>
  normalizedOptions.value.findIndex(x => x.value === model.value),
);

const displayLabel = computed(() => {
  if (selectedIndex.value < 0) {
    return model.value ?? '';
  }
  return normalizedOptions.value.at(selectedIndex.value)?.label ?? '';
});

function optionId(index: number) {
  return `${listboxId}-opt-${index}`;
}

const activeOptionId = computed(() => {
  if (!open.value || activeIndex.value < 0 || activeIndex.value >= normalizedOptions.value.length) {
    return undefined;
  }
  return optionId(activeIndex.value);
});

function updatePosition() {
  const trigger = triggerRef.value;
  if (!trigger) {
    return;
  }
  const rect = trigger.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_GAP;
  const spaceAbove = rect.top - VIEWPORT_GAP;
  const naturalHeight = menuRef.value?.scrollHeight ?? 0;
  const estHeight = Math.min(MAX_MENU_HEIGHT, naturalHeight > 0 ? naturalHeight + 8 : 200);
  const openAbove = spaceBelow < Math.min(estHeight, 160) && spaceAbove > spaceBelow;
  const available = Math.max(80, openAbove ? spaceAbove - MENU_GAP : spaceBelow - MENU_GAP);
  const maxHeight = Math.min(MAX_MENU_HEIGHT, available);
  const minWidth = Math.round(rect.width);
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
  if (props.disabled || normalizedOptions.value.length === 0) {
    return;
  }
  activeIndex.value = selectedIndex.value >= 0 ? selectedIndex.value : 0;
  menuStyle.value = HIDDEN_MENU_STYLE;
  open.value = true;
  void nextTick(() => {
    updatePosition();
    scrollActiveIntoView();
  });
}

function closeMenu() {
  open.value = false;
}

function toggleMenu() {
  if (open.value) {
    closeMenu();
  } else {
    openMenu();
  }
}

function selectOption(optionValue: string) {
  if (props.disabled) {
    closeMenu();
    return;
  }
  if (!normalizedOptions.value.some(x => x.value === optionValue)) {
    closeMenu();
    return;
  }
  model.value = optionValue;
  closeMenu();
  triggerRef.value?.focus();
}

function onKeyDown(e: KeyboardEvent) {
  const count = normalizedOptions.value.length;
  if (count === 0 || props.disabled) {
    return;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (!open.value) {
      openMenu();
      return;
    }
    activeIndex.value = (activeIndex.value + 1) % count;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (!open.value) {
      openMenu();
      return;
    }
    activeIndex.value = (activeIndex.value - 1 + count) % count;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (e.key === 'Home' && open.value) {
    e.preventDefault();
    activeIndex.value = 0;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (e.key === 'End' && open.value) {
    e.preventDefault();
    activeIndex.value = count - 1;
    void nextTick(scrollActiveIntoView);
    return;
  }
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    if (!open.value) {
      openMenu();
      return;
    }
    const picked = normalizedOptions.value.at(activeIndex.value);
    if (picked !== undefined) {
      selectOption(picked.value);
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
  const labels = triggerRef.value?.labels;
  if (labels !== null && labels !== undefined) {
    for (const label of labels) {
      if (label.contains(target)) {
        return;
      }
    }
  }
  closeMenu();
}

function onWindowScroll(e: Event) {
  const target = e.target as Node | null;
  if (target && menuRef.value?.contains(target)) {
    return;
  }
  closeMenu();
}

function bindGlobalListeners() {
  document.addEventListener('mousedown', onDocumentMouseDown, true);
  window.addEventListener('scroll', onWindowScroll, true);
  window.addEventListener('resize', closeMenu);
}

function unbindGlobalListeners() {
  document.removeEventListener('mousedown', onDocumentMouseDown, true);
  window.removeEventListener('scroll', onWindowScroll, true);
  window.removeEventListener('resize', closeMenu);
}

watch(open, isOpen => {
  if (isOpen) {
    bindGlobalListeners();
  } else {
    unbindGlobalListeners();
  }
});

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
  <div
    ref="rootRef"
    :class="$style.container"
    :style="{ width: typeof width === 'number' ? `${width}px` : width }">
    <button
      ref="triggerRef"
      type="button"
      role="combobox"
      class="rp-select-trigger"
      :aria-label="ariaLabel"
      :aria-expanded="open"
      aria-haspopup="listbox"
      :aria-controls="open ? listboxId : undefined"
      :aria-activedescendant="activeOptionId"
      :disabled="disabled"
      @click="toggleMenu"
      @keydown="onKeyDown">
      <span class="rp-select-label">{{ displayLabel }}</span>
      <svg class="rp-select-chevron" viewBox="0 0 12 12" fill="none" aria-hidden="true">
        <path
          d="M2.5 4.5L6 8L9.5 4.5"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          stroke-linejoin="round" />
      </svg>
    </button>
    <Teleport to="body">
      <ul
        v-if="open && normalizedOptions.length > 0"
        :id="listboxId"
        ref="menuRef"
        role="listbox"
        class="rp-select-menu"
        :style="menuStyle">
        <li
          v-for="(option, idx) in normalizedOptions"
          :id="optionId(idx)"
          :key="option.value"
          role="option"
          class="rp-select-option"
          :aria-selected="option.value === model"
          :data-rp-active="idx === activeIndex ? 'on' : undefined"
          @mousedown.left.prevent="selectOption(option.value)"
          @mouseenter="activeIndex = idx">
          <span class="rp-select-label">{{ option.label }}</span>
          <span v-if="option.value === model" class="rp-select-check" aria-hidden="true">✓</span>
        </li>
      </ul>
    </Teleport>
  </div>
</template>

<style module>
.container {
  margin-right: 0;
  margin-left: auto;
}
</style>
