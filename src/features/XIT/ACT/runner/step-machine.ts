import { act } from '@src/features/XIT/ACT/act-registry';
import { ActionStep } from '@src/features/XIT/ACT/shared-types';
import { Logger } from '@src/features/XIT/ACT/runner/logger';
import { TileAllocator } from '@src/features/XIT/ACT/runner/tile-allocator';
import { clickElement } from '@src/utils/dom';
import { sleep } from '@src/utils/sleep';

interface StepMachineOptions {
  tile: PrunTile;
  log: Logger;
  tileAllocator: TileAllocator;
  onBufferSplit: () => void;
  onStart: () => void;
  onEnd: (success: boolean) => void;
  onStatusChanged: (status: string, keepReady?: boolean) => void;
  onActReady: () => void;
  isAutoAct: () => boolean;
}

const AssertionError = new Error('Assertion failed');

interface ActiveStepEntry {
  step: ActionStep;
  inParallelBatch: boolean;
  cancel: () => void;
  getDescription: () => string | undefined;
  resolveWait?: () => void;
  rejectWait?: (e: unknown) => void;
  waitStatus?: string;
  usesDefaultWaitStatus?: boolean;
}

export class StepMachine {
  private readonly activeSteps = new Set<ActiveStepEntry>();
  // 手动等待队列（按到达 waitAct 的 FIFO 顺序），确保展示给用户的提示与 act() 放行的步骤一致。
  private readonly waitingEntries = new Set<ActiveStepEntry>();
  private stopped = false;
  private runGeneration = 0;
  // 并行组：自动模式下同一组的连续步骤同时启动（如多窗口并发购买），
  // 组内全部完成（activeParallelRunning 归零）后才推进到下一步。
  private activeParallelRunning = 0;

  constructor(
    private steps: ActionStep[],
    private options: StepMachineOptions,
  ) {}

  get isRunning() {
    return this.activeSteps.size > 0;
  }

  get log() {
    return this.options.log;
  }

  start() {
    this.stopped = false;
    this.options.onStart();
    this.startNext();
  }

  act() {
    if (!this.ensureRunning()) {
      return;
    }
    if (this.options.isAutoAct()) {
      for (const entry of [...this.waitingEntries]) {
        entry.resolveWait?.();
      }
      return;
    }
    const first = this.getFirstWaitingEntry();
    if (!first) {
      return;
    }
    first.resolveWait?.();
    this.syncWaitingPrompt();
  }

  skip() {
    if (!this.ensureRunning()) {
      return;
    }
    const waiting = this.getFirstWaitingEntry();
    if (waiting) {
      this.waitingEntries.delete(waiting);
      this.activeSteps.delete(waiting);
      const info = act.getActionStepInfo(waiting.step.type);
      this.log.skip(
        waiting.getDescription() ?? waiting.waitStatus ?? info.description(waiting.step),
      );
      waiting.cancel();
      // 拒绝挂起的 waitAct，确保步骤的 finally 清理（如 unwatch）被执行。
      waiting.rejectWait?.(new Error('ACT_SKIPPED'));
      if (waiting.inParallelBatch) {
        this.activeParallelRunning = Math.max(0, this.activeParallelRunning - 1);
      }
      this.syncWaitingPrompt();
      this.startNext();
      return;
    }
    const entries = [...this.activeSteps];
    if (entries.length === 0) {
      return;
    }
    this.runGeneration++;
    this.activeSteps.clear();
    this.waitingEntries.clear();
    // 释放所有被跳过步骤占用的并行计数，确保并行组被跳过后能正常推进到下一步。
    this.activeParallelRunning = 0;
    for (const entry of entries) {
      const info = act.getActionStepInfo(entry.step.type);
      this.log.skip(entry.getDescription() ?? entry.waitStatus ?? info.description(entry.step));
      entry.cancel();
      // 拒绝挂起的 waitAct，确保步骤的 finally 清理（如 unwatch）被执行。
      entry.rejectWait?.(new Error('ACT_SKIPPED'));
    }
    this.startNext();
  }

  cancel() {
    if (!this.ensureRunning()) {
      return;
    }
    this.log.cancel('操作包执行已取消');
    this.stop();
  }

  stop(success = false) {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    this.runGeneration++;
    const entries = [...this.activeSteps];
    this.activeSteps.clear();
    this.waitingEntries.clear();
    this.activeParallelRunning = 0;
    for (const entry of entries) {
      entry.cancel();
      // 拒绝挂起的 waitAct，让步骤的 execute 走清理路径（如关闭打开的窗口）。
      entry.rejectWait?.(new Error('ACT_CANCELLED'));
    }
    this.options.onEnd(success);
  }

