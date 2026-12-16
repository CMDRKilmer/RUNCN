import type { TickerPriceInfo } from '@src/infrastructure/fio/cx';

export const DEFAULT_MAX_PREMIUM_PERCENT = 20;

export type PriceSource = 'cxob' | 'fio_ask' | 'missing';

export interface OrderBookSellOrder {
  amount: number | null;
  limit: {
    amount: number;
  };
}

export interface OrderBookSnapshot {
  currency?: { code?: string | null } | null;
  priceAverage?: { amount?: number | null } | null;
  sellingOrders: readonly OrderBookSellOrder[];
}

export interface OrderBookFillResult {
  unitPrice: number;
  totalPrice: number;
  fillableQuantity: number;
  insufficientOrderBook: boolean;
}

export interface PurchasePricingItem {
  ticker: string;
  quantity: number;
  unitPrice: number | null;
  totalPrice: number | null;
  referenceAverage: number | null;
  priceAverage: number | null;
  vwap7d: number | null;
  premiumPercent: number | null;
  priceSource: PriceSource;
  averageSource: string | null;
  fillableQuantity: number | null;
  insufficientOrderBook: boolean;
  isHighPrice: boolean;
}

export interface PurchasePricingSummary {
  currency: string | null;
  highPriceThresholdPercent: number;
  totalEstimatedCost: number | null;
  requiresPriceConfirmation: boolean;
  items: PurchasePricingItem[];
  highPriceItems: PurchasePricingItem[];
}

export interface EvaluatePurchasePricingInput {
  materials: Readonly<Record<string, number>>;
  exchangeCode: string | undefined;
  maxPremiumPercent?: number;
  currency?: string | null;
  getOrderBook?: (ticker: string, exchangeCode: string) => OrderBookSnapshot | undefined;
  getFioPrice?: (exchangeCode: string, ticker: string) => TickerPriceInfo | undefined;
  getFallbackFioPrices?: (ticker: string) => readonly TickerPriceInfo[];
}

function cleanNumber(value: number): number {
  return Number(value.toPrecision(12));
}

function positiveFinite(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function averageOfPositive(values: readonly (number | null | undefined)[]): number | null {
  let sum = 0;
  let count = 0;
  for (const value of values) {
    const positive = positiveFinite(value);
    if (positive !== null) {
      sum += positive;
      count += 1;
    }
  }
  return count > 0 ? cleanNumber(sum / count) : null;
}

// Walks CXOB selling orders from lowest price up, supporting infinite MM orders (amount === null).
export function estimateOrderBookFill(
  sellingOrders: readonly OrderBookSellOrder[],
  quantity: number,
): OrderBookFillResult | undefined {
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return undefined;
  }

  const validOrders: OrderBookSellOrder[] = [];
  for (const order of sellingOrders) {
    const price = order.limit.amount;
    if (!Number.isFinite(price) || price <= 0) {
      continue;
    }
    if (
      order.amount !== null &&
      (typeof order.amount !== 'number' || !Number.isFinite(order.amount) || order.amount <= 0)
    ) {
      continue;
    }
    validOrders.push(order);
  }
  if (validOrders.length === 0) {
    return undefined;
  }

  validOrders.sort((a, b) => a.limit.amount - b.limit.amount);

  let remaining = quantity;
  let fillableQuantity = 0;
  let totalPrice = 0;

  for (const order of validOrders) {
    if (remaining <= 0) {
      break;
    }
    const take = order.amount === null ? remaining : Math.min(remaining, order.amount);
    if (take <= 0) {
      continue;
    }
    totalPrice += take * order.limit.amount;
    fillableQuantity += take;
    remaining -= take;
  }

  if (fillableQuantity <= 0) {
    return undefined;
  }

  return {
    unitPrice: cleanNumber(totalPrice / fillableQuantity),
    totalPrice: cleanNumber(totalPrice),
    fillableQuantity,
    insufficientOrderBook: fillableQuantity < quantity,
  };
}

// Resolves reference average price preferring local exchange PriceAverage, then VWAP7D, then fallbacks.
export function resolveReferenceAverage(input: {
  exchangeFio?: TickerPriceInfo;
  universeFio?: TickerPriceInfo;
  fallbackFioList?: readonly TickerPriceInfo[];
  orderBook?: OrderBookSnapshot;
}): {
  referenceAverage: number | null;
  priceAverage: number | null;
  vwap7d: number | null;
  averageSource: string | null;
} {
  const localPriceAverage = positiveFinite(input.exchangeFio?.PriceAverage);
  const localVwap7d = positiveFinite(input.exchangeFio?.VWAP7D);
  const cxobPriceAverage = positiveFinite(input.orderBook?.priceAverage?.amount);
  const universePriceAverage =
    positiveFinite(input.universeFio?.PriceAverage) ??
    averageOfPositive((input.fallbackFioList ?? []).map(x => x.PriceAverage));
  const universeVwap7d =
    positiveFinite(input.universeFio?.VWAP7D) ??
    averageOfPositive((input.fallbackFioList ?? []).map(x => x.VWAP7D));

  const priceAverage = localPriceAverage ?? cxobPriceAverage ?? universePriceAverage;
  const vwap7d = localVwap7d ?? universeVwap7d;

  if (localPriceAverage !== null) {
    return {
      referenceAverage: localPriceAverage,
      priceAverage,
      vwap7d,
      averageSource: 'fio_price_average',
    };
  }
  if (localVwap7d !== null) {
    return {
      referenceAverage: localVwap7d,
      priceAverage,
      vwap7d,
      averageSource: 'fio_vwap7d',
    };
  }
  if (cxobPriceAverage !== null) {
    return {
      referenceAverage: cxobPriceAverage,
      priceAverage,
      vwap7d,
      averageSource: 'cxob_price_average',
    };
  }
  if (universePriceAverage !== null) {
    return {
      referenceAverage: universePriceAverage,
      priceAverage,
      vwap7d,
      averageSource: 'universe_price_average',
    };
  }
  if (universeVwap7d !== null) {
    return {
      referenceAverage: universeVwap7d,
      priceAverage,
      vwap7d,
      averageSource: 'universe_vwap7d',
    };
  }
  return {
    referenceAverage: null,
    priceAverage: null,
    vwap7d: null,
    averageSource: null,
  };
}

