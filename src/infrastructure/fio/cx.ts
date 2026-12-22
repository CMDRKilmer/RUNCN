import { userData } from '@src/store/user-data';
import dayjs from 'dayjs';
import { isPresent } from 'ts-extras';

const updateInterval = dayjs.duration(15, 'minutes').asMilliseconds();
// 单个来源的请求 + 响应体读取上限。allSettled 会等所有输入结束，
// 没有超时的话，一个卡住的来源会连带阻塞另一个已经成功的结果写入。
const fetchTimeout = dayjs.duration(20, 'seconds').asMilliseconds();

// 两路行情字段互补，各自独立失败：
// 1) FIO /exchange/all —— Ask / Bid / Supply / Demand / PriceAverage 是实时的，
//    但不含 VWAP7D / VWAP30D / Traded7D / Traded30D 这些历史字段；
// 2) refined-prun/refined-prices 静态快照 —— 历史字段齐全，但依赖上游定时抓取，
//    会静默停在几天前（2026-12-04 实测停更 20 小时），只用它算实时价会误导。
// 合并规则：实时字段优先取 FIO，历史字段保留快照，缺什么补什么。
const livePriceUrls = ['https://rest.fnar.net/exchange/all'];
const snapshotPriceUrls = [
  'https://refined-prun.github.io/refined-prices/all.json',
  'https://cdn.jsdelivr.net/gh/refined-prun/refined-prices@main/all.json',
];

interface PriceSource {
  list: TickerPriceInfo[];
}

async function fetchPriceSource(urls: string[]): Promise<PriceSource> {
  let lastError: unknown;
  for (const url of urls) {
    // 超时必须覆盖到 response.json()：只给 fetch 设超时，响应体迟迟不结束时
    // 仍会挂住。AbortSignal 同时作用于请求与响应体读取。
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fetchTimeout);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) {
        throw new Error(`HTTP error! status: ${response.status}`);
      }
      const list = (await response.json()) as TickerPriceInfo[];
      return { list };
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError;
}

function sourceKey(info: TickerPriceInfo) {
  return `${info.ExchangeCode}|${info.MaterialTicker}`;
}

/**
 * 实时字段的合并：只在 FIO 字段缺失（undefined）时回退快照，
 * 显式 null 必须保留 —— FIO 用它表示「当前无报价」，回退旧价会让
 * getPrice 的 ASK/BID 模式返回过期价格。
 */
function liveField<T>(live: T | null | undefined, fallback: T | null | undefined) {
  return live === undefined ? fallback : live;
}

/**
 * 合并两路行情：FIO 的实时字段覆盖快照，快照独有的历史字段保留。
 * VWAP7D / VWAP30D 定价依赖这些历史字段，缺了会退化成 0（getPrice 里是 `?? 0`）。
 */
function mergePriceSources(snapshot: PriceSource | undefined, live: PriceSource | undefined) {
  const map = new Map<string, TickerPriceInfo>();
  for (const info of snapshot?.list ?? []) {
    map.set(sourceKey(info), { ...info });
  }
  for (const info of live?.list ?? []) {
    const key = sourceKey(info);
    const base = map.get(key);
    if (base === undefined) {
      map.set(key, { ...info });
      continue;
    }
    map.set(key, {
      ...base,
      Ask: liveField(info.Ask, base.Ask),
      AskCount: liveField(info.AskCount, base.AskCount),
      Bid: liveField(info.Bid, base.Bid),
      BidCount: liveField(info.BidCount, base.BidCount),
      Supply: liveField(info.Supply, base.Supply),
      Demand: liveField(info.Demand, base.Demand),
      MMBuy: liveField(info.MMBuy, base.MMBuy),
      MMSell: liveField(info.MMSell, base.MMSell),
      PriceAverage: liveField(info.PriceAverage, base.PriceAverage),
      // 价格取的是 FIO 的实时值。FIO 响应不提供采集时间（HTTP Date /
      // last-modified 只是响应生成时间），所以这里留「时间未知」，
      // 让浮窗回退到本地抓取时间；不能沿用快照的旧采集时间。
      Timestamp: undefined,
    });
  }
  return [...map.values()];
}

export async function fetchPrices() {
  setTimeout(fetchPrices, updateInterval);

  try {
    const [liveResult, snapshotResult] = await Promise.allSettled([
      fetchPriceSource(livePriceUrls),
      fetchPriceSource(snapshotPriceUrls),
    ]);
    const live = liveResult.status === 'fulfilled' ? liveResult.value : undefined;
    const snapshot = snapshotResult.status === 'fulfilled' ? snapshotResult.value : undefined;
    if (live === undefined && snapshot === undefined) {
      throw new Error('all price sources failed');
    }
    const tickersInfo = mergePriceSources(snapshot, live);

    const prices = new Map<string, CXPriceInfo>();
    const tickers = new Set<string>();
    for (const tickerInfo of tickersInfo) {
      const code = tickerInfo.ExchangeCode;
      let cxPrices = prices.get(code);
      if (!cxPrices) {
        cxPrices = new Map<string, TickerPriceInfo>();
        prices.set(code, cxPrices);
      }
      const ticker = tickerInfo.MaterialTicker;
      cxPrices.set(ticker, tickerInfo);
      tickers.add(ticker);
    }

    const universe = new Map<string, TickerPriceInfo>();
    prices.set('UNIVERSE', universe);
    for (const ticker of tickers.values()) {
      const tickerInfos = Array.from(prices.values()).map(x => x.get(ticker));
      const tickerInfo: TickerPriceInfo = {
        MaterialTicker: ticker,
        ExchangeCode: 'UNIVERSE',
        MMBuy: weightedAverage(tickerInfos, x => x.MMBuy),
        MMSell: weightedAverage(tickerInfos, x => x.MMSell),
        PriceAverage: weightedAverage(tickerInfos, x => x.PriceAverage),
        Ask: weightedAverage(tickerInfos, x => x.Ask),
        Bid: weightedAverage(tickerInfos, x => x.Bid),
        VWAP7D: weightedAverage(
          tickerInfos,
          x => x.VWAP7D,
          x => x.Traded7D,
        ),
        VWAP30D: weightedAverage(
          tickerInfos,
          x => x.VWAP30D,
          x => x.Traded30D,
        ),
      };
      universe.set(ticker, tickerInfo);
    }

    cxStore.age = Date.now();
    cxStore.prices = prices;
    cxStore.fetched = true;
  } catch (error) {
    console.warn('Failed to fetch CX prices:', error);
  }
}

