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
const MIN_YEAR = 1;
const MAX_YEAR = 9999;
const WEEKDAYS = ['一', '二', '三', '四', '五', '六', '日'];
const HIDDEN_STYLE: CSSProperties = { visibility: 'hidden', top: '-9999px', left: '0px' };

interface CalendarCell {
  iso: string;
  day: number;
  year: number;
  month: number;
  outside: boolean;
  today: boolean;
  disabled: boolean;
}

const instanceId = useId();
const popoverId = `rp-date-popover-${instanceId}`;
const rootRef = ref<HTMLElement | null>(null);
const triggerRef = ref<HTMLButtonElement | null>(null);
const popoverRef = ref<HTMLDivElement | null>(null);
const gridRef = ref<HTMLDivElement | null>(null);
const open = ref(false);
const popoverStyle = ref<CSSProperties>(HIDDEN_STYLE);

function makeUtcDate(year: number, month: number, day: number) {
  const date = new Date(Date.UTC(year, month, day));
  // 0..99 年份会被 Date.UTC 映射到 1900..1999，用 setUTCFullYear 还原公历原年。
  if (year >= 0 && year < 100) {
    date.setUTCFullYear(year);
  }
  return date;
}

function isYearInRange(year: number) {
  return year >= MIN_YEAR && year <= MAX_YEAR;
}

