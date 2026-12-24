import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TickerPriceInfo } from '@src/infrastructure/fio/cx';
import type { ActionStep } from '@src/features/XIT/ACT/shared-types';

const mockCxStore = vi.hoisted(() => ({
  fetched: true,
  prices: new Map<string, Map<string, TickerPriceInfo>>(),
}));

vi.mock('@src/infrastructure/fio/cx', () => ({
  cxStore: mockCxStore,
}));

const mockCxob = vi.hoisted(() => new Map<string, PrunApi.CXBroker>());

vi.mock('@src/infrastructure/prun-api/data/cxob', () => ({
  cxobStore: {
    getByTicker: (ticker: string) => mockCxob.get(ticker),
  },
}));

import {
  askVs7DDeviation,
  fillAmount,
  sortByAskVs7DDeviation,
  sortPreviewStepsByDeviation,
} from '@src/features/XIT/ACT/actions/cx-buy/utils';

function setPrices(
  entries: Array<{ exchange: string; ticker: string; ask?: number | null; vwap7d?: number | null }>,
) {
  mockCxStore.fetched = true;
  mockCxStore.prices = new Map();
  for (const entry of entries) {
    let exchangeMap = mockCxStore.prices.get(entry.exchange);
    if (!exchangeMap) {
      exchangeMap = new Map();
      mockCxStore.prices.set(entry.exchange, exchangeMap);
    }
    exchangeMap.set(entry.ticker, {
      ExchangeCode: entry.exchange,
      MaterialTicker: entry.ticker,
      Ask: entry.ask,
      VWAP7D: entry.vwap7d,
    });
  }
}

interface TestBuyStep extends ActionStep {
  type: 'CXPO_BUY';
  exchange: string;
  ticker: string;
  amount?: number;
  priceLimit?: number;
  allowUnfilled?: boolean;
}

