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
  return {
    log,
    onStart,
    onEnd,
    onStatusChanged,
    create(steps: ActionStep[], autoAct = true) {
      return new StepMachine(steps, {
        tile: {} as PrunTile,
        log,
        tileAllocator: {} as TileAllocator,
        onBufferSplit,
        onStart,
        onEnd,
        onStatusChanged,
        onActReady,
        isAutoAct: () => autoAct,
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
});
