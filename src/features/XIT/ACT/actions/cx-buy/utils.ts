import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { isFiniteOrder } from '@src/core/orders';
import { cxStore, TickerPriceInfo } from '@src/infrastructure/fio/cx';
import type { ActionStep } from '@src/features/XIT/ACT/shared-types';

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
    typeof ask !== 'number' ||
    !Number.isFinite(ask) ||
    typeof average !== 'number' ||
    !Number.isFinite(average) ||
    average === 0
  ) {
    return undefined;
  }
  return (ask - average) / average;
}

function compareDeviationDesc(da: number | undefined, db: number | undefined): number {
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
}

// 按 Ask 相对对应市场 7D 均价的偏离从高到低排序（溢价最高在前），缺少数据的排在最后。
export function sortByAskVs7DDeviation(tickers: readonly string[], exchange: string) {
  return [...tickers].sort((a, b) =>
    compareDeviationDesc(askVs7DDeviation(a, exchange), askVs7DDeviation(b, exchange)),
  );
}

interface CxpoBuyPreviewStep extends ActionStep {
  type: 'CXPO_BUY';
  ticker: string;
  exchange: string;
}

function isCxpoBuyStep(step: ActionStep): step is CxpoBuyPreviewStep {
  return (
    step.type === 'CXPO_BUY' &&
    typeof (step as { ticker?: unknown }).ticker === 'string' &&
    typeof (step as { exchange?: unknown }).exchange === 'string'
  );
}

// 仅用于预览展示：将连续的同交易所 CXPO_BUY 步骤按 Ask 相对 7D 均价偏离从高到低排序，
// 缺少数据的排最后；不修改入参数组，也不改变非购买步骤或不同交易所之间的相对顺序。
export function sortPreviewStepsByDeviation<T extends ActionStep>(steps: readonly T[]): T[] {
  const result: T[] = [];
  let i = 0;
  while (i < steps.length) {
    const current = steps[i];
    if (!isCxpoBuyStep(current)) {
      result.push(current);
      i++;
      continue;
    }
    const exchange = current.exchange.trim().toUpperCase();
    let j = i + 1;
    while (j < steps.length) {
      const next = steps[j];
      if (!isCxpoBuyStep(next) || next.exchange.trim().toUpperCase() !== exchange) {
        break;
      }
      j++;
    }
    const run = steps.slice(i, j).sort((a, b) => {
      const stepA = a as unknown as CxpoBuyPreviewStep;
      const stepB = b as unknown as CxpoBuyPreviewStep;
      return compareDeviationDesc(
        askVs7DDeviation(stepA.ticker, exchange),
        askVs7DDeviation(stepB.ticker, exchange),
      );
    });
    result.push(...run);
    i = j;
  }
  return result;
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
