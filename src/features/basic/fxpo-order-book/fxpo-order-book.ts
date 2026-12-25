import FxOrderBook from './FxOrderBook.vue';
import FxPairButtons from './FxPairButtons.vue';
import { shallowRef, watch } from 'vue';
import { changeInputValue } from '@src/utils/dom';
import { increaseDefaultBufferSize } from '@src/infrastructure/prun-ui/buffer-sizes';
import { initFxMatrixOpenOrder } from '../fx-matrix-open-order';
import { UI_TILES_CHANGE_COMMAND } from '@src/infrastructure/prun-api/client-messages';
import { dispatchClientPrunMessage } from '@src/infrastructure/prun-api/prun-api-listener';
import { getLiveTileId, isValidTileId } from '@src/infrastructure/prun-ui/attributes';
import { fxobStore } from '@src/infrastructure/prun-api/data/fxob';
import type { FragmentApp } from '@src/utils/vue-fragment-app';
import onNodeDisconnected from '@src/utils/on-node-disconnected';
import { splitPair } from './pairs';

type Side = 'buy' | 'sell';

// FXPO 原生是「买入基准货币 / 卖出基准货币」两个页签，方向是页签状态而不是字段，
// 两种方向的限价字段也不同（买入是价格上限、卖出是价格下限）。
//
// 本功能做两件事：
//   1. 右侧插入盘口（含交易方、买卖一、价差、24h 与挂单深度），点挂单行把值写进左侧输入框；
//   2. 把左下角「发布订单」那一行的原生单方向按钮换成一枚「买入」+ 一枚「卖出」，
//      直接读左侧已填的手数与限价下单——左侧的数量/总价/费用由游戏自己算，天然联动。
// 原生页签条隐藏，方向完全由这两枚按钮决定。字段由 tagger.ts 打好的 rp-fxpo-* 类定位。
// 手数框被换成「金额」输入后，原生输入框仍留在 DOM 里当状态载体，选择器要把它单独挑出来。
const LOTS_INPUT = '.rp-fxpo-lots-field input:not([data-rp-fx-amount])';
const LIMIT_INPUT: Readonly<Record<Side, string>> = {
  buy: '.rp-fxpo-maximum-price-field input',
  sell: '.rp-fxpo-minimum-price-field input',
};
const TAB_PREFIX: Readonly<Record<Side, string>> = { buy: '买入', sell: '卖出' };
const TRADE_BUTTON_ATTR = 'data-rp-fxpo-trade';
const tradeWatchers = new WeakMap<HTMLElement, () => void>();

// 切换方向会让 React 重建整个表单，写字段与点提交必须串行：否则填充会落到已被丢弃的
// 输入节点上（值看着写进去了，重渲染后又是空）。同一窗口的连续点击排队执行。
let queue: Promise<void> = Promise.resolve();

function enqueue(task: () => Promise<void>) {
  queue = queue.then(task).catch(() => undefined);
  return queue;
}

function findTab(anchor: Element, side: Side): HTMLElement | undefined {
  const prefix = TAB_PREFIX[side];
  // 注意：本项目的 _$ / _$$ 只吃类名或标签名（内部走 getElementsByClassName），
  // 复合 CSS 选择器会静默返回空，这里直接用原生 querySelectorAll。
  const tabs = [...anchor.querySelectorAll<HTMLElement>('a[class*="Tabs__tab"]')];
  return tabs.find(x => (x.textContent ?? '').trim().startsWith(prefix));
}

function isActive(tab: HTMLElement | undefined) {
  return tab?.className.includes('Tabs__tabActive') ?? false;
}

