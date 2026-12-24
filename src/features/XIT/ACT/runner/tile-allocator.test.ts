import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@src/infrastructure/prun-ui/attributes', () => ({
  getLiveTileId: vi.fn(() => null),
  getPrunId: vi.fn(),
  isValidTileId: (id: string | null | undefined): id is string =>
    typeof id === 'string' && /^\d+$/.test(id),
}));

vi.mock('@src/infrastructure/prun-api/client-messages', () => ({
  UI_TILES_CHANGE_COMMAND: vi.fn(),
}));

vi.mock('@src/infrastructure/prun-api/prun-api-listener', () => ({
  dispatchClientPrunMessage: vi.fn(() => false),
}));

vi.mock('@src/utils/dom', () => ({
  changeInputValue: vi.fn(),
  clickElement: vi.fn(async () => {}),
}));

vi.mock('@src/utils/sleep', () => ({
  sleep: vi.fn(async () => {}),
}));

vi.mock('@src/infrastructure/prun-ui/buffers', () => ({
  showBuffer: vi.fn(),
  setBufferSize: vi.fn(),
}));

vi.mock('@src/utils/css-utils.module.css', () => ({
  default: { hidden: 'hidden' },
}));

import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { sleep } from '@src/utils/sleep';
import { TileAllocator } from './tile-allocator';

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface FakeWindow {
  isConnected: boolean;
  classList: {
    add: ReturnType<typeof vi.fn>;
    contains: ReturnType<typeof vi.fn>;
  };
  contains: (node: unknown) => boolean;
  getElementsByClassName: ReturnType<typeof vi.fn>;
  closeBtn: { textContent: string; click: ReturnType<typeof vi.fn> };
  body: { __tileEl: { parentElement: object } };
  tile: PrunTile;
}

function makeFakeWindow(id: string): FakeWindow {
  const closeBtn = {
    textContent: 'x',
    click: vi.fn(),
  };
  const body = {
    __tileEl: {
      parentElement: {} as object,
    },
  };
  // In PrUn DOM, tile.container is body (tileEl.parentElement).
  body.__tileEl.parentElement = body;
  const win: FakeWindow = {
    isConnected: true,
    classList: {
      add: vi.fn(),
      contains: vi.fn(() => false),
    },
    contains: (node: unknown) => node === body || node === body.__tileEl,
    getElementsByClassName: vi.fn(() => [closeBtn]),
    closeBtn,
    body,
    tile: { id, container: body } as unknown as PrunTile,
  };
  closeBtn.click.mockImplementation(() => {
    win.isConnected = false;
  });
  return win;
}

