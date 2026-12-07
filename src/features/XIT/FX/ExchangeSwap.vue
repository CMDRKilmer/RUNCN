<script setup lang="ts">
// 「交易所换汇」标签：把改造版原生 FXPO 磁贴整体搬进本标签容器。
// 改造版 FXPO（fxpo-order-book.ts）自带顶部 6 个货币对按钮 + 盘口 + 买入/卖出，
// 切换 ticker 走游戏原生命令、方向由面板自带按钮决定，这里不重写下单、不重复渲染按钮。
//
// 关键点（之前搬移失败的根因）：
//   1) 不能用 tiles.find('FXPO')——它按完整命令精确匹配，找不到 'FXPO ICA/NCC'；
//      直接从 showBuffer 返回的窗口里按 C.Tile.tile 取磁贴节点即可。
//   2) 不能用 autoClose——它会在搬移前就关掉磁贴。改为「开窗 → 搬走磁贴 → 隐藏空壳窗口」；
//      空壳窗口必须保留（不能点 x 关闭），因为 6 按钮切 ticker 走按窗口 id 的游戏命令。
//   3) showBuffer 必须 force，避免复用玩家固定的 FXPO 窗口并把它搬走。
import { ref, onMounted, onUnmounted } from 'vue';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { closePrunWindow } from '@src/infrastructure/prun-ui/utils/close-prun-window';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { PAIRS } from '@src/features/basic/fxpo-order-book/pairs';
import css from '@src/utils/css-utils.module.css';

const host = ref<HTMLElement | null>(null);
const error = ref<string | null>(null);
let disposed = false;
let observer: MutationObserver | undefined;
/** 承载内嵌磁贴的空壳窗口。卸载时要关掉，否则每开关一次标签就多一个残留窗口。 */
let shellWindow: HTMLElement | null = null;

/**
 * 入口参数里的货币对（`XIT FX AIC/CIS`）：只有 6 个受支持的对子才采用，
 * 否则回退默认对。参数是激活时的快照，只用于决定初始打开哪一对。
 */
function initialPair(): string {
  const parameters = useXitParameters();
  const candidate = parameters.join('/').toUpperCase().trim();
  return (PAIRS as readonly string[]).includes(candidate) ? candidate : 'ICA/NCC';
}

/**
 * 剥掉内嵌 FXPO 的「窗框」，只留表单与盘口。节点一律保留（不是删 DOM），
 * 因为 6 按钮切 ticker 靠的是 TileFrame__cmd 的文本与 tile.id。
 * 边框/背景必须走内联 !important：主题引擎会在运行时给带色 frame 注入
 * !important 规则，普通样式表里的 !important 顶不住；内联的可以。
 * 切货币对时游戏会替换整个 frame 节点（实测），内联样式随之丢失，所以
 * 由 MutationObserver 在节点重建后重新套上。
 */
function stripFrame(tileEl: HTMLElement) {
  tileEl.setAttribute('data-rp-fx-embedded', '');
  const frame = tileEl.querySelector<HTMLElement>(`.${C.TileFrame.frame}`);
  if (frame && frame.style.getPropertyPriority('border') !== 'important') {
    frame.style.setProperty('border', '0', 'important');
    frame.style.setProperty('box-shadow', 'none', 'important');
    frame.style.setProperty('background', 'transparent', 'important');
  }
}

/**
 * 关掉空壳窗口。磁贴已被搬走，关窗不会影响已搬出的 DOM；
 * 走游戏自己的 x 按钮（closePrunWindow），让它的窗口状态一并回收。
 */
function closeQuietly(windowEl: HTMLElement | null) {
  if (windowEl?.isConnected) {
    closePrunWindow(windowEl);
  }
}

