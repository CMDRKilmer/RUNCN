import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockDispatchClientPrunMessage, mockClickElement } = vi.hoisted(() => ({
  mockDispatchClientPrunMessage: vi.fn(() => true),
  mockClickElement: vi.fn(async () => {}),
}));

vi.mock('@src/utils/reactive-dom', () => ({
  refAttributeValue: vi.fn(),
}));

vi.mock('@src/utils/dom', () => ({
  changeInputValue: vi.fn(),
  clickElement: mockClickElement,
}));

vi.mock('@src/utils/sleep', () => ({
  sleep: vi.fn(async () => {}),
}));

vi.mock('@src/utils/css-utils.module.css', () => ({
  default: { hidden: 'hidden' },
}));

vi.mock('@src/utils/on-node-disconnected', () => ({
  default: vi.fn(),
}));

vi.mock('@src/utils/watch', () => ({
  watchUntil: vi.fn(async () => {}),
}));

vi.mock('@src/utils/on-node-tree-mutation', () => ({
  onNodeTreeMutation: vi.fn(),
}));

vi.mock('@src/infrastructure/prun-api/prun-api-listener', () => ({
  dispatchClientPrunMessage: mockDispatchClientPrunMessage,
}));

import { getLiveTileId, isValidTileId } from './attributes';
import { setBufferSize, showBuffer } from './buffers';

describe('isValidTileId', () => {
  it('accepts non-empty digit strings', () => {
    expect(isValidTileId('0')).toBe(true);
    expect(isValidTileId('1')).toBe(true);
    expect(isValidTileId('42')).toBe(true);
    expect(isValidTileId('007')).toBe(true);
  });

  it('rejects missing, non-numeric, or malformed IDs', () => {
    expect(isValidTileId(null)).toBe(false);
    expect(isValidTileId(undefined)).toBe(false);
    expect(isValidTileId('')).toBe(false);
    expect(isValidTileId(' ')).toBe(false);
    expect(isValidTileId('null')).toBe(false);
    expect(isValidTileId('undefined')).toBe(false);
    expect(isValidTileId('NaN')).toBe(false);
    expect(isValidTileId('-1')).toBe(false);
    expect(isValidTileId('1.5')).toBe(false);
    expect(isValidTileId('12a')).toBe(false);
    expect(isValidTileId('abc')).toBe(false);
  });
});

describe('setBufferSize', () => {
  beforeEach(() => {
    mockDispatchClientPrunMessage.mockClear();
    vi.stubGlobal('document', {
      body: {
        clientWidth: 1200,
        clientHeight: 800,
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('skips dispatching for invalid IDs or non-finite dimensions', () => {
    setBufferSize('', 500, 400);
    setBufferSize('NaN', 500, 400);
    setBufferSize('abc', 500, 400);
    setBufferSize('12', Number.NaN, 400);
    setBufferSize('12', 500, Number.POSITIVE_INFINITY);
    setBufferSize('12', Number.NEGATIVE_INFINITY, 400);

    expect(mockDispatchClientPrunMessage).not.toHaveBeenCalled();
  });

  it('dispatches clamped dimensions for valid numeric tile IDs', () => {
    setBufferSize('12', 50, 2000);

    expect(mockDispatchClientPrunMessage).toHaveBeenCalledWith({
      messageType: 'UI_WINDOWS_UPDATE_SIZE',
      payload: {
        id: '12',
        size: {
          width: 100,
          height: 750,
        },
      },
    });
  });
});

describe('showBuffer existing window reuse guard', () => {
  beforeEach(() => {
    mockDispatchClientPrunMessage.mockClear();
    mockClickElement.mockClear();
    vi.stubGlobal('document', {
      body: {
        clientWidth: 1200,
        clientHeight: 800,
      },
    });
    vi.stubGlobal('C', {
      Window: { window: 'window', header: 'window-header' },
      Tile: { tile: 'tile' },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('falls back to clicking window header and skips resize when live tile id is invalid', async () => {
    const header = { id: 'header' };
    const win = { id: 'win' };
    const tileEl = { getAttribute: () => null };
    const container = { contains: () => true };
    const frame = {
      closest: (selector: string) =>
        selector === '.window' ? win : selector === '.tile' ? tileEl : null,
      getAttribute: () => null,
    };
    vi.stubGlobal('_$', (el: unknown, cls: string) =>
      el === win && cls === 'window-header' ? header : undefined,
    );
    vi.stubGlobal('tiles', {
      find: () => [{ id: '', docked: false, container, frame }],
    });

    const result = await showBuffer('CXPO RAT.IC1', { size: [550, 420] });

    expect(result).toBe(win);
    expect(mockDispatchClientPrunMessage).not.toHaveBeenCalled();
    expect(mockClickElement).toHaveBeenCalledWith(header);
  });

  it('reads live data-prun-id when cached tile.id snapshot is empty', async () => {
    const win = { id: 'win' };
    const tileEl = { getAttribute: (name: string) => (name === 'data-prun-id' ? '12' : null) };
    const container = { contains: () => true };
    const frame = {
      closest: (selector: string) =>
        selector === '.window' ? win : selector === '.tile' ? tileEl : null,
      getAttribute: () => null,
    };
    vi.stubGlobal('tiles', {
      find: () => [{ id: '', docked: false, container, frame }],
    });

    expect(getLiveTileId(frame as unknown as HTMLElement)).toBe('12');

    const result = await showBuffer('CXPO RAT.IC1', { size: [550, 420] });

    expect(result).toBe(win);
    expect(mockClickElement).not.toHaveBeenCalled();
    expect(mockDispatchClientPrunMessage).toHaveBeenNthCalledWith(1, {
      messageType: 'UI_WINDOWS_REQUEST_FOCUS',
      payload: { id: '12' },
    });
    expect(mockDispatchClientPrunMessage).toHaveBeenNthCalledWith(2, {
      messageType: 'UI_WINDOWS_UPDATE_SIZE',
      payload: { id: '12', size: { width: 550, height: 420 } },
    });
  });
});
