// XIT GOVH 的本地价格源：只读游戏订单簿 cxobStore 的实时买一价，零外部请求。
// 与 BPC/BMAT/CBUY 完全同一套机制：直接复用 bp-utils.computeComponents()
// （内部 readBuyPrice 聚合同价位挂单量、跳过 amount<=0 的价位），从 bestPrice /
// bestExchange 取全市场最低有量价。无报价返回 undefined，由面板显示「—」；
// 不提供手填覆盖，不回退 FIO / Prunplanner。

import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';
import {
  computeComponents,
  type BpcExchange,
  type BpcMaterialNeed,
} from '@src/features/XIT/BPC/bp-utils';

// 与 BPC/BMAT/CBUY 一致的 4 个玩家 CX 交易所。
export const GOVH_EXCHANGES: BpcExchange[] = [
  { code: 'AI1', currency: 'AIC' },
  { code: 'CI1', currency: 'CIS' },
  { code: 'IC1', currency: 'ICA' },
  { code: 'NC1', currency: 'NCC' },
];

export interface GovhPrice {
  price: number;
  exchange: string;
}

// 读取全部物料的全市场最低有量价（1:1 口径，不换算汇率）。
// 价格口径由 BPC 的 computeComponents / readBuyPrice 唯一决定，GOVH 只做映射。
export function readPrices(tickers: readonly string[]): Record<string, GovhPrice> {
  const needs: BpcMaterialNeed[] = tickers.map(ticker => ({
    ticker,
    name: ticker,
    amount: 1,
  }));
  const components = computeComponents(needs, GOVH_EXCHANGES);
  const result: Record<string, GovhPrice> = {};
  for (const component of components) {
    if (
      component.bestPrice !== undefined &&
      component.bestPrice > 0 &&
      component.bestExchange !== undefined
    ) {
      result[component.ticker] = {
        price: component.bestPrice,
        exchange: component.bestExchange,
      };
    }
  }
  return result;
}

// 已投递过的订单簿请求，避免切回面板 / 命中快照缓存时重复请求。
const subscribed = new Set<string>();
const inFlight = new Set<string>();

const PRICE_CONCURRENCY = 6;
const PRICE_TIMEOUT_MS = 5000;

// 某个「物料.交易所」的本地订单簿是否已就绪（与 closeWhen 同一判据）。
// 粒度必须是「物料 × 交易所」：只看物料的话，DW.AI1 一有缓存就会跳过后面的
// CI1 / IC1 / NC1，readPrices 永远看不到更便宜的市场，求解的选料与成本对照
// 会一直建立在贵价市场上（PR #60 审查 P2）。
function isBookReady(key: string): boolean {
  return cxobStore.getByTicker(key) !== undefined;
}

// 尚未收到 COMEX_BROKER_DATA 的「物料 × 交易所」盘口数。
// 空盘口收到报文后同样会入库（sellingOrders 为空数组），所以 undefined 严格表示「未到达」。
export function countPendingBooks(tickers: readonly string[]): number {
  let pending = 0;
  for (const ticker of tickers) {
    for (const exchange of GOVH_EXCHANGES) {
      if (!isBookReady(`${ticker}.${exchange.code}`)) {
        pending++;
      }
    }
  }
  return pending;
}

// 为缺失报价的物料直接走 WebSocket 拉取本地订单簿。
// 6 并发，避免几十个请求一起压上去；force=true（「更新价格」）清空去重表，
// 给仍空着的市场一次重试机会。
export async function subscribePrices(
  tickers: readonly string[],
  isDisposed: () => boolean,
  force = false,
): Promise<void> {
  if (force) {
    subscribed.clear();
  }
  // 先补「四个市场一个都没有」的物料，让面板上的单价尽快出数；
  // 再补「只缺部分市场」的，避免为了比价把首屏拖慢。
  const noBook: string[] = [];
  const partial: string[] = [];
  for (const ticker of tickers) {
    const missing = GOVH_EXCHANGES.map(exchange => `${ticker}.${exchange.code}`).filter(
      key => !isBookReady(key) && !subscribed.has(key) && !inFlight.has(key),
    );
    if (missing.length === 0) {
      continue;
    }
    if (missing.length === GOVH_EXCHANGES.length) {
      noBook.push(...missing);
    } else {
      partial.push(...missing);
    }
  }
  const pending = [...noBook, ...partial];
  if (pending.length === 0) {
    return;
  }
  for (const key of pending) {
    inFlight.add(key);
  }
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < pending.length) {
      const key = pending[nextIndex++]!;
      if (isDisposed()) {
        continue;
      }
      inFlight.delete(key);
      subscribed.add(key);
      try {
        await socketGetBrokerData(key, PRICE_TIMEOUT_MS);
      } catch {
        // 网络失败时保留“已尝试”记录；手动「更新价格」会清空去重表后重试。
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PRICE_CONCURRENCY, pending.length) }, worker));
  } finally {
    // 面板卸载时可能有排队但未发出的 key；清掉在途标记，下次打开还能再取。
    for (const key of pending) {
      inFlight.delete(key);
    }
  }
}