async function mountFxpo() {
  if (disposed || host.value === null) {
    return;
  }
  const expectedCommand = `FXPO ${initialPair()}`;
  try {
    // force：开全新窗口，绝不复用玩家固定的 FXPO 窗口；priority：插队减少等待。
    // 用入口参数带上货币对（`XIT FX AIC/CIS`），内容与窗口标题中的方向保持一致。
    const windowEl = await showBuffer(expectedCommand, { force: true, priority: true });
    const body = windowEl.querySelector<HTMLElement>(`.${C.Window.body}`);
    const tileEl = body?.querySelector<HTMLElement>(`.${C.Tile.tile}`);
    const actualCommand = tileEl
      ?.querySelector<HTMLElement>(`.${C.TileFrame.cmd}`)
      ?.textContent?.trim()
      .toUpperCase();
    const isOwnedFxpo = actualCommand === expectedCommand;
    if (disposed || host.value === null) {
      // 组件在等窗期间被卸载：只关属于我们的窗口，绝不误关分配器抢到的无关窗口。
      if (isOwnedFxpo) {
        closeQuietly(windowEl);
      }
      return;
    }
    if (!body || !tileEl || !isOwnedFxpo) {
      error.value = 'FXPO 磁贴未就绪，请稍后重试';
      return;
    }
    if (tileEl.querySelector(`.${C.Tile.warning}`) !== null) {
      closeQuietly(windowEl);
      error.value = 'FXPO 磁贴未就绪，请稍后重试';
      return;
    }
    shellWindow = windowEl;
    // 整个磁贴（frame + anchor）搬进标签容器；尺寸交给容器决定。
    host.value.appendChild(tileEl);
    tileEl.style.width = '';
    tileEl.style.height = '';
    stripFrame(tileEl);
    // 切 ticker 时游戏会整窗重建 frame（实测旧节点被替换），内联样式丢失；
    // 监听 host 的 childList 与 subtree，新 frame 一插入就重新剥窗框。
    observer = new MutationObserver(() => stripFrame(tileEl));
    observer.observe(host.value, { childList: true, subtree: true });
    // 关键：不能关掉原窗口——内嵌面板的 6 个货币对按钮切换走
    // UI_TILES_CHANGE_COMMAND(tile.id, ...)，按窗口 id 作用；窗口关闭后 id 失效，
    // 切换命令无人接收，ticker 卡死。改为隐藏空壳窗口：保留 DOM 与 id，游戏重建
    // 表单时更新的正是已搬进标签的那个 anchor 节点。
    windowEl.classList.add(css.hidden);
    error.value = null;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

onMounted(() => void mountFxpo());
onUnmounted(() => {
  disposed = true;
  observer?.disconnect();
  // 切页签 / 关窗都会销毁本组件：空壳窗口要一起关掉，否则每开一次就残留一个。
  closeQuietly(shellWindow);
  shellWindow = null;
});
</script>

<template>
  <div :class="$style.root">
    <div ref="host" :class="$style.host" />
    <div v-if="error" :class="$style.error">{{ error }}</div>
  </div>
</template>

<style module>
.root {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
}

.host {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}

.error {
  flex: 0 0 auto;
  padding: 4px 6px;
  font-size: 11px;
  color: inherit;
  background: rgba(217, 83, 79, 0.15);
  border: 1px solid rgba(217, 83, 79, 0.5);
}

/* 内嵌 FXPO：剥掉「套娃」的第二层窗框。
   节点保留只隐藏显示，因为切 ticker 靠 TileFrame__cmd 的文本与 tile.id。
   - frame 的边框/背景由 JS 内联 !important 清掉（主题引擎的运行时覆盖顶不住）；
   - 标题栏（含 cmd / title / TileFrame.controls）与磁贴控件按钮整条隐掉；
   - body / anchor 保留，表单与盘口靠它们撑开。 */
:global([data-rp-fx-embedded] > [class*='TileFrame__frame'] > [class*='TileFrame__header']),
:global(
  [data-rp-fx-embedded] > [class*='TileFrame__frame'] > [class*='ContextControls__container']
),
:global([data-rp-fx-embedded] > [class*='TileFrame__frame'] > [class*='TileFrame__controls']) {
  display: none !important;
}
</style>
