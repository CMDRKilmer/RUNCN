<script setup lang="ts">
import { registerEscapeHandler } from '@src/utils/escape-stack';

const {
  props = {},
  dismissible = true,
  onClose,
  rootClass,
} = defineProps<{
  child: Component;
  onClose: () => void;
  // false = 点内容区外部或按 Esc 不关闭。长流程对话框（如原生 RT 自动填写）用：
  // 误操作会让组件卸载、正在跑的后台任务被中断。
  dismissible?: boolean;
  props?: object | null;
  // 追加到外壳根节点的类，用于外壳级布局（定位、滚动）。
  rootClass?: string;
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
  <!-- 根节点自身也要接住点击：卡片比外壳窄时，卡片左右两侧落在根节点上，
       只有上下两条 Overlay__close 接手会导致「点外面没反应」。
       用 pointerdown 而不是 click：从卡片内的输入框拖选文字、在卡片外松开时，
       浏览器把 click 派发到两者的共同祖先（就是这个根节点），click.self 会误关浮层
       并丢掉未保存内容；按下点在外围才关则不受拖选影响。 -->
  <div :class="[C.Overlay.overlay, rootClass]" @pointerdown.self="requestClose">
    <div :class="C.Overlay.close" @click="requestClose" />
    <div :class="C.Overlay.children">
      <Component :is="child" v-bind="props" @close="onClose" />
    </div>
    <div :class="C.Overlay.close" @click="requestClose" />
  </div>
</template>
