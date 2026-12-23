import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const mockState = vi.hoisted(() => ({
  cxobBooks: new Map<string, PrunApi.CXBroker>(),
  companyId: 'company-1',
  warehouseItems: [{ quantity: { material: { ticker: 'RAT' }, amount: 100 } }],
}));

vi.mock('@src/infrastructure/prun-api/data/screens', async () => {
  const { ref } = await import('vue');
  return {
    context: ref<string | undefined>(undefined),
  };
});

vi.mock('@src/infrastructure/prun-api/data/cxob', () => ({
  cxobStore: {
    getByTicker: (key: string) => mockState.cxobBooks.get(key),
  },
}));

vi.mock('@src/infrastructure/prun-api/comex-socket', () => ({
  socketGetBrokerData: vi.fn(),
}));

vi.mock('@src/infrastructure/prun-api/data/company', () => ({
  companyStore: ref({ id: 'company-1' }),
}));

vi.mock('@src/infrastructure/prun-api/data/exchanges', () => ({
  exchangesStore: {
    getNaturalIdFromCode: () => 'IC1-NAT',
  },
}));

vi.mock('@src/infrastructure/prun-api/data/warehouses', () => ({
  warehousesStore: {
    getByEntityNaturalId: () => ({ storeId: 'wh-ic1' }),
  },
}));

vi.mock('@src/infrastructure/prun-api/data/storage', () => ({
  storagesStore: {
    getById: () => ({ id: 'wh-ic1', items: mockState.warehouseItems }),
  },
}));

vi.mock('@src/infrastructure/prun-api/data/materials', () => ({
  materialsStore: {
    getByTicker: (ticker: string) => ({ id: `mat-${ticker}`, ticker }),
  },
}));

vi.mock('@src/utils/dom', () => ({
  changeInputValue: vi.fn((input: { value: string }, value: string) => {
    input.value = value;
  }),
  clickElement: vi.fn(async () => {}),
}));

vi.mock('@src/utils/sleep', () => ({
  sleep: vi.fn(async () => {}),
}));

vi.mock('@src/utils/watch', () => ({
  watchWhile: vi.fn(async () => {}),
}));

import { act } from '@src/features/XIT/ACT/act-registry';
import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';
import { changeInputValue, clickElement } from '@src/utils/dom';
import { getSellPriceInfo } from './CXPO_SELL';

function makeBroker(ticker: string, bid: number, ask: number): PrunApi.CXBroker {
  return {
    id: `broker-${ticker}`,
    ticker,
    buyingOrders: [
      {
        id: 'bid-1',
        trader: { id: 'other-co' },
        amount: 500,
        limit: { amount: bid, currency: 'ICA' },
      },
    ],
    sellingOrders: [
      {
        id: 'ask-1',
        trader: { id: 'other-co' },
        amount: 500,
        limit: { amount: ask, currency: 'ICA' },
      },
    ],
  } as unknown as PrunApi.CXBroker;
}

