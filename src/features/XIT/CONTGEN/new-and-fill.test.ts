import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  createAndFillDraftBySocketMock,
  socketCreateDraftMock,
  showBufferMock,
  matchBufferSizeMock,
  tileStateStore,
} = vi.hoisted(() => ({
  createAndFillDraftBySocketMock: vi.fn(),
  socketCreateDraftMock: vi.fn(),
  showBufferMock: vi.fn(),
  matchBufferSizeMock: vi.fn<(command: string) => [number, number]>(() => [860, 850]),
  tileStateStore: new Map<string, Record<string, unknown>>(),
}));

vi.mock('@src/infrastructure/prun-api/contract-draft-socket', async () => {
  const actual = await vi.importActual<
    typeof import('@src/infrastructure/prun-api/contract-draft-socket')
  >('@src/infrastructure/prun-api/contract-draft-socket');
  return {
    parseAndValidateDraftConfig: actual.parseAndValidateDraftConfig,
    createAndFillDraftBySocket: (...args: unknown[]) => createAndFillDraftBySocketMock(...args),
    socketCreateDraft: (...args: unknown[]) => socketCreateDraftMock(...args),
  };
});

vi.mock('@src/infrastructure/prun-ui/buffers', () => ({
  showBuffer: (...args: unknown[]) => showBufferMock(...args),
}));

vi.mock('@src/infrastructure/prun-ui/buffer-sizes', () => ({
  matchBufferSize: (command: string) => matchBufferSizeMock(command),
}));

vi.mock('@src/store/user-data-tiles', () => ({
  getTileState: <T extends Record<string, unknown>>(key: string): T => {
    let state = tileStateStore.get(key);
    if (!state) {
      state = {};
      tileStateStore.set(key, state);
    }
    return state as T;
  },
}));

import {
  consumeContgenEmbedImport,
  EMBED_IMPORT_TTL_MS,
  newContractDraftAndFill,
  newContractDraftToGenerator,
} from './new-and-fill';

