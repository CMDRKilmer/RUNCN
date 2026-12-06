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

// 浮层由触发按钮的 click 处理同步插入 DOM，双击该按钮时第二次点击的落点已经是刚出现的
// 遮罩或条目；挂载后这段时间内的指针关闭一律忽略，否则确认框会一闪即消。
const POINTER_CLOSE_GRACE_MS = 400;
let ignorePointerCloseUntil = 0;

function requestPointerClose() {
  if (performance.now() < ignorePointerCloseUntil) {
    return;
  }
  requestClose();
}

// 只有按下点在外围、且随后真的产生 click 才关：从卡片内的输入框拖选文字、
// 在卡片外松手时，浏览器把 click 派发到两者的共同祖先（就是这个根节点），
// 只看 click.self 会误关并丢掉未保存内容。
let pointerDownOnRoot = false;

function onRootPointerDown(e: PointerEvent) {
  // 每次按下都重新判定，否则从卡片内部开始的按下会留下上一次的外围状态。
  pointerDownOnRoot = e.target === e.currentTarget && e.button === 0;
}

function onRootClick() {
  const shouldClose = pointerDownOnRoot;
  pointerDownOnRoot = false;
  if (shouldClose) {
    requestPointerClose();
  }
}

let unregisterEscape: (() => void) | undefined;

onMounted(() => {
  ignorePointerCloseUntil = performance.now() + POINTER_CLOSE_GRACE_MS;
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
       关不关由 click 决定而不是 pointerdown：外壳自己是滚动容器（overflow: auto）时，
       滚动条上的按下不会派发 DOM click，右键/中键也不派发，所以拖滚动条、右键点外面都不会误关。 -->
  <div
    :class="[C.Overlay.overlay, rootClass]"
    @pointerdown="onRootPointerDown"
    @click.self="onRootClick">
    <div :class="C.Overlay.close" @click="requestPointerClose" />
    <div :class="C.Overlay.children">
      <Component :is="child" v-bind="props" @close="onClose" />
    </div>
    <div :class="C.Overlay.close" @click="requestPointerClose" />
  </div>
</template>