  private startNext() {
    if (this.stopped) {
      return;
    }
    // 并行组或当前步骤未排空时等待在跑步骤完成
    if (this.activeParallelRunning > 0 || this.activeSteps.size > 0) {
      return;
    }
    if (this.steps.length === 0) {
      this.log.success('操作包执行完成');
      this.stop(true);
      return;
    }
    const next = this.steps.shift()!;
    const group = next.parallelGroup;
    const batch: ActionStep[] = [next];
    const inParallelBatch = Boolean(group && this.options.isAutoAct());
    if (inParallelBatch) {
      // 自动模式：先一次性收集同一并行组的连续步骤再启动，避免首步同步 skip/fail 重入破坏队列
      while (this.steps.length > 0 && this.steps[0].parallelGroup === group) {
        batch.push(this.steps.shift()!);
      }
      this.activeParallelRunning += batch.length;
    }
    const batchGeneration = this.runGeneration;
    for (const step of batch) {
      if (this.stopped || this.runGeneration !== batchGeneration) {
        break;
      }
      this.startStep(step, inParallelBatch);
    }
  }

  private startStep(next: ActionStep, inParallelBatch: boolean) {
    if (this.stopped) {
      return;
    }
    const info = act.getActionStepInfo(next.type);
    let description: string | undefined;
    let settled = false;
    let stepCancelled = false;
    const isStepInactive = () => this.stopped || stepCancelled;
    const entry: ActiveStepEntry = {
      step: next,
      inParallelBatch,
      cancel: () => {
        stepCancelled = true;
        settled = true;
      },
      getDescription: () => description,
    };
    this.activeSteps.add(entry);
    const log = this.options.log;
    info
      .execute({
        data: next,
        log,
        setStatus: status => {
          if (!isStepInactive()) {
            this.emitProgressStatus(status, entry);
          }
        },
        waitAct: async status => {
          if (isStepInactive()) {
            throw new Error(this.stopped ? 'ACT_CANCELLED' : 'ACT_SKIPPED');
          }
          const usesDefaultStatus = status === undefined;
          status ??= description ?? info.description(next);
          await this.waitAct(status, entry, isStepInactive, usesDefaultStatus);
        },
        waitActionFeedback: async tile => {
          if (isStepInactive()) {
            return;
          }
          this.emitProgressStatus('等待操作反馈...', entry);
          const error = await waitActionFeedback(tile);
          if (isStepInactive()) {
            return;
          }
          if (error) {
            log.error(error);
            log.error(description ?? info.description(next));
            log.error('操作包执行失败');
            this.stop();
            return;
          }
        },
        cacheDescription: (text?: string) => {
          if (isStepInactive()) {
            return;
          }
          description = text ?? info.description(next);
          if (entry.resolveWait && entry.usesDefaultWaitStatus) {
            entry.waitStatus = description;
          }
          const waiting = this.getFirstWaitingEntry();
          if (!waiting || waiting === entry) {
            this.options.onStatusChanged(description, true);
          }
        },
        complete: async () => {
          if (settled || isStepInactive()) {
            return;
          }
          settled = true;
          // 等待片刻以便数据更新。
          await sleep(0);
          if (isStepInactive()) {
            return;
          }
          this.activeSteps.delete(entry);
          this.waitingEntries.delete(entry);
          log.success(description ?? info.description(next));
          if (inParallelBatch) {
            this.activeParallelRunning--;
          }
          this.syncWaitingPrompt();
          this.startNext();
        },
        skip: () => {
          if (settled || isStepInactive()) {
            return;
          }
          settled = true;
          this.activeSteps.delete(entry);
          this.waitingEntries.delete(entry);
          log.skip(description ?? info.description(next));
          if (inParallelBatch) {
            this.activeParallelRunning--;
          }
          this.syncWaitingPrompt();
          this.startNext();
        },
        fail: message => {
          if (settled || isStepInactive()) {
            return;
          }
          settled = true;
          if (message) {
            log.error(message);
          }
          log.error('操作包执行失败');
          this.stop();
          return;
        },
        assert: (condition, message) => {
          if (!condition) {
            log.error(message);
            throw AssertionError;
          }
        },
        requestTile: async (command, silent) =>
          await this.requestTile(command, silent, entry, isStepInactive),
        isCancelled: () => isStepInactive(),
      })
      .catch(e => {
        if (isStepInactive()) {
          return;
        }
        if (
          e !== AssertionError &&
          !(e instanceof Error && (e.message === 'ACT_CANCELLED' || e.message === 'ACT_SKIPPED'))
        ) {
          log.runtimeError(e);
        }
        this.stop();
      });
  }

  private async requestTile(
    command: string,
    silent = true,
    entry: ActiveStepEntry,
    isInactive: () => boolean,
  ) {
    if (isInactive()) {
      return undefined;
    }
    if (this.options.isAutoAct()) {
      // 自动模式：独立窗口执行（复用预开窗口），不使用右侧 companion 小窗。
      // silent=false 时窗口保持可见（如 OPEN_SFC 需要玩家在面板中手动提交飞行）。
      this.emitProgressStatus(`正在打开 ${command}...`, entry);
      const tile = await this.options.tileAllocator.requestWindow(command, silent, isInactive);
      if (isInactive()) {
        return undefined;
      }
      if (tile === undefined) {
        this.log.error(`无法打开 ${command}`);
        this.stop();
      }
      return tile;
    }
    // 手动模式：优先复用已开窗口（跳过正在等待归属或即将取消关闭的窗口），否则在右侧 companion 小窗中执行
    let tile = tiles
      .find(command, true)
      .find(x => !this.options.tileAllocator.isPendingWindowTile?.(x));
    if (tile !== undefined) {
      return tile;
    }
    await this.waitAct(`打开 ${command}`, entry, isInactive);
    if (isInactive()) {
      return undefined;
    }
    this.emitProgressStatus(`正在打开 ${command}...`, entry);
    tile = await this.options.tileAllocator.requestTile(command);
    if (isInactive()) {
      return undefined;
    }
    if (tile === undefined) {
      this.log.error(`无法打开 ${command}`);
      this.stop();
    }
    return tile;
  }

