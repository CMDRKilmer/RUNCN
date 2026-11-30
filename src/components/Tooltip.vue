<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';

export type TooltipPosition = 'left' | 'right' | 'top' | 'bottom';

const DEFAULT_MAX_WIDTH = '360px';
const MARGIN = 8;
const VIEWPORT_PADDING = 4;

const {
  position = 'right',
  tooltip,
  noIcon = false,
  maxWidth,
} = defineProps<{
  position?: TooltipPosition;
  // 文本为空或 undefined 时不显示气泡;trigger 仍正常工作。
  tooltip?: string;
  // 隐藏默认的 ⓘ 图标。当组件包裹了已有视觉的触发元素(如 cargo bar 段)
  // 时使用,避免图标与触发元素重叠。
  noIcon?: boolean;
  // 气泡最大宽度（像素数或 CSS 长度）；未传时默认限制在 360px 且不超过视口宽度。
  maxWidth?: number | string;
}>();

const containerRef = ref<HTMLElement | null>(null);
let el: HTMLDivElement | null = null;
let ro: ResizeObserver | null = null;
let hoveringTarget = false;
let hoveringPortal = false;
let hideTimeout: number | null = null;

function resolveMaxWidth() {
  const limit =
    maxWidth === undefined
      ? DEFAULT_MAX_WIDTH
      : typeof maxWidth === 'number'
        ? `${maxWidth}px`
        : maxWidth;
  return `min(${limit}, calc(100vw - ${MARGIN * 2}px))`;
}

function onPortalEnter() {
  hoveringPortal = true;
  if (hideTimeout !== null) {
    clearTimeout(hideTimeout);
    hideTimeout = null;
  }
}

function onPortalLeave() {
  hoveringPortal = false;
  scheduleHide();
}

function createEl() {
  el = document.createElement('div');
  el.className = 'rp-tooltip-portal';
  el.setAttribute('role', 'tooltip');
  el.style.position = 'fixed';
  el.style.pointerEvents = 'none';
  el.style.zIndex = '2147483647';
  el.style.transition = 'opacity 120ms ease, transform 120ms ease';
  el.style.opacity = '0';
  // 未启用主题（原样界面）时的兜底：跟游戏原生气泡一样的深色块；
  // 启用主题后由 theme-ceramic.ts 里的 .rp-tooltip-portal 规则统一成
  // 与游戏原生提示一致的浅底深字（!important 覆盖这里）。
  el.style.background = '#2a2a2a';
  el.style.color = '#fff';
  el.style.padding = '6px 8px';
  el.style.borderRadius = '4px';
  el.style.fontSize = '12px';
  el.style.lineHeight = '1.35';
  el.style.width = 'max-content';
  el.style.whiteSpace = 'pre-wrap';
  el.style.overflowWrap = 'break-word';
  el.style.boxSizing = 'border-box';
  el.style.transform = 'translateY(4px)';
  el.style.boxShadow = '0 2px 6px rgba(0,0,0,0.4)';
  el.addEventListener('mouseenter', onPortalEnter);
  el.addEventListener('mouseleave', onPortalLeave);
  document.body.appendChild(el);
}

function show() {
  if (!tooltip) {
    return;
  }
  if (!el || !el.isConnected) {
    createEl();
  }
  if (!el || !containerRef.value) {
    return;
  }
  el.textContent = tooltip;
  el.style.maxWidth = resolveMaxWidth();
  const rect = containerRef.value.getBoundingClientRect();
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const tryPositions: TooltipPosition[] = [position, 'top', 'bottom', 'left', 'right'];
  let placed = false;
  // Temporarily make visible off-screen to measure wrapped size.
  el.style.left = '0px';
  el.style.top = '-9999px';
  el.style.opacity = '0';
  el.style.display = 'block';
  const ew = el.offsetWidth;
  const eh = el.offsetHeight;

  for (const pos of tryPositions) {
    let calcLeft = 0;
    let calcTop = 0;
    let fitsHoriz = false;
    let fitsVert = false;
    if (pos === 'right' || pos === 'left') {
      calcLeft = pos === 'right' ? rect.right + MARGIN : rect.left - ew - MARGIN;
      calcTop = Math.max(
        VIEWPORT_PADDING,
        Math.min(rect.top + (rect.height - eh) / 2, vh - eh - VIEWPORT_PADDING),
      );
      fitsHoriz = calcLeft >= VIEWPORT_PADDING && calcLeft + ew <= vw - VIEWPORT_PADDING;
      fitsVert = eh <= vh - VIEWPORT_PADDING * 2;
    } else {
      calcLeft = Math.max(
        VIEWPORT_PADDING,
        Math.min(rect.left + (rect.width - ew) / 2, vw - ew - VIEWPORT_PADDING),
      );
      calcTop = pos === 'top' ? rect.top - eh - MARGIN : rect.bottom + MARGIN;
      fitsHoriz = ew <= vw - VIEWPORT_PADDING * 2;
      fitsVert = calcTop >= VIEWPORT_PADDING && calcTop + eh <= vh - VIEWPORT_PADDING;
    }

    if (fitsHoriz && fitsVert) {
      el.style.left = `${Math.round(calcLeft)}px`;
      el.style.top = `${Math.round(calcTop)}px`;
      placed = true;
      break;
    }
  }

  if (!placed) {
    const calcLeft = Math.max(
      VIEWPORT_PADDING,
      Math.min(rect.left + (rect.width - ew) / 2, vw - ew - VIEWPORT_PADDING),
    );
    const calcTop = Math.max(
      VIEWPORT_PADDING,
      Math.min(rect.bottom + MARGIN, vh - eh - VIEWPORT_PADDING),
    );
    el.style.left = `${Math.round(calcLeft)}px`;
    el.style.top = `${Math.round(calcTop)}px`;
  }

  // If a hide was scheduled, cancel it.
  if (hideTimeout !== null) {
    clearTimeout(hideTimeout);
    hideTimeout = null;
  }

  requestAnimationFrame(() => {
    if (!el) {
      return;
    }
    el.style.opacity = '1';
    el.style.transform = 'translateY(0)';
    el.style.pointerEvents = 'auto';
  });
}

