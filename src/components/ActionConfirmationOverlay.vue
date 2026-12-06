<script lang="ts">
let nextConfirmId = 0;
</script>

<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';

const {
  confirmLabel = '确认',
  message,
  onConfirm,
} = defineProps<{
  confirmLabel?: string;
  message: string;
  onConfirm: () => void;
}>();

const emit = defineEmits<{ (e: 'close'): void }>();

const instanceId = ++nextConfirmId;
const titleId = `rp-confirm-title-${instanceId}`;
const bodyId = `rp-confirm-body-${instanceId}`;
const cardRef = ref<HTMLElement | null>(null);
let previousFocus: HTMLElement | null = null;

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
  void nextTick(() => {
    // 长文案时卡片可能高于视口：聚焦按钮不要连带滚动遮罩，保证文案开头可见。
    getFocusableButtons().at(0)?.focus({ preventScroll: true });
  });
});

onBeforeUnmount(() => {
  if (previousFocus?.isConnected) {
    previousFocus.focus();
  }
});
</script>

<template>
  <div
    ref="cardRef"
    role="alertdialog"
    aria-modal="true"
    :aria-labelledby="titleId"
    :aria-describedby="bodyId"
    :class="[C.fonts.fontRegular, $style.card]"
    @keydown="onCardKeyDown">
    <span :id="titleId" :class="$style.title">需要确认</span>
    <span :id="bodyId" :class="$style.body">{{ message }}</span>
    <div :class="$style.actions">
      <PrunButton neutral @click="emit('close')">取消</PrunButton>
      <PrunButton danger @click="onConfirm">{{ confirmLabel }}</PrunButton>
    </div>
  </div>
</template>

<style module>
.card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  text-align: left;
}

.title {
  font-size: 13px;
  font-weight: 600;
  color: var(--rp-pop-text);
  line-height: 1.3;
}

.body {
  font-size: 12px;
  line-height: 1.5;
  color: var(--rp-pop-text-secondary);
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
