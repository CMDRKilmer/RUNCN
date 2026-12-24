import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  cxobBooks: new Map<string, PrunApi.CXBroker>(),
  cxobResetVersion: { value: 0 },
  cxStore: {
    fetched: false,
    prices: new Map<
      string,
      Map<string, { ExchangeCode: string; MaterialTicker: string; Ask?: number; VWAP7D?: number }>
    >(),
  },
  warehouseStock: new Map<
    string,
    Array<{ quantity?: { material: { ticker: string }; amount: number } }>
  >(),
}));

vi.mock('@src/infrastructure/prun-ui/prun-css', () => ({
  C: { Window: { window: 'window', body: 'body', button: 'button' } },
}));

vi.mock('@src/infrastructure/prun-api/data/screens', async () => {
  const { ref } = await import('vue');
  return {
    context: ref<string | undefined>(undefined),
  };
});

vi.mock('@src/infrastructure/prun-ui/buffers', () => ({
  showBuffer: vi.fn(),
  setBufferSize: vi.fn(),
}));

vi.mock('@src/features/XIT/ACT/runner/tile-allocator', () => ({
  TileAllocator: class {
    closeTrackedWindows = vi.fn();
  },
  hideWindow: vi.fn(),
  closeWindow: vi.fn(),
}));

vi.mock('@src/features/XIT/ACT/actions/cx-buy/Edit.vue', () => ({ default: {} }));
vi.mock('@src/features/XIT/ACT/actions/cx-sell/Edit.vue', () => ({ default: {} }));
vi.mock('@src/features/XIT/ACT/material-groups/manual/Edit.vue', () => ({ default: {} }));

vi.mock('@src/infrastructure/fio/cx', () => ({
  cxStore: mockState.cxStore,
}));

vi.mock('@src/infrastructure/prun-api/data/cxob', () => ({
  cxobStore: {
    getByTicker: (key: string) => mockState.cxobBooks.get(key),
    resetVersion: mockState.cxobResetVersion,
  },
}));

vi.mock('@src/infrastructure/prun-api/comex-socket', () => ({
  socketGetBrokerData: vi.fn(),
  socketPlaceComexOrder: vi.fn(),
  ComexOrderUnconfirmedError: class extends Error {},
}));