describe('TileAllocator.requestWindow cancellation isolation', () => {
  const existingByCommand = new Map<string, PrunTile[]>();
  const tileByContainer = new Map<object, PrunTile>();

  beforeEach(() => {
    existingByCommand.clear();
    tileByContainer.clear();
    vi.mocked(showBuffer).mockReset();
    vi.mocked(sleep).mockReset();
    vi.mocked(sleep).mockResolvedValue(undefined);

    vi.stubGlobal('C', {
      Window: { body: 'window-body', button: 'window-button' },
      Tile: { tile: 'tile' },
      Node: { child: 'node-child', node: 'node' },
    });
    vi.stubGlobal('tiles', {
      find: (command: string) => existingByCommand.get(command) ?? [],
      findByContainer: (container: object | undefined) => {
        const found = container ? tileByContainer.get(container) : undefined;
        return found ? [found] : [];
      },
    });
    vi.stubGlobal('_$', (el: Record<string, unknown>, cls: string) => {
      if (cls === 'window-body') {
        return el.body;
      }
      if (cls === 'tile') {
        return el.__tileEl;
      }
      return undefined;
    });
    vi.stubGlobal('_$$', () => []);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createAllocator() {
    const ownerTile = {
      id: 'act-tile',
      container: {
        classList: { contains: () => false },
      },
    } as unknown as PrunTile;
    return new TileAllocator({
      tile: ownerTile,
      onBufferSplit: vi.fn(),
      shouldSplitBuffer: false,
    });
  }

  it('returns undefined without opening or closing existing windows when cancelled before opening', async () => {
    const existingWin = makeFakeWindow('existing-1');
    existingByCommand.set('CXPO RAT.IC1', [existingWin.tile]);

    const allocator = createAllocator();
    const result = await allocator.requestWindow('CXPO RAT.IC1', true, () => true);

    expect(result).toBeUndefined();
    expect(showBuffer).not.toHaveBeenCalled();
    expect(existingWin.closeBtn.click).not.toHaveBeenCalled();
    expect(existingWin.isConnected).toBe(true);
  });

  it('closes only Run 1 late-opened window after showBuffer while keeping Run 2 tracked window open', async () => {
    const run1Gate = deferred<HTMLDivElement>();
    const run1Win = makeFakeWindow('run1-tile');
    const run2Win = makeFakeWindow('run2-tile');
    tileByContainer.set(run1Win.body.__tileEl.parentElement, run1Win.tile);
    tileByContainer.set(run2Win.body.__tileEl.parentElement, run2Win.tile);

    vi.mocked(showBuffer)
      .mockReturnValueOnce(run1Gate.promise)
      .mockResolvedValueOnce(run2Win as unknown as HTMLDivElement);

    const allocator = createAllocator();
    let run1Cancelled = false;
    const run1Promise = allocator.requestWindow('CXPO RAT.IC1', true, () => run1Cancelled);

    // Run 1 stops before showBuffer resolves; Run 2 starts on the same allocator and opens its own window.
    run1Cancelled = true;
    const run2Tile = await allocator.requestWindow('CXPO DW.IC1', true, () => false);
    expect(run2Tile).toBe(run2Win.tile);
    expect(run2Win.classList.add).toHaveBeenCalledWith('hidden');
    expect(run2Win.isConnected).toBe(true);

    // Run 1's showBuffer settles late: must close ONLY Run 1's window, leaving Run 2's tracked window open.
    run1Gate.resolve(run1Win as unknown as HTMLDivElement);
    const run1Tile = await run1Promise;

    expect(run1Tile).toBeUndefined();
    expect(run1Win.closeBtn.click).toHaveBeenCalledTimes(1);
    expect(run1Win.classList.add).not.toHaveBeenCalled();
    expect(run2Win.closeBtn.click).not.toHaveBeenCalled();
    expect(run2Win.isConnected).toBe(true);

    // Run 2's own closeTrackedWindows() closes Run 2's window and never touches Run 1's already-closed window.
    allocator.closeTrackedWindows();
    expect(run2Win.closeBtn.click).toHaveBeenCalledTimes(1);
    expect(run1Win.closeBtn.click).toHaveBeenCalledTimes(1);
  });

  it('closes only the newly created window when cancelled during post-showBuffer sleep(0)', async () => {
    const sleepGate = deferred();
    const lateWin = makeFakeWindow('late-sleep-tile');
    tileByContainer.set(lateWin.body.__tileEl.parentElement, lateWin.tile);

    vi.mocked(showBuffer).mockResolvedValueOnce(lateWin as unknown as HTMLDivElement);
    vi.mocked(sleep).mockReturnValueOnce(sleepGate.promise);

    const allocator = createAllocator();
    let cancelled = false;
    const promise = allocator.requestWindow('CXPO RAT.IC1', true, () => cancelled);

    await Promise.resolve();
    cancelled = true;
    sleepGate.resolve();

    const tile = await promise;
    expect(tile).toBeUndefined();
    expect(lateWin.closeBtn.click).toHaveBeenCalledTimes(1);
    expect(lateWin.classList.add).not.toHaveBeenCalled();

    allocator.closeTrackedWindows();
    expect(lateWin.closeBtn.click).toHaveBeenCalledTimes(1);
  });

  it('reuses a pre-existing user window without tracking or closing it', async () => {
    const userWin = makeFakeWindow('user-tile');
    existingByCommand.set('CXPO RAT.IC1', [userWin.tile]);

    const allocator = createAllocator();
    const tile = await allocator.requestWindow('CXPO RAT.IC1', true, () => false);

    expect(tile).toBe(userWin.tile);
    expect(showBuffer).not.toHaveBeenCalled();
    allocator.closeTrackedWindows();
    expect(userWin.closeBtn.click).not.toHaveBeenCalled();
    expect(userWin.isConnected).toBe(true);
  });

  it('prevents same-command request from reusing a pending window awaiting sleep(0) that gets cancelled', async () => {
    const req1SleepGate = deferred();
    const win1 = makeFakeWindow('same-cmd-1');
    const win2 = makeFakeWindow('same-cmd-2');
    tileByContainer.set(win1.body.__tileEl.parentElement, win1.tile);
    tileByContainer.set(win2.body.__tileEl.parentElement, win2.tile);

    // Simulate real showBuffer registering the new tile in activeTiles before resolving.
    vi.mocked(showBuffer)
      .mockImplementationOnce(async command => {
        existingByCommand.set(command, [win1.tile]);
        return win1 as unknown as HTMLDivElement;
      })
      .mockImplementationOnce(async command => {
        const list = existingByCommand.get(command) ?? [];
        existingByCommand.set(command, [...list, win2.tile]);
        return win2 as unknown as HTMLDivElement;
      });
    vi.mocked(sleep).mockReturnValueOnce(req1SleepGate.promise).mockResolvedValueOnce(undefined);

    const allocator = createAllocator();
    let req1Cancelled = false;
    const req1Promise = allocator.requestWindow('CXPO RAT.IC1', true, () => req1Cancelled);

    // Advance until Request 1 has resolved showBuffer and is parked inside sleep(0).
    await Promise.resolve();
    req1Cancelled = true;

    // Request 2 requests the SAME command while win1 is still pending: must NOT reuse win1.
    const req2Tile = await allocator.requestWindow('CXPO RAT.IC1', true, () => false);
    expect(req2Tile).toBe(win2.tile);
    expect(showBuffer).toHaveBeenCalledTimes(2);
    expect(win2.isConnected).toBe(true);

    // Request 1 resumes from sleep(0): closes ONLY win1, leaving Request 2's win2 open and tracked.
    req1SleepGate.resolve();
    const req1Tile = await req1Promise;
    expect(req1Tile).toBeUndefined();
    expect(win1.closeBtn.click).toHaveBeenCalledTimes(1);
    expect(win2.closeBtn.click).not.toHaveBeenCalled();
    expect(win2.isConnected).toBe(true);

    allocator.closeTrackedWindows();
    expect(win2.closeBtn.click).toHaveBeenCalledTimes(1);
  });

  it('returns undefined immediately without calling sleep when showBuffer resolves undefined', async () => {
    vi.mocked(showBuffer).mockResolvedValueOnce(undefined as unknown as HTMLDivElement);

    const allocator = createAllocator();
    const tile = await allocator.requestWindow('CXPO RAT.IC1', true, () => false);

    expect(tile).toBeUndefined();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('leaves silent:false windows visible and untracked when active, but closes them when cancelled mid-open', async () => {
    const visibleWin = makeFakeWindow('sfc-visible');
    const cancelledWin = makeFakeWindow('sfc-cancelled');
    const cancelGate = deferred<HTMLDivElement>();
    tileByContainer.set(visibleWin.body.__tileEl.parentElement, visibleWin.tile);
    tileByContainer.set(cancelledWin.body.__tileEl.parentElement, cancelledWin.tile);

    vi.mocked(showBuffer)
      .mockResolvedValueOnce(visibleWin as unknown as HTMLDivElement)
      .mockReturnValueOnce(cancelGate.promise);

    const allocator = createAllocator();
    const activeTile = await allocator.requestWindow('SFC SHIP1', false, () => false);
    expect(activeTile).toBe(visibleWin.tile);
    expect(visibleWin.classList.add).not.toHaveBeenCalled();
    allocator.closeTrackedWindows();
    expect(visibleWin.closeBtn.click).not.toHaveBeenCalled();
    expect(visibleWin.isConnected).toBe(true);

    let cancelled = false;
    const cancelledPromise = allocator.requestWindow('SFC SHIP2', false, () => cancelled);
    cancelled = true;
    cancelGate.resolve(cancelledWin as unknown as HTMLDivElement);
    const lateTile = await cancelledPromise;

    expect(lateTile).toBeUndefined();
    expect(cancelledWin.closeBtn.click).toHaveBeenCalledTimes(1);
    expect(cancelledWin.isConnected).toBe(false);
  });

  it('registers pendingWindows via onWindowCreated before showBuffer resolves so cancel+reuse skips it', async () => {
    const req1Gate = deferred<HTMLDivElement>();
    const win1 = makeFakeWindow('early-pending-1');
    const win2 = makeFakeWindow('early-pending-2');
    tileByContainer.set(win1.body.__tileEl.parentElement, win1.tile);
    tileByContainer.set(win2.body.__tileEl.parentElement, win2.tile);

    vi.mocked(showBuffer)
      .mockImplementationOnce((command, options) => {
        options?.onWindowCreated?.(win1 as unknown as HTMLDivElement);
        existingByCommand.set(command, [win1.tile]);
        return req1Gate.promise;
      })
      .mockImplementationOnce(async (command, options) => {
        options?.onWindowCreated?.(win2 as unknown as HTMLDivElement);
        const list = existingByCommand.get(command) ?? [];
        existingByCommand.set(command, [...list, win2.tile]);
        return win2 as unknown as HTMLDivElement;
      });

    const allocator = createAllocator();
    let req1Cancelled = false;
    const req1Promise = allocator.requestWindow('CXPO RAT.IC1', true, () => req1Cancelled);

    // Before req1's showBuffer resolves, win1 is already in tiles: cancel req1 and start req2.
    req1Cancelled = true;
    expect(allocator.isPendingWindowTile(win1.tile)).toBe(true);
    const req2Tile = await allocator.requestWindow('CXPO RAT.IC1', true, () => false);
    expect(req2Tile).toBe(win2.tile);
    expect(showBuffer).toHaveBeenCalledTimes(2);

    // Resolving req1 closes ONLY win1, leaving win2 untouched.
    req1Gate.resolve(win1 as unknown as HTMLDivElement);
    expect(await req1Promise).toBeUndefined();
    expect(win1.closeBtn.click).toHaveBeenCalledTimes(1);
    expect(win2.closeBtn.click).not.toHaveBeenCalled();
    expect(allocator.isPendingWindowTile(win1.tile)).toBe(false);
  });

  it('passes force:true in manual requestTile fallback so showBuffer cannot reuse a pending window', async () => {
    const manualWin = makeFakeWindow('manual-tile');
    vi.mocked(showBuffer).mockResolvedValueOnce(manualWin as unknown as HTMLDivElement);

    const allocator = createAllocator();
    await allocator.requestTile('CXPO RAT.IC1');

    expect(showBuffer).toHaveBeenCalledWith('CXPO RAT.IC1', { force: true, autoSubmit: true });
  });
});
