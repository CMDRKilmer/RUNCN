// 新开的浮动窗口默认按「级联」往下往右错开（top/left 各加一点），窗口一多，
// 加上有些窗口本身很高（CONTD 详情 780），下沿就跑到屏幕外，底下那截看不见，
// 只能手动往上拖。这里在窗口首次出现后把它拉回视口内：只在越界时才动，
// 且每个窗口只处理一次——玩家自己拖到哪就是哪，不再干预。
//
// 位置由游戏写在内联 style 上（`top: 165px; left: 165px; z-index: ...`），
// 我们改的就是同一组属性；游戏后续重排窗口时会覆盖它们，符合预期。

/** 顶部保留的高度：给游戏顶栏留出空间，别把窗口顶到看不见标题。 */
const TOP_MARGIN = 36;

/** 贴边留一点缝，避免窗口边缘和视口边缘糊在一起。 */
const EDGE_GAP = 4;

/** 尺寸表生效需要一点时间；在此之前量到的高度可能偏小。 */
const SETTLE_DELAY = 120;

/**
 * 把一个浮动窗口拉回视口内。只在越界时改写 top/left，其余情况原样不动。
 * 返回是否还有效（窗口尚未渲染出尺寸时返回 false，调用方可以稍后重试）。
 */
function clampWindow(window: HTMLElement) {
  const style = window.style;
  const top = parseInt(style.top, 10);
  const left = parseInt(style.left, 10);
  if (!Number.isFinite(top) || !Number.isFinite(left)) {
    // 不是游戏定位的浮动窗口（没有内联 top/left），不碰。
    return true;
  }
  const rect = window.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) {
    // 还没渲染出尺寸，这一轮判断不了。
    return false;
  }
  const viewportWidth = document.documentElement.clientWidth;
  const viewportHeight = document.documentElement.clientHeight;

  const overflowBottom = rect.bottom - (viewportHeight - EDGE_GAP);
  if (overflowBottom > 0) {
    style.top = `${Math.max(TOP_MARGIN, top - overflowBottom)}px`;
  }
  const overflowRight = rect.right - (viewportWidth - EDGE_GAP);
  if (overflowRight > 0) {
    style.left = `${Math.max(EDGE_GAP, left - overflowRight)}px`;
  }
  return true;
}

/** 已处理完的窗口。 */
const settled = new WeakSet<Element>();

function process(element: HTMLElement, allowRetry: boolean) {
  const applied = clampWindow(element);
  if (applied || !allowRetry || !element.isConnected) {
    settled.add(element);
    return;
  }
  // 尺寸还没出来：稍后再试一次。
  setTimeout(() => {
    if (element.isConnected) {
      process(element, false);
    }
  }, SETTLE_DELAY);
}

function init() {
  subscribe($$(document, C.Window.window), window => {
    const element = window as HTMLElement;
    if (settled.has(element)) {
      return;
    }
    // 等两帧，让游戏先把窗口尺寸写上去（尺寸表在插入后才生效）。
    requestAnimationFrame(() => {
      if (!element.isConnected) {
        return;
      }
      process(element, true);
    });
  });
}

features.add(
  import.meta.url,
  init,
  '新开的窗口超出屏幕下沿 / 右沿时自动拉回视口内，省去手动拖动。',
);
