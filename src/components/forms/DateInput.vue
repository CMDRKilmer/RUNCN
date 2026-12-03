<script setup lang="ts">
import { useId, type CSSProperties } from 'vue';
import { vFloatingTip } from '@src/utils/floating-tooltip';

const model = defineModel<string>();

const props = withDefaults(
  defineProps<{
    width?: number | string;
    placeholder?: string;
    disabled?: boolean;
  }>(),
  { width: 158, placeholder: '选择日期', disabled: false },
);

const VIEWPORT_GAP = 8;
const POPOVER_GAP = 4;
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const HIDDEN_STYLE: CSSProperties = { visibility: 'hidden', top: '-9999px', left: '0px' };

interface CalendarCell {
  iso: string;
  day: number;
  year: number;
  month: number;
  outside: boolean;
  today: boolean;
}

const instanceId = useId();
const popoverId = `rp-date-popover-${instanceId}`;
const rootRef = ref<HTMLElement | null>(null);
const triggerRef = ref<HTMLButtonElement | null>(null);
const popoverRef = ref<HTMLDivElement | null>(null);
const open = ref(false);
const popoverStyle = ref<CSSProperties>(HIDDEN_STYLE);

function formatIso(year: number, month: number, day: number) {
  return `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function parseIso(value: string | undefined): { year: number; month: number; day: number } | null {
  if (value === undefined) {
    return null;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) {
    return null;
  }
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const probe = new Date(year, month, day);
  if (probe.getFullYear() !== year || probe.getMonth() !== month || probe.getDate() !== day) {
    return null;
  }
  return { year, month, day };
}

function getTodayIso() {
  const now = new Date();
  return formatIso(now.getFullYear(), now.getMonth(), now.getDate());
}

const initialParsed = parseIso(model.value);
const initNow = new Date();
const viewYear = ref(initialParsed?.year ?? initNow.getFullYear());
const viewMonth = ref(initialParsed?.month ?? initNow.getMonth());
const activeIso = ref<string>(
  initialParsed
    ? formatIso(initialParsed.year, initialParsed.month, initialParsed.day)
    : getTodayIso(),
);

const parsedModel = computed(() => parseIso(model.value));
const hasValue = computed(() => parsedModel.value !== null);
const displayLabel = computed(() => {
  if (parsedModel.value !== null) {
    return formatIso(parsedModel.value.year, parsedModel.value.month, parsedModel.value.day);
  }
  return props.placeholder;
});

const headerTitle = computed(
  () => `${viewYear.value} 年 ${String(viewMonth.value + 1).padStart(2, '0')} 月`,
);

const calendarCells = computed<CalendarCell[]>(() => {
  const todayIso = getTodayIso();
  const first = new Date(viewYear.value, viewMonth.value, 1);
  // 周一起始：周日 (0) → 偏移 6，周一 (1) → 偏移 0。
  const startOffset = (first.getDay() + 6) % 7;
  const cells: CalendarCell[] = [];
  for (let i = 0; i < 42; i++) {
    const date = new Date(viewYear.value, viewMonth.value, 1 - startOffset + i);
    const year = date.getFullYear();
    const month = date.getMonth();
    const day = date.getDate();
    const iso = formatIso(year, month, day);
    cells.push({
      iso,
      day,
      year,
      month,
      outside: month !== viewMonth.value,
      today: iso === todayIso,
    });
  }
  return cells;
});

function updatePosition() {
  const trigger = triggerRef.value;
  if (!trigger) {
    return;
  }
  const rect = trigger.getBoundingClientRect();
  const popWidth = popoverRef.value?.offsetWidth ?? 232;
  const popHeight = popoverRef.value?.offsetHeight ?? 268;
  const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_GAP;
  const spaceAbove = rect.top - VIEWPORT_GAP;
  const openAbove = spaceBelow < popHeight + POPOVER_GAP && spaceAbove > spaceBelow;
  const left = Math.max(
    VIEWPORT_GAP,
    Math.min(Math.round(rect.left), window.innerWidth - popWidth - VIEWPORT_GAP),
  );

  if (openAbove) {
    popoverStyle.value = {
      left: `${left}px`,
      bottom: `${Math.round(window.innerHeight - rect.top + POPOVER_GAP)}px`,
    };
  } else {
    popoverStyle.value = {
      left: `${left}px`,
      top: `${Math.round(rect.bottom + POPOVER_GAP)}px`,
    };
  }
}

function openCalendar() {
  if (props.disabled) {
    return;
  }
  const parsed = parsedModel.value;
  if (parsed) {
    viewYear.value = parsed.year;
    viewMonth.value = parsed.month;
    activeIso.value = formatIso(parsed.year, parsed.month, parsed.day);
  } else {
    const now = new Date();
    viewYear.value = now.getFullYear();
    viewMonth.value = now.getMonth();
    activeIso.value = formatIso(now.getFullYear(), now.getMonth(), now.getDate());
  }
  popoverStyle.value = HIDDEN_STYLE;
  open.value = true;
  void nextTick(updatePosition);
}

function closeCalendar() {
  open.value = false;
}

function toggleCalendar() {
  if (open.value) {
    closeCalendar();
  } else {
    openCalendar();
  }
}

function shiftMonth(delta: number) {
  const next = new Date(viewYear.value, viewMonth.value + delta, 1);
  viewYear.value = next.getFullYear();
  viewMonth.value = next.getMonth();
  const active = parseIso(activeIso.value);
  const daysInMonth = new Date(next.getFullYear(), next.getMonth() + 1, 0).getDate();
  const day = Math.min(active?.day ?? 1, daysInMonth);
  const shifted = new Date(next.getFullYear(), next.getMonth(), day);
  activeIso.value = formatIso(shifted.getFullYear(), shifted.getMonth(), shifted.getDate());
}

function shiftActiveDays(delta: number) {
  const parsed = parseIso(activeIso.value);
  const base = parsed
    ? new Date(parsed.year, parsed.month, parsed.day + delta)
    : new Date(viewYear.value, viewMonth.value, 1);
  viewYear.value = base.getFullYear();
  viewMonth.value = base.getMonth();
  activeIso.value = formatIso(base.getFullYear(), base.getMonth(), base.getDate());
}

function selectDate(iso: string) {
  if (props.disabled) {
    closeCalendar();
    return;
  }
  model.value = iso;
  activeIso.value = iso;
  closeCalendar();
  triggerRef.value?.focus();
}

function selectToday() {
  selectDate(getTodayIso());
}

function clearDate() {
  if (props.disabled) {
    return;
  }
  model.value = undefined;
  closeCalendar();
  triggerRef.value?.focus();
}

function onKeyDown(e: KeyboardEvent) {
  if (props.disabled) {
    return;
  }
  if (!open.value) {
    if (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openCalendar();
    }
    return;
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    closeCalendar();
    triggerRef.value?.focus();
    return;
  }
  if (e.key === 'Tab') {
    closeCalendar();
    return;
  }
  if (e.key === 'ArrowLeft') {
    e.preventDefault();
    shiftActiveDays(-1);
    return;
  }
  if (e.key === 'ArrowRight') {
    e.preventDefault();
    shiftActiveDays(1);
    return;
  }
  if (e.key === 'ArrowUp') {
    e.preventDefault();
    shiftActiveDays(-7);
    return;
  }
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    shiftActiveDays(7);
    return;
  }
  if (e.key === 'PageUp') {
    e.preventDefault();
    shiftMonth(e.shiftKey ? -12 : -1);
    return;
  }
  if (e.key === 'PageDown') {
    e.preventDefault();
    shiftMonth(e.shiftKey ? 12 : 1);
    return;
  }
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    selectDate(activeIso.value);
  }
}

function onDocumentMouseDown(e: MouseEvent) {
  const target = e.target as Node | null;
  if (!target) {
    return;
  }
  if (rootRef.value?.contains(target) || popoverRef.value?.contains(target)) {
    return;
  }
  closeCalendar();
}

function onWindowScroll(e: Event) {
  const target = e.target as Node | null;
  if (target && popoverRef.value?.contains(target)) {
    return;
  }
  closeCalendar();
}

function bindGlobalListeners() {
  document.addEventListener('mousedown', onDocumentMouseDown, true);
  window.addEventListener('scroll', onWindowScroll, true);
  window.addEventListener('resize', closeCalendar);
}

function unbindGlobalListeners() {
  document.removeEventListener('mousedown', onDocumentMouseDown, true);
  window.removeEventListener('scroll', onWindowScroll, true);
  window.removeEventListener('resize', closeCalendar);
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
      closeCalendar();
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
      class="rp-date-trigger"
      :data-rp-empty="hasValue ? undefined : 'on'"
      :data-rp-clearable="hasValue && !disabled ? 'on' : undefined"
      :aria-expanded="open"
      aria-haspopup="dialog"
      :aria-controls="open ? popoverId : undefined"
      :disabled="disabled"
      @click="toggleCalendar"
      @keydown="onKeyDown">
      <span class="rp-date-label">{{ displayLabel }}</span>
      <span class="rp-date-icons">
        <svg
          class="rp-date-cal-icon"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          stroke-width="1.4"
          aria-hidden="true">
          <rect x="2" y="3" width="12" height="11" rx="2" />
          <path d="M2 6.5h12M5.5 1.8v2.4M10.5 1.8v2.4" stroke-linecap="round" />
        </svg>
      </span>
    </button>
    <button
      v-if="hasValue && !disabled"
      v-floating-tip="'清除日期'"
      type="button"
      class="rp-date-clear"
      aria-label="清除日期"
      @click="clearDate">
      ×
    </button>
    <Teleport to="body">
      <div
        v-if="open"
        :id="popoverId"
        ref="popoverRef"
        role="dialog"
        aria-label="选择日期"
        class="rp-date-popover"
        :style="popoverStyle"
        @keydown="onKeyDown">
        <div class="rp-date-header">
          <div class="rp-date-nav-group">
            <button
              v-floating-tip="'上一年'"
              type="button"
              class="rp-date-nav"
              aria-label="上一年"
              @mousedown.left.prevent
              @click="shiftMonth(-12)">
              «
            </button>
            <button
              v-floating-tip="'上一月'"
              type="button"
              class="rp-date-nav"
              aria-label="上一月"
              @mousedown.left.prevent
              @click="shiftMonth(-1)">
              ‹
            </button>
          </div>
          <span class="rp-date-title">{{ headerTitle }}</span>
          <div class="rp-date-nav-group">
            <button
              v-floating-tip="'下一月'"
              type="button"
              class="rp-date-nav"
              aria-label="下一月"
              @mousedown.left.prevent
              @click="shiftMonth(1)">
              ›
            </button>
            <button
              v-floating-tip="'下一年'"
              type="button"
              class="rp-date-nav"
              aria-label="下一年"
              @mousedown.left.prevent
              @click="shiftMonth(12)">
              »
            </button>
          </div>
        </div>
        <div class="rp-date-weekdays" aria-hidden="true">
          <span v-for="dayName in WEEKDAYS" :key="dayName" class="rp-date-weekday">
            {{ dayName }}
          </span>
        </div>
        <div class="rp-date-grid" role="grid">
          <button
            v-for="cell in calendarCells"
            :key="cell.iso"
            type="button"
            class="rp-date-day"
            :aria-selected="cell.iso === model"
            :data-rp-outside="cell.outside ? 'on' : undefined"
            :data-rp-today="cell.today ? 'on' : undefined"
            :data-rp-active="cell.iso === activeIso ? 'on' : undefined"
            @mousedown.left.prevent
            @click="selectDate(cell.iso)"
            @mouseenter="activeIso = cell.iso">
            {{ cell.day }}
          </button>
        </div>
        <div class="rp-date-footer">
          <button
            type="button"
            class="rp-date-foot-btn"
            @mousedown.left.prevent
            @click="selectToday">
            今天
          </button>
          <button
            type="button"
            class="rp-date-foot-btn"
            data-rp-muted="on"
            @mousedown.left.prevent
            @click="clearDate">
            清除
          </button>
        </div>
      </div>
    </Teleport>
  </div>
</template>

<style module>
.container {
  position: relative;
  margin-right: 0;
  margin-left: auto;
}
</style>
