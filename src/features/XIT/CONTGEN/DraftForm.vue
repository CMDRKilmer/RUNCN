<script setup lang="ts">
// CONTD 详情视图内嵌的合同起草表单。
//
// 界面与 XIT CONTS 的「起草合同」页签（CONTS/tabs/DraftTab.vue）保持一致，区别只在
// 提交动作：那个是「新建一张草案并填充」，这里是「填充当前这张草案」，所以直接调用
// contd-auto-fill 的 fillDraft(tile, json)，不跳出当前窗口。
//
// 状态：所有表单设置走 useTileState，由外层 contd-embed-contgen 注入的 tileStatePlugin
// 挂到当前 CONTD tile（数字 id）上，与独立 XIT CONTGEN 面板互不干扰。
import PrunButton from '@src/components/PrunButton.vue';
import MaterialPicker from '@src/features/XIT/CONTGEN/MaterialPicker.vue';
import AddressPicker from '@src/features/XIT/CONTGEN/AddressPicker.vue';
import { parseActJson } from '@src/features/XIT/CONTGEN/act-import';
import {
  calcItemsEstimatedTotal,
  type DraftItem,
  isValidDraftRow,
  resolveImportedTemplate,
  splitTotalPrice,
} from '@src/features/XIT/CONTGEN/draft-pricing';
import { consumeContgenEmbedImport } from '@src/features/XIT/CONTGEN/new-and-fill';
import { useTileState } from '@src/store/user-data-tiles';
import { useTile } from '@src/hooks/use-tile';
import { useClipboard } from '@src/hooks/use-clipboard';
import { uploadJson } from '@src/utils/json-file';
import { fixed0, fixed02 } from '@src/utils/format';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';
import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';

const props = defineProps<{
  // 把生成的合同 JSON 填进当前 CONTD 草案。
  fillCurrent: (json: string) => void | Promise<void>;
}>();

// 外层 contd-embed-contgen 用 .provide(tileKey, tile) 注入当前 CONTD 磁贴，
// 这里读出来用于导入时的 draftId 比对（`CD-XXX-XXXX`）。
const tile = useTile();

type Template = 'BUY' | 'SELL' | 'SHIP' | 'LOAN_STABLE' | 'LOAN_ANNUITY' | 'LOAN_INTEREST';
type TemplateGroup = 'BUY' | 'SELL' | 'SHIP' | 'LOAN';
type PreviewMode = 'output' | 'import';

interface OutputItem {
  commodity: string;
  amount: number;
  price?: number;
}

interface ContractJson {
  template: Template;
  currency: string;
  name?: string;
  location?: string;
  origin?: string;
  destination?: string;
  price?: number;
  deadline?: number;
  items: OutputItem[];
  role?: 'LENDER' | 'BORROWER';
  amount?: number;
  interestRate?: number;
  interval?: number;
  duration?: number;
  repaymentRate?: number;
  initialRepaymentRate?: number;
}

const CURRENCIES = ['ICA', 'NCC', 'AIC', 'CIS'] as const;
const CURRENCY_EXCHANGE: Record<string, string> = {
  AIC: 'AI1',
  CIS: 'CI1',
  ICA: 'IC1',
  NCC: 'NC1',
};
const REALTIME_MID_TIMEOUT_MS = 5000;

const TEMPLATE_GROUPS: { id: TemplateGroup; label: string }[] = [
  { id: 'BUY', label: '购买' },
  { id: 'SELL', label: '销售' },
  { id: 'SHIP', label: '运输' },
  { id: 'LOAN', label: '贷款' },
];

const LOAN_TEMPLATES: { id: Template; label: string; hint: string }[] = [
  { id: 'LOAN_STABLE', label: '等额本金', hint: '每期偿还固定比例本金，利息按剩余本金另计' },
  { id: 'LOAN_ANNUITY', label: '等额本息', hint: '每期还款总额固定，由首期还本比例决定' },
  { id: 'LOAN_INTEREST', label: '先息后本', hint: '每期仅还利息，最后一期连本带息还清' },
];

const LOAN_ROLES: { value: 'LENDER' | 'BORROWER'; label: string }[] = [
  { value: 'LENDER', label: '出借方（我放贷）' },
  { value: 'BORROWER', label: '借入方（我借款）' },
];

const template = useTileState<Template>('template', 'BUY');
const currency = useTileState<string>('currency', 'ICA');
const contractName = useTileState<string>('contractName', '');
const location = useTileState<string>('location', '');
const origin = useTileState<string>('origin', '');
const destination = useTileState<string>('destination', '');
const price = useTileState<number | undefined>('price', undefined);
const deadline = useTileState<number | undefined>('deadline', undefined);
const totalPrice = useTileState<number | undefined>('totalPrice', undefined);

const loanAmount = useTileState<number | undefined>('loanAmount', 1000000);
const loanRatePct = useTileState<number | undefined>('loanRatePct', 2);
const loanInterval = useTileState<number | undefined>('loanInterval', 7);
const loanRole = useTileState<'LENDER' | 'BORROWER'>('loanRole', 'LENDER');
const loanDuration = useTileState<number | undefined>('loanDuration', 10);
const loanRepaymentPct = useTileState<number | undefined>('loanRepaymentPct', 12);
const loanInitialRepaymentPct = useTileState<number | undefined>('loanInitialRepaymentPct', 12);

// 物品清单与导入文本，和其他表单字段一样走 tileState；内嵌生成器重挂时与头部字段
// 一起恢复。这里仍按当前 CONTD tile 隔离，不与独立 XIT CONTS 的草稿页共用状态。
const items = useTileState<DraftItem[]>('draftItems', []);
if (items.value.length === 0) {
  items.value = [{ ticker: '', amount: 0, price: 0 }];
}
const importText = useTileState<string>('draftImportText', '');
type ImportStatus = { kind: 'ok' | 'warn' | 'err'; message: string };
const importStatus = ref<ImportStatus | null>(null);
const previewMode = ref<PreviewMode>('output');
const copiedNotice = ref(false);

