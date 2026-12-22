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

import { newContractDraftAndFill, newContractDraftToGenerator } from './new-and-fill';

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

    expect(res).toEqual({ newNaturalId: 'CD-AAAA-1111' });
    expect(createAndFillDraftBySocketMock).toHaveBeenCalledTimes(1);
    expect(showBufferMock).toHaveBeenCalledWith('CONTD CD-AAAA-1111', {
      autoClose: false,
      size: [860, 850],
    });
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

  it('creates empty draft via socket and stores per-draft import payload for embedded generator', async () => {
    socketCreateDraftMock
      .mockResolvedValueOnce({ id: 'id-a', naturalId: 'CD-INVA-0001', status: 'VALID' })
      .mockResolvedValueOnce({ id: 'id-b', naturalId: 'CD-INVB-0002', status: 'VALID' });
    showBufferMock.mockResolvedValue(undefined);

    const jsonA = JSON.stringify({ template: 'SELL', currency: 'ICA', location: 'HRT', items: [] });
    const jsonB = JSON.stringify({ template: 'SELL', currency: 'AIC', location: 'ANT', items: [] });

    await newContractDraftToGenerator(jsonA);
    await newContractDraftToGenerator(jsonB);

    const ws = tileStateStore.get('contgen-import-embed') as {
      entries?: Record<string, string>;
    };
    expect(ws.entries).toEqual({
      'CD-INVA-0001': jsonA,
      'CD-INVB-0002': jsonB,
    });
    expect(showBufferMock.mock.calls).toEqual([
      ['CONTD CD-INVA-0001', { autoClose: false, size: [860, 850] }],
      ['CONTD CD-INVB-0002', { autoClose: false, size: [860, 850] }],
    ]);
  });
});
