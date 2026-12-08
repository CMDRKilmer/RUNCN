// 新开的浮动窗口默认按「级联」往下往右错开（top/left 各加一点），窗口一多，
// 加上有些窗口本身很高（CONTD 详情 850），下沿就跑到屏幕外，底下那截看不见，
// 只能手动往上拖。这里在窗口首次出现后把它拉回视口内：只在越界时才动，
// 复查有限轮次后就交给玩家——自己拖到哪就是哪，不再干预。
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
 * 复查次数上限。窗口插入后尺寸要分几步才定下来（先有内联尺寸、再有尺寸表、
 * 最后内容撑开），所以不能量一次就下结论，但也不能永远盯着。
 *
 * 首轮在下一帧立即执行，之后每 120ms 复查一次：共 5 轮，覆盖首轮后约 480ms
 * （4 个间隔，不是 5 个）。仍量不出尺寸的窗口到此为止。
 */
const MAX_ATTEMPTS = 5;

/**
 * 把一个浮动窗口拉回视口内。只在越界时改写 top/left，其余情况原样不动。
 * 尺寸还没渲染出来时本轮直接跳过，由调用方的复查轮次再来一次。
 */
function clampWindow(window: HTMLElement) {
  const style = window.style;
  const top = parseInt(style.top, 10);
  const left = parseInt(style.left, 10);
  if (!Number.isFinite(top) || !Number.isFinite(left)) {
    // 不是游戏定位的浮动窗口（没有内联 top/left），不碰。
    return;
  }
  const rect = window.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) {
    // 只要有任一维度还是零，就说明布局没完成（常见的是宽度已定、高度还挂着），
    // 这一轮判断不了越界，交给后面的复查轮次。
    return;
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
}

/** 已处理完的窗口。 */
const settled = new WeakSet<Element>();

/** 各窗口已经尝试过几轮。 */
const attempts = new WeakMap<Element, number>();

function process(element: HTMLElement) {
  if (!element.isConnected) {
    return;
  }
  clampWindow(element);

  const attempt = (attempts.get(element) ?? 0) + 1;
  attempts.set(element, attempt);

  // 无论这一轮量到的尺寸多大都继续复查：首帧常常只是内容的自然高度
  // （例如 34px），尺寸表生效后窗口才真正变高，那时候才可能越界。
  // 每轮 clampWindow 只在越界时改写，位置正常的窗口复查多次也不会被动。
  if (attempt < MAX_ATTEMPTS) {
    setTimeout(() => process(element), SETTLE_DELAY);
    return;
  }
  settled.add(element);
}

function init() {
  subscribe($$(document, C.Window.window), window => {
    const element = window as HTMLElement;
    if (settled.has(element)) {
      return;
    }
    // 等一帧，让游戏先把窗口尺寸写上去（尺寸表在插入后才生效）。
    requestAnimationFrame(() => {
      process(element);
    });
  });
}

features.add(
  import.meta.url,
  init,
  '新开的窗口超出屏幕下沿 / 右沿时自动拉回视口内，省去手动拖动。',
);