describe('XIT/ACT cx-buy deviation sorting', () => {
  beforeEach(() => {
    mockCxob.clear();
    setPrices([
      { exchange: 'NC1', ticker: 'RAT', ask: 105, vwap7d: 100 }, // +5%
      { exchange: 'NC1', ticker: 'DW', ask: 130, vwap7d: 100 }, // +30%
      { exchange: 'NC1', ticker: 'OVE', ask: 90, vwap7d: 100 }, // -10%
      { exchange: 'NC1', ticker: 'TIE1', ask: 110, vwap7d: 100 }, // +10%
      { exchange: 'NC1', ticker: 'TIE2', ask: 220, vwap7d: 200 }, // +10%
      { exchange: 'NC1', ticker: 'ZERO', ask: 100, vwap7d: 0 }, // undefined
      { exchange: 'AI1', ticker: 'FE', ask: 95, vwap7d: 100 }, // -5%
      { exchange: 'AI1', ticker: 'AL', ask: 150, vwap7d: 100 }, // +50%
      { exchange: 'UNIVERSE', ticker: 'MISSING', ask: 200, vwap7d: 100 },
    ]);
  });

  it('computes ask deviation strictly from the requested exchange', () => {
    expect(askVs7DDeviation('dw', ' nc1 ')).toBeCloseTo(0.3);
    expect(askVs7DDeviation('OVE', 'NC1')).toBeCloseTo(-0.1);
    expect(askVs7DDeviation('ZERO', 'NC1')).toBeUndefined();
    // 不回退到 UNIVERSE 或其他交易所
    expect(askVs7DDeviation('MISSING', 'NC1')).toBeUndefined();
    expect(askVs7DDeviation('AL', 'NC1')).toBeUndefined();

    mockCxStore.fetched = false;
    expect(askVs7DDeviation('DW', 'NC1')).toBeUndefined();
  });

  it('sorts tickers by Ask vs 7D deviation descending with missing data last', () => {
    const input = ['OVE', 'MISSING', 'RAT', 'TIE1', 'ZERO', 'DW', 'TIE2'];
    const sorted = sortByAskVs7DDeviation(input, 'NC1');

    expect(sorted).toEqual(['DW', 'TIE1', 'TIE2', 'RAT', 'OVE', 'MISSING', 'ZERO']);
    expect(input).toEqual(['OVE', 'MISSING', 'RAT', 'TIE1', 'ZERO', 'DW', 'TIE2']);
  });

  it('sorts only contiguous same-exchange CXPO_BUY steps for preview without mutating input', () => {
    const steps: Array<TestBuyStep | ActionStep> = [
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'RAT' },
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'MISSING' },
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'DW' },
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'OVE' },
      { type: 'CXPO_BUY', exchange: 'AI1', ticker: 'FE' },
      { type: 'CXPO_BUY', exchange: 'AI1', ticker: 'AL' },
      { type: 'MTRA_TRANSFER' },
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'OVE' },
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'DW' },
    ];
    const snapshot = steps.map(s => ({ ...s }));

    const preview = sortPreviewStepsByDeviation(steps);

    expect(
      preview.map(s =>
        s.type === 'CXPO_BUY'
          ? `${(s as TestBuyStep).exchange}:${(s as TestBuyStep).ticker}`
          : s.type,
      ),
    ).toEqual([
      'NC1:DW',
      'NC1:RAT',
      'NC1:OVE',
      'NC1:MISSING',
      'AI1:AL',
      'AI1:FE',
      'MTRA_TRANSFER',
      'NC1:DW',
      'NC1:OVE',
    ]);
    // 不修改原始 steps 数组，确保实际执行顺序不受影响
    expect(steps).toEqual(snapshot);
  });

  it('uses live cxob order book fill price when available so preview sort matches displayed deviation', () => {
    // FIO cached Ask has RAT at +5% and DW at +30%, but live order book puts RAT at +60% and DW at +10%.
    mockCxob.set('RAT.NC1', {
      sellingOrders: [{ amount: 100, limit: { amount: 160, currency: 'NCC' } }],
    } as PrunApi.CXBroker);
    mockCxob.set('DW.NC1', {
      sellingOrders: [{ amount: 100, limit: { amount: 110, currency: 'NCC' } }],
    } as PrunApi.CXBroker);

    const steps: TestBuyStep[] = [
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'DW', amount: 10, priceLimit: Infinity },
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'RAT', amount: 10, priceLimit: Infinity },
    ];

    const preview = sortPreviewStepsByDeviation(steps);
    expect(preview.map(s => s.ticker)).toEqual(['RAT', 'DW']);
  });

  it('uses step priceLimit when allowUnfilled is true even if order book can fill completely', () => {
    mockCxob.set('RAT.NC1', {
      sellingOrders: [{ amount: 100, limit: { amount: 110, currency: 'NCC' } }],
    } as PrunApi.CXBroker);
    mockCxob.set('DW.NC1', {
      sellingOrders: [{ amount: 100, limit: { amount: 130, currency: 'NCC' } }],
    } as PrunApi.CXBroker);

    const steps: TestBuyStep[] = [
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'DW', amount: 10, priceLimit: Infinity },
      {
        type: 'CXPO_BUY',
        exchange: 'NC1',
        ticker: 'RAT',
        amount: 10,
        priceLimit: 150,
        allowUnfilled: true,
      },
    ];

    const preview = sortPreviewStepsByDeviation(steps);
    expect(preview.map(s => s.ticker)).toEqual(['RAT', 'DW']);
  });

  it('falls back to cached FIO Ask instead of user priceLimit when cxob data is missing', () => {
    // RAT has FIO Ask +5% (105/100) and DW has FIO Ask +30% (130/100).
    // Even with a finite priceLimit of 150 on RAT, without cxob data and allowUnfilled=false,
    // preview should sort using cached FIO Ask (DW before RAT).
    const steps: TestBuyStep[] = [
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'RAT', amount: 10, priceLimit: 150 },
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'DW', amount: 10, priceLimit: Infinity },
    ];

    const preview = sortPreviewStepsByDeviation(steps);
    expect(preview.map(s => s.ticker)).toEqual(['DW', 'RAT']);
  });

  it('falls back to cached FIO Ask when order book is empty or fills zero units', () => {
    // DW has FIO Ask +30% with empty sellingOrders (fillAmount returns amount=0, priceLimit=0).
    // RAT has live selling order at +10%. DW should still fall back to +30% and rank before RAT.
    mockCxob.set('DW.NC1', {
      sellingOrders: [],
    } as unknown as PrunApi.CXBroker);
    mockCxob.set('RAT.NC1', {
      sellingOrders: [{ amount: 100, limit: { amount: 110, currency: 'NCC' } }],
    } as PrunApi.CXBroker);

    const steps: TestBuyStep[] = [
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'RAT', amount: 10, priceLimit: Infinity },
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'DW', amount: 10, priceLimit: Infinity },
    ];

    const preview = sortPreviewStepsByDeviation(steps);
    expect(preview.map(s => s.ticker)).toEqual(['DW', 'RAT']);
  });

  it('prefers an explicit orderBook argument over cxobStore', () => {
    mockCxob.set('RAT.NC1', {
      sellingOrders: [{ amount: 100, limit: { amount: 999, currency: 'NCC' } }],
    } as PrunApi.CXBroker);
    const freshBroker = {
      sellingOrders: [{ amount: 5, limit: { amount: 120, currency: 'NCC' } }],
    } as PrunApi.CXBroker;

    expect(fillAmount('MISSING.NC1', 5, Infinity, freshBroker)).toEqual({
      amount: 5,
      priceLimit: 120,
      cost: 600,
    });
    expect(fillAmount('RAT.NC1', 5, Infinity, freshBroker)).toEqual({
      amount: 5,
      priceLimit: 120,
      cost: 600,
    });
  });

  it('uses getOrderBook lookup in sortPreviewStepsByDeviation before falling back to cxobStore', () => {
    mockCxob.set('RAT.NC1', {
      sellingOrders: [{ amount: 100, limit: { amount: 105, currency: 'NCC' } }],
    } as PrunApi.CXBroker);
    mockCxob.set('DW.NC1', {
      sellingOrders: [{ amount: 100, limit: { amount: 130, currency: 'NCC' } }],
    } as PrunApi.CXBroker);

    const freshBooks = new Map<string, PrunApi.CXBroker>([
      [
        'RAT.NC1',
        {
          sellingOrders: [{ amount: 100, limit: { amount: 180, currency: 'NCC' } }],
        } as PrunApi.CXBroker,
      ],
    ]);

    const steps: TestBuyStep[] = [
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'DW', amount: 10, priceLimit: Infinity },
      { type: 'CXPO_BUY', exchange: 'NC1', ticker: 'RAT', amount: 10, priceLimit: Infinity },
    ];

    // Without lookup: DW (+30%) > RAT (+5%). With lookup: fresh RAT (+80%) > fallback DW (+30%).
    expect(sortPreviewStepsByDeviation(steps).map(s => s.ticker)).toEqual(['DW', 'RAT']);
    expect(
      sortPreviewStepsByDeviation(steps, cxTicker => freshBooks.get(cxTicker)).map(s => s.ticker),
    ).toEqual(['RAT', 'DW']);
  });
});
