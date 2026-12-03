<script setup lang="ts">
import { registerEscapeHandler } from '@src/utils/escape-stack';

const {
  props = {},
  dismissible = true,
  onClose,
} = defineProps<{
  child: Component;
  onClose: () => void;
  // false = 点内容区外部或按 Esc 不关闭。长流程对话框（如原生 RT 自动填写）用：
  // 误操作会让组件卸载、正在跑的后台任务被中断。
  dismissible?: boolean;
  props?: object | null;
}>();

function requestClose() {
  if (dismissible) {
    onClose();
  }
}

let unregisterEscape: (() => void) | undefined;

onMounted(() => {
  // 即使 dismissible=false 也占栈顶，阻止 Esc 穿透关闭下层浮层。
  unregisterEscape = registerEscapeHandler(requestClose);
});

onBeforeUnmount(() => {
  unregisterEscape?.();
});
</script>

<template>
  <div :class="C.Overlay.overlay">
    <div :class="C.Overlay.close" @click="requestClose" />
    <div :class="C.Overlay.children">
      <Component :is="child" v-bind="props" @close="onClose" />
    </div>
    <div :class="C.Overlay.close" @click="requestClose" />
  </div>
</template>