function formatIso(year: number, month: number, day: number) {
  return `${String(year).padStart(4, '0')}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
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
  if (!isYearInRange(year)) {
    return null;
  }
  const probe = makeUtcDate(year, month, day);
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { year, month, day };
}

function getTodayIso() {
  const now = new Date();
  return formatIso(now.getFullYear(), now.getMonth(), now.getDate());
}

function getDaysInUtcMonth(year: number, month: number) {
  return makeUtcDate(year, month + 1, 0).getUTCDate();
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
const selectedIso = computed(() => {
  if (parsedModel.value === null) {
    return undefined;
  }
  return formatIso(parsedModel.value.year, parsedModel.value.month, parsedModel.value.day);
});
const hasValue = computed(() => selectedIso.value !== undefined);
const displayLabel = computed(() => selectedIso.value ?? props.placeholder);

const headerTitle = computed(
  () =>
    `${String(viewYear.value).padStart(4, '0')} 年 ${String(viewMonth.value + 1).padStart(2, '0')} 月`,
);

const canPrevYear = computed(() => viewYear.value > MIN_YEAR);
const canPrevMonth = computed(() => viewYear.value > MIN_YEAR || viewMonth.value > 0);
const canNextMonth = computed(() => viewYear.value < MAX_YEAR || viewMonth.value < 11);
const canNextYear = computed(() => viewYear.value < MAX_YEAR);

const calendarWeeks = computed<CalendarCell[][]>(() => {
  const todayIso = getTodayIso();
  const first = makeUtcDate(viewYear.value, viewMonth.value, 1);
  // 周一起始：周日 (0) → 偏移 6，周一 (1) → 偏移 0。
  const startOffset = (first.getUTCDay() + 6) % 7;
  const weeks: CalendarCell[][] = [];
  for (let row = 0; row < 6; row++) {
    const week: CalendarCell[] = [];
    for (let col = 0; col < 7; col++) {
      const i = row * 7 + col;
      const date = makeUtcDate(viewYear.value, viewMonth.value, 1 - startOffset + i);
      const year = date.getUTCFullYear();
      const month = date.getUTCMonth();
      const day = date.getUTCDate();
      const valid = isYearInRange(year);
      const iso = valid ? formatIso(year, month, day) : `oob-${year}-${month}-${day}`;
      week.push({
        iso,
        day,
        year,
        month,
        outside: month !== viewMonth.value,
        today: valid && iso === todayIso,
        disabled: !valid,
      });
    }
    weeks.push(week);
  }
  return weeks;
});

function focusActiveDay() {
  const button = gridRef.value?.querySelector<HTMLButtonElement>('button[tabindex="0"]');
  button?.focus({ preventScroll: true });
}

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
  const availableHeight = Math.max(80, (openAbove ? spaceAbove : spaceBelow) - POPOVER_GAP);
  const left = Math.max(
    VIEWPORT_GAP,
    Math.min(Math.round(rect.left), window.innerWidth - popWidth - VIEWPORT_GAP),
  );

  if (openAbove) {
    popoverStyle.value = {
      left: `${left}px`,
      bottom: `${Math.round(window.innerHeight - rect.top + POPOVER_GAP)}px`,
      maxHeight: `${Math.round(availableHeight)}px`,
    };
  } else {
    popoverStyle.value = {
      left: `${left}px`,
      top: `${Math.round(rect.bottom + POPOVER_GAP)}px`,
      maxHeight: `${Math.round(availableHeight)}px`,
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
  void nextTick(() => {
    updatePosition();
    focusActiveDay();
  });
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

function shiftMonth(delta: number, moveFocus = false) {
  const totalMonths = viewYear.value * 12 + viewMonth.value + delta;
  const minMonths = MIN_YEAR * 12;
  const maxMonths = MAX_YEAR * 12 + 11;
  const clamped = Math.max(minMonths, Math.min(maxMonths, totalMonths));
  const nextYear = Math.floor(clamped / 12);
  const nextMonth = clamped % 12;
  viewYear.value = nextYear;
  viewMonth.value = nextMonth;
  const active = parseIso(activeIso.value);
  const day = Math.min(active?.day ?? 1, getDaysInUtcMonth(nextYear, nextMonth));
  activeIso.value = formatIso(nextYear, nextMonth, day);
  if (moveFocus) {
    void nextTick(focusActiveDay);
  }
}

function shiftActiveDays(delta: number) {
  const parsed = parseIso(activeIso.value);
  const base = parsed
    ? makeUtcDate(parsed.year, parsed.month, parsed.day + delta)
    : makeUtcDate(viewYear.value, viewMonth.value, 1);
  const nextYear = base.getUTCFullYear();
  if (!isYearInRange(nextYear)) {
    return;
  }
  const nextMonth = base.getUTCMonth();
  const nextDay = base.getUTCDate();
  viewYear.value = nextYear;
  viewMonth.value = nextMonth;
  activeIso.value = formatIso(nextYear, nextMonth, nextDay);
  void nextTick(focusActiveDay);
}

function selectDate(iso: string) {
  if (props.disabled) {
    closeCalendar();
    return;
  }
  const parsed = parseIso(iso);
  if (parsed === null) {
    return;
  }
  const normalized = formatIso(parsed.year, parsed.month, parsed.day);
  model.value = normalized;
  activeIso.value = normalized;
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

function onTriggerKeyDown(e: KeyboardEvent) {
  if (props.disabled) {
    return;
  }
  if (!open.value && (e.key === 'ArrowDown' || e.key === 'Enter' || e.key === ' ')) {
    e.preventDefault();
    openCalendar();
    return;
  }
  if (open.value && e.key === 'Escape') {
    e.preventDefault();
    closeCalendar();
  }
}

function onPopoverKeyDown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeCalendar();
    triggerRef.value?.focus();
  }
}

function onGridKeyDown(e: KeyboardEvent) {
  if (props.disabled) {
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
  if (e.key === 'Home') {
    e.preventDefault();
    const parsed = parseIso(activeIso.value);
    if (parsed) {
      const weekday = (makeUtcDate(parsed.year, parsed.month, parsed.day).getUTCDay() + 6) % 7;
      shiftActiveDays(-weekday);
    }
    return;
  }
  if (e.key === 'End') {
    e.preventDefault();
    const parsed = parseIso(activeIso.value);
    if (parsed) {
      const weekday = (makeUtcDate(parsed.year, parsed.month, parsed.day).getUTCDay() + 6) % 7;
      shiftActiveDays(6 - weekday);
    }
    return;
  }
  if (e.key === 'PageUp') {
    e.preventDefault();
    shiftMonth(e.shiftKey ? -12 : -1, true);
    return;
  }
  if (e.key === 'PageDown') {
    e.preventDefault();
    shiftMonth(e.shiftKey ? 12 : 1, true);
  }
}

function onPopoverFocusOut(e: FocusEvent) {
  const next = e.relatedTarget as Node | null;
  if (next && (popoverRef.value?.contains(next) || rootRef.value?.contains(next))) {
    return;
  }
  closeCalendar();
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
      @keydown="onTriggerKeyDown">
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
        tabindex="-1"
        class="rp-date-popover"
        :style="popoverStyle"
        @keydown="onPopoverKeyDown"
        @focusout="onPopoverFocusOut">
        <div class="rp-date-header">
          <div class="rp-date-nav-group">
            <button
              v-floating-tip="'上一年'"
              type="button"
              class="rp-date-nav"
              aria-label="上一年"
              :disabled="!canPrevYear"
              @click="shiftMonth(-12)">
              «
            </button>
            <button
              v-floating-tip="'上一月'"
              type="button"
              class="rp-date-nav"
              aria-label="上一月"
              :disabled="!canPrevMonth"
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
              :disabled="!canNextMonth"
              @click="shiftMonth(1)">
              ›
            </button>
            <button
              v-floating-tip="'下一年'"
              type="button"
              class="rp-date-nav"
              aria-label="下一年"
              :disabled="!canNextYear"
              @click="shiftMonth(12)">
              »
            </button>
          </div>
        </div>
        <div ref="gridRef" class="rp-date-grid" role="grid" @keydown="onGridKeyDown">
          <div class="rp-date-weekdays" role="row">
            <span
              v-for="dayName in WEEKDAYS"
              :key="dayName"
              role="columnheader"
              class="rp-date-weekday">
              {{ dayName }}
            </span>
          </div>
          <div
            v-for="(week, weekIdx) in calendarWeeks"
            :key="weekIdx"
            role="row"
            class="rp-date-row">
            <div
              v-for="cell in week"
              :key="cell.iso"
              role="gridcell"
              class="rp-date-cell"
              :aria-selected="cell.iso === selectedIso">
              <button
                type="button"
                class="rp-date-day"
                :aria-label="cell.disabled ? undefined : cell.iso"
                :tabindex="!cell.disabled && cell.iso === activeIso ? 0 : -1"
                :disabled="cell.disabled"
                :data-rp-outside="cell.outside ? 'on' : undefined"
                :data-rp-today="cell.today ? 'on' : undefined"
                :data-rp-active="!cell.disabled && cell.iso === activeIso ? 'on' : undefined"
                @click="selectDate(cell.iso)"
                @mouseenter="!cell.disabled && (activeIso = cell.iso)">
                {{ cell.day }}
              </button>
            </div>
          </div>
        </div>
        <div class="rp-date-footer">
          <button type="button" class="rp-date-foot-btn" @click="selectToday">今天</button>
          <button type="button" class="rp-date-foot-btn" data-rp-muted="on" @click="clearDate">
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