const isShip = computed(() => template.value === 'SHIP');
const isBuyOrSell = computed(() => template.value === 'BUY' || template.value === 'SELL');
const isLoan = computed(() => template.value.startsWith('LOAN_'));

const templateGroup = computed<TemplateGroup>(() => {
  if (isLoan.value) {
    return 'LOAN';
  }
  return template.value as TemplateGroup;
});

function selectGroup(group: TemplateGroup) {
  if (group === 'LOAN') {
    if (!isLoan.value) {
      template.value = 'LOAN_STABLE';
    }
    return;
  }
  template.value = group;
}

// 消费外部送进来的物料（INV 右键「发送到合同草案」、BPC / BMAT / CART 等）。
onMounted(() => {
  // 只认专用的 `contgen-import-embed` key（带 5 分钟 TTL 与过期清理），
  // 与独立 CONTGEN 页面的 `contgen-import` 隔离。
  const importedJson = consumeContgenEmbedImport(tile?.parameter);
  if (importedJson !== undefined) {
    applyImportedRaw(importedJson);
  }
});

function addItem() {
  items.value.push({ ticker: '', amount: 0, price: 0 });
}

function removeItem(index: number) {
  // 至少保留一行：只剩一行时清空它而不是删掉，同时给一句明确反馈——
  // 否则玩家点了没反应，会以为是按钮坏了。
  if (items.value.length <= 1) {
    items.value = [{ ticker: '', amount: 0, price: 0 }];
    importStatus.value = { kind: 'warn', message: '至少保留一行，已清空该行内容。' };
    return;
  }
  items.value.splice(index, 1);
  importStatus.value = null;
}

function resetItems() {
  items.value = [{ ticker: '', amount: 0, price: 0 }];
  totalPrice.value = undefined;
  importStatus.value = null;
}

function rowSubtotal(item: DraftItem) {
  const amount = Number(item.amount ?? 0);
  const unit = Number(item.price ?? 0);
  if (!Number.isFinite(amount) || !Number.isFinite(unit) || amount <= 0 || unit <= 0) {
    return '-';
  }
  return fixed02(amount * unit);
}

interface PriceBand {
  low: number;
  high: number;
}

interface OrderSideStats {
  available: number;
  average?: number;
}

interface EligibleOrder {
  price: number;
  amount: number;
}

interface RealtimeMidQuote {
  exchange: string;
  contractQuantity: number;
  weightedQuantity: number;
  band?: PriceBand;
  buy: OrderSideStats;
  sell: OrderSideStats;
  mid?: number;
}

interface RealtimeMidState {
  signature: string;
  token: number;
  loading: boolean;
  error?: string;
  quote?: RealtimeMidQuote;
}

const REALTIME_MID_HEADER_TIP =
  '以本行数量与买卖两侧价带内有限挂单总量的最小值为成交量，分别按各档数量计算两侧加权均价后取中点。';

function validPriceBand(band: PrunApi.CXBrokerPriceBand | undefined): PriceBand | undefined {
  if (!band || !Number.isFinite(band.low) || !Number.isFinite(band.high)) {
    return undefined;
  }
  if (band.low <= 0 || band.low > band.high) {
    return undefined;
  }
  return { low: band.low, high: band.high };
}

function realtimeMidContext(item: DraftItem) {
  const ticker = item.ticker?.trim().toUpperCase() ?? '';
  const quantity = Number(item.amount ?? 0);
  const exchange = CURRENCY_EXCHANGE[currency.value];
  if (!ticker || !exchange || !Number.isFinite(quantity) || quantity <= 0) {
    return undefined;
  }
  return { ticker, quantity, exchange, cxTicker: `${ticker}.${exchange}` };
}

function realtimeMidSignature(item: DraftItem) {
  const context = realtimeMidContext(item);
  return context === undefined ? '' : `${context.cxTicker}|${context.quantity}`;
}

function eligibleOrders(
  orders: PrunApi.CXBrokerOrder[],
  side: 'buy' | 'sell',
  band: PriceBand | undefined,
) {
  const result: EligibleOrder[] = [];
  for (const order of orders) {
    // 跳过已成交残留与做市商无限量单，并剔除超出游戏价带的极端挂单。
    if (order.amount === null || order.amount <= 0) {
      continue;
    }
    const price = order.limit.amount;
    if (band && (price < band.low || price > band.high)) {
      continue;
    }
    result.push({ price, amount: order.amount });
  }
  result.sort((a, b) => (side === 'buy' ? b.price - a.price : a.price - b.price));
  return result;
}

function totalOrderAmount(orders: EligibleOrder[]) {
  let total = 0;
  for (const order of orders) {
    total += order.amount;
  }
  return total;
}

function weightedAverageAt(orders: EligibleOrder[], quantity: number) {
  let remaining = quantity;
  let cost = 0;
  let filled = 0;
  for (const order of orders) {
    if (remaining <= 0) {
      break;
    }
    const take = Math.min(order.amount, remaining);
    cost += take * order.price;
    filled += take;
    remaining -= take;
  }
  return filled > 0 && remaining <= 0 ? cost / filled : undefined;
}

function buildRealtimeMidQuote(
  broker: PrunApi.CXBroker,
  exchange: string,
  contractQuantity: number,
): RealtimeMidQuote {
  const band = validPriceBand(broker.widePriceBand) ?? validPriceBand(broker.narrowPriceBand);
  const buyOrders = eligibleOrders(broker.buyingOrders, 'buy', band);
  const sellOrders = eligibleOrders(broker.sellingOrders, 'sell', band);
  const buyAvailable = totalOrderAmount(buyOrders);
  const sellAvailable = totalOrderAmount(sellOrders);
  const weightedQuantity = Math.min(contractQuantity, buyAvailable, sellAvailable);
  const buyAverage =
    weightedQuantity > 0 ? weightedAverageAt(buyOrders, weightedQuantity) : undefined;
  const sellAverage =
    weightedQuantity > 0 ? weightedAverageAt(sellOrders, weightedQuantity) : undefined;
  const mid =
    buyAverage !== undefined && sellAverage !== undefined
      ? (buyAverage + sellAverage) / 2
      : undefined;
  return {
    exchange,
    contractQuantity,
    weightedQuantity,
    band,
    buy: { available: buyAvailable, average: buyAverage },
    sell: { available: sellAvailable, average: sellAverage },
    mid,
  };
}

