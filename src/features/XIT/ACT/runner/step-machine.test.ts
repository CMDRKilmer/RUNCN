import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ActionStep } from '@src/features/XIT/ACT/shared-types';
import type { Logger } from '@src/features/XIT/ACT/runner/logger';
import type { TileAllocator } from '@src/features/XIT/ACT/runner/tile-allocator';

type MockContext = {
  data: ActionStep;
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
});
