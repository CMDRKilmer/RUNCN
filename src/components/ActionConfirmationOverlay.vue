<script lang="ts">
let nextConfirmId = 0;
</script>

<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import { registerEscapeHandler } from '@src/utils/escape-stack';

const { confirmLabel = '确认', onClose } = defineProps<{
  confirmLabel?: string;
  message: string;
  onClose: () => void;
  onConfirm: () => void;
}>();

const instanceId = ++nextConfirmId;
const titleId = `rp-confirm-title-${instanceId}`;
const bodyId = `rp-confirm-body-${instanceId}`;
const cardRef = ref<HTMLElement | null>(null);
let previousFocus: HTMLElement | null = null;
let unregisterEscape: (() => void) | undefined;

function getFocusableButtons() {
  if (!cardRef.value) {
    return [];
  }
  return Array.from(cardRef.value.querySelectorAll<HTMLElement>('button:not(:disabled)'));
}

function onCardKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Tab') {
    return;
  }
  const buttons = getFocusableButtons();
  if (buttons.length === 0) {
    return;
  }
  const first = buttons.at(0)!;
  const last = buttons.at(-1)!;
  const active = document.activeElement;
  if (e.shiftKey) {
    if (active === first || !cardRef.value?.contains(active)) {
      e.preventDefault();
      last.focus();
    }
  } else if (active === last || !cardRef.value?.contains(active)) {
    e.preventDefault();
    first.focus();
  }
}

onMounted(() => {
  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  unregisterEscape = registerEscapeHandler(onClose);
  void nextTick(() => {
    // 长文案时卡片可能高于视口：聚焦按钮不要连带滚动遮罩，保证文案开头可见。
    getFocusableButtons().at(0)?.focus({ preventScroll: true });
  });
});

onBeforeUnmount(() => {
  unregisterEscape?.();
  if (previousFocus?.isConnected) {
    previousFocus.focus();
  }
});
</script>

<template>
  <div :class="[C.ActionConfirmationOverlay.container, C.ActionFeedback.overlay, $style.backdrop]">
    <div
      ref="cardRef"
      role="alertdialog"
      aria-modal="true"
      :aria-labelledby="titleId"
      :aria-describedby="bodyId"
      :class="[
        C.ActionConfirmationOverlay.message,
        C.ActionFeedback.message,
        C.fonts.fontRegular,
        $style.card,
      ]"
      @keydown="onCardKeyDown">
      <span :id="titleId" :class="[C.fonts.fontRegular, C.type.typeLarger, $style.title]">
        需要确认
      </span>
      <span
        :id="bodyId"
        :class="[
          C.ActionConfirmationOverlay.text,
          C.ActionFeedback.text,
          C.fonts.fontRegular,
          C.type.typeRegular,
          $style.body,
        ]">
        {{ message }}
      </span>
      <div :class="[C.ActionConfirmationOverlay.buttons, $style.actions]">
        <PrunButton neutral @click="onClose">取消</PrunButton>
        <PrunButton danger @click="onConfirm">{{ confirmLabel }}</PrunButton>
      </div>
    </div>
  </div>
</template>

<style module>
.backdrop {
  display: flex !important;
  /* 正剩余空间由卡片上的 auto 边距吃掉（居中），负剩余空间（窄视口）则从起始边排起，
     溢出留在末端、可滚动；用 center 会让两侧同时溢出，起始侧在滚动容器里够不到。 */
  align-items: flex-start !important;
  justify-content: flex-start !important;
  overflow: auto !important;
  background-color: var(--rp-overlay-backdrop) !important;
  backdrop-filter: blur(3px);
}

.card {
  /* auto 边距在内容超出视口时退化为 0，让长文案从顶部开始并可滚动，而不是被裁掉上半截。 */
  margin: auto !important;
  min-width: 240px;
  max-width: min(340px, calc(100% - 24px));
  padding: 12px 14px !important;
  border: 1px solid var(--rp-pop-border) !important;
  border-radius: var(--rp-pop-radius) !important;
  background: var(--rp-pop-bg) !important;
  color: var(--rp-pop-text) !important;
  box-shadow: var(--rp-pop-shadow), var(--rp-pop-inner-highlight) !important;
  display: flex;
  flex-direction: column;
  gap: 8px;
  text-align: left !important;
  box-sizing: border-box;
}

.title {
  font-size: 13px !important;
  font-weight: 600;
  color: var(--rp-pop-text) !important;
  line-height: 1.3;
}

.body {
  font-size: 12px !important;
  line-height: 1.5;
  color: var(--rp-pop-text-secondary) !important;
  white-space: pre-wrap;
  word-break: break-word;
}

.actions {
  display: flex;
  justify-content: flex-end;
  gap: 6px;
  margin-top: 4px;
}
</style>
