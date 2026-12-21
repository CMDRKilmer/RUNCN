import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { isFiniteOrder } from '@src/core/orders';
import { cxStore, TickerPriceInfo } from '@src/infrastructure/fio/cx';

// 对应市场的行情：按交易所自身的行情表取该 ticker 的数据，不回退到其他交易所或 UNIVERSE。
export function getExchangePriceInfo(
  ticker: string,
  exchange: string,
): TickerPriceInfo | undefined {
  if (!ticker || !exchange || !cxStore.fetched) {
    return undefined;
  }
  return cxStore.prices.get(exchange.trim().toUpperCase())?.get(ticker.trim().toUpperCase());
}

// Ask 相对对应市场 7D 均价的偏离比例（正数=高于均价）；缺少数据时返回 undefined。
export function askVs7DDeviation(ticker: string, exchange: string): number | undefined {
  const info = getExchangePriceInfo(ticker, exchange);
  const ask = info?.Ask;
  const average = info?.VWAP7D;
  if (
    ask === undefined ||
    ask === null ||
    average === undefined ||
    average === null ||
    average === 0
  ) {
    return undefined;
  }
  return (ask - average) / average;
}

// 按 Ask 相对对应市场 7D 均价的偏离从高到低排序（溢价最高在前），缺少数据的排在最后。
export function sortByAskVs7DDeviation(tickers: readonly string[], exchange: string) {
  return [...tickers].sort((a, b) => {
    const da = askVs7DDeviation(a, exchange);
    const db = askVs7DDeviation(b, exchange);
    if (da === undefined && db === undefined) {
      return 0;
    }
    if (da === undefined) {
      return 1;
    }
    if (db === undefined) {
      return -1;
    }
    return db - da;
  });
}

export function fillAmount(cxTicker: string, amount: number, priceLimit: number) {
  const orderBook = cxobStore.getByTicker(cxTicker);
  if (!orderBook) {
    return undefined;
  }

  const filled = {
    amount: 0,
    priceLimit: 0,
    cost: 0,
  };
  const orders = orderBook.sellingOrders.slice().sort((a, b) => a.limit.amount - b.limit.amount);
  for (const order of orders) {
    const orderPrice = order.limit.amount;
    if (priceLimit < orderPrice) {
      break;
    }
    const orderAmount = isFiniteOrder(order) ? order.amount : Infinity;
    const remaining = amount - filled.amount;
    const filledByOrder = Math.min(remaining, orderAmount);
    filled.priceLimit = orderPrice;
    filled.amount += filledByOrder;
    filled.cost += filledByOrder * orderPrice;
    if (filled.amount === amount) {
      break;
    }
  }

  return filled;
}
