<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';

const { confirmLabel = '确认', onClose } = defineProps<{
  confirmLabel?: string;
  message: string;
  onClose: () => void;
  onConfirm: () => void;
}>();

function onKeyDown(e: KeyboardEvent) {
  if (e.key !== 'Escape' || e.defaultPrevented) {
    return;
  }
  e.preventDefault();
  onClose();
}

onMounted(() => {
  window.addEventListener('keydown', onKeyDown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown);
});
</script>

<template>
  <div :class="[C.ActionConfirmationOverlay.container, C.ActionFeedback.overlay, $style.backdrop]">
    <div
      role="alertdialog"
      aria-modal="true"
      :class="[
        C.ActionConfirmationOverlay.message,
        C.ActionFeedback.message,
        C.fonts.fontRegular,
        $style.card,
      ]">
      <span :class="[C.fonts.fontRegular, C.type.typeLarger, $style.title]">需要确认</span>
      <span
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
  background-color: var(--rp-overlay-backdrop) !important;
  backdrop-filter: blur(3px);
}

.card {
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