const realtimeMidStates = ref(new Map<DraftItem, RealtimeMidState>());
let realtimeMidRequestSeq = 0;
const realtimeMidRows = computed(() =>
  items.value.map(item => {
    const state = realtimeMidStates.value.get(item);
    return state?.signature === realtimeMidSignature(item) ? state : undefined;
  }),
);

function roundedPrice(value: number) {
  return Math.round(value * 100) / 100;
}

function realtimeMidLabel(state: RealtimeMidState | undefined) {
  if (state === undefined) {
    return '获取';
  }
  if (state.loading) {
    return '获取中';
  }
  if (state.error) {
    return '重试';
  }
  const quote = state.quote;
  if (quote?.mid === undefined) {
    return '无深度';
  }
  const value = fixed02(roundedPrice(quote.mid));
  return quote.weightedQuantity < quote.contractQuantity ? `部分 ${value}` : value;
}

function realtimeMidTip(item: DraftItem, state: RealtimeMidState | undefined) {
  if (realtimeMidContext(item) === undefined) {
    return '';
  }
  if (state === undefined || state.loading || state.error) {
    return '';
  }
  const quote = state.quote;
  if (!quote || quote.mid === undefined) {
    return '';
  }
  const bandText = quote.band
    ? `价带 ${fixed02(quote.band.low)}–${fixed02(quote.band.high)}`
    : '未取得价带';
  const quantityText =
    quote.weightedQuantity < quote.contractQuantity
      ? `本行 ${fixed0(quote.contractQuantity)}，按双方最小可成交 ${fixed0(quote.weightedQuantity)} 计算（部分深度）`
      : `按本行 ${fixed0(quote.contractQuantity)} 数量`;
  const sideText = `买侧加权均价 ${quote.buy.average !== undefined ? fixed02(quote.buy.average) : '—'}（可用 ${fixed0(quote.buy.available)}）/ 卖侧加权均价 ${quote.sell.average !== undefined ? fixed02(quote.sell.average) : '—'}（可用 ${fixed0(quote.sell.available)}）`;
  if (quote.weightedQuantity < quote.contractQuantity) {
    return `${quote.exchange} 当前盘口（${bandText}）；${quantityText}；${sideText}；已填入部分加权中间价 ${fixed02(roundedPrice(quote.mid))}（非整单可成交价，仅供参考）；再次点击刷新。`;
  }
  return `${quote.exchange} 当前盘口（${bandText}）；${quantityText}；${sideText}；已填入加权中间价 ${fixed02(roundedPrice(quote.mid))}（仅供参考）；再次点击刷新。`;
}