export interface TickerPriceInfo {
  MaterialTicker: string;
  ExchangeCode: string;
  MMBuy?: number | null;
  MMSell?: number | null;
  PriceAverage?: number | null;
  AskCount?: number | null;
  Ask?: number | null;
  Supply?: number | null;
  BidCount?: number | null;
  Bid?: number | null;
  Demand?: number | null;
  VWAP7D?: number | null;
  Traded7D?: number | null;
  AverageTraded7D?: number | null;
  VWAP30D?: number | null;
  Traded30D?: number | null;
  AverageTraded30D?: number | null;
  /**
   * 这份行情数据本身的采集时间（ISO 字符串），由 refined-prices 写入。
   * 注意它和本地拉取时间不是一回事：上游抓取可能停摆，数据可能是几天前的。
   */
  Timestamp?: string | null;
}

type CXPriceInfo = Map<string, TickerPriceInfo>;
type Prices = Map<string, CXPriceInfo>;

function weightedAverage<T>(
  items: (T | undefined)[],
  value: (info: T) => number | undefined | null,
  weight?: (info: T) => number | undefined | null,
) {
  let sum: number | null = null;
  let weights: number | null = null;
  for (const item of items) {
    if (item === undefined) {
      continue;
    }

    const itemValue = value(item);
    const itemWeight = weight ? weight(item) : 1;
    if (!isPresent(itemValue) || !isPresent(itemWeight)) {
      continue;
    }

    sum = (sum ?? 0) + itemValue * itemWeight;
    weights = (weights ?? 0) + itemWeight;
  }

  if (!isPresent(sum) || !isPresent(weights)) {
    return null;
  }

  return sum / weights;
}

const ignored = computed(() => new Set(userData.settings.financial.ignoredMaterials.split(',')));
const mmMaterials = computed(() => new Set(userData.settings.financial.mmMaterials.split(',')));

export function getPrice(ticker?: string | null, exchangeCode?: string | null) {
  if (!ticker) {
    return undefined;
  }

  const upper = ticker.toUpperCase();
  if (ignored.value.has(upper)) {
    return 0;
  }

  if (!cxStore.fetched) {
    return undefined;
  }

  const pricing = userData.settings.pricing;
  const targetExchange =
    exchangeCode == null ? pricing.exchange : exchangeCode.trim().toUpperCase();
  if (!targetExchange) {
    return undefined;
  }
  const exchange = cxStore.prices.get(targetExchange);
  if (!exchange) {
    return undefined;
  }

  if (mmMaterials.value.has(upper)) {
    return exchange.get(ticker)?.MMBuy ?? 0;
  }

  const tickerInfo = exchange.get(ticker);
  if (!tickerInfo) {
    return 0;
  }

  switch (pricing.method) {
    case 'ASK':
      return tickerInfo.Ask ?? 0;
    case 'BID':
      return tickerInfo.Bid ?? 0;
    case 'AVG':
      return tickerInfo.PriceAverage ?? 0;
    case 'VWAP7D':
      return tickerInfo.VWAP7D ?? 0;
    case 'VWAP30D':
      return tickerInfo.VWAP30D ?? 0;
    case 'DEFAULT':
      return (
        tickerInfo.VWAP7D ??
        tickerInfo.VWAP30D ??
        tickerInfo.PriceAverage ??
        tickerInfo.Ask ??
        tickerInfo.Bid ??
        0
      );
  }

  return undefined;
}

export function getMaterialPrice(material: PrunApi.Material) {
  return getPrice(material.ticker);
}

export function calcMaterialAmountPrice(amount: PrunApi.MaterialAmount) {
  const price = getMaterialPrice(amount.material);
  return price !== undefined ? price * amount.amount : undefined;
}

export function sumMaterialAmountPrice(amounts?: PrunApi.MaterialAmount[]) {
  if (!amounts) {
    return undefined;
  }
  let result = 0;
  for (const item of amounts) {
    const price = calcMaterialAmountPrice(item);
    if (price === undefined) {
      return undefined;
    }
    result += price;
  }
  return result;
}

export const cxStore = shallowReactive({
  prices: undefined! as Prices,
  age: 0,
  fetched: false,
});
