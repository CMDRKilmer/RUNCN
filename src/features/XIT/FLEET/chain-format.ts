import {
  estimateOrderBookFill,
  type OrderBookSnapshot,
} from '@src/features/advanced/mcp-bridge/fleet-pricing';
import type { DispatchShip } from './utils';

export interface MarketBillCost {
  cost: number | undefined;
  marketLimits: Record<string, number>;
}

function normalizePurchaseBill(record: Readonly<Record<string, number>>): Map<string, number> {
  const bill = new Map<string, number>();
  for (const [rawTicker, amount] of Object.entries(record)) {
    if (!Number.isFinite(amount) || amount <= 0) {
      continue;
    }
    const ticker = rawTicker.trim().toUpperCase();
    if (!ticker) {
      continue;
    }
    bill.set(ticker, (bill.get(ticker) ?? 0) + amount);
  }
  return bill;
}

/**
 * 提取采购清单中需要拉取实时盘口的 `TICKER.EXCHANGE` 去重列表（与 `estimateMarketBillCost` 同口径）。
 */
export function purchaseBillOrderBookKeys(
  record: Readonly<Record<string, number>>,
  exchangeCode: string,
): string[] {
  const code = exchangeCode.trim().toUpperCase();
  if (!code) {
    return [];
  }
  return [...normalizePurchaseBill(record).keys()].map(ticker => `${ticker}.${code}`);
}

/**
 * 按指定交易所的实时盘口卖单（cxobStore）逐档估算采购金额，并记录盘口不足/无卖单缺口。
 * - `book === undefined` 视为盘口数据尚未到达，不计入 `marketLimits`（与 loopStartup 一致）。
 * - `book` 已到达但卖单不足或为空时，有货部分计入 `cost`，缺口记入 `marketLimits`。
 * - 若没有任何有效卖单可成交（含全部未加载或全部无卖单），`cost` 为 `undefined`（显示 `--`）。
 */
export function estimateMarketBillCost(
  record: Readonly<Record<string, number>>,
  exchangeCode: string,
  getOrderBook: (ticker: string, exchangeCode: string) => OrderBookSnapshot | undefined,
): MarketBillCost {
  const code = exchangeCode.trim().toUpperCase();
  const bill = normalizePurchaseBill(record);
  if (bill.size === 0) {
    return { cost: 0, marketLimits: {} };
  }
  if (!code) {
    return { cost: undefined, marketLimits: {} };
  }

  const marketLimits: Record<string, number> = {};
  let total = 0;
  let hasPricedItem = false;

  for (const [ticker, amount] of bill) {
    const book = getOrderBook(ticker, code);
    if (book === undefined) {
      continue;
    }
    const fill = estimateOrderBookFill(book.sellingOrders, amount);
    if (fill === undefined) {
      marketLimits[ticker] = amount;
      continue;
    }
    total += fill.totalPrice;
    hasPricedItem = true;
    if (fill.insufficientOrderBook) {
      marketLimits[ticker] = amount - fill.fillableQuantity;
    }
  }

  return {
    cost: hasPricedItem ? Number(total.toPrecision(12)) : undefined,
    marketLimits,
  };
}

export function shipLabel(entry: DispatchShip) {
  return entry.ship.name ?? entry.ship.registration;
}

export function formatFlightDuration(ms: number): string {
  if (ms <= 0) {
    return '--';
  }
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  if (days > 0) {
    return `${days}天 ${hours}小时 ${minutes}分钟`;
  }
  if (hours > 0) {
    return `${hours}小时 ${minutes}分钟 ${seconds}秒`;
  }
  if (minutes > 0) {
    return `${minutes}分钟 ${seconds}秒`;
  }
  return `${seconds}秒`;
}
