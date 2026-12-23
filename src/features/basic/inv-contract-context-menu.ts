import { getInvStore } from '@src/core/store-id';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { newContractDraftToGenerator } from '@src/features/XIT/CONTGEN/new-and-fill';
import { queueTickersForSell, whenSellImportConsumed } from '@src/features/XIT/SELL/drag-import';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { mountOnce } from '@src/utils/mount-ui-once';
import { userData } from '@src/store/user-data';
import { createFragmentApp } from '@src/utils/vue-fragment-app';
import RpContextMenu, { type ContextMenuItem } from '@src/components/RpContextMenu.vue';

// INV 里右键物料 → 弹出菜单 → 选动作。
//
// 为什么是菜单而不是直接执行：右键后续还要接别的功能（拆分组、加购物车……），
// 把「菜单」和「动作」分开，加一项只需要往 items 里 push。
//
// 选中态：游戏原生的单选 / Ctrl 多选 / 框选，结果落在 DOM 的
// `GridItemView__selected` 类上（C.GridItemView.selected）。所以「这次操作哪些物料」
// 直接读这个类，不需要碰 React 内部状态。右键的那个物料若不在选中集合里，
// 就只操作它自己——这与系统资源管理器的习惯一致。
const TICKER_PREFIX = 'rp-ticker-';

/** 一次最多处理多少种物料，避免误框整屏时把生成器塞满。 */
const MAX_ITEMS = 30;

/**
 * 菜单相对鼠标的下移量。物品格子高 51px（图标 48 + 名字行），菜单贴着鼠标弹出
 * 会正好盖住被右键的那个物料，所以往下让出一格，但要停在图标下沿附近——
 * 让太多（56px 实测）菜单离手太远，反而不跟手。
 */
const MENU_CURSOR_OFFSET = 34;

interface PickedItem {
  ticker: string;
  /** 库存数量；DOM 上没有数量时为 undefined。 */
  amount?: number;
}

/** 从图标节点上读物料 ticker；非物料（SHPT/BLCK 等）返回空。 */
function readTicker(element: Element) {
  const tickerClass = Array.from(element.classList).find(x => x.startsWith(TICKER_PREFIX));
  if (!tickerClass) {
    return undefined;
  }
  const ticker = tickerClass.slice(TICKER_PREFIX.length);
  return materialsStore.getByTicker(ticker) === undefined ? undefined : ticker;
}