describe('XIT/CONTGEN/new-and-fill', () => {
  beforeEach(() => {
    createAndFillDraftBySocketMock.mockReset();
    socketCreateDraftMock.mockReset();
    showBufferMock.mockReset();
    matchBufferSizeMock.mockClear();
    tileStateStore.clear();
  });

  it('creates and fills via socket, then opens CONTD <naturalId> with matched buffer size', async () => {
    createAndFillDraftBySocketMock.mockResolvedValue({
      id: 'id-1',
      naturalId: 'CD-AAAA-1111',
      status: 'VALID',
    });
    showBufferMock.mockResolvedValue(undefined);

    const res = await newContractDraftAndFill(
      JSON.stringify({
        template: 'BUY',
        currency: 'ICA',
        location: 'HRT',
        name: 'BUY100ICA',
        items: [{ commodity: 'RAT', amount: 1, price: 100 }],
      }),
    );

    expect(res).toEqual({ newNaturalId: 'CD-AAAA-1111', bufferOpened: true });
    expect(createAndFillDraftBySocketMock).toHaveBeenCalledTimes(1);
    expect(showBufferMock).toHaveBeenCalledWith('CONTD CD-AAAA-1111', {
      autoClose: false,
      size: [860, 850],
    });
  });

  it('returns saved naturalId with bufferOpened: false when opening CONTD throws, disconnects, shows selector/warning, or lacks tile', async () => {
    const prevC = (globalThis as { C?: unknown }).C;
    (globalThis as { C?: unknown }).C = {
      PanelSelector: { input: 'sel-input' },
      Tile: { warning: 'tile-warning', tile: 'tile-root' },
    };
    try {
      createAndFillDraftBySocketMock
        .mockResolvedValueOnce({ id: 'id-1', naturalId: 'CD-OPEN-0001', status: 'VALID' })
        .mockResolvedValueOnce({ id: 'id-2', naturalId: 'CD-OPEN-0002', status: 'VALID' })
        .mockResolvedValueOnce({ id: 'id-3', naturalId: 'CD-OPEN-0003', status: 'VALID' })
        .mockResolvedValueOnce({ id: 'id-4', naturalId: 'CD-OPEN-0004', status: 'VALID' })
        .mockResolvedValueOnce({ id: 'id-5', naturalId: 'CD-OPEN-0005', status: 'VALID' });
      showBufferMock
        .mockRejectedValueOnce(new Error('showBuffer: 等待新窗口超时'))
        .mockResolvedValueOnce({ isConnected: false, querySelector: () => null })
        .mockResolvedValueOnce({
          isConnected: true,
          querySelector: (sel: string) => (sel === '.sel-input' ? {} : null),
        })
        .mockResolvedValueOnce({
          isConnected: true,
          querySelector: (sel: string) => (sel === '.tile-warning' ? {} : null),
        })
        .mockResolvedValueOnce({
          isConnected: true,
          querySelector: () => null,
        });

      const cfg = JSON.stringify({
        template: 'BUY',
        currency: 'ICA',
        location: 'HRT',
        items: [{ commodity: 'RAT', amount: 1, price: 100 }],
      });

      await expect(newContractDraftAndFill(cfg)).resolves.toEqual({
        newNaturalId: 'CD-OPEN-0001',
        bufferOpened: false,
        bufferError: 'showBuffer: 等待新窗口超时',
      });
      await expect(newContractDraftAndFill(cfg)).resolves.toEqual({
        newNaturalId: 'CD-OPEN-0002',
        bufferOpened: false,
        bufferError: '窗口在打开后已关闭',
      });
      await expect(newContractDraftAndFill(cfg)).resolves.toEqual({
        newNaturalId: 'CD-OPEN-0003',
        bufferOpened: false,
        bufferError: '窗口未能切换至 CONTD CD-OPEN-0003',
      });
      await expect(newContractDraftAndFill(cfg)).resolves.toEqual({
        newNaturalId: 'CD-OPEN-0004',
        bufferOpened: false,
        bufferError: '窗口打开时出现警告（CONTD CD-OPEN-0004）',
      });
      await expect(newContractDraftAndFill(cfg)).resolves.toEqual({
        newNaturalId: 'CD-OPEN-0005',
        bufferOpened: false,
        bufferError: '窗口未加载磁贴（CONTD CD-OPEN-0005）',
      });
    } finally {
      (globalThis as { C?: unknown }).C = prevC;
    }
  });

  it('opens two distinct CONTD windows when called twice (e.g. FX swap legs)', async () => {
    createAndFillDraftBySocketMock
      .mockResolvedValueOnce({ id: 'id-1', naturalId: 'CD-BUY1-0001', status: 'VALID' })
      .mockResolvedValueOnce({ id: 'id-2', naturalId: 'CD-SEL2-0002', status: 'VALID' });
    showBufferMock.mockResolvedValue(undefined);

    await newContractDraftAndFill(
      JSON.stringify({
        template: 'BUY',
        currency: 'ICA',
        location: 'HRT',
        items: [{ commodity: 'RAT', amount: 1, price: 100 }],
      }),
    );
    await newContractDraftAndFill(
      JSON.stringify({
        template: 'SELL',
        currency: 'AIC',
        location: 'HRT',
        items: [{ commodity: 'RAT', amount: 1, price: 100 }],
      }),
    );

    expect(showBufferMock.mock.calls).toEqual([
      ['CONTD CD-BUY1-0001', { autoClose: false, size: [860, 850] }],
      ['CONTD CD-SEL2-0002', { autoClose: false, size: [860, 850] }],
    ]);
  });

  it('creates empty draft via socket and stores timestamped per-draft import payloads', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-23T00:00:00Z'));
      socketCreateDraftMock
        .mockResolvedValueOnce({ id: 'id-a', naturalId: 'CD-INVA-0001', status: 'VALID' })
        .mockResolvedValueOnce({ id: 'id-b', naturalId: 'CD-INVB-0002', status: 'VALID' });
      showBufferMock.mockResolvedValue(undefined);

      const jsonA = JSON.stringify({
        template: 'SELL',
        currency: 'ICA',
        location: 'HRT',
        items: [],
      });
      const jsonB = JSON.stringify({
        template: 'SELL',
        currency: 'AIC',
        location: 'ANT',
        items: [],
      });

      await newContractDraftToGenerator(jsonA);
      await newContractDraftToGenerator(jsonB);

      const ws = tileStateStore.get('contgen-import-embed') as {
        entries?: Record<string, { json: string; at: number }>;
        json?: string;
        draftId?: string;
        at?: number;
      };
      const expectedAt = Date.now();
      expect(ws.entries).toEqual({
        'CD-INVA-0001': { json: jsonA, at: expectedAt },
        'CD-INVB-0002': { json: jsonB, at: expectedAt },
      });
      // 最新条目同步镜像到顶层字段，兼容回退旧版本读取。
      expect(ws.json).toBe(jsonB);
      expect(ws.draftId).toBe('CD-INVB-0002');
      expect(ws.at).toBe(expectedAt);
      expect(showBufferMock.mock.calls).toEqual([
        ['CONTD CD-INVA-0001', { autoClose: false, size: [860, 850] }],
        ['CONTD CD-INVB-0002', { autoClose: false, size: [860, 850] }],
      ]);

      // 逆序消费 B 时，顶层镜像回填为仍未消费的 A；再消费 A 后全部清空。
      expect(consumeContgenEmbedImport('CD-INVB-0002')).toBe(jsonB);
      expect(ws.json).toBe(jsonA);
      expect(ws.draftId).toBe('CD-INVA-0001');
      expect(consumeContgenEmbedImport('cd-inva-0001')).toBe(jsonA);
      expect(consumeContgenEmbedImport('CD-INVA-0001')).toBeUndefined();
      expect(ws.entries).toBeUndefined();
      expect(ws.json).toBeUndefined();
      expect(ws.draftId).toBeUndefined();
      expect(ws.at).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects invalid JSON before creating an empty draft for the embedded generator', async () => {
    await expect(newContractDraftToGenerator('{bad-json')).rejects.toThrow();
    expect(socketCreateDraftMock).not.toHaveBeenCalled();
  });

  it('drops malformed non-object entries without throwing', () => {
    tileStateStore.set('contgen-import-embed', { entries: null });
    expect(consumeContgenEmbedImport('CD-BAD1-0001')).toBeUndefined();
    expect(tileStateStore.get('contgen-import-embed')).toEqual({});

    tileStateStore.set('contgen-import-embed', { entries: ['invalid'] });
    expect(consumeContgenEmbedImport('CD-BAD2-0002')).toBeUndefined();
    expect(tileStateStore.get('contgen-import-embed')).toEqual({});
  });

  it('expires and prunes stale embed import entries past the 5-minute TTL', async () => {
    vi.useFakeTimers();
    try {
      const t0 = new Date('2026-12-23T00:00:00Z').getTime();
      vi.setSystemTime(t0);
      socketCreateDraftMock
        .mockResolvedValueOnce({ id: 'id-old', naturalId: 'CD-OLD1-0001', status: 'VALID' })
        .mockResolvedValueOnce({ id: 'id-new', naturalId: 'CD-NEW2-0002', status: 'VALID' });
      showBufferMock.mockResolvedValue(undefined);

      const staleJson = JSON.stringify({
        template: 'BUY',
        currency: 'ICA',
        location: 'HRT',
        items: [],
      });
      const freshJson = JSON.stringify({
        template: 'SELL',
        currency: 'ICA',
        location: 'HRT',
        items: [],
      });

      await newContractDraftToGenerator(staleJson);
      // 模拟旧格式无时间戳的残留条目
      const ws = tileStateStore.get('contgen-import-embed') as {
        entries?: Record<string, unknown>;
      };
      ws.entries!['CD-LEGACY-9999'] = staleJson;

      vi.setSystemTime(t0 + EMBED_IMPORT_TTL_MS);
      expect(consumeContgenEmbedImport('CD-OLD1-0001')).toBeUndefined();
      expect(ws.entries).toBeUndefined();

      // 再次写入过期后顺带清理其他草案的残留条目
      ws.entries = { 'CD-STALE-0003': { json: staleJson, at: t0 } };
      await newContractDraftToGenerator(freshJson);
      expect(ws.entries).toEqual({
        'CD-NEW2-0002': { json: freshJson, at: t0 + EMBED_IMPORT_TTL_MS },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces TTL and draftId matching on legacy top-level embed import state', () => {
    const t0 = 1_700_000_000_000;
    const legacyJson = JSON.stringify({
      template: 'BUY',
      currency: 'ICA',
      location: 'HRT',
      items: [],
    });
    tileStateStore.set('contgen-import-embed', {
      json: legacyJson,
      draftId: 'CD-LEG1-0001',
      at: t0,
    });

    // 目标草案不匹配时不消费
    expect(consumeContgenEmbedImport('CD-OTHER-0002', t0 + 1000)).toBeUndefined();
    // 过期或缺少时间戳时丢弃并清理
    expect(consumeContgenEmbedImport('CD-LEG1-0001', t0 + EMBED_IMPORT_TTL_MS)).toBeUndefined();
    expect(tileStateStore.get('contgen-import-embed')).toEqual({});

    tileStateStore.set('contgen-import-embed', {
      json: legacyJson,
      draftId: 'CD-LEG1-0001',
    });
    expect(consumeContgenEmbedImport('CD-LEG1-0001', t0 + 1000)).toBeUndefined();
    expect(tileStateStore.get('contgen-import-embed')).toEqual({});

    // 未过期且匹配时消费并清理
    tileStateStore.set('contgen-import-embed', {
      json: legacyJson,
      draftId: 'CD-LEG1-0001',
      at: t0,
    });
    expect(consumeContgenEmbedImport('CD-LEG1-0001', t0 + EMBED_IMPORT_TTL_MS - 1)).toBe(
      legacyJson,
    );
    expect(tileStateStore.get('contgen-import-embed')).toEqual({});
  });
});