  private async waitAct(
    status: string,
    entry: ActiveStepEntry,
    isInactive: () => boolean,
    usesDefaultWaitStatus = false,
  ) {
    if (isInactive()) {
      throw new Error(this.stopped ? 'ACT_CANCELLED' : 'ACT_SKIPPED');
    }
    if (this.options.isAutoAct()) {
      this.emitProgressStatus(status, entry);
      await sleep(50);
      if (isInactive()) {
        throw new Error(this.stopped ? 'ACT_CANCELLED' : 'ACT_SKIPPED');
      }
      if (this.options.isAutoAct()) {
        return;
      }
    }
    const hasEarlierWaiter = this.getFirstWaitingEntry() !== undefined;
    await new Promise<void>((resolve, reject) => {
      const clearWait = () => {
        if (entry.resolveWait === resolveWait) {
          entry.resolveWait = undefined;
          entry.waitStatus = undefined;
          entry.usesDefaultWaitStatus = false;
          this.waitingEntries.delete(entry);
        }
        if (entry.rejectWait === rejectWait) {
          entry.rejectWait = undefined;
        }
      };
      const resolveWait = () => {
        clearWait();
        resolve();
      };
      const rejectWait = (e: unknown) => {
        clearWait();
        reject(e);
      };
      entry.waitStatus = status;
      entry.usesDefaultWaitStatus = usesDefaultWaitStatus;
      entry.resolveWait = resolveWait;
      entry.rejectWait = rejectWait;
      this.waitingEntries.add(entry);
      if (!hasEarlierWaiter) {
        this.options.onStatusChanged(status);
        this.options.onActReady();
      }
    });
    if (isInactive()) {
      throw new Error(this.stopped ? 'ACT_CANCELLED' : 'ACT_SKIPPED');
    }
  }

  private getFirstWaitingEntry() {
    for (const entry of this.waitingEntries) {
      if (entry.resolveWait) {
        return entry;
      }
    }
    return undefined;
  }

  private emitProgressStatus(status: string, entry: ActiveStepEntry) {
    const waiting = this.getFirstWaitingEntry();
    if (waiting && waiting !== entry) {
      return;
    }
    this.options.onStatusChanged(status);
  }

  private syncWaitingPrompt() {
    if (this.stopped) {
      return;
    }
    const waiting = [...this.waitingEntries].filter(entry => entry.resolveWait !== undefined);
    if (waiting.length === 0) {
      return;
    }
    if (this.options.isAutoAct()) {
      for (const entry of waiting) {
        entry.resolveWait?.();
      }
      return;
    }
    const next = waiting[0]!;
    if (next.waitStatus !== undefined) {
      this.options.onStatusChanged(next.waitStatus);
    }
    this.options.onActReady();
  }

  private ensureRunning() {
    if (!this.isRunning) {
      this.log.error('操作包未在运行');
    }
    return this.isRunning;
  }
}

export async function waitActionFeedback(tile: PrunTile) {
  const overlay = await $(tile.frame, C.ActionFeedback.overlay);
  await waitActionProgress(overlay);
  if (overlay.classList.contains(C.ActionConfirmationOverlay.container)) {
    const confirm = _$$(overlay, C.Button.btn)[1];
    if (confirm === undefined) {
      return '确认覆盖层缺少确认按钮';
    }
    await clickElement(confirm);
    await waitActionProgress(overlay);
  }
  if (overlay.classList.contains(C.ActionFeedback.success)) {
    await clickElement(overlay);
    return;
  }
  if (overlay.classList.contains(C.ActionFeedback.error)) {
    const message = _$(overlay, C.ActionFeedback.message)?.textContent;
    const dismiss = _$(overlay, C.ActionFeedback.dismiss)?.textContent;
    return dismiss ? message?.replace(dismiss, '') : message;
  }

  return '未知的操作反馈覆盖层';
}

async function waitActionProgress(overlay: HTMLElement) {
  if (!overlay.classList.contains(C.ActionFeedback.progress)) {
    return;
  }
  await new Promise<void>(resolve => {
    const mutationObserver = new MutationObserver(() => {
      if (!overlay.classList.contains(C.ActionFeedback.progress)) {
        mutationObserver.disconnect();
        resolve();
      }
    });
    mutationObserver.observe(overlay, { attributes: true });
  });
}