/** 读一个网格物品的数量：图标下方的 indicator 就是库存数。 */
function readAmount(item: Element) {
  const indicator = item.querySelector(`[class*="${C.MaterialIcon.indicator}"]`);
  const text = (indicator?.textContent ?? '').replace(/[^\d]/g, '');
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 把网格物品转成 { ticker, amount }。 */
function readItem(item: Element): PickedItem | undefined {
  const icon = item.querySelector(`[class*="${TICKER_PREFIX}"]`);
  if (!icon) {
    return undefined;
  }
  const ticker = readTicker(icon);
  return ticker === undefined ? undefined : { ticker, amount: readAmount(item) };
}

/**
 * 这次要处理哪些物料。
 * 1. 取 INV 网格里所有带 selected 类的物品（单选 / 多选 / 框选都落在这里）；
 * 2. 右键命中的那个若不在其中，就只处理它自己；
 * 3. 都没命中就返回空（比如右键在空白处，此时不该弹菜单）。
 */
function collectItems(grid: HTMLElement, hitItem: Element | null) {
  const selected = [...grid.querySelectorAll<HTMLElement>(`[class*="${C.GridItemView.selected}"]`)]
    .map(readItem)
    .filter((x): x is PickedItem => x !== undefined);

  const hit = hitItem ? readItem(hitItem) : undefined;
  const hitSelected = hit !== undefined && selected.some(x => x.ticker === hit.ticker);
  if (hit !== undefined && !hitSelected) {
    return [hit];
  }
  return selected;
}

/** 从 INV 的 parameter 推导合同地点（行星自然 ID）。 */
function getLocation(parameter?: string | null) {
  const store = getInvStore(parameter);
  if (!store) {
    return undefined;
  }
  const site = sitesStore.all.value?.find(x => x.siteId === store.addressableId);
  if (site) {
    return getEntityNaturalIdFromAddress(site.address);
  }
  const warehouse = warehousesStore.getById(store.addressableId);
  return getEntityNaturalIdFromAddress(warehouse?.address);
}

/**
 * INV 打开的是交易所仓库时，返回该交易所代码（IC1 / NC1 / AI1 / CI1）。
 * 基地 / 船只库存没有唯一所属交易所，返回 undefined。
 * XIT SELL 需要它——否则会用面板当前选的交易所去卖，货可能根本不在那儿。
 */
function getExchangeCode(parameter?: string | null) {
  const store = getInvStore(parameter);
  if (store?.type !== 'WAREHOUSE_STORE') {
    return undefined;
  }
  const warehouse = warehousesStore.getById(store.addressableId);
  const naturalId = getEntityNaturalIdFromAddress(warehouse?.address);
  return exchangesStore.getByNaturalId(naturalId)?.code;
}

/**
 * 把物料交给合同生成器。
 *
 * 目标是 CONTD 草案详情里内嵌的那个生成器（contd-embed-contgen）：
 *   1. 新建一张草案并切到它的详情视图 —— 生成器只有进了详情才会挂载；
 *   2. 挂载时读走 `contgen-import-embed`，把物料与数量摆进表单。
 * 玩家随后在生成器里改数量 / 价格，再点自己的「填充」按钮。
 * 用专用 key 而不是 contgen-import：那两个是一次性语义，与独立 CONTGEN 页面共用会互相抢。
 */
async function sendToContractGenerator(items: PickedItem[], location: string) {
  const payload = {
    template: 'SELL',
    currency: 'ICA',
    // location 是这批物料所在仓库所属星球（HRT / OT-442a 这种自然 ID）。
    // 既是合同地点，也直接填进「目的地」框——交换所在哪，货就在哪交割。
    location,
    destination: location,
    items: items.map(x => ({
      commodity: x.ticker,
      amount: x.amount ?? 1,
      price: 0,
    })),
  };
  try {
    const result = await newContractDraftToGenerator(JSON.stringify(payload, null, 2));
    if (!result.bufferOpened) {
      console.warn(
        `[INV 右键 → 合同生成器] 草案 ${result.newNaturalId} 已创建，但详情窗口未确认打开：`,
        result.bufferError,
      );
    }
  } catch (error) {
    console.error('[INV 右键 → 合同生成器] 失败：', error);
  }
}

/**
 * 内嵌合同生成器是否可用。
 *
 * 查的是**本次会话实际加载了没有**（`features.loaded`），不是配置里是否启用。
 * 两者的差别在「改完设置还没重启」那段窗口期真实存在：玩家启动时禁用了
 * `contd-embed-contgen`，随后在设置里打开，`userData.settings.disabled` 立刻
 * 变了，但功能要重启才会真的加载。这段期间如果按配置判断，菜单会放行发送，
 * 数据却没人消费，玩家只看到一张空草案。
 */
function isEmbeddedGeneratorAvailable() {
  return features.loaded.has('contd-embed-contgen');
}

/**
 * 投递队列。
 *
 * `showBuffer` 在拿创建锁**之前**检查已有窗口，拿锁之后不再复查。两次投递挤在
 * 一起时（第一次的浮窗还没注册），两次都会走到「点新建」这一步，于是开出两个
 * 浮窗，后一次还会覆盖共享缓存。
 *
 * 把「开窗 → 写缓存 → 等目标面板接走」串成一串就不会。
 */
let sellDeliveryQueue: Promise<unknown> = Promise.resolve();

/** 等消费的上限。目标面板异常时不能把队列永久卡死。 */
const SELL_DELIVERY_TIMEOUT = 3000;

/**
 * 发送到 XIT SELL（批量交易所销售）。
 * 一起带过去三样东西：
 *   - 物料与数量：SELL 面板自己查的是「当前选中交易所」的仓库，INV 开在基地或
 *     别的交易所时会对不上、查出 0，看起来像数量没传过来；
 *   - 交易所代码：INV 开的是某个交易所仓库时，卖就得卖在那个交易所，否则面板
 *     会用默认 IC1，货根本不在那儿。
 */
function sendToSellPane(items: PickedItem[], exchangeCode: string | undefined) {
  const amounts: Record<string, number> = {};
  for (const item of items) {
    if (item.amount !== undefined) {
      amounts[item.ticker] = item.amount;
    }
  }
  const tickers = items.map(x => x.ticker);

  const run = sellDeliveryQueue.then(async () => {
    // 先开窗、再投递：showBuffer 返回的就是它聚焦的那个窗口，顺着它取 TileFrame
    // 就是唯一确定的目标。这样不依赖磁贴 id（新建磁贴的 id 可能是 null，两个
    // 浮窗都拿到 null 时按 id 比较会互相匹配），也不依赖磁贴登记顺序。
    const windowEl = await showBuffer('XIT SELL');
    const frame = windowEl.querySelector<HTMLElement>(`.${C.TileFrame.frame}`);
    if (!frame) {
      // 窗口没渲染出磁贴（processWindow 的 selector 等待超时，或窗口已被关闭）。
      // 此时无法确定目标：`isSellImportFor(undefined)` 会放行所有非停靠实例，
      // 已经挂载的另一个 SELL 浮窗就会把这份数据抢走、顶掉它原有的行。
      // 宁可这次投递失败，也不要静默把它送到错的窗口。
      throw new Error('XIT SELL 窗口未就绪，已取消投递');
    }
    // 先注册等待者再写缓存：面板可能在广播当下就取走数据。
    const consumed = whenSellImportConsumed();
    queueTickersForSell(tickers, amounts, exchangeCode, frame);
    await Promise.race([
      consumed,
      new Promise<void>(resolve => setTimeout(resolve, SELL_DELIVERY_TIMEOUT)),
    ]);
  });
  // 前一次失败不能卡住后面的投递。
  sellDeliveryQueue = run.then(
    () => undefined,
    () => undefined,
  );
  void run.catch(error => {
    console.error('[INV 右键 → XIT SELL] 失败：', error);
  });
}

/**
 * 弹出菜单。
 *
 * `location` 可能取不到：船舱 INV 的 addressableId 是船只 ID，既不是基地
 * siteId 也不是仓库 ID，这种情况下拿不到星球。合同必须有地点，所以那时
 * 「发送到合同草案」禁用；「发送到 CX 批量售卖」不依赖地点，照常可用。
 */
function openMenu(
  x: number,
  y: number,
  items: PickedItem[],
  location: string | undefined,
  exchangeCode: string | undefined,
) {
  const totalKinds = items.length;
  // 只在多选时提示数量。单选时那个物料就在网格里亮着，再写一遍 ticker 是噪音；
  // 来源交易所也能从 INV 标题看出来，同样不占菜单位置。
  const countHint = totalKinds > 1 ? `${totalKinds} 种物料` : '';

  const generatorAvailable = isEmbeddedGeneratorAvailable();
  const contractDisabled = location === undefined || !generatorAvailable;
  // 禁用时原因必须写清楚（那是玩家做决定需要的信息），正常时只挂数量。
  const contractHint = !generatorAvailable
    ? '需在 FULL 模式并启用内嵌合同生成器'
    : location === undefined
      ? '该库存不在基地或仓库，取不到星球'
      : countHint;

  const menuItems: ContextMenuItem[] = [
    {
      id: 'contgen',
      label: '发送到合同草案',
      hint: contractHint,
      disabled: contractDisabled,
      onSelect: () => {
        if (location !== undefined) {
          void sendToContractGenerator(items, location);
        }
      },
    },
    {
      id: 'sell',
      // 交易所不显示，但必须继续传给面板 —— 它决定卖在哪个交易所。
      label: '发送到CX批量售卖',
      hint: countHint,
      onSelect: () => sendToSellPane(items, exchangeCode),
    },
  ];

  const host = document.createElement('div');
  document.body.appendChild(host);
  const app = createFragmentApp(RpContextMenu, {
    x,
    y,
    items: menuItems,
    title: `已选 ${totalKinds} 项`,
    // 菜单关闭（点外部 / Esc / 选中某项）后把宿主节点和 Vue app 一起清掉。
    onClose: () => {
      app.unmount();
      host.remove();
    },
  });
  app.appendTo(host);
}

function onTileReady(tile: PrunTile) {
  // 地点只用于合同草案，取不到（船舱 INV：addressableId 是船只 ID）时不能
  // 连监听器都不挂——「发送到 CX 批量售卖」不依赖地点。缺地点的情况在菜单里
  // 单独禁用那一项。
  const location = getLocation(tile.parameter);
  const exchangeCode = getExchangeCode(tile.parameter);
  mountOnce(tile.frame, 'inv-contract-context-menu', () => {
    // 挂在稳定的 frame 上做事件委托：React 重渲染会替换图标节点。
    tile.frame.addEventListener(
      'contextmenu',
      event => {
        // 开关在 XIT SET → 游戏设置 → 库存。默认关闭：右键接管会改变操作习惯，
        // 让玩家自己开。关掉时完全不拦截，游戏原生的右键行为照旧。
        if (userData.settings.invContextMenu !== true) {
          return;
        }
        const target = event.target;
        if (!(target instanceof Element)) {
          return;
        }
        // 命中范围取整个物品格子，不是图标。数量角标、物品名、格子内边距都是
        // 图标容器的兄弟节点，只认图标的话在那些位置右键会漏给浏览器原生菜单。
        const hitItem = target.closest(`[class*="${C.GridItemView.container}"]`);
        if (!hitItem) {
          return;
        }
        const grid = tile.frame.querySelector<HTMLElement>(`[class*="${C.InventoryView.grid}"]`);
        // 必须是本磁贴网格里的物品；readItem 会自己校验库不库里认不认得这个 ticker。
        if (!grid || !grid.contains(hitItem)) {
          return;
        }
        // 落点本身必须是物料。格子里还有占位 / 空位这类非物料节点，它们也命中
        // GridItemView；只校验「属于网格」的话，点了它 `readItem` 返回 undefined，
        // 而 collectItems 会退回去返回已选中的物料 —— 玩家点的是 A，发出去的却是 B。
        if (readItem(hitItem) === undefined) {
          return;
        }
        const items = collectItems(grid, hitItem).slice(0, MAX_ITEMS);
        if (items.length === 0) {
          return;
        }
        // 右键在这里没有原生用途，吃掉以免弹出浏览器菜单。
        event.preventDefault();
        event.stopPropagation();
        // 菜单往下让开一点：默认贴着 mouse 左上角弹出会盖住刚选中的那个物料，
        // 玩家看不到自己到底选了几个。偏移量约一个物品高度（图标 48px + 名字）。
        openMenu(event.clientX, event.clientY + MENU_CURSOR_OFFSET, items, location, exchangeCode);
      },
      true,
    );
  });
}

function init() {
  tiles.observe('INV', onTileReady);
}

features.add(
  import.meta.url,
  init,
  'INV：右键物料弹出菜单，可把选中的物料与数量发送到合同生成器。',
);
