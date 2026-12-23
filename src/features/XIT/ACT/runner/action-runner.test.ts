import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  cxobBooks: new Map<string, PrunApi.CXBroker>(),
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
  cxStore: {
    fetched: false,
    prices: new Map(),
  },
}));

vi.mock('@src/infrastructure/prun-api/data/cxob', () => ({
  cxobStore: {
    getByTicker: (key: string) => mockState.cxobBooks.get(key),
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
      code ? { code, currency: { code: 'ICA', decimals: 2 } } : undefined,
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
      id ? { id, items: mockState.warehouseStock.get(id) ?? [] } : undefined,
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
import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';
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
  const onStatusChanged = vi.fn();
  const runner = new ActionRunner({
    tile: {
      frame: { closest: () => null },
      container: { classList: { contains: () => false } },
    } as unknown as PrunTile,
    log: new Logger((tag, message) => logs.push({ tag, message })),
    onBufferSplit: vi.fn(),
    shouldSplitBuffer: false,
    onStart: vi.fn(),
    onEnd: vi.fn(),
    onStatusChanged,
    onActReady: vi.fn(),
    isAutoAct: () => true,
  });
  return { runner, logs, onStatusChanged };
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
    mockState.warehouseStock.clear();
    vi.mocked(socketGetBrokerData).mockReset();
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
});