describe('XIT/ACT/action-steps/CXPO_SELL broker freshness', () => {
  beforeEach(() => {
    mockState.cxobBooks.clear();
    vi.mocked(socketGetBrokerData).mockReset();
    vi.mocked(changeInputValue).mockClear();
    vi.mocked(clickElement).mockClear();
    vi.stubGlobal('C', {
      ComExPlaceOrderForm: { form: 'form' },
      Button: { danger: 'danger' },
    });
    vi.stubGlobal('window', {
      getSelection: () => ({ removeAllRanges: () => {} }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('prefers an explicit orderBook over cached cxobStore data in getSellPriceInfo', () => {
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', 100, 110));
    const fresh = makeBroker('RAT.IC1', 145, 160);

    expect(getSellPriceInfo('RAT.IC1', 10, 'FILL')?.price).toBe(100);
    expect(getSellPriceInfo('RAT.IC1', 10, 'FILL', 1, fresh)?.price).toBe(145);
  });

  it('refreshes order book before and after waitAct instead of submitting stale cached price', async () => {
    const stale = makeBroker('RAT.IC1', 90, 95);
    const preCheck = makeBroker('RAT.IC1', 110, 115);
    const fresh = makeBroker('RAT.IC1', 135.25, 140);
    mockState.cxobBooks.set('RAT.IC1', stale);

    const qtyInput = { value: '' };
    const priceInput = { value: '' };
    const sellButton = { tagName: 'BUTTON' };
    const buttonsField = { __sellButton: sellButton };
    const form = {
      children: {
        item: (index: number) => (index === 12 ? buttonsField : null),
      },
    };

    vi.stubGlobal(
      '$',
      vi.fn(async () => form),
    );
    vi.stubGlobal(
      '_$$',
      vi.fn(() => [qtyInput, priceInput]),
    );
    vi.stubGlobal(
      '_$',
      vi.fn(() => sellButton),
    );

    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(fresh);

    let priceBeforeWaitAct = '';
    const cacheDescription = vi.fn();
    const complete = vi.fn();
    const fail = vi.fn();
    const stepInfo = act.getActionStepInfo('CXPO_SELL');
    await stepInfo.execute({
      data: {
        type: 'CXPO_SELL',
        exchange: 'IC1',
        ticker: 'RAT',
        amount: 20,
        sellMode: 'FILL',
      },
      log: { warning: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      setStatus: vi.fn(),
      waitAct: vi.fn(async () => {
        priceBeforeWaitAct = priceInput.value;
      }),
      waitActionFeedback: vi.fn(async () => {}),
      cacheDescription,
      complete,
      skip: vi.fn(),
      fail,
      assert: (cond: unknown, msg: string) => {
        if (!cond) {
          throw new Error(msg);
        }
      },
      requestTile: vi.fn(async () => ({ anchor: {} }) as unknown as PrunTile),
      isCancelled: () => false,
    });

    expect(socketGetBrokerData).toHaveBeenCalledTimes(2);
    expect(socketGetBrokerData).toHaveBeenNthCalledWith(1, 'RAT.IC1');
    expect(socketGetBrokerData).toHaveBeenNthCalledWith(2, 'RAT.IC1');
    // Must pre-fill preCheck price (110) before confirmation and submit fresh price (135.25),
    // never the stale cached price (90).
    expect(priceBeforeWaitAct).toBe('110');
    expect(priceInput.value).toBe('135.25');
    expect(qtyInput.value).toBe('20');
    // Cached descriptions must carry the explicit computed prices rather than reading stale cxobStore (90).
    expect(cacheDescription).toHaveBeenNthCalledWith(1, expect.stringContaining('110'));
    expect(cacheDescription).toHaveBeenLastCalledWith(expect.stringContaining('135.25'));
    expect(clickElement).toHaveBeenCalledWith(sellButton);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  });

  it('aborts without clicking sell when post-waitAct price drops below confirmed price', async () => {
    const preCheck = makeBroker('RAT.IC1', 120, 125);
    const worse = makeBroker('RAT.IC1', 95, 100);

    const qtyInput = { value: '' };
    const priceInput = { value: '' };
    const sellButton = { tagName: 'BUTTON' };
    const form = {
      children: {
        item: (index: number) => (index === 12 ? { __sellButton: sellButton } : null),
      },
    };

    vi.stubGlobal(
      '$',
      vi.fn(async () => form),
    );
    vi.stubGlobal(
      '_$$',
      vi.fn(() => [qtyInput, priceInput]),
    );
    vi.stubGlobal(
      '_$',
      vi.fn(() => sellButton),
    );

    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(worse);

    const complete = vi.fn();
    const fail = vi.fn();
    const stepInfo = act.getActionStepInfo('CXPO_SELL');
    await stepInfo.execute({
      data: {
        type: 'CXPO_SELL',
        exchange: 'IC1',
        ticker: 'RAT',
        amount: 20,
        sellMode: 'FILL',
      },
      log: { warning: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      setStatus: vi.fn(),
      waitAct: vi.fn(async () => {}),
      waitActionFeedback: vi.fn(async () => {}),
      cacheDescription: vi.fn(),
      complete,
      skip: vi.fn(),
      fail,
      assert: (cond: unknown, msg: string) => {
        if (!cond) {
          throw new Error(msg);
        }
      },
      requestTile: vi.fn(async () => ({ anchor: {} }) as unknown as PrunTile),
      isCancelled: () => false,
    });

    expect(clickElement).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(expect.stringContaining('低于确认价'));
  });

  it('aborts without clicking sell when FILL immediate fillable volume drops after waitAct', async () => {
    const preCheck = makeBroker('RAT.IC1', 120, 125);
    const degraded = {
      ...makeBroker('RAT.IC1', 120, 125),
      buyingOrders: [
        {
          id: 'bid-1',
          trader: { id: 'other-co' },
          amount: 5,
          limit: { amount: 120, currency: 'ICA' },
        },
      ],
    } as unknown as PrunApi.CXBroker;

    const qtyInput = { value: '' };
    const priceInput = { value: '' };
    const sellButton = { tagName: 'BUTTON' };
    const form = {
      children: {
        item: (index: number) => (index === 12 ? { __sellButton: sellButton } : null),
      },
    };

    vi.stubGlobal(
      '$',
      vi.fn(async () => form),
    );
    vi.stubGlobal(
      '_$$',
      vi.fn(() => [qtyInput, priceInput]),
    );
    vi.stubGlobal(
      '_$',
      vi.fn(() => sellButton),
    );

    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(degraded);

    const complete = vi.fn();
    const fail = vi.fn();
    const stepInfo = act.getActionStepInfo('CXPO_SELL');
    await stepInfo.execute({
      data: {
        type: 'CXPO_SELL',
        exchange: 'IC1',
        ticker: 'RAT',
        amount: 20,
        sellMode: 'FILL',
      },
      log: { warning: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      setStatus: vi.fn(),
      waitAct: vi.fn(async () => {}),
      waitActionFeedback: vi.fn(async () => {}),
      cacheDescription: vi.fn(),
      complete,
      skip: vi.fn(),
      fail,
      assert: (cond: unknown, msg: string) => {
        if (!cond) {
          throw new Error(msg);
        }
      },
      requestTile: vi.fn(async () => ({ anchor: {} }) as unknown as PrunTile),
      isCancelled: () => false,
    });

    expect(clickElement).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(expect.stringContaining('可成交量已下降'));
  });

  it('fails without clicking sell when post-waitAct broker refresh fails', async () => {
    const stale = makeBroker('RAT.IC1', 90, 95);
    const preCheck = makeBroker('RAT.IC1', 110, 115);
    mockState.cxobBooks.set('RAT.IC1', stale);

    const qtyInput = { value: '' };
    const priceInput = { value: '' };
    const sellButton = { tagName: 'BUTTON' };
    const form = {
      children: {
        item: (index: number) => (index === 12 ? { __sellButton: sellButton } : null),
      },
    };

    vi.stubGlobal(
      '$',
      vi.fn(async () => form),
    );
    vi.stubGlobal(
      '_$$',
      vi.fn(() => [qtyInput, priceInput]),
    );
    vi.stubGlobal(
      '_$',
      vi.fn(() => sellButton),
    );

    vi.mocked(socketGetBrokerData)
      .mockResolvedValueOnce(preCheck)
      .mockRejectedValueOnce(new Error('timeout'));

    const complete = vi.fn();
    const fail = vi.fn();
    const stepInfo = act.getActionStepInfo('CXPO_SELL');
    await stepInfo.execute({
      data: {
        type: 'CXPO_SELL',
        exchange: 'IC1',
        ticker: 'RAT',
        amount: 20,
        sellMode: 'FILL',
      },
      log: { warning: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      setStatus: vi.fn(),
      waitAct: vi.fn(async () => {}),
      waitActionFeedback: vi.fn(async () => {}),
      cacheDescription: vi.fn(),
      complete,
      skip: vi.fn(),
      fail,
      assert: (cond: unknown, msg: string) => {
        if (!cond) {
          throw new Error(msg);
        }
      },
      requestTile: vi.fn(async () => ({ anchor: {} }) as unknown as PrunTile),
      isCancelled: () => false,
    });

    expect(clickElement).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(expect.stringContaining('RAT.IC1 获取订单簿失败'));
  });
});
