import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick, ref } from 'vue';

const mockState = vi.hoisted(() => ({
  cxobBooks: new Map<string, PrunApi.CXBroker>(),
  resetVersion: { value: 0 },
  companyId: 'company-1',
  warehouseItems: [{ quantity: { material: { ticker: 'RAT' }, amount: 100 } }],
}));

vi.mock('@src/infrastructure/prun-api/data/screens', async () => {
  const { ref } = await import('vue');
  return {
    context: ref<string | undefined>(undefined),
  };
});

vi.mock('@src/infrastructure/prun-api/data/cxob', async () => {
  const { ref, shallowReactive } = await import('vue');
  mockState.cxobBooks = shallowReactive(new Map<string, PrunApi.CXBroker>());
  mockState.resetVersion = ref(0);
  return {
    cxobStore: {
      getByTicker: (key: string) => mockState.cxobBooks.get(key),
      resetVersion: mockState.resetVersion,
    },
  };
});

vi.mock('@src/infrastructure/prun-api/comex-socket', () => ({
  ComexOrderUnconfirmedError: class extends Error {},
  socketGetBrokerData: vi.fn(),
  socketPlaceComexOrder: vi.fn(),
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

vi.mock('@src/infrastructure/prun-api/data/storage', async () => {
  const { ref } = await import('vue');
  mockState.warehouseItems = ref([
    { quantity: { material: { ticker: 'RAT' }, amount: 100 } },
  ]) as unknown as typeof mockState.warehouseItems;
  return {
    storagesStore: {
      getById: () => ({
        id: 'wh-ic1',
        items: (mockState.warehouseItems as unknown as { value: typeof mockState.warehouseItems })
          .value,
      }),
    },
  };
});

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

vi.mock('@src/infrastructure/fio/cx', () => ({
  cxStore: { fetched: false, prices: new Map() },
}));

vi.mock('@src/utils/sleep', () => ({
  sleep: vi.fn(async () => {}),
}));

import { act } from '@src/features/XIT/ACT/act-registry';
import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';
import { changeInputValue, clickElement } from '@src/utils/dom';
import { sleep } from '@src/utils/sleep';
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
    mockState.resetVersion.value = 0;
    (
      mockState.warehouseItems as unknown as {
        value: Array<{ quantity: { material: { ticker: string }; amount: number } }>;
      }
    ).value = [{ quantity: { material: { ticker: 'RAT' }, amount: 100 } }];
    vi.mocked(socketGetBrokerData).mockReset();
    vi.mocked(changeInputValue).mockClear();
    vi.mocked(clickElement).mockClear();
    vi.mocked(sleep).mockReset();
    vi.mocked(sleep).mockResolvedValue(undefined);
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

  function createFillSetStatus(remaining = 80) {
    return vi.fn((status: string) => {
      if (status === '等待存储更新...') {
        queueMicrotask(() => {
          (
            mockState.warehouseItems as unknown as {
              value: Array<{ quantity: { material: { ticker: string }; amount: number } }>;
            }
          ).value = [{ quantity: { material: { ticker: 'RAT' }, amount: remaining } }];
        });
      }
    });
  }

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
      setStatus: createFillSetStatus(),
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
    expect(socketGetBrokerData).toHaveBeenNthCalledWith(1, 'RAT.IC1', 5000);
    expect(socketGetBrokerData).toHaveBeenNthCalledWith(2, 'RAT.IC1', 5000);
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

  function stubOrderForm() {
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
    return { qtyInput, priceInput, sellButton };
  }

  it('handles LIMIT mode normally by excluding own asks and undercutting competing ask', async () => {
    const { qtyInput, priceInput, sellButton } = stubOrderForm();
    const makeLimitBroker = (competingAsk: number) =>
      ({
        id: 'broker-RAT.IC1',
        ticker: 'RAT.IC1',
        buyingOrders: [],
        sellingOrders: [
          {
            id: 'own-ask',
            trader: { id: 'company-1' },
            amount: 50,
            limit: { amount: 90, currency: 'ICA' },
          },
          {
            id: 'other-ask',
            trader: { id: 'other-co' },
            amount: 100,
            limit: { amount: competingAsk, currency: 'ICA' },
          },
        ],
      }) as unknown as PrunApi.CXBroker;

    vi.mocked(socketGetBrokerData)
      .mockResolvedValueOnce(makeLimitBroker(120))
      .mockResolvedValueOnce(makeLimitBroker(125));

    const setStatus = vi.fn();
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
        sellMode: 'LIMIT',
        rank: 1,
      },
      log: { warning: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      setStatus,
      waitAct: vi.fn(async () => {}),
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

    // Competing ask 120 -> limit 119 before waitAct; competing ask 125 -> limit 124 after waitAct.
    expect(cacheDescription).toHaveBeenNthCalledWith(1, expect.stringContaining('119'));
    expect(cacheDescription).toHaveBeenLastCalledWith(expect.stringContaining('124'));
    expect(qtyInput.value).toBe('20');
    expect(priceInput.value).toBe('124');
    expect(clickElement).toHaveBeenCalledWith(sellButton);
    expect(setStatus).not.toHaveBeenCalledWith('等待存储更新...');
    expect(setStatus).toHaveBeenLastCalledWith('卖单已挂出');
    expect(complete).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  });

  it('aborts LIMIT mode when a competing ask undercuts below confirmed limit price after waitAct', async () => {
    stubOrderForm();
    const preCheck = makeBroker('RAT.IC1', 100, 120);
    const undercut = makeBroker('RAT.IC1', 100, 110);
    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(undercut);

    const complete = vi.fn();
    const fail = vi.fn();
    const stepInfo = act.getActionStepInfo('CXPO_SELL');
    await stepInfo.execute({
      data: {
        type: 'CXPO_SELL',
        exchange: 'IC1',
        ticker: 'RAT',
        amount: 20,
        sellMode: 'LIMIT',
        rank: 1,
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

  it('returns undefined in LIMIT mode for empty or own-only asks and aborts without second fetch', async () => {
    const ownOnlyAsks = {
      id: 'broker-RAT.IC1',
      ticker: 'RAT.IC1',
      buyingOrders: [],
      sellingOrders: [
        {
          id: 'own-ask',
          trader: { id: 'company-1' },
          amount: 100,
          limit: { amount: 115, currency: 'ICA' },
        },
      ],
    } as unknown as PrunApi.CXBroker;
    const emptyAsks = {
      id: 'broker-RAT.IC1',
      ticker: 'RAT.IC1',
      buyingOrders: [],
      sellingOrders: [],
    } as unknown as PrunApi.CXBroker;

    expect(getSellPriceInfo('RAT.IC1', 10, 'LIMIT', 1, ownOnlyAsks)).toBeUndefined();
    expect(getSellPriceInfo('RAT.IC1', 10, 'LIMIT', 1, emptyAsks)).toBeUndefined();

    // Even when stale cxobStore has competing asks, execute must cache missing-price description
    // and fail immediately after waitAct without a redundant second socketGetBrokerData call.
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', 90, 95));
    stubOrderForm();
    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(ownOnlyAsks);

    const cacheDescription = vi.fn();
    const fail = vi.fn();
    const stepInfo = act.getActionStepInfo('CXPO_SELL');
    await stepInfo.execute({
      data: {
        type: 'CXPO_SELL',
        exchange: 'IC1',
        ticker: 'RAT',
        amount: 20,
        sellMode: 'LIMIT',
        rank: 1,
      },
      log: { warning: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      setStatus: vi.fn(),
      waitAct: vi.fn(async () => {}),
      waitActionFeedback: vi.fn(async () => {}),
      cacheDescription,
      complete: vi.fn(),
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

    expect(cacheDescription).toHaveBeenCalledWith(expect.stringContaining('暂无价格数据'));
    expect(socketGetBrokerData).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledWith(expect.stringContaining('确认前缺少有效卖价'));
    expect(clickElement).not.toHaveBeenCalled();
  });

  it('treats MM buying orders (amount: null) as infinite fillable volume', () => {
    const mmBroker = {
      id: 'broker-RAT.IC1',
      ticker: 'RAT.IC1',
      buyingOrders: [
        {
          id: 'mm-bid',
          trader: { id: 'mm' },
          amount: null,
          limit: { amount: 150, currency: 'ICA' },
        },
      ],
      sellingOrders: [],
    } as unknown as PrunApi.CXBroker;

    const info = getSellPriceInfo('RAT.IC1', 10000, 'FILL', 1, mmBroker);
    expect(info).toEqual({
      price: 150,
      fillable: Infinity,
      proceeds: 1_500_000,
    });
  });

  it('uses cacheDescription instead of setStatus when book becomes empty before or during waitAct', async () => {
    const stale = makeBroker('RAT.IC1', 90, 95);
    const emptyBook = {
      id: 'broker-RAT.IC1',
      ticker: 'RAT.IC1',
      buyingOrders: [],
      sellingOrders: [],
    } as unknown as PrunApi.CXBroker;
    mockState.cxobBooks.set('RAT.IC1', stale);
    stubOrderForm();
    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(emptyBook);

    const setStatus = vi.fn();
    const cacheDescription = vi.fn();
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
      setStatus,
      waitAct: vi.fn(async () => {
        // Must not overwrite actReady via setStatus when book is empty.
        expect(setStatus).not.toHaveBeenCalledWith(expect.stringContaining('等待 RAT.IC1'));
      }),
      waitActionFeedback: vi.fn(async () => {}),
      cacheDescription,
      complete: vi.fn(),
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

    expect(cacheDescription).toHaveBeenCalledWith(expect.stringContaining('暂无价格数据'));
    expect(socketGetBrokerData).toHaveBeenCalledTimes(1);
    expect(fail).toHaveBeenCalledWith(expect.stringContaining('确认前缺少有效卖价'));

    // Also verify a live empty update during waitAct followed by order recovery keeps actReady alive.
    mockState.cxobBooks.clear();
    const preCheck = makeBroker('RAT.IC1', 110, 115);
    const recovered = makeBroker('RAT.IC1', 112, 118);
    vi.mocked(socketGetBrokerData).mockReset();
    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(recovered);

    const liveSetStatus = createFillSetStatus();
    const liveCacheDescription = vi.fn();
    const liveComplete = vi.fn();
    const liveFail = vi.fn();
    await stepInfo.execute({
      data: {
        type: 'CXPO_SELL',
        exchange: 'IC1',
        ticker: 'RAT',
        amount: 20,
        sellMode: 'FILL',
      },
      log: { warning: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
      setStatus: liveSetStatus,
      waitAct: vi.fn(async () => {
        liveSetStatus.mockClear();
        mockState.cxobBooks.set('RAT.IC1', emptyBook);
        await nextTick();
        expect(liveSetStatus).not.toHaveBeenCalled();
        expect(liveCacheDescription).toHaveBeenLastCalledWith(
          expect.stringContaining('暂无价格数据'),
        );
        mockState.cxobBooks.set('RAT.IC1', recovered);
        await nextTick();
        expect(liveCacheDescription).toHaveBeenLastCalledWith(expect.stringContaining('112'));
      }),
      waitActionFeedback: vi.fn(async () => {}),
      cacheDescription: liveCacheDescription,
      complete: liveComplete,
      skip: vi.fn(),
      fail: liveFail,
      assert: (cond: unknown, msg: string) => {
        if (!cond) {
          throw new Error(msg);
        }
      },
      requestTile: vi.fn(async () => ({ anchor: {} }) as unknown as PrunTile),
      isCancelled: () => false,
    });

    expect(liveComplete).toHaveBeenCalledTimes(1);
    expect(liveFail).not.toHaveBeenCalled();
  });

  it('handles pre-waitAct broker refresh failure and cancellation cleanly', async () => {
    stubOrderForm();
    vi.mocked(socketGetBrokerData).mockRejectedValueOnce(new Error('socket down'));

    const fail = vi.fn();
    const complete = vi.fn();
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

    expect(fail).toHaveBeenCalledWith(expect.stringContaining('RAT.IC1 获取订单簿失败'));
    expect(complete).not.toHaveBeenCalled();
    expect(clickElement).not.toHaveBeenCalled();

    // Cancelled during pre-waitAct fetch exits silently without fail/complete/click.
    let cancelled = false;
    vi.mocked(socketGetBrokerData).mockImplementationOnce(async () => {
      cancelled = true;
      return makeBroker('RAT.IC1', 120, 125);
    });
    const cancelFail = vi.fn();
    const cancelComplete = vi.fn();
    const cancelWaitAct = vi.fn(async () => {});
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
      waitAct: cancelWaitAct,
      waitActionFeedback: vi.fn(async () => {}),
      cacheDescription: vi.fn(),
      complete: cancelComplete,
      skip: vi.fn(),
      fail: cancelFail,
      assert: (cond: unknown, msg: string) => {
        if (!cond) {
          throw new Error(msg);
        }
      },
      requestTile: vi.fn(async () => ({ anchor: {} }) as unknown as PrunTile),
      isCancelled: () => cancelled,
    });

    expect(cancelWaitAct).not.toHaveBeenCalled();
    expect(cancelFail).not.toHaveBeenCalled();
    expect(cancelComplete).not.toHaveBeenCalled();
    expect(clickElement).not.toHaveBeenCalled();
  });

  it('retries writing quantity and price after 200ms when React resets inputs before click', async () => {
    const { qtyInput, priceInput, sellButton } = stubOrderForm();
    const preCheck = makeBroker('RAT.IC1', 110, 115);
    const fresh = makeBroker('RAT.IC1', 125, 130);
    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(fresh);

    let sleepCalls = 0;
    vi.mocked(sleep).mockImplementation(async () => {
      sleepCalls++;
      if (sleepCalls === 1) {
        // Simulate React controlled input reset during the first 200ms settle wait.
        qtyInput.value = '0';
        priceInput.value = '';
      }
    });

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
      setStatus: createFillSetStatus(),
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

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenNthCalledWith(1, 200);
    expect(sleep).toHaveBeenNthCalledWith(2, 200);
    expect(qtyInput.value).toBe('20');
    expect(priceInput.value).toBe('125');
    expect(clickElement).toHaveBeenCalledWith(sellButton);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  });

  it('prefers explicit getOrderBook in CXPO_SELL.description over cxobStore', () => {
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', 100, 110));
    const fresh = makeBroker('RAT.IC1', 145, 160);
    const stepInfo = act.getActionStepInfo('CXPO_SELL');
    const data = {
      type: 'CXPO_SELL',
      exchange: 'IC1',
      ticker: 'RAT',
      amount: 10,
      sellMode: 'FILL' as const,
    };

    expect(stepInfo.description(data)).toContain('100');
    expect(stepInfo.description(data, () => fresh)).toContain('145');
  });

  it('aborts without clicking sell when quantity or price stays reset after the second 200ms wait', async () => {
    const { qtyInput, priceInput } = stubOrderForm();
    const preCheck = makeBroker('RAT.IC1', 110, 115);
    const fresh = makeBroker('RAT.IC1', 125, 130);
    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(fresh);

    vi.mocked(sleep).mockImplementation(async () => {
      qtyInput.value = '0';
      priceInput.value = '';
    });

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

    expect(sleep).toHaveBeenCalledTimes(2);
    expect(clickElement).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fail).toHaveBeenCalledWith(expect.stringContaining('订单表单值被重置'));
  });

  it('stops watching warehouse updates on timeout or cancel in FILL mode', async () => {
    vi.useFakeTimers();
    try {
      stubOrderForm();
      const preCheck = makeBroker('RAT.IC1', 110, 115);
      const fresh = makeBroker('RAT.IC1', 120, 125);
      vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(fresh);

      const warning = vi.fn();
      const complete = vi.fn();
      const fail = vi.fn();
      const stepInfo = act.getActionStepInfo('CXPO_SELL');
      const run = stepInfo.execute({
        data: {
          type: 'CXPO_SELL',
          exchange: 'IC1',
          ticker: 'RAT',
          amount: 20,
          sellMode: 'FILL',
        },
        log: { warning, info: vi.fn(), error: vi.fn() } as never,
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

      await vi.advanceTimersByTimeAsync(5000);
      await run;

      expect(warning).toHaveBeenCalledWith(expect.stringContaining('仓库数量未在预期时间内变化'));
      expect(complete).toHaveBeenCalledTimes(1);
      expect(fail).not.toHaveBeenCalled();

      // Also verify cancelling during storage wait exits immediately without warning or complete.
      const cancelled = ref(false);
      vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(fresh);
      const cancelWarning = vi.fn();
      const cancelComplete = vi.fn();
      const cancelRun = stepInfo.execute({
        data: {
          type: 'CXPO_SELL',
          exchange: 'IC1',
          ticker: 'RAT',
          amount: 20,
          sellMode: 'FILL',
        },
        log: { warning: cancelWarning, info: vi.fn(), error: vi.fn() } as never,
        setStatus: vi.fn(),
        waitAct: vi.fn(async () => {}),
        waitActionFeedback: vi.fn(async () => {}),
        cacheDescription: vi.fn(),
        complete: cancelComplete,
        skip: vi.fn(),
        fail: vi.fn(),
        assert: (cond: unknown, msg: string) => {
          if (!cond) {
            throw new Error(msg);
          }
        },
        requestTile: vi.fn(async () => ({ anchor: {} }) as unknown as PrunTile),
        isCancelled: () => cancelled.value,
      });

      await vi.advanceTimersByTimeAsync(0);
      cancelled.value = true;
      await nextTick();
      await cancelRun;

      expect(cancelWarning).not.toHaveBeenCalled();
      expect(cancelComplete).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('deduplicates partial-fill warnings across unchanged cxobStore updates during waitAct', async () => {
    stubOrderForm();
    const makePartialBroker = (bid: number, bidAmount: number) =>
      ({
        id: 'broker-RAT.IC1',
        ticker: 'RAT.IC1',
        buyingOrders: [
          {
            id: 'bid-1',
            trader: { id: 'other-co' },
            amount: bidAmount,
            limit: { amount: bid, currency: 'ICA' },
          },
        ],
        sellingOrders: [],
      }) as unknown as PrunApi.CXBroker;

    const preCheck = makePartialBroker(120, 5);
    vi.mocked(socketGetBrokerData)
      .mockResolvedValueOnce(preCheck)
      .mockResolvedValueOnce(makePartialBroker(120, 10));

    const warning = vi.fn();
    const stepInfo = act.getActionStepInfo('CXPO_SELL');
    await stepInfo.execute({
      data: {
        type: 'CXPO_SELL',
        exchange: 'IC1',
        ticker: 'RAT',
        amount: 20,
        sellMode: 'FILL',
      },
      log: { warning, info: vi.fn(), error: vi.fn() } as never,
      setStatus: createFillSetStatus(90),
      waitAct: vi.fn(async () => {
        mockState.cxobBooks.set('RAT.IC1', makePartialBroker(120, 5));
        await nextTick();
        mockState.cxobBooks.set('RAT.IC1', makePartialBroker(120, 5));
        await nextTick();
        mockState.cxobBooks.set('RAT.IC1', makePartialBroker(120, 10));
        await nextTick();
      }),
      waitActionFeedback: vi.fn(async () => {}),
      cacheDescription: vi.fn(),
      complete: vi.fn(),
      skip: vi.fn(),
      fail: vi.fn(),
      assert: (cond: unknown, msg: string) => {
        if (!cond) {
          throw new Error(msg);
        }
      },
      requestTile: vi.fn(async () => ({ anchor: {} }) as unknown as PrunTile),
      isCancelled: () => false,
    });

    expect(warning).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenNthCalledWith(1, expect.stringContaining('5 将立即成交'));
    expect(warning).toHaveBeenNthCalledWith(2, expect.stringContaining('10 将立即成交'));
  });

  it('stops falling back to preCheckBroker after cxobStore.resetVersion increments during waitAct', async () => {
    stubOrderForm();
    const preCheck = makeBroker('RAT.IC1', 110, 115);
    const postReconnect = makeBroker('RAT.IC1', 125, 130);
    vi.mocked(socketGetBrokerData)
      .mockResolvedValueOnce(preCheck)
      .mockResolvedValueOnce(postReconnect);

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
      setStatus: createFillSetStatus(),
      waitAct: vi.fn(async () => {
        mockState.cxobBooks.clear();
        mockState.resetVersion.value++;
        await nextTick();
        expect(cacheDescription).toHaveBeenLastCalledWith(expect.stringContaining('暂无价格数据'));
        mockState.cxobBooks.set('RAT.IC1', postReconnect);
        await nextTick();
        expect(cacheDescription).toHaveBeenLastCalledWith(expect.stringContaining('125'));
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

    expect(complete).toHaveBeenCalledTimes(1);
    expect(fail).not.toHaveBeenCalled();
  });

  it('unwatches and exits cleanly when waitAct rejects with ACT_SKIPPED', async () => {
    stubOrderForm();
    const preCheck = makeBroker('RAT.IC1', 110, 115);
    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck);

    let cancelled = false;
    const cacheDescription = vi.fn();
    const warning = vi.fn();
    const complete = vi.fn();
    const fail = vi.fn();
    const stepInfo = act.getActionStepInfo('CXPO_SELL');

    await stepInfo
      .execute({
        data: {
          type: 'CXPO_SELL',
          exchange: 'IC1',
          ticker: 'RAT',
          amount: 20,
          sellMode: 'FILL',
        },
        log: { warning, info: vi.fn(), error: vi.fn() } as never,
        setStatus: vi.fn(),
        waitAct: vi.fn(async () => {
          cancelled = true;
          throw new Error('ACT_SKIPPED');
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
        isCancelled: () => cancelled,
      })
      .catch((err: unknown) => {
        if (!(err instanceof Error && err.message === 'ACT_SKIPPED')) {
          throw err;
        }
      });

    const callsAfterSkip = cacheDescription.mock.calls.length;
    vi.mocked(changeInputValue).mockClear();
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', 150, 160));
    await nextTick();

    expect(cacheDescription).toHaveBeenCalledTimes(callsAfterSkip);
    expect(changeInputValue).not.toHaveBeenCalled();
    expect(warning).not.toHaveBeenCalled();
    expect(socketGetBrokerData).toHaveBeenCalledTimes(1);
    expect(clickElement).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
  });

  it.each([
    'post-fetch-resolve',
    'post-fetch-reject',
    'first-sleep',
    'second-sleep',
    'after-feedback',
  ] as const)('exits cleanly when cancelled during %s', async stage => {
    const { qtyInput } = stubOrderForm();
    const preCheck = makeBroker('RAT.IC1', 110, 115);
    const fresh = makeBroker('RAT.IC1', 125, 130);
    let cancelled = false;

    if (stage === 'post-fetch-resolve') {
      vi.mocked(socketGetBrokerData)
        .mockResolvedValueOnce(preCheck)
        .mockImplementationOnce(async () => {
          cancelled = true;
          return fresh;
        });
    } else if (stage === 'post-fetch-reject') {
      vi.mocked(socketGetBrokerData)
        .mockResolvedValueOnce(preCheck)
        .mockImplementationOnce(async () => {
          cancelled = true;
          throw new Error('timeout');
        });
    } else {
      vi.mocked(socketGetBrokerData).mockResolvedValueOnce(preCheck).mockResolvedValueOnce(fresh);
    }

    let sleepCount = 0;
    vi.mocked(sleep).mockImplementation(async () => {
      sleepCount++;
      if (stage === 'first-sleep' && sleepCount === 1) {
        cancelled = true;
      }
      if (stage === 'second-sleep') {
        if (sleepCount === 1) {
          qtyInput.value = '0';
        } else if (sleepCount === 2) {
          cancelled = true;
        }
      }
    });

    const waitActionFeedback = vi.fn(async () => {
      if (stage === 'after-feedback') {
        cancelled = true;
      }
    });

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
      waitActionFeedback,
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
      isCancelled: () => cancelled,
    });

    if (stage === 'after-feedback') {
      expect(clickElement).toHaveBeenCalledTimes(1);
    } else {
      expect(clickElement).not.toHaveBeenCalled();
    }
    expect(complete).not.toHaveBeenCalled();
    expect(fail).not.toHaveBeenCalled();
  });
});