// Evaluates estimated cost, reference average, and high-price flags for a material purchase map.
export function evaluatePurchasePricing(
  input: EvaluatePurchasePricingInput,
): PurchasePricingSummary {
  const highPriceThresholdPercent = input.maxPremiumPercent ?? DEFAULT_MAX_PREMIUM_PERCENT;
  const normalizedExchange =
    input.exchangeCode !== undefined && input.exchangeCode.trim().length > 0
      ? input.exchangeCode.trim().toUpperCase()
      : undefined;

  let currency: string | null =
    input.currency !== undefined && input.currency !== null && input.currency.trim().length > 0
      ? input.currency.trim().toUpperCase()
      : null;

  const items: PurchasePricingItem[] = [];

  for (const [rawTicker, rawQuantity] of Object.entries(input.materials)) {
    const ticker = rawTicker.trim().toUpperCase();
    if (ticker.length === 0 || !Number.isFinite(rawQuantity) || rawQuantity <= 0) {
      continue;
    }
    const quantity = rawQuantity;

    const orderBook =
      normalizedExchange !== undefined
        ? input.getOrderBook?.(ticker, normalizedExchange)
        : undefined;
    const bookCurrency = orderBook?.currency?.code;
    if (currency === null && typeof bookCurrency === 'string' && bookCurrency.trim().length > 0) {
      currency = bookCurrency.trim().toUpperCase();
    }

    const exchangeFio =
      normalizedExchange !== undefined
        ? input.getFioPrice?.(normalizedExchange, ticker)
        : undefined;
    const universeFio = input.getFioPrice?.('UNIVERSE', ticker);
    const fallbackFioList = input.getFallbackFioPrices?.(ticker);

    let unitPrice: number | null = null;
    let totalPrice: number | null = null;
    let priceSource: PriceSource = 'missing';
    let fillableQuantity: number | null = null;
    let insufficientOrderBook = false;

    const fill =
      orderBook !== undefined
        ? estimateOrderBookFill(orderBook.sellingOrders, quantity)
        : undefined;
    if (fill !== undefined) {
      unitPrice = fill.unitPrice;
      totalPrice = fill.totalPrice;
      priceSource = 'cxob';
      fillableQuantity = fill.fillableQuantity;
      insufficientOrderBook = fill.insufficientOrderBook;
    } else {
      const fioAsk = positiveFinite(exchangeFio?.Ask);
      if (fioAsk !== null) {
        unitPrice = cleanNumber(fioAsk);
        totalPrice = cleanNumber(fioAsk * quantity);
        priceSource = 'fio_ask';
      }
    }

    const { referenceAverage, priceAverage, vwap7d, averageSource } = resolveReferenceAverage({
      exchangeFio,
      universeFio,
      fallbackFioList,
      orderBook,
    });

    const premiumPercent =
      unitPrice !== null && referenceAverage !== null && referenceAverage > 0
        ? cleanNumber(((unitPrice - referenceAverage) / referenceAverage) * 100)
        : null;
    const isHighPrice = premiumPercent !== null && premiumPercent > highPriceThresholdPercent;

    items.push({
      ticker,
      quantity,
      unitPrice,
      totalPrice,
      referenceAverage,
      priceAverage,
      vwap7d,
      premiumPercent,
      priceSource,
      averageSource,
      fillableQuantity,
      insufficientOrderBook,
      isHighPrice,
    });
  }

  let totalEstimatedCost: number | null = 0;
  for (const item of items) {
    if (item.totalPrice === null) {
      totalEstimatedCost = null;
      break;
    }
    totalEstimatedCost += item.totalPrice;
  }
  if (totalEstimatedCost !== null) {
    totalEstimatedCost = cleanNumber(totalEstimatedCost);
  }

  const highPriceItems = items.filter(x => x.isHighPrice);

  return {
    currency,
    highPriceThresholdPercent,
    totalEstimatedCost,
    requiresPriceConfirmation: highPriceItems.length > 0,
    items,
    highPriceItems,
  };
}
