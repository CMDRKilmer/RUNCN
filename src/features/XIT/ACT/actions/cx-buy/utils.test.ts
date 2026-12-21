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

vi.mock('@src/infrastructure/prun-api/data/cxob', () => ({
  cxobStore: {
    getByTicker: () => undefined,
  },
}));

import {
  askVs7DDeviation,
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
}

describe('XIT/ACT cx-buy deviation sorting', () => {
  beforeEach(() => {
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
});
