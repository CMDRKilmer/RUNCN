import { showBuffer } from '@src/infrastructure/prun-ui/buffers';

// 原生 FX 是「基准 × 报价」矩阵。
//   1. 点交叉汇率打开的是 FXP（货币对行情窗，还要再点一次才进下单页）——这里接管点击，
//      直接开该货币对的 FXPO 下单窗；
//   2. 矩阵里还挂着 ECD 的行与列，但游戏里 ECD 并没有实际使用——整行整列隐掉。

// 只处理有汇率的格子：`--` 表示这一对还没有报价，交回原生处理，避免开出一个空的下单窗。
const RATE = /^\d/;
// 游戏里没有实际流通的货币，矩阵里的行列一并隐藏。
const UNUSED_CURRENCY = 'ECD';
const HIDE_ATTR = 'data-rp-fx-unused';
const SPAN_ATTR = 'data-rp-fx-span';
const STYLE_ID = 'rp-fx-matrix';

const CSS = `
html.refined-prun [${HIDE_ATTR}] {
  display: none !important;
}

/* 隐掉 ECD 那一列后表格比容器窄，右侧会空出一块：让矩阵按容器宽度铺满，各列均分。 */
html.refined-prun table:has([${HIDE_ATTR}]) {
  width: 100% !important;
}
`;

function headerRow(table: Element): Element | undefined {
  // 表头两行：第一行是「报价」跨列标题，第二行才是各报价货币代码。
  return [...table.querySelectorAll('thead tr')].at(-1) ?? undefined;
}

function quoteCurrencies(table: Element): string[] {
  const header = headerRow(table);
  // 第一格是「基准」角标，对应行首的基准货币，不是报价列。
  return header
    ? [...header.children].slice(1).map(x => (x.textContent ?? '').trim().toUpperCase())
    : [];
}

function cellCode(cell: Element | null | undefined): string {
  return (cell?.textContent ?? '').trim().toUpperCase();
}

/** 隐藏未使用货币的行与列。React 重渲染会重建格子，所以标记是幂等重打的。 */
function hideUnusedCurrencies(table: Element) {
  const header = headerRow(table);
  if (!header) {
    return;
  }
  const columns = [...header.children];
  for (const [index, th] of columns.entries()) {
    if (cellCode(th) !== UNUSED_CURRENCY) {
      continue;
    }
    th.setAttribute(HIDE_ATTR, '');
    // 列：每行同一序号的格子一起藏（行首 th 也参与序号，所以直接按 index 对齐）。
    for (const row of table.querySelectorAll('tbody tr')) {
      row.children[index]?.setAttribute(HIDE_ATTR, '');
    }
  }
  // 行：行首是未使用货币的整行藏掉。藏整行而不是逐个格子，tr 会一起塌掉。
  for (const row of table.querySelectorAll('tbody tr')) {
    if (cellCode(row.querySelector('th')) === UNUSED_CURRENCY) {
      row.setAttribute(HIDE_ATTR, '');
    }
  }
  fixGroupHeaderSpan(table);
  fixColumnWidths(table);
}

/** 表头每个格子的宽度是 React 按列数写死的内联百分比（6 列就是 16.6667%）。
 *  藏掉一列后总宽只剩 5/6，右侧就空出一块：按可见列数重算百分比。 */
function fixColumnWidths(table: Element) {
  const header = [...table.querySelectorAll('thead tr')].at(-1);
  if (!header) {
    return;
  }
  const cells = [...header.children];
  const visible = cells.filter(cell => !cell.hasAttribute(HIDE_ATTR));
  if (visible.length === 0) {
    return;
  }
  const width = `${(100 / visible.length).toFixed(4)}%`;
  for (const cell of visible) {
    if ((cell as HTMLElement).style.width !== width) {
      (cell as HTMLElement).style.width = width;
    }
  }
  for (const cell of cells) {
    if (cell.hasAttribute(HIDE_ATTR) && (cell as HTMLElement).style.width !== '') {
      (cell as HTMLElement).style.width = '';
    }
  }
}

/** 顶部「报价」是跨列标题。藏掉一列后它仍然写着原来的列数，表格会多算一列、右侧留白。 */
function fixGroupHeaderSpan(table: Element) {
  const header = table.querySelector('thead tr');
  const span = header?.querySelector('[colspan]');
  if (!span) {
    return;
  }
  const original = Number(span.getAttribute(SPAN_ATTR) ?? span.getAttribute('colspan'));
  span.setAttribute(SPAN_ATTR, String(original));
  const hidden = table.querySelectorAll(`thead [${HIDE_ATTR}]`).length;
  const next = String(Math.max(1, original - hidden));
  if (span.getAttribute('colspan') !== next) {
    span.setAttribute('colspan', next);
  }
}

function onClick(e: MouseEvent) {
  const table = e.currentTarget as Element;
  const cell = (e.target as Element | null)?.closest('td');
  if (!cell || !table.contains(cell)) {
    return;
  }
  if (!RATE.test((cell.textContent ?? '').trim())) {
    return;
  }
  const base = cellCode(cell.parentElement?.querySelector('th'));
  // cellIndex 把行首那个 th 也算进去，所以列的序号要减 1。
  const quote = quoteCurrencies(table)[(cell as HTMLTableCellElement).cellIndex - 1];
  if (base === '' || quote === undefined || base === quote) {
    return;
  }
  // React 的 onClick 挂在根节点（冒泡阶段），在这里拦住就不会再开 FXP。
  e.stopPropagation();
  e.preventDefault();
  void showBuffer(`FXPO ${base}/${quote}`);
}

function onTileReady(tile: PrunTile) {
  subscribe($$(tile.anchor, C.ForeignExchangePanel.table), table => {
    if (table.dataset.rpFxOpenOrder !== undefined) {
      return;
    }
    table.dataset.rpFxOpenOrder = '';
    table.addEventListener('click', onClick);
    hideUnusedCurrencies(table);
    // 报价刷新时矩阵会重建格子，隐藏标记要补回去（属性改动不触发 childList，不会自激）。
    new MutationObserver(() => hideUnusedCurrencies(table)).observe(table, {
      childList: true,
      subtree: true,
    });
  });
}

/** 由 fxpo-order-book 调用：矩阵跳转与下单界面属于同一条换汇动线，共用一个功能开关。 */
export function initFxMatrixOpenOrder() {
  if (document.getElementById(STYLE_ID) === null) {
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    document.head.appendChild(style);
  }
  tiles.observe('FX', onTileReady);
}