/** 轮询等待条件成立（切换页签后 React 会重建表单节点，旧引用会失效）。 */
async function waitFor<T>(probe: () => T | undefined, timeoutMs = 1500): Promise<T | undefined> {
  const started = Date.now();
  for (;;) {
    const value = probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() - started > timeoutMs) {
      return undefined;
    }
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** 查元素。找不到时返回 undefined，方便 waitFor 判断「还没就绪」。 */
function findInput(root: Element, selector: string): HTMLInputElement | undefined {
  return root.querySelector<HTMLInputElement>(selector) ?? undefined;
}

/** 读当前原生页签的方向。 */
function currentSide(anchor: Element): Side {
  return isActive(findTab(anchor, 'sell')) ? 'sell' : 'buy';
}

/** 发布订单按钮（原生表单最后一行）。 */
function findSubmit(anchor: Element): HTMLButtonElement | undefined {
  const command = anchor.querySelector<HTMLElement>('form [class*="forms__cmd"]');
  // 排除我们自己插进去的两枚按钮。
  const buttons = [...(command?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
  return buttons.find(x => x.getAttribute(TRADE_BUTTON_ATTR) === null);
}

/** 把原生页签切到指定方向，并等表单重建到新方向。 */
async function switchDirection(anchor: Element, side: Side) {
  if (isActive(findTab(anchor, side))) {
    return;
  }
  findTab(anchor, side)?.click();
  await waitFor(() => (isActive(findTab(anchor, side)) ? true : undefined));
  // 页签先亮、表单后换：等目标方向的限价字段真的出现，避免往旧表单里写。
  await waitFor(() => findInput(anchor, LIMIT_INPUT[side]));
}

/**
 * 把挂单行的价格（可选手数）写进原生表单，游戏会自己算出数量 / 总价 / 费用。
 * `ticker` 是这一行盘口所属的货币对：等待期间玩家可能切了货币对，游戏把表单换成
 * 新货币对的内容，旧盘口的价量若写进去就等于「照 A 对的盘口挂 B 对的单」。
 * 每次异步等待之后、真正写入之前都要确认货币对没变。
 */
async function fillNative(
  anchor: Element,
  side: Side,
  price: string,
  lots: number | undefined,
  ticker: string,
  readTicker: () => string | undefined,
) {
  const unchanged = () => readTicker() === ticker;
  if (!unchanged()) {
    return;
  }
  // 切方向会让 React 重建表单，玩家已经填好的手数会跟着没掉；点价格列时先记下来，切完再写回。
  const keptLots = lots ?? Number(findInput(anchor, LOTS_INPUT)?.value.trim() ?? '');
  await switchDirection(anchor, side);
  const limitInput = await waitFor(() => findInput(anchor, LIMIT_INPUT[side]), 400);
  if (!limitInput || !unchanged()) {
    return;
  }
  // 点价格列只写价格（手数保持原样），点手数列才连手数一起改。
  if (Number.isFinite(keptLots) && keptLots > 0) {
    const lotsInput = await waitFor(() => findInput(anchor, LOTS_INPUT), 400);
    if (!lotsInput || !unchanged()) {
      return;
    }
    changeInputValue(lotsInput, String(keptLots));
    const form = anchor.querySelector('form');
    if (form) {
      setAmountFromLots(form, keptLots);
    }
  }
  // 最后一次确认：切货币对可能就发生在上面几次写入之间。
  if (!unchanged()) {
    return;
  }
  changeInputValue(limitInput, price);
}

/** 金额框当前对应的手数；没有金额框（功能关掉或表单里没有该行）时返回 undefined。 */
function amountLots(anchor: Element): number | undefined {
  const form = anchor.querySelector('form');
  if (!form) {
    return undefined;
  }
  const proxy = rowByRole(form, 'amount')?.querySelector<HTMLInputElement>(`[${AMOUNT_ATTR}]`);
  if (!proxy) {
    return undefined;
  }
  return lotsOfAmount(proxy.value, lotSizeOf(form));
}

async function submitOrder(
  anchor: Element,
  side: Side,
  readTicker: () => string | undefined,
  clickedTicker: string | undefined,
) {
  // 货币对必须是「点击下单那一刻」的那一对。队列可能正忙（上一次填充还在跑），
  // 任务真正启动时玩家早已切到别的货币对、甚至填好了另一对的表单；
  // 那时再读 ticker 会把「B 对的单」当成这次点击的结果提交。启动时就核对一次。
  if (clickedTicker === undefined || readTicker() !== clickedTicker) {
    return;
  }
  // 读左侧已填的值：手数是两个方向共用的，限价取当前方向那个框。
  const current = currentSide(anchor);
  const lots = findInput(anchor, LOTS_INPUT)?.value.trim() ?? '';
  const price = findInput(anchor, LIMIT_INPUT[current])?.value.trim() ?? '';
  if (lots === '' || price === '') {
    return;
  }
  // 记下开始下单时的货币对。等待期间玩家可能点另一组货币对按钮，游戏会把整个表单
  // 换成新货币对的表单；旧价量若写进去并被提交，就是「按 A 对的价格下了 B 对的单」，
  // 且下出去的订单无法撤回。因此每次提交前都要确认货币对没变。
  const startTicker = clickedTicker;
  await switchDirection(anchor, side);
  // 切方向会重建表单，新表单的手数/限价是空的，得按读到的值重写一遍。
  // 写入后回读校验：表单可能在写入与 React 重渲染之间被替换，最多重试 4 次；
  // 校验不过就不提交，宁可什么都不做也不能把错的价量发出去。
  for (let attempt = 0; attempt < 4; attempt++) {
    const lotsInput = await waitFor(() => findInput(anchor, LOTS_INPUT), 400);
    const limitInput = await waitFor(() => findInput(anchor, LIMIT_INPUT[side]), 400);
    if (!lotsInput || !limitInput) {
      return;
    }
    // 货币对在等待期间被切走：表单已经是另一对的，这时候再写入只会在人家表单里
    // 留下一份「A 对的价量」。写之前就放弃，连写都不写。
    if (readTicker() !== startTicker) {
      return;
    }
    changeInputValue(lotsInput, lots);
    changeInputValue(limitInput, price);
    await delay(80);
    // 写完之后再确认一次：切换可能就发生在这 80ms 里。
    // 用 readTicker 从标题栏实时读，不用开始时缓存的节点引用。
    if (readTicker() !== startTicker) {
      return;
    }
    // 这 80ms 里 React 可能已经把表单换掉：旧节点仍留着刚写进去的值，拿它比较会「校验通过」
    // 却点了新表单的提交按钮（新表单的价量还是空的）。所以校验必须重新取当前节点。
    const freshLots = findInput(anchor, LOTS_INPUT);
    const freshLimit = findInput(anchor, LIMIT_INPUT[side]);
    const submit = findSubmit(anchor);
    // 玩家可能在等待期间改了金额：此时原生手数已被改写，不能拿开始时读到的旧手数去下单，
    // 否则金额框显示一百手、实际只挂十手。对不上就整笔放弃，让玩家重新确认后再说。
    const shownLots = amountLots(anchor);
    if (shownLots !== undefined && shownLots !== Number(lots)) {
      return;
    }
    if (freshLots?.value === lots && freshLimit?.value === price && submit) {
      submit.click();
      return;
    }
  }
}

// 原生表单顺序是按「信息罗列」排的（基准货币 → 标准手 → 手数 → 数量 → 报价货币 → 当前价格
// → 限价 → 总价 → 费用 → 总计费用 → 扣费后总数 → 发布订单），下单时看着乱。
// 这里按「哪个货币对 → 填多少 → 什么价 → 付多少 → 收多少 → 提交」重排，并把纯常量行
// （标准手恒 1000、费用恒 0.1%）藏掉：
//   基准货币 → 报价货币 → 手数 → 数量 → 当前价格 → 限价 → 付出(总价/数量) → 总计费用
//   → 到手(扣费后总数) → 发布订单
// 用 CSS `order` 而不是移动 DOM：表单一改成 flex column，React 重渲染不会把顺序打回去，
// 也不会出现「节点被挪走后 React 找不到」的问题。
const ROW_ORDER: Readonly<Record<string, string>> = {
  基准货币: '1',
  报价货币: '2',
  手数: '3',
  数量: '4',
  当前价格: '5',
  价格上限: '6',
  价格下限: '6',
  总价: '7',
  总计费用: '8',
  扣费后总数: '9',
  发布订单: '10',
};

const HIDDEN_ROWS = new Set(['标准手', '费用']);

const ROLE_ATTR = 'data-rp-fx-role';
const AMOUNT_ATTR = 'data-rp-fx-amount';
const NATIVE_LABEL_ATTR = 'data-rp-fx-native';

// 原生这两行是「手数（输入）+ 数量（自动算）」；按手数下单反直觉，改成「金额（输入）+ 手数（自动算）」：
// 玩家直接填要换多少基准货币，换算成手数交给原生表单（游戏内部就按手数算，允许小数）。
const ROW_ROLES: Readonly<Record<string, string>> = { 手数: 'amount', 数量: 'lots' };
const DISPLAY_LABEL: Readonly<Record<string, string>> = { 手数: '金额', 数量: '手数' };

/** 行的原生标签：显示文案会被改写，所以第一次读到就存进属性，之后按属性认行。 */
function nativeLabel(row: Element): string {
  const stored = row.getAttribute(NATIVE_LABEL_ATTR);
  if (stored !== null) {
    return stored;
  }
  const text = (row.querySelector('label > span')?.textContent ?? '').trim();
  row.setAttribute(NATIVE_LABEL_ATTR, text);
  return text;
}

function rowByRole(form: Element, role: string): Element | undefined {
  return [...form.children].find(row => row.getAttribute(ROLE_ATTR) === role) ?? undefined;
}

/** 一标准手多少基准货币。原生把它显示在「标准手」行里（如 1,000ICA），读不到就按 1000。 */
function lotSizeOf(form: Element): number {
  for (const row of form.children) {
    if (nativeLabel(row) !== '标准手') {
      continue;
    }
    const text = (row.querySelector("[class*='StaticInput__static']")?.textContent ?? '').replace(
      /[^\d.]/g,
      '',
    );
    const value = Number(text);
    if (Number.isFinite(value) && value > 0) {
      return value;
    }
  }
  return 1000;
}

/** 手数只允许整数：按原生习惯带千分位（2,500）。 */
function formatLots(lots: number): string {
  return Math.max(0, Math.floor(lots)).toLocaleString('en-US');
}

/** 「数量」行的内容换成手数：原文字号压 0，用伪元素画我们算出来的手数。 */
function showLots(form: Element, lots: number | undefined) {
  const value = rowByRole(form, 'lots')?.querySelector("[class*='StaticInput__static']");
  if (!value) {
    return;
  }
  const text = lots === undefined ? '0' : formatLots(lots);
  if (value.getAttribute('data-rp-fx-lots') !== text) {
    value.setAttribute('data-rp-fx-lots', text);
  }
}

/** 由手数反填金额（点盘口某档、或表单重建后回填时用）。 */
function setAmountFromLots(form: Element, lots: number | undefined) {
  const lotSize = lotSizeOf(form);
  const proxy = rowByRole(form, 'amount')?.querySelector<HTMLInputElement>(`[${AMOUNT_ATTR}]`);
  if (proxy) {
    // 手数只取整数，金额因此永远是标准手的整数倍。
    const amount = lots === undefined ? 0 : Math.floor(lots) * lotSize;
    proxy.value = amount === 0 ? '' : amount.toLocaleString('en-US');
  }
  showLots(form, lots);
}

/** 金额按整数段与小数段拆开：手数只看整数段（货币以整数单位结算），
 *  小数段只是玩家输入过程中的中间态，留着显示、不参与换算。
 *  不能把小数点当普通字符滤掉——那样 `2.500` 会拼成 2500，等于凭空放大一千倍。 */
function splitAmount(text: string): { int: string; frac: string; hasDot: boolean } {
  const cleaned = text.replace(/[^\d.]/g, '');
  const dot = cleaned.indexOf('.');
  if (dot === -1) {
    return { int: cleaned, frac: '', hasDot: false };
  }
  return {
    int: cleaned.slice(0, dot).replace(/\./g, ''),
    frac: cleaned.slice(dot + 1).replace(/\./g, ''),
    hasDot: true,
  };
}

/** 按千分位重绘输入框内容（只有整数段带千分位），并把光标留在原来的「数字/小数点」位置。
 *  正在输入小数点时（`2.`）要把它留在框里，否则下一次按键会接到整数后面。 */
function paintAmount(
  proxy: HTMLInputElement,
  int: string,
  frac: string,
  hasDot: boolean,
  marksBefore: number,
) {
  // 整数段为空时要补一个前导 0（`.` → `0.`）；补了就等于多了一个字符，
  // 光标的目标位置也要加一，否则会停在补出来的 0 与小数点之间，后续输入被接进整数段。
  const padded = int === '';
  const head = padded ? '0' : Number(int).toLocaleString('en-US');
  proxy.value = hasDot ? `${head}.${frac}` : head;
  const target = marksBefore + (padded ? 1 : 0);
  let pos = 0;
  let seen = 0;
  while (pos < proxy.value.length && seen < target) {
    const char = proxy.value[pos];
    if ((char >= '0' && char <= '9') || char === '.') {
      seen++;
    }
    pos++;
  }
  proxy.setSelectionRange(pos, pos);
}

/** 输入框内容对应的手数（只取整数段，不足一手向下取整）。 */
function lotsOfAmount(text: string, lotSize: number): number {
  const { int } = splitAmount(text);
  return int === '' ? 0 : Math.floor(Number(int) / lotSize);
}

/**
 * 把原生手数输入框换成「金额」输入：
 *  - 原生 input 保留在 DOM 里当状态载体（游戏靠它算数量 / 总价 / 费用），只是不显示；
 *  - 玩家在代理输入框里填基准货币总量，按标准手换算成手数写回原生 input。
 */
function mountAmountInput(form: Element) {
  const holder = rowByRole(form, 'amount')?.querySelector("[class*='FormComponent__input']");
  const native = holder?.querySelector<HTMLInputElement>('input');
  if (!holder || !native) {
    return;
  }
  const lotSize = lotSizeOf(form);
  let proxy = holder.querySelector<HTMLInputElement>(`[${AMOUNT_ATTR}]`);
  if (proxy === null) {
    proxy = document.createElement('input');
    proxy.type = 'text';
    proxy.inputMode = 'decimal';
    proxy.autocomplete = 'off';
    proxy.setAttribute(AMOUNT_ATTR, '');
    proxy.setAttribute('title', `填要换的基准货币总量（一标准手 = ${lotSize.toLocaleString()}）`);
    proxy.style.cssText = [
      'width: 100%',
      'min-width: 0',
      'border: 0',
      'padding: 0',
      'background: transparent',
      'color: inherit',
      'font: inherit',
      'text-align: right',
      'outline: none',
    ].join(';');
    native.style.display = 'none';
    native.parentElement?.appendChild(proxy);
    proxy.addEventListener('input', () => {
      const raw = proxy!.value;
      const caret = proxy!.selectionStart ?? raw.length;
      const marksBefore = raw.slice(0, caret).replace(/[^\d.]/g, '').length;
      const { int, frac, hasDot } = splitAmount(raw);
      // 只有「什么都没留下」才清空。先敲 `.` 时 int 与 frac 都是空、但 hasDot 为真，
      // 不能当成空输入清掉，否则后续数字会被当成整数金额（`.2500` 变成 2,500）。
      if (int === '' && frac === '' && !hasDot) {
        proxy!.value = '';
        changeInputValue(native, '');
        showLots(form, undefined);
        return;
      }
      paintAmount(proxy!, int, frac, hasDot, marksBefore);
      // 手数必须是整数：不足一手的零头直接舍掉（宁可少买，也不越界）。
      const lots = lotsOfAmount(raw, lotSize);
      changeInputValue(native, String(lots));
      showLots(form, lots);
    });
    // 失焦时把金额对齐到整手：2,500 会变成 2,000（两手），2.500 不足一手直接清空。
    proxy.addEventListener('blur', () => {
      const lots = lotsOfAmount(proxy!.value, lotSize);
      proxy!.value = lots === 0 ? '' : (lots * lotSize).toLocaleString('en-US');
      changeInputValue(native, lots === 0 ? '' : String(lots));
      showLots(form, lots === 0 ? undefined : lots);
    });
  }
  // 表单重建后原生仍可能带着上一次的手数，拿来回填金额。
  if (proxy.value === '' && native.value.trim() !== '') {
    setAmountFromLots(form, Number(native.value));
  }
}

const CURRENCY_ROWS = new Set(['基准货币', '报价货币']);
const CURRENCY_CODE = /[（(]\s*([A-Z]{3})\s*[）)]/;
const FILL_OUTCOME_LABEL: Readonly<Record<FillOutcome, string>> = {
  immediate: '立即成交',
  partial: '部分成交',
  resting: '挂单',
};
const FILL_OUTCOME_TIP: Readonly<Record<FillOutcome, string>> = {
  immediate: '按当前盘口可全部立即成交',
  partial: '按当前盘口只能立即成交一部分，余量转为挂单',
  resting: '当前限价未穿过对手盘，提交后挂单',
};

type FillOutcome = 'immediate' | 'partial' | 'resting';

/** 货币行只留三字代码（「NCE Coupons（NCC）」→ NCC）。
 *  不改 React 管的文本节点：把代码写进 data 属性，由 CSS 将原文字号压成 0、
 *  再用伪元素画出代码，完整名称留在 title 里供悬停查看。 */
function markCurrencyRows(form: Element) {
  for (const row of form.children) {
    const label = (row.querySelector('label > span')?.textContent ?? '').trim();
    if (!CURRENCY_ROWS.has(label)) {
      continue;
    }
    const value = row.querySelector("[class*='StaticInput__static']");
    if (!value) {
      continue;
    }
    const full = (value.textContent ?? '').trim();
    const code = CURRENCY_CODE.exec(full)?.[1];
    if (code === undefined) {
      continue;
    }
    if (value.getAttribute('data-rp-fx-code') !== code) {
      value.setAttribute('data-rp-fx-code', code);
    }
    if (value.getAttribute('title') !== full) {
      value.setAttribute('title', full);
    }
  }
}

// 「付出 / 到手」是下单时最该一眼看到的两个数：买 → 付出总价、到手扣费后；卖 → 付出金额（基准货币总量）、到手扣费后。
const PAY_LABEL: Readonly<Record<Side, string>> = { buy: '总价', sell: '手数' };
const GET_LABEL = '扣费后总数';

function tidyForm(anchor: Element, form: Element) {
  const payLabel = PAY_LABEL[currentSide(anchor)];
  for (const row of form.children) {
    const label = nativeLabel(row);
    row.removeAttribute('data-rp-fx-pay');
    row.removeAttribute('data-rp-fx-get');
    row.removeAttribute('data-rp-fx-order');
    if (HIDDEN_ROWS.has(label)) {
      row.setAttribute('data-rp-fx-hidden', '');
      continue;
    }
    row.removeAttribute('data-rp-fx-hidden');
    const order = ROW_ORDER[label];
    if (order !== undefined) {
      row.setAttribute('data-rp-fx-order', order);
    }
    const role = ROW_ROLES[label];
    if (role !== undefined) {
      row.setAttribute(ROLE_ATTR, role);
    }
    if (label === payLabel) {
      row.setAttribute('data-rp-fx-pay', '');
    } else if (label === GET_LABEL) {
      row.setAttribute('data-rp-fx-get', '');
    }
    // 改写显示文案（手数 → 金额、数量 → 手数）。原生的「手数 ⓘ」提示讲的是按手买卖，
    // 换成金额后不再成立，由 CSS 一并隐掉那个图标。
    const display = DISPLAY_LABEL[label];
    if (display !== undefined) {
      const span = row.querySelector('label > span');
      if (span && span.textContent !== display) {
        span.textContent = display;
      }
    }
  }
  markCurrencyRows(form);
  mountAmountInput(form);
}

/** 表单当前方向的价格输入框（买入是价格上限、卖出是价格下限）。 */
function currentLimitPrice(anchor: Element): number | undefined {
  const input = findInput(anchor, LIMIT_INPUT[currentSide(anchor)]);
  const value = Number((input?.value.trim() ?? '').replace(/,/g, ''));
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/** 当前要提交的整手数量；未填金额时返回 undefined。 */
function currentLots(anchor: Element): number | undefined {
  const value = Number(findInput(anchor, LOTS_INPUT)?.value.trim() ?? '');
  return Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * 按当前对手盘估算提交后的成交形态。FX 的「价格上限/下限」都是限价：
 * 限价越过对手盘会先撮合，剩余数量挂单。这里只看可交叉的挂单总量，
 * 实际撮合顺序与成交量仍以游戏服务器为准。
 */
function estimateFillOutcome(anchor: Element, side: Side, ticker: string): FillOutcome | undefined {
  const price = currentLimitPrice(anchor);
  const lots = currentLots(anchor);
  const book = fxobStore.getByTicker(ticker);
  if (price === undefined || lots === undefined || !book) {
    return undefined;
  }
  const lotSize = book.lotSize.amount;
  if (!Number.isFinite(lotSize) || lotSize <= 0) {
    return undefined;
  }
  const orders = side === 'buy' ? book.sellingOrders : book.buyingOrders;
  const available = orders.reduce((sum, order) => {
    const crosses = side === 'buy' ? order.limit.rate <= price : order.limit.rate >= price;
    return crosses ? sum + (order.amount.amount ?? 0) : sum;
  }, 0);
  if (available <= 0) {
    return 'resting';
  }
  return available + 1e-9 >= lots * lotSize ? 'immediate' : 'partial';
}

function refreshTradeButtons(anchor: Element, form: Element, readTicker: () => string | undefined) {
  const ticker = readTicker();
  if (ticker === undefined) {
    return;
  }
  const { base, quote } = splitPair(ticker);
  const buttons = form.querySelectorAll<HTMLButtonElement>(`[${TRADE_BUTTON_ATTR}]`);
  for (const button of buttons) {
    const side = button.getAttribute(TRADE_BUTTON_ATTR) as Side | null;
    if (side === null) {
      continue;
    }
    const action = side === 'buy' ? '买入' : '卖出';
    const outcome = estimateFillOutcome(anchor, side, ticker);
    const outcomeLabel = outcome === undefined ? '' : ` · ${FILL_OUTCOME_LABEL[outcome]}`;
    const label = base ? `${action} ${base}` : action;
    const text = `${label}${outcomeLabel}`;
    if (button.textContent !== text) {
      button.textContent = text;
    }
    const direction = base
      ? side === 'buy'
        ? `买入基准货币 ${base}（付出 ${quote}，到手 ${base}）`
        : `卖出基准货币 ${base}（付出 ${base}，到手 ${quote}）`
      : action;
    const execution =
      outcome === undefined
        ? '填入金额与价格后按当前盘口显示预计成交方式'
        : `${FILL_OUTCOME_TIP[outcome]}；实际成交以游戏撮合为准`;
    const title = `${direction} · ${execution}`;
    if (button.title !== title) {
      button.title = title;
    }
  }
}

/**
 * 「当前价格」右侧的「设置」按钮由原生实现，实测会把当前价按 2 位小数四舍五入写进限价框
 * （1.0003 → 1.00），等于把价格改错了。这里接管这次点击：直接读「当前价格」显示的完整数字
 * 写进当前方向的限价框，并阻止原生的处理。
 */
function overrideSetPrice(anchor: Element, form: Element) {
  const row = [...form.children].find(
    r => (r.querySelector('label > span')?.textContent ?? '').trim() === '当前价格',
  );
  const button = row?.querySelector('button');
  if (!row || !button || button.dataset.rpFxSetPrice === '1') {
    return;
  }
  button.dataset.rpFxSetPrice = '1';
  button.addEventListener(
    'click',
    event => {
      event.preventDefault();
      event.stopPropagation();
      const text = (row.querySelector('[class*="FormComponent__input"]')?.textContent ?? '').trim();
      const match = text.match(/\d+(?:\.\d+)?/);
      if (!match) {
        return;
      }
      const side = currentSide(anchor);
      const input = findInput(anchor, LIMIT_INPUT[side]);
      if (input) {
        changeInputValue(input, match[0]);
      }
    },
    true,
  );
}

/**
 * 在「发布订单」那一行挂上买入 / 卖出两枚按钮，并隐藏原生那枚只会按当前页签下单的按钮。
 * React 重建表单时会被一起清掉，由 mutationObserver 重新挂。
 */
function mountTradeButtons(anchor: Element, form: Element, readTicker: () => string | undefined) {
  const command = form.querySelector<HTMLElement>('[class*="forms__cmd"]');
  const native = findSubmit(anchor);
  if (!command || !native) {
    return;
  }
  // 原生按钮文案随页签变（买入/卖出），这里一律藏起来，避免出现第三个方向按钮。
  native.style.display = 'none';
  if (command.querySelector(`[${TRADE_BUTTON_ATTR}]`) === null) {
    for (const side of ['buy', 'sell'] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute(TRADE_BUTTON_ATTR, side);
      // 和 CXPO 的买入/卖出完全同一套外观：CXPO 底部就是两颗原生按钮，
      // 买入用 Button.success（浅绿）、卖出用 Button.danger（浅红），外加 Button.btn 基础样式。
      // 不要复用 FXPO 原生那颗提交按钮的 primary 类——那是石板蓝，和 CXPO 不一致。
      button.className = [C.Button.btn, side === 'buy' ? C.Button.success : C.Button.danger].join(
        ' ',
      );
      // 「发布订单」行是 flex 容器，按钮直接放进去会被拉满整行高度（实测 40×32）；
      // 这里压回原生按钮的高度，并让两颗按钮均分宽度，和 CXPO 的两颗按钮（约 75×19）一致。
      button.style.height = '19px';
      button.style.padding = '0 8px';
      button.style.flex = '1 1 0';
      button.style.alignSelf = 'center';
      button.style.marginLeft = '4px';
      button.addEventListener('click', () => {
        // 点击这一刻就把货币对定下来：队列可能正忙，任务启动时玩家可能已经切到别的对。
        const clickedTicker = readTicker();
        void enqueue(() => submitOrder(anchor, side, readTicker, clickedTicker));
      });
      command.appendChild(button);
    }
  }
  if (!form.hasAttribute('data-rp-fxpo-trade-refresh')) {
    form.setAttribute('data-rp-fxpo-trade-refresh', '');
    const refresh = () => refreshTradeButtons(anchor, form, readTicker);
    form.addEventListener('input', refresh);
    form.addEventListener('change', refresh);
  }
  refreshTradeButtons(anchor, form, readTicker);
}

function onTileReady(tile: PrunTile) {
  // 只处理带货币对的窗口（`FXPO NCC/AIC`）；不带参数的是历史订单列表。
  if (!tile.parameter?.includes('/')) {
    return;
  }
  const anchor = tile.anchor;
  let scheduled = false;
  const currentTicker = shallowRef<string | undefined>();

  // 从 DOM 实时读命令：tile.parameter 是激活时的快照，切命令后游戏可能复用 frame 而不重建
  // tile，此时 parameter 不会更新。命令文本在标题栏 cmd 节点上，始终是最新的。
  const readTicker = () => {
    const cmd = (tile.frame.querySelector<HTMLElement>(`.${C.TileFrame.cmd}`)?.textContent ?? '')
      .trim()
      .toUpperCase();
    const space = cmd.indexOf(' ');
    return space > 0 ? cmd.slice(space + 1) : undefined;
  };

  // 顶部货币对按钮：点选走游戏原生命令切 ticker，不搬移任何 DOM。
  // 只发一条命令：先发 null 清空表单、setTimeout 再发新命令会让游戏经历「清空→重建」
  // 两次渲染，窗口明显闪动。游戏收到 FXPO <pair> 会自行替换表单内容，单条即可干净切换。
  const pickPair = (pair: string) => {
    if (pair === readTicker()) {
      return;
    }
    // 窗口 ID 从磁贴元素实时读：`tile.id` 是激活时的快照（activateFrame 用 `!`
    // 掩盖了可能为 null 的情况），磁贴激活时若还没挂 id，拿到的就是 null；
    // 把 null 当窗口键发出去会让游戏生成标题异常的底栏按钮。读不到就不发。
    const id = getLiveTileId(tile.frame);
    if (!isValidTileId(id)) {
      return;
    }
    dispatchClientPrunMessage(UI_TILES_CHANGE_COMMAND(id, `FXPO ${pair}`));
  };

  let mountedTicker: string | undefined;

  // 当前挂着的盘口 FragmentApp。盘中切 ticker 时要显式 unmount：
  // FragmentApp.appendTo(parent) 的卸载监听绑在 parent 上，而切 ticker 时
  // 原生往往只替换表单、parent 本身还在，光删 DOM 不会触发卸载，
  // 旧盘口应用会一直订阅着数据，切几次就积几个。
  let bookApp: FragmentApp | undefined;

  const ensure = () => {
    const form = anchor.querySelector<HTMLElement>(`.${C.ForExPlaceOrderForm.form}`);
    const parent = form?.parentElement;
    if (!form || !parent) {
      return;
    }
    const ticker = readTicker();
    if (!ticker) {
      return;
    }
    currentTicker.value = ticker;

    // 按钮挂在 form 与盘口那一行的外层容器（Tabs__content）里，独占一行、不被 flex 拉伸。
    // ticker 变化、或节点被 React 重建时（切方向会重建表单与命令行），
    // 都要把按钮与盘口补回来——不能只看 ticker 有没有变。
    const buttonHost = parent.parentElement;
    if (buttonHost) {
      const pairsHost = buttonHost.querySelector('[data-rp-fxpo-pairs]');
      const bookHost = parent.querySelector('[data-rp-fxpo-book-host]');
      if (mountedTicker !== ticker || pairsHost === null || bookHost === null) {
        pairsHost?.remove();
        bookHost?.remove();
        bookApp?.unmount();
        bookApp = undefined;

        const host = document.createElement('div');
        host.setAttribute('data-rp-fxpo-pairs', '');
        buttonHost.insertBefore(host, parent);
        createFragmentApp(FxPairButtons, { current: ticker, onPick: pickPair }).appendTo(host);

        parent.style.display = 'flex';
        parent.style.alignItems = 'flex-start';
        form.style.flex = '1 1 auto';
        form.style.minWidth = '0';
        // 盘口挂在自己的容器上（而不是直接挂 parent）：容器随盘口一起删除，
        // FragmentApp 的 disconnected 监听随之失效，不会残留。
        // 容器接替盘口原来的 flex 位置（盘口根节点自己是 flex:1 1 0）。
        const bookContainer = document.createElement('div');
        bookContainer.setAttribute('data-rp-fxpo-book-host', '');
        bookContainer.style.cssText = 'display:flex;flex:1 1 0;min-width:190px;min-height:0';
        parent.appendChild(bookContainer);
        bookApp = createFragmentApp(FxOrderBook, {
          ticker,
          // 带上这一行盘口所属的 ticker：回填期间货币对被切走就放弃，别把旧盘口的价量写进新表单。
          onPick: (side, price, lots) =>
            void enqueue(() => fillNative(anchor, side, price, lots, ticker, readTicker)),
        });
        bookApp.appendTo(bookContainer);
        mountedTicker = ticker;
      }
    }
    // 原生页签条隐藏：方向只由买入/卖出两枚按钮决定（节点保留，程序化点击仍有效）。
    const tabBar = anchor.querySelector<HTMLElement>('[class*="Tabs__tabs"]');
    if (tabBar) {
      tabBar.style.display = 'none';
    }
    tidyForm(anchor, form);
    overrideSetPrice(anchor, form);
    mountTradeButtons(anchor, form, readTicker);
  };

  const scheduleEnsure = () => {
    if (scheduled) {
      return;
    }
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      ensure();
    });
  };

  subscribe($$(anchor, C.ForExPlaceOrderForm.form), () => scheduleEnsure());
  // 切换方向时 React 会重建表单与命令行，把盘口/按钮补回来。
  const observer = new MutationObserver(scheduleEnsure);
  observer.observe(anchor, { childList: true, subtree: true, characterData: true });

  // 盘口数量会按手数取整，底层数量变化时 DOM 文本可能不变；直接订阅当前货币对的
  // 盘口数据，保证按钮上的成交形态不会停留在旧值。
  tradeWatchers.get(tile.frame)?.();
  const stopTradeWatch = watch(
    () => {
      const ticker = currentTicker.value;
      return ticker === undefined ? undefined : fxobStore.getByTicker(ticker);
    },
    () => {
      const form = anchor.querySelector<HTMLElement>(`.${C.ForExPlaceOrderForm.form}`);
      if (form) {
        refreshTradeButtons(anchor, form, readTicker);
      }
    },
  );
  tradeWatchers.set(tile.frame, stopTradeWatch);
  onNodeDisconnected(tile.frame, () => {
    stopTradeWatch();
    if (tradeWatchers.get(tile.frame) === stopTradeWatch) {
      tradeWatchers.delete(tile.frame);
    }
  });
}

const STYLE_ID = 'rp-fxpo-amounts';

// 「付出 / 到手」两行的强化样式：给标签加前缀文案，把数字放大加粗。
// 只动字号与字重，不碰颜色——主题引擎会重写样式表里的颜色，浅色主题下容易被洗掉。
const CSS = `
/* 表单改成一列 flex：这样能用 order 重排，而不必真的移动 React 管的节点。 */
html.refined-prun form[class*='ForExPlaceOrderForm__form'] {
  display: flex;
  flex-direction: column;
}

${[...new Set(Object.values(ROW_ORDER))]
  .map(order => `html.refined-prun [data-rp-fx-order='${order}'] { order: ${order}; }`)
  .join('\n')}

html.refined-prun [data-rp-fx-hidden] {
  display: none !important;
}

/* 左侧宽度保持原生（标签 140px、输入框铺满整行）：收窄后原生行里的数值、单位和
   「设置」按钮会被挤到一起，读起来更乱。
   只做一件必要的事：发布订单那一行现在是两颗自建按钮，原生那颗按钮（已隐藏）还占着一个
   空壳，把空壳收起，两枚按钮才能均分剩下的宽度。 */
html.refined-prun
  form[class*='ForExPlaceOrderForm__form']
  > [class*='forms__cmd']
  > [class*='FormComponent__input'] {
  display: none !important;
}

/* 原生输入框写死 179px：既让「金额」框和「价格上限」框宽度对不上，窗口收窄时又会向外溢出、
   压到右侧盘口。这里让内层与输入框都铺满整行并允许收缩——所有输入框左右边界就一致了。 */
html.refined-prun form[class*='ForExPlaceOrderForm__form'] [class*='FormComponent__input'] > * {
  flex: 1 1 auto !important;
  width: auto !important;
  min-width: 0 !important;
  max-width: 100% !important;
}

html.refined-prun form[class*='ForExPlaceOrderForm__form'] [class*='FormComponent__input'] > * > * {
  width: 100% !important;
  min-width: 0 !important;
  max-width: 100% !important;
}

html.refined-prun form[class*='ForExPlaceOrderForm__form'] [class*='FormComponent__input'] input {
  width: 100% !important;
  min-width: 0 !important;
  max-width: 100% !important;
  box-sizing: border-box;
}

html.refined-prun form[class*='ForExPlaceOrderForm__form'] > * > [class*='FormComponent__input'] {
  min-width: 0 !important;
}

/* 窗口收到很窄时，「发布订单」标签 + 两颗按钮放不进一行，按钮会顶出表单压到盘口上。
   这一行允许换行，按钮各有最小宽度，放不下就落到第二行。 */
html.refined-prun form[class*='ForExPlaceOrderForm__form'] > [class*='forms__cmd'] {
  flex-wrap: wrap;
}

html.refined-prun form[class*='ForExPlaceOrderForm__form'] > [class*='forms__cmd'] > [data-rp-fxpo-trade] {
  min-width: 52px;
}

/* 货币行只显示三字代码：原文字号压成 0，再用伪元素画代码（完整名称在 title 里）。 */
html.refined-prun [data-rp-fx-code] {
  font-size: 0 !important;
}

html.refined-prun [data-rp-fx-code]::before {
  content: attr(data-rp-fx-code);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

/* 「数量」这一行显示的是换算出来的手数：原文字号压 0，用伪元素画手数。 */
html.refined-prun [data-rp-fx-lots] {
  font-size: 0 !important;
}

html.refined-prun [data-rp-fx-lots]::before {
  content: attr(data-rp-fx-lots);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

/* 金额行改成按总量填，原生那个「货币仅可以标准手的整倍数买卖」的 ⓘ 提示会误导，隐掉。 */
html.refined-prun [data-rp-fx-role='amount'] > label [class*='Tooltip__container'] {
  display: none !important;
}

html.refined-prun [data-rp-fx-pay] > label::before {
  content: '付出 ';
  font-weight: 600;
  opacity: 0.85;
}

html.refined-prun [data-rp-fx-get] > label::before {
  content: '到手 ';
  font-weight: 600;
  opacity: 0.85;
}

/* 付出 / 到手的数字放大加粗，一眼能看出换汇结果。
   只动字号与字重，不碰颜色——主题引擎会重写样式表里的颜色。 */
html.refined-prun [data-rp-fx-pay] [class*='FormComponent__input'],
html.refined-prun [data-rp-fx-get] [class*='FormComponent__input'],
html.refined-prun [data-rp-fx-pay] [class*='FormComponent__input'] *,
html.refined-prun [data-rp-fx-get] [class*='FormComponent__input'] * {
  font-size: 13px !important;
  font-weight: 600 !important;
  font-variant-numeric: tabular-nums;
}

`;

function init() {
  if (document.getElementById(STYLE_ID) === null) {
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    document.head.appendChild(style);
  }
  // 表单 + 盘口：原来 450 的表单宽度不够两者并排。
  increaseDefaultBufferSize('FXPO', { width: 220 });
  tiles.observe('FXPO', onTileReady);
  // 汇率矩阵点交叉汇率直接开本货币对的 FXPO——同一条换汇动线，共用本功能开关。
  initFxMatrixOpenOrder();
}

features.add(
  import.meta.url,
  init,
  'FX：汇率矩阵隐藏 ECD 行列、点交叉汇率直接开对应 FXPO；下单窗内嵌盘口（含交易方、买卖一、价差、24h 与深度），并在发布订单一行提供买入/卖出按钮。',
);