function scheduleHide(delay = 80) {
  if (hideTimeout !== null) {
    clearTimeout(hideTimeout);
  }
  hideTimeout = window.setTimeout(() => {
    if (hoveringTarget || hoveringPortal) {
      hideTimeout = null;
      return;
    }
    if (!el) {
      return;
    }
    el.style.opacity = '0';
    el.style.transform = 'translateY(4px)';
    el.style.pointerEvents = 'none';
    hideTimeout = null;
  }, delay);
}

function hide() {
  // Immediate hide (used for blur/scroll/resize).
  hoveringPortal = false;
  if (hideTimeout !== null) {
    clearTimeout(hideTimeout);
    hideTimeout = null;
  }
  if (!el) {
    return;
  }
  el.style.opacity = '0';
  el.style.transform = 'translateY(4px)';
  el.style.pointerEvents = 'none';
}

function removeEl() {
  if (el) {
    el.removeEventListener('mouseenter', onPortalEnter);
    el.removeEventListener('mouseleave', onPortalLeave);
    if (el.parentElement) {
      el.parentElement.removeChild(el);
    }
  }
  el = null;
}

function onTargetEnter() {
  hoveringTarget = true;
  show();
}

function onTargetLeave() {
  hoveringTarget = false;
  scheduleHide();
}

function onTargetFocus() {
  hoveringTarget = true;
  show();
}

function onTargetBlur() {
  hoveringTarget = false;
  scheduleHide(0);
}

onMounted(() => {
  const node = containerRef.value;
  if (!node) {
    return;
  }
  node.addEventListener('mouseenter', onTargetEnter);
  node.addEventListener('mouseleave', onTargetLeave);
  node.addEventListener('focus', onTargetFocus);
  node.addEventListener('blur', onTargetBlur);
  window.addEventListener('scroll', hide, true);
  window.addEventListener('resize', hide);
  ro = new ResizeObserver(hide);
  ro.observe(node);
});

onBeforeUnmount(() => {
  const node = containerRef.value;
  if (node) {
    node.removeEventListener('mouseenter', onTargetEnter);
    node.removeEventListener('mouseleave', onTargetLeave);
    node.removeEventListener('focus', onTargetFocus);
    node.removeEventListener('blur', onTargetBlur);
  }
  window.removeEventListener('scroll', hide, true);
  window.removeEventListener('resize', hide);
  if (ro) {
    ro.disconnect();
  }
  removeEl();
});
</script>

<template>
  <span ref="containerRef" class="rp-tooltip-container" tabindex="0" aria-hidden="false">
    <slot v-if="$slots.default || noIcon" />
    <span v-else class="rp-tooltip-icon">ⓘ</span>
  </span>
</template>

<style>
/* Inline icon styles; tooltip itself is rendered into document.body */
.rp-tooltip-container {
  display: inline-block;
  position: relative;
}
.rp-tooltip-icon {
  font-size: 12px;
  line-height: 1;
  color: #999;
  width: 18px;
  height: 18px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  cursor: default;
}
.rp-tooltip-portal {
  box-shadow: 0 2px 6px rgba(0, 0, 0, 0.4);
}
</style>
