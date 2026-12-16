import { describe, expect, it } from 'vitest';
import type { TickerPriceInfo } from '@src/infrastructure/fio/cx';
import {
  estimateOrderBookFill,
  evaluatePurchasePricing,
  resolveReferenceAverage,
  type OrderBookSnapshot,
} from './fleet-pricing';

describe('mcp-bridge/fleet-pricing', () => {
  describe('estimateOrderBookFill', () => {
    it('walks multi-tier sell orders ascending by limit.amount', () => {
      const fill = estimateOrderBookFill(
        [
          { amount: 50, limit: { amount: 120 } },
          { amount: 30, limit: { amount: 100 } },
          { amount: 40, limit: { amount: 150 } },
        ],
        60,
      );

      expect(fill).toEqual({
        unitPrice: 110,
        totalPrice: 6600,
        fillableQuantity: 60,
        insufficientOrderBook: false,
      });
    });

    it('handles MM infinite sell orders (amount === null)', () => {
      const fillAfterPlayer = estimateOrderBookFill(
        [
          { amount: 20, limit: { amount: 100 } },
          { amount: null, limit: { amount: 150 } },
          { amount: 50, limit: { amount: 200 } },
        ],
        100,
      );
      expect(fillAfterPlayer).toEqual({
        unitPrice: 140,
        totalPrice: 14000,
        fillableQuantity: 100,
        insufficientOrderBook: false,
      });

      const fillMmFirst = estimateOrderBookFill(
        [
          { amount: 50, limit: { amount: 120 } },
          { amount: null, limit: { amount: 90 } },
        ],
        80,
      );
      expect(fillMmFirst).toEqual({
        unitPrice: 90,
        totalPrice: 7200,
        fillableQuantity: 80,
        insufficientOrderBook: false,
      });
    });

    it('reports partial fill and insufficientOrderBook when depth is below quantity', () => {
      const fill = estimateOrderBookFill(
        [
          { amount: 20, limit: { amount: 100 } },
          { amount: 10, limit: { amount: 130 } },
        ],
        50,
      );

      expect(fill).toEqual({
        unitPrice: 110,
        totalPrice: 3300,
        fillableQuantity: 30,
        insufficientOrderBook: true,
      });
    });

    it('ignores invalid orders and returns undefined when no fillable sell orders exist', () => {
      expect(estimateOrderBookFill([], 10)).toBeUndefined();
      expect(
        estimateOrderBookFill(
          [
            { amount: 0, limit: { amount: 100 } },
            { amount: 10, limit: { amount: 0 } },
          ],
          10,
        ),
      ).toBeUndefined();
    });
  });

  describe('resolveReferenceAverage', () => {
    it('prefers local PriceAverage over VWAP7D and reports both', () => {
      const avg = resolveReferenceAverage({
        exchangeFio: {
          MaterialTicker: 'RAT',
          ExchangeCode: 'CI1',
          PriceAverage: 100,
          VWAP7D: 92,
        },
      });

      expect(avg).toEqual({
        referenceAverage: 100,
        priceAverage: 100,
        vwap7d: 92,
        averageSource: 'fio_price_average',
      });
    });

    it('falls back to VWAP7D when PriceAverage is null or zero', () => {
      const avgNull = resolveReferenceAverage({
        exchangeFio: {
          MaterialTicker: 'RAT',
          ExchangeCode: 'CI1',
          PriceAverage: null,
          VWAP7D: 95,
        },
      });
      expect(avgNull).toEqual({
        referenceAverage: 95,
        priceAverage: null,
        vwap7d: 95,
        averageSource: 'fio_vwap7d',
      });

      const avgZero = resolveReferenceAverage({
        exchangeFio: {
          MaterialTicker: 'RAT',
          ExchangeCode: 'CI1',
          PriceAverage: 0,
          VWAP7D: 88,
        },
      });
      expect(avgZero).toEqual({
        referenceAverage: 88,
        priceAverage: null,
        vwap7d: 88,
        averageSource: 'fio_vwap7d',
      });
    });

    it('falls back to UNIVERSE / cross-exchange averages when local exchange has none', () => {
      const avg = resolveReferenceAverage({
        exchangeFio: undefined,
        universeFio: {
          MaterialTicker: 'DW',
          ExchangeCode: 'UNIVERSE',
          PriceAverage: 60,
          VWAP7D: 58,
        },
      });

      expect(avg).toEqual({
        referenceAverage: 60,
        priceAverage: 60,
        vwap7d: 58,
        averageSource: 'universe_price_average',
      });
    });
  });

  describe('evaluatePurchasePricing', () => {
    it('uses CXOB when present and falls back to FIO Ask when order book is missing', () => {
      const books: Record<string, OrderBookSnapshot> = {
        'RAT.CI1': {
          currency: { code: 'CIS' },
          sellingOrders: [
            { amount: 40, limit: { amount: 100 } },
            { amount: 60, limit: { amount: 120 } },
          ],
        },
      };
      const fio: Record<string, TickerPriceInfo> = {
        'CI1|RAT': {
          MaterialTicker: 'RAT',
          ExchangeCode: 'CI1',
          Ask: 99,
          PriceAverage: 100,
          VWAP7D: 98,
        },
        'CI1|DW': {
          MaterialTicker: 'DW',
          ExchangeCode: 'CI1',
          Ask: 80,
          PriceAverage: 75,
          VWAP7D: 74,
        },
      };

      const summary = evaluatePurchasePricing({
        materials: { RAT: 80, DW: 50 },
        exchangeCode: 'CI1',
        currency: 'CIS',
        getOrderBook: (ticker, exchange) => books[`${ticker}.${exchange}`],
        getFioPrice: (exchange, ticker) => fio[`${exchange}|${ticker}`],
      });

      expect(summary.currency).toBe('CIS');
      expect(summary.highPriceThresholdPercent).toBe(20);
      expect(summary.requiresPriceConfirmation).toBe(false);
      expect(summary.highPriceItems).toEqual([]);
      // RAT: 40*100 + 40*120 = 8800 (unit 110, +10%); DW: 50*80 = 4000 (+6.67%).
      expect(summary.totalEstimatedCost).toBe(12800);

      const rat = summary.items.find(x => x.ticker === 'RAT');
      expect(rat).toEqual({
        ticker: 'RAT',
        quantity: 80,
        unitPrice: 110,
        totalPrice: 8800,
        referenceAverage: 100,
        priceAverage: 100,
        vwap7d: 98,
        premiumPercent: 10,
        priceSource: 'cxob',
        averageSource: 'fio_price_average',
        fillableQuantity: 80,
        insufficientOrderBook: false,
        isHighPrice: false,
      });

      const dw = summary.items.find(x => x.ticker === 'DW');
      expect(dw?.priceSource).toBe('fio_ask');
      expect(dw?.unitPrice).toBe(80);
      expect(dw?.totalPrice).toBe(4000);
      expect(dw?.fillableQuantity).toBeNull();
      expect(dw?.insufficientOrderBook).toBe(false);
      expect(dw?.isHighPrice).toBe(false);
    });

    it('flags high-price items strictly above maxPremiumPercent boundary', () => {
      const fio: Record<string, TickerPriceInfo> = {
        'AI1|AT_BOUNDARY': {
          MaterialTicker: 'AT_BOUNDARY',
          ExchangeCode: 'AI1',
          Ask: 120,
          PriceAverage: 100,
        },
        'AI1|FLOAT_BOUNDARY': {
          MaterialTicker: 'FLOAT_BOUNDARY',
          ExchangeCode: 'AI1',
          Ask: 8.4,
          PriceAverage: 7,
        },
        'AI1|OVERPRICED': {
          MaterialTicker: 'OVERPRICED',
          ExchangeCode: 'AI1',
          Ask: 120.5,
          PriceAverage: 100,
        },
      };

      const summary = evaluatePurchasePricing({
        materials: { AT_BOUNDARY: 10, FLOAT_BOUNDARY: 10, OVERPRICED: 10 },
        exchangeCode: 'AI1',
        currency: 'AIC',
        maxPremiumPercent: 20,
        getFioPrice: (exchange, ticker) => fio[`${exchange}|${ticker}`],
      });

      expect(summary.highPriceThresholdPercent).toBe(20);
      expect(summary.requiresPriceConfirmation).toBe(true);
      expect(summary.highPriceItems.map(x => x.ticker)).toEqual(['OVERPRICED']);

      const atBoundary = summary.items.find(x => x.ticker === 'AT_BOUNDARY');
      expect(atBoundary?.premiumPercent).toBe(20);
      expect(atBoundary?.isHighPrice).toBe(false);

      const floatBoundary = summary.items.find(x => x.ticker === 'FLOAT_BOUNDARY');
      expect(floatBoundary?.premiumPercent).toBe(20);
      expect(floatBoundary?.isHighPrice).toBe(false);

      const overpriced = summary.items.find(x => x.ticker === 'OVERPRICED');
      expect(overpriced?.premiumPercent).toBe(20.5);
      expect(overpriced?.isHighPrice).toBe(true);
    });

    it('supports maxPremiumPercent === 0 and handles missing prices cleanly', () => {
      const summary = evaluatePurchasePricing({
        materials: { FE: 10, UNKNOWN: 5 },
        exchangeCode: 'IC1',
        currency: 'ICA',
        maxPremiumPercent: 0,
        getFioPrice: (exchange, ticker) =>
          exchange === 'IC1' && ticker === 'FE'
            ? {
                MaterialTicker: 'FE',
                ExchangeCode: 'IC1',
                Ask: 101,
                PriceAverage: 100,
              }
            : undefined,
      });

      expect(summary.highPriceThresholdPercent).toBe(0);
      expect(summary.requiresPriceConfirmation).toBe(true);
      expect(summary.highPriceItems.map(x => x.ticker)).toEqual(['FE']);
      expect(summary.totalEstimatedCost).toBeNull();

      const unknown = summary.items.find(x => x.ticker === 'UNKNOWN');
      expect(unknown).toEqual({
        ticker: 'UNKNOWN',
        quantity: 5,
        unitPrice: null,
        totalPrice: null,
        referenceAverage: null,
        priceAverage: null,
        vwap7d: null,
        premiumPercent: null,
        priceSource: 'missing',
        averageSource: null,
        fillableQuantity: null,
        insufficientOrderBook: false,
        isHighPrice: false,
      });
    });

    it('returns zero totalEstimatedCost for empty materials', () => {
      const summary = evaluatePurchasePricing({
        materials: {},
        exchangeCode: 'NC1',
        currency: 'NCC',
      });

      expect(summary).toEqual({
        currency: 'NCC',
        highPriceThresholdPercent: 20,
        totalEstimatedCost: 0,
        requiresPriceConfirmation: false,
        items: [],
        highPriceItems: [],
      });
    });
  });
});
