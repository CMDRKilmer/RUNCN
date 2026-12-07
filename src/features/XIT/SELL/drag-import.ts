// 仓库框选 → 拖入 XIT SELL 的桥接：
// 游戏自身拖拽的 dataTransfer 内容不可依赖，因此在 dragstart 时同步读取
// 所有带 selected 类的 GridItemView 物品（框选结果），写入自定义 mime 类型
// 与模块缓存，drop 时由 SELL 面板消费。不干扰游戏自身的拖拽数据。

let draggedTickers: string[] = [];

/**
 * 外部带进来的库存数量（ticker → 数量）。
 * 拖拽路径只给 ticker，数量由面板自己按当前交易所仓库查；但 INV 右键发过来的
 * 数量是玩家眼前那份库存的真实数字，必须原样带过去——否则 INV 开的是基地仓库
 * 或别的交易所仓库时，面板按 IC1 去查会得到 0，玩家以为没传过来。
 */
let draggedAmounts: Record<string, number> = {};

/**
 * 外部带进来的交易所代码（IC1 / NC1 / AI1 / CI1）。
 * INV 打开的是某个交易所的仓库时，右键发送过去必须把那个交易所一起带上，
 * 否则面板会用它当前选中的交易所（默认 IC1）去卖，货根本不在那儿。
 */
let draggedExchange: string | undefined;

/**
 * 这份导入数据定向给哪个面板（用磁贴 frame 元素标识）。
 *
 * 用 DOM 元素而不是磁贴 id：`tiles.ts` 里 `getPrunId(tileElement)!` 是断言而非
 * 保证，新建磁贴的 id 在运行时可能还是 null。两个浮窗都拿到 null 时按 id 比较
 * 就会互相匹配，定向失效。frame 元素每个实例各不相同，不存在这个问题。
 *
 * `undefined` 表示不指定。
 */
let draggedTargetFrame: Element | undefined;

/** 判断这份待处理数据是否该由 `frame` 这个实例取走。 */
export function isSellImportFor(frame: Element | undefined) {
  if (draggedTargetFrame === undefined) {
    return true;
  }
  return draggedTargetFrame === frame;
}

/** 外部塞入待处理物料后广播的事件名，SELL 面板监听它做即时刷新。 */
export const SELL_IMPORT_EVENT = 'rp-sell-import';

/**
 * 「缓存被取走」的等待者。
 *
 * 投递方需要知道这一份数据什么时候真被接走了：`showBuffer` 在拿创建锁**之前**
 * 检查已有窗口，拿锁之后不再复查，所以两次投递挤在一起会各开一个浮窗，后一次
 * 还会覆盖共享缓存。投递方靠这个信号把「写入缓存 → 开窗 → 等消费」串成一串，
 * 第二次必然发生在第一个浮窗已经就绪之后，就不会重复开窗。
 */
let consumeWaiters: Array<() => void> = [];

/** 注册一次「下一份缓存被消费」的通知。 */
export function whenSellImportConsumed(): Promise<void> {
  return new Promise(resolve => {
    consumeWaiters.push(resolve);
  });
}

function notifySellImportConsumed() {
  const waiters = consumeWaiters;
  consumeWaiters = [];
  for (const resolve of waiters) {
    resolve();
  }
}

/**
 * 非拖拽的编程式入口：INV 右键「发送到 XIT SELL」把选中物料塞进来。
 * 与 dragstart 共用同一份缓存，SELL 面板挂载时 consumeDraggedTickers() 照常读取。
 * 同时广播事件：面板可能已经开着（showBuffer 会复用它、不重新挂载），
 * 那种情况下只能靠事件通知它重新读一次。
 */
export function queueTickersForSell(
  tickers: string[],
  amounts?: Record<string, number>,
  exchange?: string,
  targetFrame?: Element,
) {
  draggedTickers = [...new Set(tickers.map(x => x.trim().toUpperCase()).filter(Boolean))];
  draggedAmounts = amounts ?? {};
  draggedExchange = exchange?.trim().toUpperCase() || undefined;
  draggedTargetFrame = targetFrame;
  window.dispatchEvent(new CustomEvent(SELL_IMPORT_EVENT));
}

/** 取走上一次 queueTickersForSell 带进来的数量。 */
export function consumeDraggedAmounts() {
  const amounts = draggedAmounts;
  draggedAmounts = {};
  return amounts;
}

/** 取走上一次 queueTickersForSell 带进来的交易所代码。 */
export function consumeDraggedExchange() {
  const exchange = draggedExchange;
  draggedExchange = undefined;
  return exchange;
}

function onDragStart(event: DragEvent) {
  const target = event.target as Element | null;
  if (!target?.closest(`.${C.GridItemView.container}`)) {
    return;
  }
  const tickers = _$$(document, C.GridItemView.selected)
    .map(x => _$(x, C.ColoredIcon.label)?.textContent?.trim().toUpperCase())
    .filter((x): x is string => !!x);
  if (tickers.length === 0) {
    return;
  }
  draggedTickers = [...new Set(tickers)];
  // 拖拽路径只提供 ticker，数量和交易所由面板按当前选择决定。
  // 这里必须清掉上一次「右键发送」留下的值，否则拖动时会把那一次的数量
  // 和交易所一起带进面板（触发窗口很窄：右键之后、面板挂载之前拖动物料）。
  draggedAmounts = {};
  draggedExchange = undefined;
  // 定向目标同样要清：拖拽没有指定接收方，残留的 frame 会让本该收数据的
  // 面板被判成「不是给我的」，拖进去反而什么都不显示。
  draggedTargetFrame = undefined;
  try {
    event.dataTransfer?.setData('text/xit-sell', draggedTickers.join(','));
  } catch {
    // 部分浏览器/场景下 setData 受限，模块缓存兜底。
  }
}

export function consumeDraggedTickers() {
  const tickers = draggedTickers;
  draggedTickers = [];
  if (tickers.length > 0) {
    // 真取到了才算「消费」，空取不该唤醒投递方。
    notifySellImportConsumed();
  }
  return tickers;
}

export function initDragImport() {
  document.addEventListener('dragstart', onDragStart);
}
