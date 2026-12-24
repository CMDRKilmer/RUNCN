import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionStep } from '@src/features/XIT/ACT/shared-types';
import type { Logger } from '@src/features/XIT/ACT/runner/logger';
import type { TileAllocator } from '@src/features/XIT/ACT/runner/tile-allocator';

type MockContext = {
  data: ActionStep;
  setStatus: (status: string) => void;
  waitAct: (status?: string) => Promise<void>;
  cacheDescription: (text?: string) => void;
  complete: () => Promise<void>;
  skip: () => void;
  fail: (message?: string) => void;
  requestTile: (command: string, silent?: boolean) => Promise<PrunTile | undefined>;
  isCancelled: () => boolean;
};

type MockExecute = (ctx: MockContext) => Promise<void>;

const executors = vi.hoisted(() => new Map<string, MockExecute>());

vi.mock('@src/features/XIT/ACT/act-registry', () => ({
  act: {
    getActionStepInfo: (type: string) => ({
      description: () => type,
      execute: (ctx: MockContext) => {
        const fn = executors.get(type);
        if (!fn) {
          throw new Error(`Missing executor for ${type}`);
        }
        return fn(ctx);
      },
    }),
  },
}));

import { StepMachine } from './step-machine';

function createHarness() {
  const log = {
    info: vi.fn(),
    success: vi.fn(),
    skip: vi.fn(),
    warning: vi.fn(),
    error: vi.fn(),
    runtimeError: vi.fn(),
    cancel: vi.fn(),
  } as unknown as Logger;
  const onStart = vi.fn();
  const onEnd = vi.fn();
  const onStatusChanged = vi.fn();
  const onActReady = vi.fn();
  const onBufferSplit = vi.fn();
  const tileAllocator = {
    requestWindow: vi.fn(),
    requestTile: vi.fn(),
    isPendingWindowTile: vi.fn<(tile: PrunTile) => boolean>(() => false),
    closeTrackedWindows: vi.fn(),
  };
  return {
    log,
    onStart,
    onEnd,
    onStatusChanged,
    onActReady,
    tileAllocator,
    create(steps: ActionStep[], autoAct: boolean | (() => boolean) = true) {
      const isAutoAct = typeof autoAct === 'function' ? autoAct : () => autoAct;
      return new StepMachine(steps, {
        tile: {} as PrunTile,
        log,
        tileAllocator: tileAllocator as unknown as TileAllocator,
        onBufferSplit,
        onStart,
        onEnd,
        onStatusChanged,
        onActReady,
        isAutoAct,
      });
    },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('StepMachine terminal guards', () => {
  beforeEach(() => {
    executors.clear();
  });

  it('invokes onEnd only once when stop is called repeatedly', async () => {
    const gate = deferred();
    executors.set('HANG', async () => {
      await gate.promise;
    });

    const harness = createHarness();
    const machine = harness.create([{ type: 'HANG' }]);
    machine.start();
    machine.stop(false);
    machine.stop(true);
    gate.resolve();
    await Promise.resolve();

    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.onEnd).toHaveBeenCalledWith(false);
  });

  it('ignores late fail and late rejection from parallel steps after stop', async () => {
    const first = deferred();
    const second = deferred();
    const third = deferred();
    let secondCtx!: MockContext;

    executors.set('STEP_1', async ctx => {
      await first.promise;
      ctx.fail('first failed');
    });
    executors.set('STEP_2', async ctx => {
      secondCtx = ctx;
      await second.promise;
      ctx.fail('late second failed');
    });
    executors.set('STEP_3', async () => {
      await third.promise;
      throw new Error('late reject');
    });

    const harness = createHarness();
    const machine = harness.create([
      { type: 'STEP_1', parallelGroup: 'buy' },
      { type: 'STEP_2', parallelGroup: 'buy' },
      { type: 'STEP_3', parallelGroup: 'buy' },
    ]);
    machine.start();

    first.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(secondCtx.isCancelled()).toBe(true);

    second.resolve();
    third.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.log.error).toHaveBeenCalledTimes(2);
    expect(harness.log.error).toHaveBeenNthCalledWith(1, 'first failed');
    expect(harness.log.error).toHaveBeenNthCalledWith(2, '操作包执行失败');
    expect(harness.log.runtimeError).not.toHaveBeenCalled();
  });

  it('ignores duplicate terminal callbacks on the same step', async () => {
    const gate = deferred();
    executors.set('STEP_A', async ctx => {
      await Promise.all([ctx.complete(), ctx.complete()]);
      ctx.skip();
      ctx.fail('should be ignored');
      gate.resolve();
    });

    const harness = createHarness();
    const machine = harness.create([{ type: 'STEP_A', parallelGroup: 'buy' }]);
    machine.start();
    await gate.promise;
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(harness.log.success).toHaveBeenCalledTimes(2);
    expect(harness.log.skip).not.toHaveBeenCalled();
    expect(harness.log.error).not.toHaveBeenCalled();
    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('invalidates skipped in-flight step so late side effects and complete do not double-advance', async () => {
    const firstGate = deferred();
    const secondGate = deferred();
    let firstCtx!: MockContext;
    let firstSubmitted = false;
    let secondRuns = 0;

    executors.set('STEP_1', async ctx => {
      firstCtx = ctx;
      await firstGate.promise;
      if (!ctx.isCancelled()) {
        firstSubmitted = true;
      }
      ctx.setStatus('stale status');
      ctx.cacheDescription('stale desc');
      await ctx.complete();
    });
    executors.set('STEP_2', async ctx => {
      secondRuns++;
      await secondGate.promise;
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create([{ type: 'STEP_1' }, { type: 'STEP_2' }], false);
    machine.start();

    expect(firstCtx.isCancelled()).toBe(false);
    machine.skip();
    expect(firstCtx.isCancelled()).toBe(true);
    expect(secondRuns).toBe(1);

    harness.onStatusChanged.mockClear();
    firstGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(firstSubmitted).toBe(false);
    expect(harness.onStatusChanged).not.toHaveBeenCalled();
    expect(secondRuns).toBe(1);
    expect(harness.onEnd).not.toHaveBeenCalled();

    secondGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('rejects pending waitAct on skip so finally cleanup runs without stopping the package', async () => {
    let cleanedUp = false;
    let secondRuns = 0;

    executors.set('WAIT_STEP', async ctx => {
      try {
        await ctx.waitAct();
      } finally {
        cleanedUp = true;
      }
    });
    executors.set('NEXT_STEP', async ctx => {
      secondRuns++;
      ctx.cacheDescription('自定义描述：价格 135.25');
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create([{ type: 'WAIT_STEP' }, { type: 'NEXT_STEP' }], false);
    machine.start();
    await Promise.resolve();

    machine.skip();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(cleanedUp).toBe(true);
    expect(secondRuns).toBe(1);
    expect(harness.log.runtimeError).not.toHaveBeenCalled();
    expect(harness.log.success).toHaveBeenCalledWith('自定义描述：价格 135.25');
    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('cancels all remaining steps in a parallel group on skip even after the last-started step completes', async () => {
    const firstGate = deferred();
    const secondGate = deferred();
    const thirdGate = deferred();
    const afterGate = deferred();
    let firstCtx!: MockContext;
    let secondCtx!: MockContext;
    let lateSubmissions = 0;
    let afterRuns = 0;

    executors.set('P_1', async ctx => {
      firstCtx = ctx;
      await firstGate.promise;
      if (!ctx.isCancelled()) {
        lateSubmissions++;
      }
      await ctx.complete();
    });
    executors.set('P_2', async ctx => {
      secondCtx = ctx;
      await secondGate.promise;
      if (!ctx.isCancelled()) {
        lateSubmissions++;
      }
      await ctx.complete();
    });
    executors.set('P_3', async ctx => {
      await thirdGate.promise;
      await ctx.complete();
    });
    executors.set('AFTER', async ctx => {
      afterRuns++;
      await afterGate.promise;
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create(
      [
        { type: 'P_1', parallelGroup: 'buy' },
        { type: 'P_2', parallelGroup: 'buy' },
        { type: 'P_3', parallelGroup: 'buy' },
        { type: 'AFTER' },
      ],
      true,
    );
    machine.start();

    // Last-started step completes first; earlier parallel steps are still running.
    thirdGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(machine.isRunning).toBe(true);
    expect(afterRuns).toBe(0);

    // Skipping must cancel BOTH remaining parallel steps and advance cleanly to AFTER.
    machine.skip();
    expect(firstCtx.isCancelled()).toBe(true);
    expect(secondCtx.isCancelled()).toBe(true);
    expect(harness.log.skip).toHaveBeenCalledTimes(2);
    expect(afterRuns).toBe(1);

    // Late resolution of skipped parallel steps must not submit or double-advance.
    firstGate.resolve();
    secondGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(lateSubmissions).toBe(0);
    expect(afterRuns).toBe(1);
    expect(harness.onEnd).not.toHaveBeenCalled();

    afterGate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('does not start remaining parallel steps when the first step calls fail() synchronously', async () => {
    const started: string[] = [];
    executors.set('P_FAIL', async ctx => {
      started.push('P_FAIL');
      ctx.fail('insufficient stock');
    });
    executors.set('P_SECOND', async () => {
      started.push('P_SECOND');
    });
    executors.set('P_THIRD', async () => {
      started.push('P_THIRD');
    });

    const harness = createHarness();
    const machine = harness.create([
      { type: 'P_FAIL', parallelGroup: 'cx-sell' },
      { type: 'P_SECOND', parallelGroup: 'cx-sell' },
      { type: 'P_THIRD', parallelGroup: 'cx-sell' },
    ]);
    machine.start();
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(started).toEqual(['P_FAIL']);
    expect(machine.isRunning).toBe(false);
    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.onEnd).toHaveBeenCalledWith(false);
  });

  it('pre-collects parallel batch so sync skip() cannot interleave later non-parallel or same-group steps', async () => {
    const p2Gate = deferred();
    const m1Gate = deferred();
    const p3Gate = deferred();
    const started: string[] = [];

    executors.set('P_1_SKIP', async ctx => {
      started.push('P_1_SKIP');
      ctx.skip();
    });
    executors.set('P_2', async ctx => {
      started.push('P_2');
      await p2Gate.promise;
      await ctx.complete();
    });
    executors.set('M_1', async ctx => {
      started.push('M_1');
      await m1Gate.promise;
      await ctx.complete();
    });
    executors.set('P_3', async ctx => {
      started.push('P_3');
      await p3Gate.promise;
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create([
      { type: 'P_1_SKIP', parallelGroup: 'cx-buy' },
      { type: 'P_2', parallelGroup: 'cx-buy' },
      { type: 'M_1' },
      { type: 'P_3', parallelGroup: 'cx-buy' },
    ]);
    machine.start();

    // Only the first parallel batch may have started; M_1 and later P_3 must wait for P_2.
    expect(started).toEqual(['P_1_SKIP', 'P_2']);
    expect(harness.onEnd).not.toHaveBeenCalled();

    p2Gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(started).toEqual(['P_1_SKIP', 'P_2', 'M_1']);
    expect(harness.onEnd).not.toHaveBeenCalled();

    m1Gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(started).toEqual(['P_1_SKIP', 'P_2', 'M_1', 'P_3']);
    expect(harness.onEnd).not.toHaveBeenCalled();

    p3Gate.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('handles parallel-group waitAct with mid-run autoAct toggle off/on without deadlocking', async () => {
    let autoAct = true;
    const pre1 = deferred();
    const pre2 = deferred();
    const pre3 = deferred();
    const post1 = deferred();
    const resumed: string[] = [];

    executors.set('P_1', async ctx => {
      await pre1.promise;
      await ctx.waitAct('Confirm P1');
      resumed.push('P_1');
      ctx.setStatus('Submitting P1...');
      await post1.promise;
      await ctx.complete();
    });
    executors.set('P_2', async ctx => {
      await pre2.promise;
      await ctx.waitAct('Confirm P2');
      resumed.push('P_2');
      await ctx.complete();
    });
    executors.set('P_3', async ctx => {
      await pre3.promise;
      await ctx.waitAct('Confirm P3');
      resumed.push('P_3');
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create(
      [
        { type: 'P_1', parallelGroup: 'buy' },
        { type: 'P_2', parallelGroup: 'buy' },
        { type: 'P_3', parallelGroup: 'buy' },
      ],
      () => autoAct,
    );
    machine.start();

    // User toggles auto mode OFF before the parallel steps reach waitAct().
    autoAct = false;
    pre1.resolve();
    pre2.resolve();
    pre3.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Prompt must stay on the first waiter (P1), not overwritten by P2/P3.
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Confirm P1');
    expect(harness.onActReady).toHaveBeenCalledTimes(1);

    // Manual act() resolves P1 and immediately re-prompts for P2.
    harness.onStatusChanged.mockClear();
    harness.onActReady.mockClear();
    machine.act();
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Confirm P2');
    expect(harness.onActReady).toHaveBeenCalledTimes(1);

    // When P1 resumes and calls setStatus(), it must NOT clobber P2's waiting prompt.
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(resumed).toEqual(['P_1']);
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Confirm P2');

    // When P1 completes while P2/P3 are still waiting, P2 remains prompted.
    harness.onStatusChanged.mockClear();
    harness.onActReady.mockClear();
    post1.resolve();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Confirm P2');
    expect(harness.onActReady).toHaveBeenCalledTimes(1);

    // Toggling auto mode back ON and calling act() resolves ALL remaining waiting entries (P2 & P3).
    autoAct = true;
    machine.act();
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(resumed).toEqual(['P_1', 'P_2', 'P_3']);
    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('rejects auto-mode waitAct when cancelled or skipped during its 50ms sleep', async () => {
    let clickedAfterCancel = false;
    let cancelCleanedUp = false;
    executors.set('AUTO_CANCEL', async ctx => {
      try {
        await ctx.waitAct('Auto cancel wait');
        clickedAfterCancel = true;
        await ctx.complete();
      } finally {
        cancelCleanedUp = true;
      }
    });

    const cancelHarness = createHarness();
    const cancelMachine = cancelHarness.create([{ type: 'AUTO_CANCEL' }], true);
    cancelMachine.start();
    cancelMachine.cancel();
    await new Promise(resolve => setTimeout(resolve, 80));

    expect(clickedAfterCancel).toBe(false);
    expect(cancelCleanedUp).toBe(true);
    expect(cancelHarness.log.runtimeError).not.toHaveBeenCalled();
    expect(cancelHarness.onEnd).toHaveBeenCalledWith(false);

    let clickedAfterSkip = false;
    let skipCleanedUp = false;
    let secondStarted = false;
    executors.set('AUTO_SKIP', async ctx => {
      try {
        await ctx.waitAct('Auto skip wait');
        clickedAfterSkip = true;
        await ctx.complete();
      } finally {
        skipCleanedUp = true;
      }
    });
    executors.set('FOLLOW_UP', async ctx => {
      secondStarted = true;
      await ctx.complete();
    });

    const skipHarness = createHarness();
    const skipMachine = skipHarness.create([{ type: 'AUTO_SKIP' }, { type: 'FOLLOW_UP' }], true);
    skipMachine.start();
    skipMachine.skip();
    await new Promise(resolve => setTimeout(resolve, 80));

    expect(clickedAfterSkip).toBe(false);
    expect(skipCleanedUp).toBe(true);
    expect(secondStarted).toBe(true);
    expect(skipHarness.log.runtimeError).not.toHaveBeenCalled();
    expect(skipHarness.onEnd).toHaveBeenCalledWith(true);
  });

  it('passes per-request isCancelled to requestWindow and never calls closeTrackedWindows on late settlement', async () => {
    const run1Gate = deferred<PrunTile | undefined>();
    const run2Gate = deferred<PrunTile | undefined>();
    let run1ReturnedTile: PrunTile | undefined = {} as PrunTile;
    let run2ReturnedTile: PrunTile | undefined;

    executors.set('OPEN_WIN_1', async ctx => {
      run1ReturnedTile = await ctx.requestTile('CXPO RAT.IC1', true);
    });
    executors.set('OPEN_WIN_2', async ctx => {
      run2ReturnedTile = await ctx.requestTile('CXPO DW.IC1', true);
      await ctx.complete();
    });

    const harness = createHarness();
    const callbacks: Array<(() => boolean) | undefined> = [];
    harness.tileAllocator.requestWindow
      .mockImplementationOnce((_cmd: string, _silent: boolean, isCancelled?: () => boolean) => {
        callbacks.push(isCancelled);
        return run1Gate.promise;
      })
      .mockImplementationOnce((_cmd: string, _silent: boolean, isCancelled?: () => boolean) => {
        callbacks.push(isCancelled);
        return run2Gate.promise;
      });

    const run1 = harness.create([{ type: 'OPEN_WIN_1' }], true);
    run1.start();
    expect(callbacks[0]?.()).toBe(false);

    // Run 1 stops while requestWindow is in flight; Run 2 starts sharing the same tileAllocator.
    run1.stop(false);
    expect(callbacks[0]?.()).toBe(true);

    const run2 = harness.create([{ type: 'OPEN_WIN_2' }], true);
    run2.start();
    expect(callbacks[1]?.()).toBe(false);

    // Run 1's late settlement must NOT call closeTrackedWindows() (which would close Run 2's windows).
    run1Gate.resolve(undefined);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(run1ReturnedTile).toBeUndefined();
    expect(harness.tileAllocator.closeTrackedWindows).not.toHaveBeenCalled();
    expect(harness.log.error).not.toHaveBeenCalled();

    const run2Tile = { id: 'tile-run2' } as unknown as PrunTile;
    run2Gate.resolve(run2Tile);
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(run2ReturnedTile).toBe(run2Tile);
    expect(harness.tileAllocator.closeTrackedWindows).not.toHaveBeenCalled();

    // On skip (not stop), requestWindow also receives an isCancelled callback that flips to true.
    const skipWinGate = deferred<PrunTile | undefined>();
    let skipReturnedTile: PrunTile | undefined = {} as PrunTile;
    let skipIsCancelled: (() => boolean) | undefined;
    executors.set('OPEN_WIN_SKIP', async ctx => {
      skipReturnedTile = await ctx.requestTile('CXPO OVE.IC1', true);
    });
    executors.set('NEXT', async ctx => {
      await ctx.complete();
    });

    const skipHarness = createHarness();
    skipHarness.tileAllocator.requestWindow.mockImplementationOnce(
      (_cmd: string, _silent: boolean, isCancelled?: () => boolean) => {
        skipIsCancelled = isCancelled;
        return skipWinGate.promise;
      },
    );
    const skipMachine = skipHarness.create([{ type: 'OPEN_WIN_SKIP' }, { type: 'NEXT' }], true);
    skipMachine.start();
    expect(skipIsCancelled?.()).toBe(false);
    skipMachine.skip();
    expect(skipIsCancelled?.()).toBe(true);

    skipWinGate.resolve(undefined);
    await new Promise(resolve => setTimeout(resolve, 10));

    expect(skipReturnedTile).toBeUndefined();
    expect(skipHarness.tileAllocator.closeTrackedWindows).not.toHaveBeenCalled();
    expect(skipHarness.log.error).not.toHaveBeenCalled();
  });

  it('resolves manual waiters and gates cacheDescription in FIFO wait-arrival order when P2 arrives before P1', async () => {
    let autoAct = true;
    const pre1 = deferred();
    const pre2 = deferred();
    let ctx1!: MockContext;
    let ctx2!: MockContext;
    const resumed: string[] = [];

    executors.set('P_1', async ctx => {
      ctx1 = ctx;
      await pre1.promise;
      ctx.cacheDescription('Sell P1 @ 100');
      await ctx.waitAct();
      resumed.push('P_1');
      await ctx.complete();
    });
    executors.set('P_2', async ctx => {
      ctx2 = ctx;
      await pre2.promise;
      ctx.cacheDescription('Sell P2 @ 200');
      await ctx.waitAct();
      resumed.push('P_2');
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create(
      [
        { type: 'P_1', parallelGroup: 'cx-sell' },
        { type: 'P_2', parallelGroup: 'cx-sell' },
      ],
      () => autoAct,
    );
    machine.start();

    // Toggle auto mode off; P2 finishes its async fetch and enters waitAct() BEFORE P1.
    autoAct = false;
    pre2.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Sell P2 @ 200');
    expect(harness.onActReady).toHaveBeenCalledTimes(1);

    // P1 arrives at waitAct() second: P2 must remain displayed on screen.
    harness.onStatusChanged.mockClear();
    harness.onActReady.mockClear();
    pre1.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(harness.onStatusChanged).not.toHaveBeenCalled();
    expect(harness.onActReady).not.toHaveBeenCalled();

    // Live cacheDescription from displayed P2 updates status bar; hidden P1 updates only its queued prompt.
    ctx1.cacheDescription('Sell P1 @ 105');
    expect(harness.onStatusChanged).not.toHaveBeenCalled();
    ctx2.cacheDescription('Sell P2 @ 210');
    expect(harness.onStatusChanged).toHaveBeenCalledWith('Sell P2 @ 210', true);

    // Clicking act() must execute P2 (matching what is shown on screen), then prompt P1 with its latest price.
    harness.onStatusChanged.mockClear();
    harness.onActReady.mockClear();
    machine.act();
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Sell P1 @ 105');
    expect(harness.onActReady).toHaveBeenCalledTimes(1);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(resumed).toEqual(['P_2']);

    // Second act() executes P1 and completes the package.
    machine.act();
    await new Promise(resolve => setTimeout(resolve, 15));
    expect(resumed).toEqual(['P_2', 'P_1']);
    expect(harness.onEnd).toHaveBeenCalledTimes(1);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('logs cached description on manual skip instead of uncached step description', async () => {
    executors.set('CACHED_STEP', async ctx => {
      ctx.cacheDescription('已缓存报价：135.25');
      await ctx.waitAct();
    });

    const harness = createHarness();
    const machine = harness.create([{ type: 'CACHED_STEP' }], false);
    machine.start();
    await Promise.resolve();

    machine.skip();
    expect(harness.log.skip).toHaveBeenCalledWith('已缓存报价：135.25');
  });

  it('skips only the displayed waiting step in a manual parallel batch while letting in-flight P1 finish before advancing', async () => {
    let autoAct = true;
    const pre1 = deferred();
    const pre2 = deferred();
    const post1 = deferred();
    let ctx1!: MockContext;
    let ctx2!: MockContext;
    let p1Completed = false;
    let p2CleanedUp = false;
    let afterRuns = 0;

    executors.set('P_1', async ctx => {
      ctx1 = ctx;
      await pre1.promise;
      ctx.cacheDescription('Sell P1 @ 100');
      await ctx.waitAct();
      await post1.promise;
      if (!ctx.isCancelled()) {
        p1Completed = true;
      }
      await ctx.complete();
    });
    executors.set('P_2', async ctx => {
      ctx2 = ctx;
      await pre2.promise;
      ctx.cacheDescription('Sell P2 @ 200');
      try {
        await ctx.waitAct();
      } finally {
        p2CleanedUp = true;
      }
      await ctx.complete();
    });
    executors.set('AFTER', async ctx => {
      afterRuns++;
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create(
      [
        { type: 'P_1', parallelGroup: 'cx-sell' },
        { type: 'P_2', parallelGroup: 'cx-sell' },
        { type: 'AFTER' },
      ],
      () => autoAct,
    );
    machine.start();

    // Toggle auto mode off; P1 enters waitAct() and is confirmed by user, so P1 is now mid-execution.
    autoAct = false;
    pre1.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    machine.act();

    // P2 now reaches waitAct() and is displayed on screen while P1 is still in flight.
    pre2.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Sell P2 @ 200');

    // Clicking Skip must skip ONLY P2, leaving P1 uncancelled and holding AFTER until P1 completes.
    machine.skip();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(ctx2.isCancelled()).toBe(true);
    expect(p2CleanedUp).toBe(true);
    expect(ctx1.isCancelled()).toBe(false);
    expect(harness.log.skip).toHaveBeenCalledTimes(1);
    expect(harness.log.skip).toHaveBeenCalledWith('Sell P2 @ 200');
    expect(afterRuns).toBe(0);
    expect(machine.isRunning).toBe(true);

    // Once P1 finishes, the batch drains cleanly and advances to AFTER.
    post1.resolve();
    await vi.waitFor(() => {
      expect(harness.onEnd).toHaveBeenCalledTimes(1);
    });
    expect(p1Completed).toBe(true);
    expect(afterRuns).toBe(1);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('skips only the first waiting step when P2 and P1 are both waiting and immediately prompts P1', async () => {
    let autoAct = true;
    const pre1 = deferred();
    const pre2 = deferred();
    let ctx1!: MockContext;
    let ctx2!: MockContext;
    let p2CleanedUp = false;
    const executed: string[] = [];

    executors.set('P_1', async ctx => {
      ctx1 = ctx;
      await pre1.promise;
      ctx.cacheDescription('Sell P1 @ 100');
      await ctx.waitAct();
      executed.push('P_1');
      await ctx.complete();
    });
    executors.set('P_2', async ctx => {
      ctx2 = ctx;
      await pre2.promise;
      ctx.cacheDescription('Sell P2 @ 200');
      try {
        await ctx.waitAct();
      } finally {
        p2CleanedUp = true;
      }
      executed.push('P_2');
      await ctx.complete();
    });
    executors.set('AFTER', async ctx => {
      executed.push('AFTER');
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create(
      [
        { type: 'P_1', parallelGroup: 'cx-sell' },
        { type: 'P_2', parallelGroup: 'cx-sell' },
        { type: 'AFTER' },
      ],
      () => autoAct,
    );
    machine.start();

    // Toggle auto mode off; P2 arrives at waitAct() before P1 so P2 is displayed on screen.
    autoAct = false;
    pre2.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    pre1.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Sell P2 @ 200');

    // First skip() must skip ONLY P2 and immediately prompt P1 without advancing to AFTER.
    harness.onStatusChanged.mockClear();
    harness.onActReady.mockClear();
    machine.skip();
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(ctx2.isCancelled()).toBe(true);
    expect(p2CleanedUp).toBe(true);
    expect(ctx1.isCancelled()).toBe(false);
    expect(harness.log.skip).toHaveBeenCalledTimes(1);
    expect(harness.log.skip).toHaveBeenCalledWith('Sell P2 @ 200');
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Sell P1 @ 100');
    expect(harness.onActReady).toHaveBeenCalledTimes(1);
    expect(executed).toEqual([]);

    // Confirming P1 completes the parallel batch and runs AFTER.
    machine.act();
    await vi.waitFor(() => {
      expect(harness.onEnd).toHaveBeenCalledTimes(1);
    });
    expect(executed).toEqual(['P_1', 'AFTER']);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('skips a manual-mode step with parallelGroup cleanly without underflowing activeParallelRunning', async () => {
    const executed: string[] = [];
    executors.set('M_PAR_1', async ctx => {
      ctx.cacheDescription('Manual buy RAT');
      await ctx.waitAct();
      executed.push('M_PAR_1');
      await ctx.complete();
    });
    executors.set('M_PAR_2', async ctx => {
      ctx.cacheDescription('Manual buy DW');
      await ctx.waitAct();
      executed.push('M_PAR_2');
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create(
      [
        { type: 'M_PAR_1', parallelGroup: 'cx-buy' },
        { type: 'M_PAR_2', parallelGroup: 'cx-buy' },
      ],
      false,
    );
    machine.start();
    await Promise.resolve();

    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Manual buy RAT');
    machine.skip();
    await Promise.resolve();

    expect(harness.log.skip).toHaveBeenCalledTimes(1);
    expect(harness.log.skip).toHaveBeenCalledWith('Manual buy RAT');
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Manual buy DW');
    expect(machine.isRunning).toBe(true);

    machine.act();
    await vi.waitFor(() => {
      expect(harness.onEnd).toHaveBeenCalledTimes(1);
    });
    expect(executed).toEqual(['M_PAR_2']);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });

  it('skips tiles marked as pending windows in manual requestTile', async () => {
    const pendingTile = { id: 'pending-tile' } as unknown as PrunTile;
    const reusableTile = { id: 'reusable-tile' } as unknown as PrunTile;
    const allocatedTile = { id: 'allocated-tile' } as unknown as PrunTile;
    let foundTiles: PrunTile[] = [];

    vi.stubGlobal('tiles', {
      find: () => foundTiles,
    });

    try {
      // 1. When both a pending window tile and a reusable tile match, skip the pending one and reuse the second.
      let receivedTile1: PrunTile | undefined;
      executors.set('MANUAL_REQ_1', async ctx => {
        receivedTile1 = await ctx.requestTile('CXPO RAT.IC1');
        await ctx.complete();
      });

      const harness1 = createHarness();
      harness1.tileAllocator.isPendingWindowTile.mockImplementation(
        (tile: PrunTile) => tile === pendingTile,
      );
      foundTiles = [pendingTile, reusableTile];

      const machine1 = harness1.create([{ type: 'MANUAL_REQ_1' }], false);
      machine1.start();
      await vi.waitFor(() => {
        expect(harness1.onEnd).toHaveBeenCalledTimes(1);
      });
      expect(receivedTile1).toBe(reusableTile);
      expect(harness1.tileAllocator.requestTile).not.toHaveBeenCalled();

      // 2. When the only matching tile is pending, skip it, prompt manual open, and allocate via tileAllocator.
      let receivedTile2: PrunTile | undefined;
      executors.set('MANUAL_REQ_2', async ctx => {
        receivedTile2 = await ctx.requestTile('CXPO DW.IC1');
        await ctx.complete();
      });

      const harness2 = createHarness();
      harness2.tileAllocator.isPendingWindowTile.mockImplementation(
        (tile: PrunTile) => tile === pendingTile,
      );
      harness2.tileAllocator.requestTile.mockResolvedValueOnce(allocatedTile);
      foundTiles = [pendingTile];

      const machine2 = harness2.create([{ type: 'MANUAL_REQ_2' }], false);
      machine2.start();
      await Promise.resolve();

      expect(harness2.onStatusChanged).toHaveBeenLastCalledWith('打开 CXPO DW.IC1');
      expect(harness2.onActReady).toHaveBeenCalledTimes(1);
      expect(harness2.tileAllocator.requestTile).not.toHaveBeenCalled();

      machine2.act();
      await vi.waitFor(() => {
        expect(harness2.onEnd).toHaveBeenCalledTimes(1);
      });
      expect(harness2.tileAllocator.requestTile).toHaveBeenCalledWith('CXPO DW.IC1');
      expect(receivedTile2).toBe(allocatedTile);
      expect(harness2.onEnd).toHaveBeenCalledWith(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('logs waitStatus on skip when cacheDescription was not called instead of calling live description', async () => {
    executors.set('WAIT_ONLY', async ctx => {
      await ctx.waitAct('打开 CXPO RAT.IC1');
    });

    const harness = createHarness();
    const machine = harness.create([{ type: 'WAIT_ONLY' }], false);
    machine.start();
    await Promise.resolve();

    machine.skip();
    expect(harness.log.skip).toHaveBeenCalledWith('打开 CXPO RAT.IC1');
  });

  it('falls back into manual wait when autoAct is toggled off during auto-mode sleep(50)', async () => {
    let autoAct = true;
    const executed: string[] = [];
    executors.set('AUTO_TO_MANUAL', async ctx => {
      await ctx.waitAct('Confirm step');
      executed.push('AUTO_TO_MANUAL');
      await ctx.complete();
    });

    const harness = createHarness();
    const machine = harness.create([{ type: 'AUTO_TO_MANUAL' }], () => autoAct);
    machine.start();
    await Promise.resolve();

    // Flip autoAct OFF while inside the 50ms auto grace delay.
    autoAct = false;
    await new Promise(resolve => setTimeout(resolve, 70));

    expect(executed).toEqual([]);
    expect(harness.onActReady).toHaveBeenCalledTimes(1);
    expect(harness.onStatusChanged).toHaveBeenLastCalledWith('Confirm step');
    expect(machine.isRunning).toBe(true);

    machine.act();
    await vi.waitFor(() => {
      expect(harness.onEnd).toHaveBeenCalledTimes(1);
    });
    expect(executed).toEqual(['AUTO_TO_MANUAL']);
    expect(harness.onEnd).toHaveBeenCalledWith(true);
  });
});