vi.mock('@src/infrastructure/prun-api/data/exchanges', () => ({
  exchangesStore: {
    getByCode: (code?: string) =>
      code ? { id: `ex-${code}`, code, currency: { code: 'ICA', decimals: 2 } } : undefined,
    getNaturalIdFromCode: (code: string) => `${code}-NAT`,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/warehouses', () => ({
  warehousesStore: {
    getByEntityNaturalId: (naturalId?: string) =>
      naturalId ? { storeId: `wh-${naturalId}` } : undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/storage', () => ({
  storagesStore: {
    getById: (id?: string) =>
      id
        ? {
            id,
            items: mockState.warehouseStock.get(id) ?? [],
            weightCapacity: 10000,
            weightLoad: 0,
            volumeCapacity: 10000,
            volumeLoad: 0,
          }
        : undefined,
  },
}));

vi.mock('@src/infrastructure/prun-api/data/materials', () => ({
  materialsStore: {
    getByTicker: (ticker: string) => ({ id: `mat-${ticker}`, ticker, weight: 1, volume: 1 }),
  },
}));

vi.mock('@src/infrastructure/prun-api/data/company', () => ({
  companyStore: { value: { id: 'company-1' } },
}));

import '@src/features/XIT/ACT/material-groups/manual/manual';
import '@src/features/XIT/ACT/actions/cx-buy/cx-buy';
import '@src/features/XIT/ACT/actions/cx-sell/cx-sell';
import {
  socketGetBrokerData,
  socketPlaceComexOrder,
} from '@src/infrastructure/prun-api/comex-socket';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { closeWindow, hideWindow } from '@src/features/XIT/ACT/runner/tile-allocator';
import { Logger, LogTag } from '@src/features/XIT/ACT/runner/logger';
import { ActionRunner } from './action-runner';

function makeBroker(
  ticker: string,
  asks: Array<{ price: number; amount: number }>,
  bids: Array<{ price: number; amount: number }> = [],
): PrunApi.CXBroker {
  return {
    id: `broker-${ticker}`,
    ticker,
    sellingOrders: asks.map((a, idx) => ({
      id: `ask-${idx}`,
      trader: { id: 'other-co' },
      amount: a.amount,
      limit: { amount: a.price, currency: 'ICA' },
    })),
    buyingOrders: bids.map((b, idx) => ({
      id: `bid-${idx}`,
      trader: { id: 'other-co' },
      amount: b.amount,
      limit: { amount: b.price, currency: 'ICA' },
    })),
  } as unknown as PrunApi.CXBroker;
}

function createRunner() {
  const logs: Array<{ tag: LogTag; message: string }> = [];
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const onStatusChanged = vi.fn();
  const runner = new ActionRunner({
    tile: {
      frame: { closest: () => null },
      container: { classList: { contains: () => false } },
    } as unknown as PrunTile,
    log: new Logger((tag, message) => logs.push({ tag, message })),
    onBufferSplit: vi.fn(),
    shouldSplitBuffer: false,
    onStart,
    onEnd,
    onStatusChanged,
    onActReady: vi.fn(),
    isAutoAct: () => true,
  });
  return { runner, logs, onStart, onEnd, onStatusChanged };
}

function makeConfig() {
  return {
    globalOptions: { skipMissingMaterials: false },
    materialGroups: {},
    actions: {},
  };
}

describe('ActionRunner.preview forceRefresh and pre-refresh behavior', () => {
  beforeEach(() => {
    mockState.cxobBooks.clear();
    mockState.cxobResetVersion.value = 0;
    mockState.cxStore.fetched = false;
    mockState.cxStore.prices.clear();
    mockState.warehouseStock.clear();
    vi.mocked(socketGetBrokerData).mockReset();
    vi.mocked(socketPlaceComexOrder).mockReset();
    vi.mocked(socketPlaceComexOrder).mockResolvedValue(undefined);
    vi.mocked(showBuffer).mockReset();
    vi.mocked(closeWindow).mockReset();
    vi.mocked(hideWindow).mockReset();
  });

  it('keeps forceRefresh:false (trigger runs) scoped to missing order books only', async () => {
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', [{ price: 100, amount: 500 }]));
    vi.mocked(socketGetBrokerData).mockImplementation(async cxTicker => {
      const book = makeBroker(cxTicker, [{ price: 50, amount: 500 }]);
      mockState.cxobBooks.set(cxTicker, book);
      return book;
    });

    const { runner } = createRunner();
    const pkg = {
      global: { name: 'TriggerPkg' },
      groups: [{ name: 'G1', type: 'Manual', materials: { RAT: 10, DW: 10 } }],
      actions: [
        { name: 'Buy', type: 'CX Buy', group: 'G1', exchange: 'IC1', useCXInv: false },
        {
          name: 'Sell',
          type: 'CX Sell',
          ticker: 'RAT',
          exchange: 'IC1',
          amount: 5,
          sellMode: 'FILL',
        },
      ],
    } as unknown as UserData.ActionPackageData;

    const ok = await runner.preview(pkg, makeConfig(), { forceRefresh: false });

    expect(ok).toBe(true);
    // RAT.IC1 is already cached so trigger run must not refetch it; only missing DW.IC1 is fetched.
    expect(socketGetBrokerData).toHaveBeenCalledTimes(1);
    expect(socketGetBrokerData).toHaveBeenCalledWith('DW.IC1', 5000);
  });

  it('pre-refreshes stale CX Buy cache before generateSteps so zero-supply cache recovers', async () => {
    // Stale cache shows zero supply (would cause CX Buy generateSteps to fail when !buyPartial).
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', []));
    vi.mocked(socketGetBrokerData).mockImplementation(async cxTicker => {
      const fresh = makeBroker(cxTicker, [{ price: 120, amount: 500 }]);
      mockState.cxobBooks.set(cxTicker, fresh);
      return fresh;
    });

    const { runner, logs } = createRunner();
    const pkg = {
      global: { name: 'RecoverZero' },
      groups: [{ name: 'G1', type: 'Manual', materials: { RAT: 20 } }],
      actions: [
        {
          name: 'Buy',
          type: 'CX Buy',
          group: 'G1',
          exchange: 'IC1',
          buyPartial: false,
          allowUnfilled: false,
          useCXInv: false,
        },
      ],
    } as unknown as UserData.ActionPackageData;

    const ok = await runner.preview(pkg, makeConfig(), { forceRefresh: true });

    expect(ok).toBe(true);
    // Refreshed once before generateSteps and not redundantly re-fetched in preloadPriceData.
    expect(socketGetBrokerData).toHaveBeenCalledTimes(1);
    expect(socketGetBrokerData).toHaveBeenCalledWith('RAT.IC1', 5000);
    expect(logs.some(l => l.tag === 'ACTION' && l.message.includes('购买 20 RAT'))).toBe(true);
    expect(logs.some(l => l.tag === 'SUMMARY' && l.message.includes('2,400 ICA'))).toBe(true);
  });

  it('pre-refreshes stale CX Buy cache with buyPartial so quantities are not clamped to stale books', async () => {
    // Stale cache has only 3 RAT available (and 0 DW), while fresh market has plenty of both.
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', [{ price: 100, amount: 3 }]));
    mockState.cxobBooks.set('DW.IC1', makeBroker('DW.IC1', []));
    vi.mocked(socketGetBrokerData).mockImplementation(async cxTicker => {
      const price = cxTicker === 'RAT.IC1' ? 110 : 50;
      const fresh = makeBroker(cxTicker, [{ price, amount: 500 }]);
      mockState.cxobBooks.set(cxTicker, fresh);
      return fresh;
    });

    const { runner, logs } = createRunner();
    const pkg = {
      global: { name: 'RecoverPartial' },
      groups: [{ name: 'G1', type: 'Manual', materials: { RAT: 10, DW: 10 } }],
      actions: [
        {
          name: 'Buy',
          type: 'CX Buy',
          group: 'G1',
          exchange: 'IC1',
          buyPartial: true,
          useCXInv: false,
        },
      ],
    } as unknown as UserData.ActionPackageData;

    const ok = await runner.preview(pkg, makeConfig(), { forceRefresh: true });

    expect(ok).toBe(true);
    expect(socketGetBrokerData).toHaveBeenCalledTimes(2);
    expect(logs.some(l => l.tag === 'ACTION' && l.message.includes('购买 10 RAT'))).toBe(true);
    expect(logs.some(l => l.tag === 'ACTION' && l.message.includes('购买 10 DW'))).toBe(true);
    expect(logs.some(l => l.tag === 'SUMMARY' && l.message.includes('1,600 ICA'))).toBe(true);
  });

  it('caps forceRefresh pre-refresh worker pool at concurrency 6 and skips CX-warehouse-covered items', async () => {
    // RAT is fully covered by CX warehouse stock (useCXInv: true), so only M0..M7 + SELL1 should fetch.
    mockState.warehouseStock.set('wh-IC1-NAT', [
      { quantity: { material: { ticker: 'RAT' }, amount: 100 } },
    ]);

    let inFlight = 0;
    let peakInFlight = 0;
    const requested: string[] = [];
    vi.mocked(socketGetBrokerData).mockImplementation(async cxTicker => {
      requested.push(cxTicker);
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 10));
      inFlight--;
      const fresh = makeBroker(cxTicker, [{ price: 10, amount: 500 }], [{ price: 9, amount: 500 }]);
      mockState.cxobBooks.set(cxTicker, fresh);
      return fresh;
    });

    const materials: Record<string, number> = { RAT: 50 };
    for (let i = 0; i < 8; i++) {
      materials[`M${i}`] = 10;
    }

    const { runner } = createRunner();
    const pkg = {
      global: { name: 'ConcurrencyPool' },
      groups: [{ name: 'G1', type: 'Manual', materials }],
      actions: [
        { name: 'Buy', type: 'CX Buy', group: 'G1', exchange: 'IC1', useCXInv: true },
        {
          name: 'Sell',
          type: 'CX Sell',
          ticker: 'SELL1',
          exchange: 'IC1',
          amount: 10,
          sellMode: 'FILL',
        },
      ],
    } as unknown as UserData.ActionPackageData;

    const ok = await runner.preview(pkg, makeConfig(), { forceRefresh: true });

    expect(ok).toBe(true);
    expect(requested).toHaveLength(9);
    expect(requested).not.toContain('RAT.IC1');
    expect(requested).toContain('SELL1.IC1');
    expect(peakInFlight).toBe(6);
  });

  it('uses fresh brokers returned by socketGetBrokerData in foreign context without mutating cxobStore', async () => {
    // 7D VWAP = 100 for all three buy materials; stale FIO Ask / stale cxobStore would put DW (+50%)
    // before RAT (+5%), and stale RAT cxobStore has 0 supply (which would fail generateSteps).
    mockState.cxStore.fetched = true;
    mockState.cxStore.prices.set(
      'IC1',
      new Map([
        ['DW', { ExchangeCode: 'IC1', MaterialTicker: 'DW', Ask: 150, VWAP7D: 100 }],
        ['RAT', { ExchangeCode: 'IC1', MaterialTicker: 'RAT', Ask: 105, VWAP7D: 100 }],
        ['FE', { ExchangeCode: 'IC1', MaterialTicker: 'FE', Ask: 100, VWAP7D: 100 }],
      ]),
    );

    const staleRat = makeBroker('RAT.IC1', []);
    const staleDw = makeBroker('DW.IC1', [{ price: 150, amount: 500 }]);
    const staleFe = makeBroker('FE.IC1', [{ price: 80, amount: 500 }]);
    const staleOve = makeBroker('OVE.IC1', [], [{ price: 50, amount: 500 }]);
    mockState.cxobBooks.set('RAT.IC1', staleRat);
    mockState.cxobBooks.set('DW.IC1', staleDw);
    mockState.cxobBooks.set('FE.IC1', staleFe);
    mockState.cxobBooks.set('OVE.IC1', staleOve);

    // Foreign context: socketGetBrokerData resolves fresh books WITHOUT writing to cxobStore.
    // FE.IC1 rejects to verify fallback to cxobStore when a ticker is not in refreshedBooks.
    vi.mocked(socketGetBrokerData).mockImplementation(async cxTicker => {
      if (cxTicker === 'RAT.IC1') {
        return makeBroker('RAT.IC1', [{ price: 180, amount: 500 }]);
      }
      if (cxTicker === 'DW.IC1') {
        return makeBroker('DW.IC1', [{ price: 110, amount: 500 }]);
      }
      if (cxTicker === 'OVE.IC1') {
        return makeBroker('OVE.IC1', [], [{ price: 200, amount: 500 }]);
      }
      throw new Error('timeout');
    });

    const { runner, logs } = createRunner();
    const pkg = {
      global: { name: 'ForeignContextPreview' },
      groups: [{ name: 'G1', type: 'Manual', materials: { DW: 10, RAT: 10, FE: 10 } }],
      actions: [
        {
          name: 'Buy',
          type: 'CX Buy',
          group: 'G1',
          exchange: 'IC1',
          buyPartial: false,
          allowUnfilled: false,
          useCXInv: false,
        },
        {
          name: 'Sell',
          type: 'CX Sell',
          ticker: 'OVE',
          exchange: 'IC1',
          amount: 5,
          sellMode: 'FILL',
        },
      ],
    } as unknown as UserData.ActionPackageData;

    const ok = await runner.preview(pkg, makeConfig(), { forceRefresh: true });

    expect(ok).toBe(true);
    // cxobStore must remain untouched in foreign context.
    expect(mockState.cxobBooks.get('RAT.IC1')).toBe(staleRat);
    expect(mockState.cxobBooks.get('DW.IC1')).toBe(staleDw);
    expect(mockState.cxobBooks.get('OVE.IC1')).toBe(staleOve);
    // Each ticker fetched once during preRefresh; failed FE.IC1 is not retried redundantly.
    expect(socketGetBrokerData).toHaveBeenCalledTimes(4);

    // Total cost = fresh RAT (1,800) + fresh DW (1,100) + cxobStore fallback FE (800) = 3,700 ICA.
    expect(logs.some(l => l.tag === 'SUMMARY' && l.message.includes('3,700 ICA'))).toBe(true);

    // Preview action order must use fresh fill prices: RAT (+80%) > DW (+10%) > FE (-20%), then OVE sell.
    const actions = logs.filter(l => l.tag === 'ACTION').map(l => l.message);
    expect(actions).toHaveLength(4);
    expect(actions[0]).toContain('购买 10 RAT');
    expect(actions[0]).toContain('价格限制 180');
    expect(actions[0]).toContain('总费用 1,800');
    expect(actions[0]).toContain('+80%');
    expect(actions[1]).toContain('购买 10 DW');
    expect(actions[1]).toContain('价格限制 110');
    expect(actions[1]).toContain('总费用 1,100');
    expect(actions[1]).toContain('+10%');
    expect(actions[2]).toContain('购买 10 FE');
    expect(actions[2]).toContain('价格限制 80');
    expect(actions[2]).toContain('总费用 800');
    expect(actions[3]).toContain('填单卖出 5 OVE');
    expect(actions[3]).toContain('价格 200');
    expect(actions[3]).toContain('预计入账 1,000');
  });

  it('uses brokers merged by preloadPriceData when forceRefresh is false in foreign context', async () => {
    // RAT is cached in cxobStore; DW is missing and fetched by preloadPriceData without mutating cxobStore.
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', [{ price: 100, amount: 500 }]));
    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(
      makeBroker('DW.IC1', [{ price: 75, amount: 500 }]),
    );

    const { runner, logs } = createRunner();
    const pkg = {
      global: { name: 'ForeignTriggerPreload' },
      groups: [{ name: 'G1', type: 'Manual', materials: { RAT: 10, DW: 10 } }],
      actions: [{ name: 'Buy', type: 'CX Buy', group: 'G1', exchange: 'IC1', useCXInv: false }],
    } as unknown as UserData.ActionPackageData;

    const ok = await runner.preview(pkg, makeConfig(), { forceRefresh: false });

    expect(ok).toBe(true);
    expect(mockState.cxobBooks.has('DW.IC1')).toBe(false);
    expect(socketGetBrokerData).toHaveBeenCalledTimes(1);
    expect(socketGetBrokerData).toHaveBeenCalledWith('DW.IC1', 5000);
    // Total cost = cached RAT (1,000) + preloaded DW (750) = 1,750 ICA.
    expect(logs.some(l => l.tag === 'SUMMARY' && l.message.includes('1,750 ICA'))).toBe(true);
    expect(
      logs.some(
        l =>
          l.tag === 'ACTION' &&
          l.message.includes('购买 10 DW') &&
          l.message.includes('价格限制 75') &&
          l.message.includes('总费用 750'),
      ),
    ).toBe(true);
  });

  it('reuses preview refreshedBooks during runAuto execute in foreign context without leaking to standalone execute or after cancel', async () => {
    // Stale cxobStore has 0 supply for RAT (fails !buyPartial) and only 3 units for DW (would clamp buyPartial).
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', []));
    mockState.cxobBooks.set('DW.IC1', makeBroker('DW.IC1', [{ price: 100, amount: 3 }]));

    // Foreign context: socketGetBrokerData resolves fresh books WITHOUT updating cxobStore.
    vi.mocked(socketGetBrokerData).mockImplementation(async cxTicker => {
      if (cxTicker === 'RAT.IC1') {
        return makeBroker('RAT.IC1', [{ price: 120, amount: 500 }]);
      }
      return makeBroker('DW.IC1', [{ price: 50, amount: 500 }]);
    });

    const pkg = {
      global: { name: 'ForeignRunAuto' },
      groups: [
        { name: 'G1', type: 'Manual', materials: { RAT: 10 } },
        { name: 'G2', type: 'Manual', materials: { DW: 10 } },
      ],
      actions: [
        {
          name: 'BuyRat',
          type: 'CX Buy',
          group: 'G1',
          exchange: 'IC1',
          buyPartial: false,
          allowUnfilled: false,
          useCXInv: false,
        },
        {
          name: 'BuyDw',
          type: 'CX Buy',
          group: 'G2',
          exchange: 'IC1',
          buyPartial: true,
          allowUnfilled: false,
          useCXInv: false,
        },
      ],
    } as unknown as UserData.ActionPackageData;

    // 1. runAuto flow: preview({ forceRefresh: true }) -> execute({ reusePreviewBooks: true }).
    const { runner, logs, onStart } = createRunner();
    const ok = await runner.preview(pkg, makeConfig(), { forceRefresh: true });
    expect(ok).toBe(true);
    expect(mockState.cxobBooks.get('RAT.IC1')?.sellingOrders).toEqual([]);

    await runner.execute(pkg, makeConfig(), { reusePreviewBooks: true });
    expect(onStart).toHaveBeenCalledTimes(1);
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('操作包执行失败'))).toBe(false);

    // Both CXPO_BUY steps must be generated with full fresh amounts (10 RAT and 10 DW, not clamped to 3).
    await vi.waitFor(() => {
      expect(socketPlaceComexOrder).toHaveBeenCalledTimes(2);
    });
    expect(socketPlaceComexOrder).toHaveBeenCalledWith(
      expect.objectContaining({ materialId: 'mat-RAT', amount: 10, price: 120 }),
    );
    expect(socketPlaceComexOrder).toHaveBeenCalledWith(
      expect.objectContaining({ materialId: 'mat-DW', amount: 10, price: 50 }),
    );
    runner.cancel();

    // 2. Consumed lastPreviewBooks must not linger into a subsequent execute({ reusePreviewBooks: true }).
    logs.length = 0;
    onStart.mockClear();
    await runner.execute(pkg, makeConfig(), { reusePreviewBooks: true });
    expect(onStart).not.toHaveBeenCalled();
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('操作包执行失败'))).toBe(true);

    // 3. Standalone manual execute() (no reusePreviewBooks) must NOT reuse preview books, and must clear them.
    logs.length = 0;
    expect(await runner.preview(pkg, makeConfig(), { forceRefresh: true })).toBe(true);
    await runner.execute(pkg, makeConfig());
    expect(onStart).not.toHaveBeenCalled();
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('操作包执行失败'))).toBe(true);

    // 4. cancel() must also clear lastPreviewBooks.
    logs.length = 0;
    expect(await runner.preview(pkg, makeConfig(), { forceRefresh: true })).toBe(true);
    runner.cancel();
    await runner.execute(pkg, makeConfig(), { reusePreviewBooks: true });
    expect(onStart).not.toHaveBeenCalled();
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('操作包执行失败'))).toBe(true);

    // 5. A subsequent failed preview() must clear previously saved lastPreviewBooks.
    logs.length = 0;
    expect(await runner.preview(pkg, makeConfig(), { forceRefresh: true })).toBe(true);
    expect(await runner.preview(pkg, makeConfig(), { forceRefresh: false })).toBe(false);
    expect(await runner.execute(pkg, makeConfig(), { reusePreviewBooks: true })).toBe(false);
    expect(onStart).not.toHaveBeenCalled();
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('操作包执行失败'))).toBe(true);
  });

  it('re-validates steps after preloadPriceData fetches missing books on forceRefresh:false and rejects insufficient supply without saving lastPreviewBooks', async () => {
    // DW is cached with partial supply (produces a warning); RAT is initially missing from cxobStore.
    mockState.cxobBooks.set('DW.IC1', makeBroker('DW.IC1', [{ price: 50, amount: 4 }]));
    // preloadPriceData fetches an insufficient RAT book in foreign context (without mutating cxobStore).
    vi.mocked(socketGetBrokerData).mockResolvedValueOnce(
      makeBroker('RAT.IC1', [{ price: 100, amount: 3 }]),
    );

    const { runner, logs, onStart } = createRunner();
    const pkg = {
      global: { name: 'TriggerInsufficientPreload' },
      groups: [
        { name: 'G1', type: 'Manual', materials: { DW: 10 } },
        { name: 'G2', type: 'Manual', materials: { RAT: 10 } },
      ],
      actions: [
        {
          name: 'BuyDw',
          type: 'CX Buy',
          group: 'G1',
          exchange: 'IC1',
          buyPartial: true,
          allowUnfilled: false,
          useCXInv: false,
        },
        {
          name: 'BuyRat',
          type: 'CX Buy',
          group: 'G2',
          exchange: 'IC1',
          buyPartial: false,
          allowUnfilled: false,
          useCXInv: false,
        },
      ],
    } as unknown as UserData.ActionPackageData;

    const ok = await runner.preview(pkg, makeConfig(), { forceRefresh: false });

    expect(ok).toBe(false);
    expect(socketGetBrokerData).toHaveBeenCalledTimes(1);
    expect(socketGetBrokerData).toHaveBeenCalledWith('RAT.IC1', 5000);
    // Shortage error from the second pass is logged once, and DW's partial warning is not duplicated.
    expect(
      logs.filter(l => l.tag === 'ERROR' && l.message.includes('没有足够的材料购买 10 RAT')),
    ).toHaveLength(1);
    expect(
      logs.filter(l => l.tag === 'WARNING' && l.message.includes('6 DW 将不会在 IC1 上购买')),
    ).toHaveLength(1);

    // Failed preview must not save lastPreviewBooks: once cxobStore has enough RAT, execute({ reusePreviewBooks: true })
    // falls back to cxobStore and starts cleanly instead of reusing the insufficient preloaded book.
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', [{ price: 100, amount: 500 }]));
    const started = await runner.execute(pkg, makeConfig(), { reusePreviewBooks: true });
    expect(started).toBe(true);
    expect(onStart).toHaveBeenCalledTimes(1);
    runner.cancel();
  });

  it('returns false from execute() when generateSteps fails or runner is already running, and true when started', async () => {
    // Insufficient RAT causes generateSteps to fail before StepMachine starts.
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', []));
    const pkg = {
      global: { name: 'ExecuteReturnValue' },
      groups: [{ name: 'G1', type: 'Manual', materials: { RAT: 10 } }],
      actions: [
        {
          name: 'BuyRat',
          type: 'CX Buy',
          group: 'G1',
          exchange: 'IC1',
          buyPartial: false,
          allowUnfilled: false,
          useCXInv: false,
        },
      ],
    } as unknown as UserData.ActionPackageData;

    const { runner, logs, onStart } = createRunner();
    const failedStart = await runner.execute(pkg, makeConfig());
    expect(failedStart).toBe(false);
    expect(onStart).not.toHaveBeenCalled();
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('操作包执行失败'))).toBe(true);

    // Once sufficient supply exists, execute() starts StepMachine and returns true.
    // Hold socketPlaceComexOrder pending if reached so the runner stays running for the concurrent execute() check.
    let resolveOrder: (() => void) | undefined;
    vi.mocked(socketPlaceComexOrder).mockImplementationOnce(
      () => new Promise<void>(resolve => (resolveOrder = resolve)),
    );
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', [{ price: 100, amount: 500 }]));
    logs.length = 0;

    const started = await runner.execute(pkg, makeConfig());
    expect(started).toBe(true);
    expect(onStart).toHaveBeenCalledTimes(1);

    const concurrentStart = await runner.execute(pkg, makeConfig());
    expect(concurrentStart).toBe(false);
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('操作包已在运行中'))).toBe(true);

    runner.cancel();
    resolveOrder?.();
  });

  it('invalidates preview books when cxobStore.resetVersion changes during or after preview', async () => {
    // Stale/empty cxobStore in foreign context: preview succeeds from socketGetBrokerData only when not invalidated.
    const pkg = {
      global: { name: 'ReconnectSnapshot' },
      groups: [{ name: 'G1', type: 'Manual', materials: { RAT: 10, DW: 10 } }],
      actions: [
        {
          name: 'Buy',
          type: 'CX Buy',
          group: 'G1',
          exchange: 'IC1',
          buyPartial: false,
          allowUnfilled: false,
          useCXInv: false,
        },
      ],
    } as unknown as UserData.ActionPackageData;

    // Case 1: reconnect happens mid-preview while DW.IC1 fails (missing DW skips shortage check in generateSteps).
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', [{ price: 100, amount: 2 }]));
    vi.mocked(socketGetBrokerData).mockImplementation(async cxTicker => {
      if (cxTicker === 'RAT.IC1') {
        return makeBroker('RAT.IC1', [{ price: 100, amount: 5 }]);
      }
      mockState.cxobResetVersion.value++;
      throw new Error('游戏连接已重置，请重试');
    });

    const { runner, logs, onStart } = createRunner();
    const ok = await runner.preview(
      {
        ...pkg,
        actions: [{ ...pkg.actions[0], buyPartial: true }],
      } as UserData.ActionPackageData,
      makeConfig(),
      { forceRefresh: true },
    );
    expect(ok).toBe(true);

    // Post-reconnect cxobStore and socket now have full supply: stale pre-reconnect RAT (amount 5) must NOT be reused.
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', [{ price: 120, amount: 500 }]));
    mockState.cxobBooks.set('DW.IC1', makeBroker('DW.IC1', [{ price: 50, amount: 500 }]));
    vi.mocked(socketGetBrokerData).mockImplementation(async cxTicker =>
      cxTicker === 'RAT.IC1'
        ? makeBroker('RAT.IC1', [{ price: 120, amount: 500 }])
        : makeBroker('DW.IC1', [{ price: 50, amount: 500 }]),
    );
    vi.mocked(socketPlaceComexOrder).mockClear();
    const started1 = await runner.execute(
      {
        ...pkg,
        actions: [{ ...pkg.actions[0], buyPartial: true }],
      } as UserData.ActionPackageData,
      makeConfig(),
      { reusePreviewBooks: true },
    );
    expect(started1).toBe(true);
    await vi.waitFor(() => {
      expect(socketPlaceComexOrder).toHaveBeenCalledTimes(2);
    });
    expect(socketPlaceComexOrder).toHaveBeenCalledWith(
      expect.objectContaining({ materialId: 'mat-RAT', amount: 10, price: 120 }),
    );
    runner.cancel();

    // Case 2: reconnect happens strictly between preview() returning and execute() starting.
    mockState.cxobBooks.clear();
    mockState.cxobBooks.set('RAT.IC1', makeBroker('RAT.IC1', []));
    mockState.cxobBooks.set('DW.IC1', makeBroker('DW.IC1', [{ price: 50, amount: 500 }]));
    vi.mocked(socketGetBrokerData).mockImplementation(async cxTicker =>
      makeBroker(cxTicker, [{ price: 90, amount: 500 }]),
    );
    logs.length = 0;
    onStart.mockClear();
    expect(await runner.preview(pkg, makeConfig(), { forceRefresh: true })).toBe(true);
    mockState.cxobResetVersion.value++;
    const started2 = await runner.execute(pkg, makeConfig(), { reusePreviewBooks: true });
    expect(started2).toBe(false);
    expect(onStart).not.toHaveBeenCalled();
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('操作包执行失败'))).toBe(true);
  });

  it('guards concurrent preview() and execute() re-entrancy during preview and preOpenTiles', async () => {
    let resolvePreviewFetch: ((broker: PrunApi.CXBroker) => void) | undefined;
    vi.mocked(socketGetBrokerData).mockImplementationOnce(
      () => new Promise<PrunApi.CXBroker>(resolve => (resolvePreviewFetch = resolve)),
    );

    const buyPkg = {
      global: { name: 'GuardPreview' },
      groups: [{ name: 'G1', type: 'Manual', materials: { RAT: 10 } }],
      actions: [{ name: 'Buy', type: 'CX Buy', group: 'G1', exchange: 'IC1', useCXInv: false }],
    } as unknown as UserData.ActionPackageData;

    const { runner, logs, onStart } = createRunner();
    const firstPreview = runner.preview(buyPkg, makeConfig(), { forceRefresh: true });
    const concurrentPreview = await runner.preview(buyPkg, makeConfig(), { forceRefresh: false });
    const concurrentExecute = await runner.execute(buyPkg, makeConfig());

    expect(concurrentPreview).toBe(false);
    expect(concurrentExecute).toBe(false);
    expect(logs.filter(l => l.tag === 'ERROR' && l.message.includes('正在预览中'))).toHaveLength(2);

    resolvePreviewFetch?.(makeBroker('RAT.IC1', [{ price: 100, amount: 500 }]));
    expect(await firstPreview).toBe(true);

    // Concurrent execute() during preOpenTiles must not start a second StepMachine.
    let resolveShowBuffer: ((win: HTMLDivElement) => void) | undefined;
    const win1 = { isConnected: true } as unknown as HTMLDivElement;
    vi.mocked(showBuffer).mockImplementationOnce(
      () => new Promise<HTMLDivElement>(resolve => (resolveShowBuffer = resolve)),
    );
    const sellPkg = {
      global: { name: 'GuardPreOpen' },
      groups: [],
      actions: [
        {
          name: 'Sell',
          type: 'CX Sell',
          ticker: 'RAT',
          exchange: 'IC1',
          amount: 5,
          sellMode: 'FILL',
        },
      ],
    } as unknown as UserData.ActionPackageData;

    logs.length = 0;
    const firstExec = runner.execute(sellPkg, makeConfig());
    await vi.waitFor(() => {
      expect(showBuffer).toHaveBeenCalledTimes(1);
    });
    const secondExec = await runner.execute(sellPkg, makeConfig());
    expect(secondExec).toBe(false);
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('操作包已在运行中'))).toBe(true);

    runner.cancel();
    resolveShowBuffer?.(win1);
    expect(await firstExec).toBe(false);
    expect(onStart).not.toHaveBeenCalled();
    expect(closeWindow).toHaveBeenCalledWith(win1);
  });

  it('closes opened windows and returns false when preOpenTiles throws', async () => {
    const win1 = { isConnected: true } as unknown as HTMLDivElement;
    vi.mocked(showBuffer)
      .mockResolvedValueOnce(win1)
      .mockRejectedValueOnce(new Error('showBuffer timeout'));

    const sellPkg = {
      global: { name: 'PreOpenThrow' },
      groups: [],
      actions: [
        {
          name: 'Sell1',
          type: 'CX Sell',
          ticker: 'RAT',
          exchange: 'IC1',
          amount: 5,
          sellMode: 'FILL',
        },
        {
          name: 'Sell2',
          type: 'CX Sell',
          ticker: 'DW',
          exchange: 'IC1',
          amount: 5,
          sellMode: 'FILL',
        },
      ],
    } as unknown as UserData.ActionPackageData;

    const { runner, logs, onStart } = createRunner();
    const started = await runner.execute(sellPkg, makeConfig());

    expect(started).toBe(false);
    expect(onStart).not.toHaveBeenCalled();
    expect(hideWindow).toHaveBeenCalledWith(win1);
    expect(closeWindow).toHaveBeenCalledWith(win1);
    expect(logs.some(l => l.tag === 'ERROR' && l.message.includes('预加载交易所窗口失败'))).toBe(
      true,
    );
  });

  it('clones pass-2 preview generation from the initial pkg snapshot when preload fetches missing books', async () => {
    mockState.cxobBooks.set('DW.IC1', makeBroker('DW.IC1', [{ price: 50, amount: 500 }]));
    const pkg = {
      global: { name: 'SnapshotConsistency' },
      groups: [
        { name: 'G1', type: 'Manual', materials: { DW: 10 } },
        { name: 'G2', type: 'Manual', materials: { RAT: 10 } },
      ],
      actions: [
        { name: 'BuyDw', type: 'CX Buy', group: 'G1', exchange: 'IC1', useCXInv: false },
        { name: 'BuyRat', type: 'CX Buy', group: 'G2', exchange: 'IC1', useCXInv: false },
      ],
    } as unknown as UserData.ActionPackageData;

    vi.mocked(socketGetBrokerData).mockImplementationOnce(async cxTicker => {
      // Mutate original pkg during preload async gap; pass 2 must still validate the initial snapshot.
      pkg.groups[1].materials!.RAT = 1;
      return makeBroker(cxTicker, [{ price: 100, amount: 5 }]);
    });

    const { runner, logs } = createRunner();
    const ok = await runner.preview(pkg, makeConfig(), { forceRefresh: false });

    expect(ok).toBe(false);
    expect(
      logs.some(l => l.tag === 'ERROR' && l.message.includes('没有足够的材料购买 10 RAT')),
    ).toBe(true);
  });
});