async function refreshRealtimeMid(item: DraftItem) {
  const context = realtimeMidContext(item);
  if (context === undefined) {
    return;
  }
  const signature = realtimeMidSignature(item);
  const token = ++realtimeMidRequestSeq;
  realtimeMidStates.value.set(item, { signature, token, loading: true });
  try {
    const broker = await socketGetBrokerData(context.cxTicker, REALTIME_MID_TIMEOUT_MS);
    if (realtimeMidStates.value.get(item)?.token !== token) {
      return;
    }
    if (!items.value.includes(item)) {
      realtimeMidStates.value.delete(item);
      return;
    }
    const quote = buildRealtimeMidQuote(broker, context.exchange, context.quantity);
    realtimeMidStates.value.set(item, { signature, token, loading: false, quote });
    if (quote.mid !== undefined && realtimeMidSignature(item) === signature) {
      item.price = roundedPrice(quote.mid);
    }
  } catch (error) {
    if (realtimeMidStates.value.get(item)?.token !== token) {
      return;
    }
    if (!items.value.includes(item)) {
      realtimeMidStates.value.delete(item);
      return;
    }
    realtimeMidStates.value.set(item, {
      signature,
      token,
      loading: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

const estimatedTotal = computed(() => {
  if (isShip.value) {
    return Number(price.value ?? 0);
  }
  if (isLoan.value) {
    return Number(loanAmount.value ?? 0);
  }
  return calcItemsEstimatedTotal(items.value);
});

const loanPreviewHint = computed(() => {
  const principal = Number(loanAmount.value ?? 0);
  const rate = Number(loanRatePct.value ?? 0) / 100;
  const interval = Number(loanInterval.value ?? 0);
  if (!(principal > 0) || !(interval >= 1)) {
    return '';
  }
  const firstInterest = principal * rate;
  if (template.value === 'LOAN_INTEREST') {
    const periods = Number(loanDuration.value ?? 0);
    if (!(periods >= 1)) {
      return '';
    }
    return `共 ${periods} 期（${periods * interval} 天），每期利息 ${fixed02(firstInterest)} ${currency.value}`;
  }
  if (template.value === 'LOAN_STABLE') {
    const pct = Number(loanRepaymentPct.value ?? 0);
    if (!(pct > 0)) {
      return '';
    }
    const periods = Math.ceil(100 / pct);
    const firstRepay = principal * (pct / 100);
    return `约 ${periods} 期（${periods * interval} 天），首期还本 ${fixed02(firstRepay)} + 息 ${fixed02(firstInterest)} ${currency.value}`;
  }
  const initPct = Number(loanInitialRepaymentPct.value ?? 0);
  if (!(initPct > 0)) {
    return '';
  }
  const firstPayment = principal * (initPct / 100) + firstInterest;
  return `每期固定还款约 ${fixed02(firstPayment)} ${currency.value}（每 ${interval} 天）`;
});

const output = computed<ContractJson>(() => {
  const cleanedItems = items.value.filter(isValidDraftRow).map(x => {
    const row: OutputItem = {
      commodity: x.ticker.trim().toUpperCase(),
      amount: x.amount,
    };
    if (isBuyOrSell.value && x.price !== undefined && x.price > 0) {
      row.price = x.price;
    }
    return row;
  });

  const result: ContractJson = {
    template: template.value,
    currency: currency.value,
    items: cleanedItems,
  };

  if (isLoan.value) {
    result.items = [];
    result.role = loanRole.value;
    result.amount = Number(loanAmount.value ?? 0);
    result.interestRate = Number(loanRatePct.value ?? 0) / 100;
    result.interval = Number(loanInterval.value ?? 0);
    if (template.value === 'LOAN_INTEREST') {
      result.duration = Number(loanDuration.value ?? 0);
    } else if (template.value === 'LOAN_STABLE') {
      result.repaymentRate = Number(loanRepaymentPct.value ?? 0) / 100;
    } else {
      result.initialRepaymentRate = Number(loanInitialRepaymentPct.value ?? 0) / 100;
    }
  }

  if (contractName.value.trim().length > 0) {
    result.name = contractName.value.trim();
  }
  if (isBuyOrSell.value && location.value.trim().length > 0) {
    result.location = location.value.trim().toUpperCase();
  }
  if (isShip.value) {
    if (origin.value.trim().length > 0) {
      result.origin = origin.value.trim().toUpperCase();
    }
    if (destination.value.trim().length > 0) {
      result.destination = destination.value.trim().toUpperCase();
    }
  }

  // 顶层 price 仅属于运输模板（运费总价）；其它模板不输出，切换模板时也无需清空它。
  const rawPrice = price.value;
  if (isShip.value && typeof rawPrice === 'number' && Number.isFinite(rawPrice) && rawPrice >= 0) {
    result.price = rawPrice;
  }
  if (!isLoan.value && deadline.value !== undefined && deadline.value > 0) {
    result.deadline = Number(deadline.value);
  }
  return result;
});

const outputJson = computed(() => JSON.stringify(output.value, null, 2));

const validationErrors = computed<string[]>(() => {
  const errs: string[] = [];
  if (!CURRENCIES.includes(currency.value as (typeof CURRENCIES)[number])) {
    errs.push(`未知的币种 "${currency.value}"`);
  }
  if (isLoan.value) {
    const amount = Number(loanAmount.value ?? 0);
    const rate = Number(loanRatePct.value ?? 0);
    const interval = Number(loanInterval.value ?? 0);
    if (!(amount > 0)) {
      errs.push('本金必须大于 0');
    } else if (amount < 100) {
      errs.push('本金至少 100（游戏下限）');
    }
    if (!(rate >= 0)) {
      errs.push('利率不能为负');
    }
    if (!(interval >= 1)) {
      errs.push('还款间隔至少 1 天');
    }
    if (template.value === 'LOAN_INTEREST' && !((loanDuration.value ?? 0) >= 1)) {
      errs.push('先息后本至少要 1 期');
    }
    if (template.value === 'LOAN_STABLE' && !((loanRepaymentPct.value ?? 0) > 0)) {
      errs.push('每期还本比例必须大于 0');
    }
    if (template.value === 'LOAN_ANNUITY' && !((loanInitialRepaymentPct.value ?? 0) > 0)) {
      errs.push('首期还本比例必须大于 0');
    }
    return errs;
  }
  if (output.value.items.length === 0) {
    errs.push('至少需要 1 个有效物品');
  }
  if (isBuyOrSell.value) {
    const anyRowMissingPrice = output.value.items.some(x => x.price === undefined);
    if (anyRowMissingPrice && output.value.price === undefined) {
      errs.push('每行物品需填写单价，或在下方应用总价拆分');
    }
    if (!output.value.location) {
      errs.push('必须填写交货目的地');
    }
  } else {
    if (!output.value.origin) {
      errs.push('必须填写出发地');
    }
    if (!output.value.destination) {
      errs.push('必须填写目的地');
    }
    if (output.value.price === undefined) {
      errs.push('必须填写运费');
    }
    if (
      output.value.origin &&
      output.value.destination &&
      output.value.origin === output.value.destination
    ) {
      errs.push('出发地和目的地不能相同');
    }
  }
  return errs;
});

const canSubmit = computed(() => validationErrors.value.length === 0);

// 提交状态。原 DraftTab 由父组件（CONTS.vue）持有，是为了在切页签时保留「进行中」
// 提示；内嵌版没有页签切换，自己持有即可。
const newDraftStatus = ref<string | null>(null);
const newDraftError = ref<string | null>(null);
const isNewing = computed(() => newDraftStatus.value !== null);

async function handleFillCurrent() {
  if (!canSubmit.value || isNewing.value) {
    return;
  }
  newDraftError.value = null;
  newDraftStatus.value = '填充中…';
  try {
    await props.fillCurrent(outputJson.value);
    newDraftStatus.value = '已填充';
    setTimeout(() => {
      if (newDraftStatus.value === '已填充') {
        newDraftStatus.value = null;
      }
    }, 1500);
  } catch (e) {
    newDraftError.value = e instanceof Error ? e.message : String(e);
    newDraftStatus.value = null;
  }
}

const { copy } = useClipboard();
async function copyJson() {
  const copied = await copy(outputJson.value);
  if (!copied) {
    importStatus.value = { kind: 'err', message: '复制失败，请检查剪贴板权限。' };
    return;
  }
  copiedNotice.value = true;
  setTimeout(() => {
    copiedNotice.value = false;
  }, 1500);
}

function applyImportedRaw(rawJson: string) {
  try {
    applyImported(JSON.parse(rawJson), { allowTemplateSwitch: true });
  } catch (e) {
    importStatus.value = {
      kind: 'err',
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

function applyImported(rawJson: unknown, options: { allowTemplateSwitch?: boolean } = {}) {
  try {
    const result = parseActJson(rawJson);
    items.value = result.rows.map(row => ({
      ticker: row.ticker,
      amount: row.amount,
      price: row.price ?? 0,
    }));
    importText.value = '';
    const nextTemplate = resolveImportedTemplate(rawJson, options.allowTemplateSwitch === true);
    if (nextTemplate !== undefined) {
      template.value = nextTemplate;
    }
    if (result.name !== undefined) {
      contractName.value = result.name;
    }
    // 地点 / 目的地：INV 右键带的是物料所在仓库的星球自然 ID（两者相同）。
    // 只填空值，不覆盖玩家已经选好的地点。
    if (result.location !== undefined && location.value.trim().length === 0) {
      location.value = result.location;
    }
    if (result.destination !== undefined && destination.value.trim().length === 0) {
      destination.value = result.destination;
    }
    previewMode.value = 'output';
    const priceNote =
      result.stats.withPrice < result.stats.unique
        ? `，${result.stats.unique - result.stats.withPrice} 行缺单价`
        : '';
    importStatus.value = {
      kind: result.stats.withPrice < result.stats.unique ? 'warn' : 'ok',
      message: `已导入 ${result.stats.unique} 种 / ${result.stats.totalUnits} 件（来源：${result.source}）${priceNote}`,
    };
  } catch (e) {
    importStatus.value = {
      kind: 'err',
      message: e instanceof Error ? e.message : String(e),
    };
  }
}

function onImportClick() {
  const text = importText.value.trim();
  if (!text) {
    importStatus.value = { kind: 'err', message: '请先粘贴 JSON。' };
    return;
  }
  try {
    applyImported(JSON.parse(text));
  } catch {
    importStatus.value = { kind: 'err', message: 'JSON 解析失败。' };
  }
}

function onUploadClick() {
  uploadJson(json => applyImported(json));
}

watch(
  () => importText.value,
  next => {
    if (next.trim().length === 0) {
      importStatus.value = null;
    }
  },
  // 同步清理：applyImported 先清空文本再写结果，异步回调会误清掉刚写入的提示。
  { flush: 'sync' },
);

const canApplyTotal = computed(
  () => isBuyOrSell.value && typeof totalPrice.value === 'number' && items.value.length > 0,
);

function applyTotalPrice() {
  if (!canApplyTotal.value) {
    return;
  }
  const total = Number(totalPrice.value);
  const split = splitTotalPrice(items.value, total);
  if (!split.ok) {
    if (split.reason === 'invalid_total') {
      importStatus.value = { kind: 'err', message: '请输入有效的总价。' };
    } else if (split.reason === 'no_valid_rows') {
      importStatus.value = { kind: 'err', message: '请先添加至少一个有效物品。' };
    } else {
      importStatus.value = {
        kind: 'err',
        message: `总价不足以拆分（需大于 ${fixed02(split.otherTotal ?? 0)}，使首行单价大于 0）。`,
      };
    }
    return;
  }
  const roundingNote = split.hasRoundingDiff ? `；单价精度差额 ${fixed02(split.difference)}` : '';
  if (split.validCount === 1) {
    if (split.hasRoundingDiff) {
      importStatus.value = {
        kind: 'warn',
        message: `已应用总价 ${fixed02(total)}：单价 ${fixed02(split.unit)}；合计 ${fixed02(split.sum)}${roundingNote}`,
      };
    } else {
      importStatus.value = {
        kind: 'ok',
        message: `已应用总价 ${fixed02(total)}：单价 ${fixed02(split.unit)}`,
      };
    }
  } else {
    importStatus.value = {
      kind: 'warn',
      message: `已应用总价 ${fixed02(total)}；首行单价 ${fixed02(split.unit)}，其余单价 1；合计 ${fixed02(split.sum)}${roundingNote}`,
    };
  }
}
</script>

<template>
  <div :class="$style.page">
    <div :class="$style.layout">
      <!-- 左栏：结构化起草表单 -->
      <div :class="$style.leftCol">
        <!-- 卡片 1：合同类型与基础信息 -->
        <div :class="hub.card">
          <div :class="hub.cardHeader">
            <div :class="hub.cardTitleGroup">
              <span>合同类型与参数</span>
            </div>
            <div :class="hub.pillGroup">
              <button
                v-for="cur in CURRENCIES"
                :key="cur"
                type="button"
                :class="[hub.pill, currency === cur && hub.pillActive]"
                @click="currency = cur">
                {{ cur }}
              </button>
            </div>
          </div>

          <div :class="$style.cardBody">
            <!-- 主类型切换 -->
            <div :class="$style.typeBar">
              <div :class="hub.segmentGroup">
                <button
                  v-for="g in TEMPLATE_GROUPS"
                  :key="g.id"
                  type="button"
                  :class="[hub.segmentBtn, templateGroup === g.id && hub.segmentBtnActive]"
                  @click="selectGroup(g.id)">
                  {{ g.label }}
                </button>
              </div>

              <!-- 贷款子类型 -->
              <div v-if="isLoan" :class="hub.pillGroup">
                <button
                  v-for="lt in LOAN_TEMPLATES"
                  :key="lt.id"
                  v-floating-tip="lt.hint"
                  type="button"
                  :class="[hub.pill, template === lt.id && hub.pillActive]"
                  @click="template = lt.id">
                  {{ lt.label }}
                </button>
              </div>
            </div>

            <!-- 通用字段网格 -->
            <div :class="$style.fieldGrid">
              <label :class="$style.field">
                <span :class="$style.fieldLabel">合同名称（可选）</span>
                <input
                  v-model="contractName"
                  type="text"
                  :class="$style.input"
                  placeholder="例如: Montem 周度补给" />
              </label>

              <label v-if="isBuyOrSell" :class="$style.field">
                <span :class="$style.fieldLabel">交货目的地</span>
                <div :class="$style.pickerWrap">
                  <AddressPicker v-model="location" />
                </div>
              </label>

              <template v-if="isShip">
                <label :class="$style.field">
                  <span :class="$style.fieldLabel">出发地</span>
                  <div :class="$style.pickerWrap">
                    <AddressPicker v-model="origin" />
                  </div>
                </label>
                <label :class="$style.field">
                  <span :class="$style.fieldLabel">目的地</span>
                  <div :class="$style.pickerWrap">
                    <AddressPicker v-model="destination" />
                  </div>
                </label>
                <label :class="$style.field">
                  <span :class="$style.fieldLabel">运费总价 ({{ currency }})</span>
                  <input
                    v-model.number="price"
                    type="number"
                    min="0"
                    step="0.01"
                    :class="[$style.input, $style.numInput]"
                    placeholder="0.00" />
                </label>
              </template>

              <label v-if="!isLoan" :class="$style.field">
                <span :class="$style.fieldLabel">限期（天，可选）</span>
                <input
                  v-model.number="deadline"
                  type="number"
                  min="1"
                  step="1"
                  :class="[$style.input, $style.numInput]"
                  placeholder="默认 3 天" />
              </label>
            </div>

            <!-- 贷款专属字段 -->
            <template v-if="isLoan">
              <div :class="$style.roleRow">
                <span :class="$style.fieldLabel">我方身份</span>
                <div :class="hub.segmentGroup">
                  <button
                    v-for="r in LOAN_ROLES"
                    :key="r.value"
                    type="button"
                    :class="[hub.segmentBtn, loanRole === r.value && hub.segmentBtnActive]"
                    @click="loanRole = r.value">
                    {{ r.label }}
                  </button>
                </div>
              </div>

              <div :class="$style.fieldGrid">
                <label :class="$style.field">
                  <span :class="$style.fieldLabel">本金 ({{ currency }})</span>
                  <input
                    v-model.number="loanAmount"
                    type="number"
                    min="100"
                    step="1"
                    :class="[$style.input, $style.numInput]" />
                </label>
                <label :class="$style.field">
                  <span :class="$style.fieldLabel">每期利率 (%)</span>
                  <input
                    v-model.number="loanRatePct"
                    type="number"
                    min="0"
                    step="0.01"
                    :class="[$style.input, $style.numInput]" />
                </label>
                <label :class="$style.field">
                  <span :class="$style.fieldLabel">还款间隔（天）</span>
                  <input
                    v-model.number="loanInterval"
                    type="number"
                    min="1"
                    step="1"
                    :class="[$style.input, $style.numInput]" />
                </label>
                <label v-if="template === 'LOAN_INTEREST'" :class="$style.field">
                  <span :class="$style.fieldLabel">还款期数</span>
                  <input
                    v-model.number="loanDuration"
                    type="number"
                    min="1"
                    step="1"
                    :class="[$style.input, $style.numInput]" />
                </label>
                <label v-if="template === 'LOAN_STABLE'" :class="$style.field">
                  <span :class="$style.fieldLabel">每期还本比例 (%)</span>
                  <input
                    v-model.number="loanRepaymentPct"
                    type="number"
                    min="0.01"
                    step="0.01"
                    :class="[$style.input, $style.numInput]" />
                </label>
                <label v-if="template === 'LOAN_ANNUITY'" :class="$style.field">
                  <span :class="$style.fieldLabel">首期还本比例 (%)</span>
                  <input
                    v-model.number="loanInitialRepaymentPct"
                    type="number"
                    min="0.01"
                    step="0.01"
                    :class="[$style.input, $style.numInput]" />
                </label>
              </div>

              <div v-if="loanPreviewHint" :class="$style.hintBanner">
                {{ loanPreviewHint }}
              </div>
            </template>
          </div>
        </div>

        <!-- 卡片 2：物品清单（非贷款） -->
        <div v-if="!isLoan" :class="hub.card">
          <div :class="hub.cardHeader">
            <div :class="hub.cardTitleGroup">
              <span>物品清单</span>
              <span :class="hub.countBadge">{{ output.items.length }}</span>
            </div>
            <div :class="hub.cardMeta">
              <span v-if="estimatedTotal > 0" :class="hub.good">
                预估合计 {{ fixed02(estimatedTotal) }} {{ currency }}
              </span>
              <button type="button" :class="hub.pill" @click="addItem">+ 添加物品</button>
            </div>
          </div>

          <div :class="$style.cardBody">
            <div :class="[$style.itemGridHead, isShip && $style.itemGridShip]">
              <span>物品 (Ticker)</span>
              <span>数量</span>
              <span v-if="isBuyOrSell">单价</span>
              <span v-if="isBuyOrSell" :class="$style.alignRight">小计</span>
              <span
                v-if="isBuyOrSell"
                v-floating-tip="REALTIME_MID_HEADER_TIP"
                :class="$style.midHeader">
                加权中间价（参考）
              </span>
              <span></span>
            </div>

            <div :class="$style.itemList">
              <div
                v-for="(item, idx) in items"
                :key="idx"
                :class="[$style.itemGridRow, isShip && $style.itemGridShip]">
                <div :class="$style.pickerWrap">
                  <MaterialPicker v-model="item.ticker" />
                </div>
                <input
                  v-model.number="item.amount"
                  type="number"
                  min="1"
                  step="1"
                  :class="[$style.input, $style.numInput]"
                  placeholder="数量"
                  :aria-label="`第 ${idx + 1} 行数量`" />
                <input
                  v-if="isBuyOrSell"
                  v-model.number="item.price"
                  type="number"
                  min="0"
                  step="0.01"
                  :class="[$style.input, $style.numInput]"
                  placeholder="单价"
                  :aria-label="`第 ${idx + 1} 行单价`" />
                <span v-if="isBuyOrSell" :class="[$style.subtotal, hub.muted]">
                  {{ rowSubtotal(item) }}
                </span>
                <button
                  v-if="isBuyOrSell"
                  v-floating-tip="realtimeMidTip(item, realtimeMidRows[idx])"
                  type="button"
                  :class="$style.midBtn"
                  :disabled="
                    realtimeMidContext(item) === undefined || realtimeMidRows[idx]?.loading === true
                  "
                  :aria-label="`获取或刷新第 ${idx + 1} 行加权中间价`"
                  @click="refreshRealtimeMid(item)">
                  {{ realtimeMidLabel(realtimeMidRows[idx]) }}
                </button>
                <!-- 只用 aria-disabled 标记不可用，不加原生 disabled：disabled 的按钮不派发
                     pointer 事件，玩家点了完全没反应会以为是故障。这里保留可点击，
                     点了由 removeItem 拦下并在表单底部说明原因。 -->
                <button
                  type="button"
                  :class="[$style.removeBtn, items.length <= 1 && $style.removeBtnDisabled]"
                  :aria-disabled="items.length <= 1"
                  :aria-label="`删除第 ${idx + 1} 行`"
                  @click="removeItem(idx)">
                  ×
                </button>
              </div>
            </div>

            <!-- 快速总价拆分（BUY/SELL） -->
            <div v-if="isBuyOrSell" :class="$style.totalBar">
              <span :class="$style.fieldLabel">按总价拆分</span>
              <input
                v-model.number="totalPrice"
                type="number"
                min="0"
                step="0.01"
                :class="[$style.input, $style.numInput, $style.totalInput]"
                placeholder="输入合同总价"
                aria-label="总价" />
              <PrunButton dark inline :disabled="!canApplyTotal" @click="applyTotalPrice">
                拆分到首行
              </PrunButton>
              <span :class="[$style.totalTip, hub.muted]">首行承担余价，其余行单价置 1</span>
            </div>
          </div>
        </div>

        <!-- 底部主操作栏与校验提示 -->
        <div :class="$style.actionBar">
          <div :class="$style.actionLeft">
            <PrunButton primary :disabled="!canSubmit || isNewing" @click="handleFillCurrent">
              {{ isNewing ? newDraftStatus : '填充当前草案' }}
            </PrunButton>
            <PrunButton dark :disabled="!canSubmit || isNewing" @click="copyJson">
              {{ copiedNotice ? '已复制' : '复制 JSON' }}
            </PrunButton>
            <PrunButton v-if="!isLoan" neutral @click="resetItems">清空物品</PrunButton>
          </div>
          <span v-if="canSubmit" :class="[hub.good, $style.readyTag]">配置就绪</span>
          <span v-else :class="[hub.warn, $style.readyTag]">
            待补全 {{ validationErrors.length }} 项
          </span>
        </div>

        <div v-if="newDraftError" :class="$style.errorCard">
          <div>{{ newDraftError }}</div>
        </div>
        <div v-else-if="!canSubmit" :class="$style.errorCard">
          <div v-for="err in validationErrors" :key="err">• {{ err }}</div>
        </div>

        <div
          v-if="importStatus"
          :class="[
            $style.statusBanner,
            importStatus.kind === 'ok'
              ? $style.statusOk
              : importStatus.kind === 'warn'
                ? $style.statusWarn
                : $style.statusErr,
          ]">
          {{ importStatus.message }}
        </div>
      </div>

      <!-- 右栏：实时 JSON 与导入工作台 -->
      <div :class="[hub.card, $style.rightCol]">
        <div :class="hub.cardHeader">
          <div :class="hub.segmentGroup">
            <button
              type="button"
              :class="[hub.segmentBtn, previewMode === 'output' && hub.segmentBtnActive]"
              @click="previewMode = 'output'">
              实时 JSON
            </button>
            <button
              type="button"
              :class="[hub.segmentBtn, previewMode === 'import' && hub.segmentBtnActive]"
              @click="previewMode = 'import'">
              导入 JSON
            </button>
          </div>
          <div :class="hub.pillGroup">
            <button type="button" :class="hub.pill" @click="onUploadClick">上传文件</button>
            <button
              v-if="previewMode === 'import'"
              type="button"
              :class="[hub.pill, hub.pillActive]"
              @click="onImportClick">
              识别导入
            </button>
          </div>
        </div>

        <pre v-if="previewMode === 'output'" :class="$style.codeArea">{{ outputJson }}</pre>
        <textarea
          v-else
          v-model="importText"
          :class="[$style.codeArea, $style.importArea]"
          spellcheck="false"
          placeholder="粘贴 ACT JSON、{COF: 100} 清单或 CART 导出，点击右上角「识别导入」自动填充物品清单。" />
      </div>
    </div>
  </div>
</template>

<style module>
/* 容器查询的上下文层。
   独立 CONTS 页面里 `container: conts / inline-size` 声明在 hub.root 上，DraftTab 的
   `@container conts (min-width: 720px)` 才能在窄/宽两种布局间切换。内嵌版没有 .root，
   必须自己提供一个具名容器；且容器不能是被查询的元素本身，所以单独包一层。
   高度也由这层撑满并滚动，.layout 只负责内部网格。 */
.page {
  container: conts / inline-size;
  height: 100%;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  box-sizing: border-box;
}

.layout {
  /* conts-hub.module.css 的全部样式都靠 .root 上定义的这套变量取色（边框、底色、
     状态色、强调色）。独立 CONTS 页面由 .root 声明，内嵌版没有那一层，必须在这里
     照抄一份，否则 --conts-line 等取不到值，卡片会丢边框和底色。
     与 .root 的差别只有布局：不带 position:absolute / inset:0，改由外层容器给高度。 */
  --conts-line: var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
  --conts-surface: linear-gradient(rgba(128, 128, 128, 0.08), rgba(128, 128, 128, 0.08));
  --conts-surface-strong: linear-gradient(rgba(128, 128, 128, 0.14), rgba(128, 128, 128, 0.14));
  --conts-hover: linear-gradient(rgba(128, 128, 128, 0.12), rgba(128, 128, 128, 0.12));
  --conts-accent-tint: linear-gradient(
    rgba(var(--rp-accent-rgb, 255, 176, 0), 0.16),
    rgba(var(--rp-accent-rgb, 255, 176, 0), 0.16)
  );
  --conts-good: var(--rp-color-green, #5cb85c);
  --conts-warn: var(--rp-cc-status-warning-text, var(--rp-color-orange, #f0ad4e));
  --conts-bad: var(--rp-cc-status-danger-text, var(--rp-color-red, #d9534f));

  display: grid;
  grid-template-columns: 1fr;
  gap: 8px;
  align-items: start;
  padding: 8px;
  box-sizing: border-box;
}

@container conts (min-width: 720px) {
  .layout {
    grid-template-columns: minmax(0, 3fr) minmax(240px, 2fr);
  }
}

.leftCol {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.rightCol {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 260px;
}

@container conts (min-width: 720px) {
  .rightCol {
    position: sticky;
    top: 8px;
    max-height: calc(100vh - 120px);
  }
}

.cardBody {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px;
}

.typeBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.roleRow {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.fieldGrid {
  display: grid;
  gap: 8px;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
}

.field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.fieldLabel {
  font-size: 0.85em;
  color: var(--rp-color-text, #999);
  white-space: nowrap;
}

.input {
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: 4px 6px;
  border: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
  border-radius: 3px;
  background: transparent;
  color: inherit;
  font: inherit;
}

.input:focus {
  outline: none;
  border-color: rgba(var(--rp-accent-rgb, 255, 176, 0), 0.85);
}

.numInput {
  font-variant-numeric: tabular-nums;
}

/* 让 MaterialPicker / AddressPicker 在现代化表单里占满单元格并统一边框。 */
.pickerWrap {
  display: flex;
  width: 100%;
  min-width: 0;
}

.pickerWrap > * {
  flex: 1 1 auto !important;
  width: 100% !important;
  min-width: 0 !important;
  max-width: none !important;
}

.pickerWrap input {
  width: 100% !important;
  max-width: none !important;
  box-sizing: border-box !important;
  padding: 4px 6px !important;
  border: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35)) !important;
  border-radius: 3px !important;
}

.pickerWrap input:focus {
  border-color: rgba(var(--rp-accent-rgb, 255, 176, 0), 0.85) !important;
}

.hintBanner {
  padding: 5px 8px;
  border: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
  border-radius: 3px;
  background-image: linear-gradient(rgba(128, 128, 128, 0.08), rgba(128, 128, 128, 0.08));
  font-size: 0.9em;
  font-variant-numeric: tabular-nums;
}

.itemGridHead,
.itemGridRow {
  display: grid;
  grid-template-columns:
    minmax(82px, 1.3fr) minmax(64px, 1fr) minmax(70px, 1fr) minmax(58px, 0.9fr)
    minmax(88px, 1fr) 24px;
  gap: 6px;
  align-items: center;
}

.itemGridShip {
  grid-template-columns: minmax(100px, 1.5fr) minmax(80px, 1fr) 24px;
}

.itemGridHead {
  font-size: 0.85em;
  color: var(--rp-color-text, #999);
  padding-bottom: 4px;
  border-bottom: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
}

.itemList {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.alignRight {
  text-align: right;
}

.midHeader {
  line-height: 1.15;
  white-space: nowrap;
  text-align: center;
}

.subtotal {
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.midBtn {
  width: fit-content;
  min-width: 0;
  max-width: 100%;
  justify-self: center;
  padding: 1px 6px;
  border: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
  border-radius: 3px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-variant-numeric: tabular-nums;
  line-height: 1.35;
  white-space: nowrap;
  cursor: pointer;
}

.midBtn:hover:not(:disabled) {
  border-color: rgba(var(--rp-accent-rgb, 255, 176, 0), 0.85);
  color: rgb(var(--rp-accent-rgb, 255, 176, 0));
  background-image: linear-gradient(rgba(128, 128, 128, 0.08), rgba(128, 128, 128, 0.08));
}

.midBtn:disabled {
  opacity: 0.55;
  cursor: default;
}

.removeBtn {
  width: 24px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
  border-radius: 3px;
  background: transparent;
  color: inherit;
  cursor: pointer;
  line-height: 1;
}

.removeBtn:hover:not(.removeBtnDisabled) {
  border-color: var(--rp-color-red, #d9534f);
  color: var(--rp-color-red, #d9534f);
}

/* 视觉上等同于禁用，但仍接收指针事件，点击时由 removeItem 拦下并在底部给出原因。 */
.removeBtnDisabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.totalBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
}

.totalInput {
  width: 120px;
  flex: 0 0 120px;
}

.totalTip {
  font-size: 0.85em;
}

.actionBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
  border-radius: 4px;
  background-image: linear-gradient(rgba(128, 128, 128, 0.08), rgba(128, 128, 128, 0.08));
}

.actionLeft {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

.readyTag {
  font-size: 0.9em;
  font-weight: 600;
}

.errorCard {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 6px 8px;
  border: 1px solid var(--rp-color-red, #d9534f);
  border-radius: 4px;
  background-image: linear-gradient(rgba(217, 83, 79, 0.12), rgba(217, 83, 79, 0.12));
  color: var(--rp-cc-status-danger-text, var(--rp-color-red, #d9534f));
  font-size: 0.9em;
}

.statusBanner {
  padding: 5px 8px;
  border-radius: 4px;
  border: 1px solid var(--rp-cc-border-subtle, rgba(128, 128, 128, 0.35));
  font-size: 0.9em;
  word-break: break-word;
}

.statusOk {
  border-color: var(--rp-color-green, #5cb85c);
  color: var(--rp-color-green, #5cb85c);
}

.statusWarn {
  border-color: var(--rp-color-orange, #f0ad4e);
  color: var(--rp-cc-status-warning-text, var(--rp-color-orange, #f0ad4e));
}

.statusErr {
  border-color: var(--rp-color-red, #d9534f);
  color: var(--rp-cc-status-danger-text, var(--rp-color-red, #d9534f));
}

.codeArea {
  flex: 1 1 240px;
  min-height: 220px;
  margin: 0;
  padding: 8px;
  font-family: monospace;
  font-size: 0.9em;
  line-height: 1.45;
  white-space: pre-wrap;
  word-break: break-word;
  overflow-y: auto;
  background-image: linear-gradient(rgba(128, 128, 128, 0.06), rgba(128, 128, 128, 0.06));
}

.importArea {
  width: 100%;
  box-sizing: border-box;
  border: 0;
  background: transparent;
  color: inherit;
  resize: vertical;
  white-space: pre;
  outline: none;
}
</style>
