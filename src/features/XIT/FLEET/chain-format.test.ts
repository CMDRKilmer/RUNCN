import { describe, expect, it } from 'vitest';
import type { OrderBookSnapshot } from '@src/features/advanced/mcp-bridge/fleet-pricing';
import { estimateMarketBillCost, purchaseBillOrderBookKeys } from './chain-format';

describe('XIT/FLEET/chain-format estimateMarketBillCost', () => {
  it('prices multi-tier and MM infinite sell orders across materials', () => {
    const books: Record<string, OrderBookSnapshot> = {
      'RAT.CI1': {
        sellingOrders: [
          { amount: 50, limit: { amount: 120 } },
          { amount: 30, limit: { amount: 100 } },
        ],
      },
      'DW.CI1': {
        sellingOrders: [{ amount: null, limit: { amount: 80 } }],
      },
    };

    const result = estimateMarketBillCost(
      { RAT: 60, DW: 10 },
      ' ci1 ',
      (ticker, exchange) => books[`${ticker}.${exchange}`],
    );

    // RAT: 30*100 + 30*120 = 6600; DW: 10*80 = 800.
    expect(result).toEqual({
      cost: 7400,
      marketLimits: {},
    });
  });

  it('counts fillable portion cost and records marketLimits when partially stocked or empty', () => {
    const books: Record<string, OrderBookSnapshot> = {
      'RAT.CI1': {
        sellingOrders: [
          { amount: 20, limit: { amount: 100 } },
          { amount: 10, limit: { amount: 130 } },
        ],
      },
      'DW.CI1': {
        sellingOrders: [],
      },
    };

    const result = estimateMarketBillCost(
      { RAT: 50, DW: 15 },
      'CI1',
      (ticker, exchange) => books[`${ticker}.${exchange}`],
    );

    // RAT fillable: 20*100 + 10*130 = 3300 (short 20); DW has no sell orders (short 15).
    expect(result).toEqual({
      cost: 3300,
      marketLimits: { RAT: 20, DW: 15 },
    });
  });

  it('returns undefined cost with marketLimits when loaded books have no valid sell orders', () => {
    const books: Record<string, OrderBookSnapshot> = {
      'RAT.NC1': {
        sellingOrders: [],
      },
      'DW.NC1': {
        sellingOrders: [
          { amount: 0, limit: { amount: 100 } },
          { amount: 10, limit: { amount: 0 } },
        ],
      },
    };

    const result = estimateMarketBillCost(
      { RAT: 12, DW: 8 },
      'NC1',
      (ticker, exchange) => books[`${ticker}.${exchange}`],
    );

    expect(result).toEqual({
      cost: undefined,
      marketLimits: { RAT: 12, DW: 8 },
    });
  });

  it('returns undefined cost without marketLimits when order books have not loaded', () => {
    const result = estimateMarketBillCost({ RAT: 10, DW: 5 }, 'IC1', () => undefined);

    expect(result).toEqual({
      cost: undefined,
      marketLimits: {},
    });
  });

  it('prices loaded materials without flagging unloaded materials as insufficient', () => {
    const books: Record<string, OrderBookSnapshot> = {
      'RAT.IC1': {
        sellingOrders: [{ amount: 20, limit: { amount: 100 } }],
      },
    };

    const result = estimateMarketBillCost(
      { RAT: 10, DW: 5 },
      'IC1',
      (ticker, exchange) => books[`${ticker}.${exchange}`],
    );

    expect(result).toEqual({
      cost: 1000,
      marketLimits: {},
    });
  });

  it('returns undefined cost without querying when exchangeCode is blank', () => {
    let called = false;
    const result = estimateMarketBillCost({ RAT: 10 }, '   ', () => {
      called = true;
      return undefined;
    });

    expect(called).toBe(false);
    expect(result).toEqual({
      cost: undefined,
      marketLimits: {},
    });
  });

  it('ignores non-positive amounts and returns 0 when none are positive', () => {
    const result = estimateMarketBillCost({ RAT: 0, DW: -3 }, 'CI1', () => ({
      sellingOrders: [],
    }));

    expect(result).toEqual({
      cost: 0,
      marketLimits: {},
    });
  });

  it('aggregates mixed-case and whitespace duplicate tickers before walking sell tiers', () => {
    const queried: string[] = [];
    const books: Record<string, OrderBookSnapshot> = {
      'RAT.IC1': {
        sellingOrders: [
          { amount: 10, limit: { amount: 100 } },
          { amount: 3, limit: { amount: 150 } },
        ],
      },
    };

    const result = estimateMarketBillCost({ ' rat ': 10, RAT: 5 }, ' ic1 ', (ticker, exchange) => {
      queried.push(`${ticker}.${exchange}`);
      return books[`${ticker}.${exchange}`];
    });

    // Aggregated RAT = 15: 10*100 + 3*150 = 1450 (short 2).
    // Without aggregation, RAT=10 and RAT=5 would both take the 100 tier (1500, short 0).
    expect(queried).toEqual(['RAT.IC1']);
    expect(result).toEqual({
      cost: 1450,
      marketLimits: { RAT: 2 },
    });
  });

  it('returns 0 cost without querying when only blank tickers have positive amounts', () => {
    let called = false;
    const result = estimateMarketBillCost({ '   ': 3, '\t': 2 }, 'IC1', () => {
      called = true;
      return { sellingOrders: [] };
    });

    expect(called).toBe(false);
    expect(result).toEqual({
      cost: 0,
      marketLimits: {},
    });
  });
});

describe('XIT/FLEET/chain-format purchaseBillOrderBookKeys', () => {
  it('normalizes, filters non-positive amounts, and deduplicates ticker.exchange keys', () => {
    const keys = purchaseBillOrderBookKeys(
      { ' rat ': 10, RAT: 5, DW: 0, FE: -2, '   ': 3, SFK: Number.NaN, kom: 1 },
      ' ic1 ',
    );

    expect(keys).toEqual(['RAT.IC1', 'KOM.IC1']);
  });

  it('returns empty list when exchangeCode is blank', () => {
    expect(purchaseBillOrderBookKeys({ RAT: 10 }, '   ')).toEqual([]);
  });
});
