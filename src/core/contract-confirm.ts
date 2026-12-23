import { sleep } from '@src/utils/sleep';

export const MAX_CONFIRM_ITERATIONS = 50;
export const CONFIRM_DELAY_MS = 250;

export function findTerminateButton(root: HTMLElement): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find(b =>
    /^请求终止|^终止|^terminat|^cancel|^取消/i.test(b.textContent ?? ''),
  );
}

export function findDoneButton(
  root: HTMLElement,
  clickedDoneButtons?: WeakSet<HTMLButtonElement>,
): HTMLButtonElement | undefined {
  return Array.from(root.querySelectorAll('button')).find(
    b => /^完成/.test(b.textContent ?? '') && !b.disabled && !clickedDoneButtons?.has(b),
  );
}

export function findSuccessToast(root: HTMLElement): HTMLElement | undefined {
  // 「操作成功！（点击以清除）」toast：查找不含子元素的叶子节点。
  return Array.from(root.querySelectorAll('div')).find(
    el => /操作成功/.test(el.textContent ?? '') && el.children.length === 0,
  );
}

export async function dismissConfirmToast(
  toast: HTMLElement,
  clickedDismissElements: WeakSet<HTMLElement>,
  options?: {
    root?: HTMLElement;
    delayMs?: number;
    sleepFn?: (ms: number) => Promise<unknown>;
    onDismiss?: (target: HTMLElement) => void;
  },
): Promise<boolean> {
  const root = options?.root;
  // React 的点击处理器可能在 toast 的祖先元素上，而叶子 div 点击无效。
  // 从叶子向上逐级点击，直到 toast 消失；已点击过的元素不再重复点击，且绝不越出 root。
  let target: HTMLElement | null = toast;
  while (target !== null && clickedDismissElements.has(target)) {
    if (root !== undefined && target === root) {
      return false;
    }
    target = target.parentElement;
  }
  if (target === null) {
    return false;
  }
  if (root !== undefined && target !== root && !root.contains(target)) {
    return false;
  }
  options?.onDismiss?.(target);
  clickedDismissElements.add(target);
  target.click();
  await (options?.sleepFn ?? sleep)(options?.delayMs ?? CONFIRM_DELAY_MS);
  return true;
}

export interface ConfirmAllResult {
  clicksAttempted: number;
  toastsDismissed: number;
  stoppedReason: 'no_more_buttons' | 'max_iterations' | 'disconnected';
}

export async function confirmAllConditionsInRoot(
  root: HTMLElement,
  options?: {
    clickedDoneButtons?: WeakSet<HTMLButtonElement>;
    clickedDismissElements?: WeakSet<HTMLElement>;
    maxIterations?: number;
    delayMs?: number;
    sleepFn?: (ms: number) => Promise<unknown>;
    onClickDone?: (button: HTMLButtonElement) => void;
    onDismissToast?: (target: HTMLElement) => void;
  },
): Promise<ConfirmAllResult> {
  const clickedDoneButtons = options?.clickedDoneButtons ?? new WeakSet<HTMLButtonElement>();
  const clickedDismissElements = options?.clickedDismissElements ?? new WeakSet<HTMLElement>();
  const maxIterations = options?.maxIterations ?? MAX_CONFIRM_ITERATIONS;
  const delayMs = options?.delayMs ?? CONFIRM_DELAY_MS;
  const sleepFn = options?.sleepFn ?? sleep;

  let clicksAttempted = 0;
  let toastsDismissed = 0;
  let stoppedReason: ConfirmAllResult['stoppedReason'] = 'max_iterations';

  for (let i = 0; i < maxIterations; i++) {
    if (!root.isConnected) {
      stoppedReason = 'disconnected';
      break;
    }
    // 先清除操作成功 toast（点击 toast 本身），解锁下一个完成按钮。
    const toast = findSuccessToast(root);
    if (toast !== undefined) {
      const dismissed = await dismissConfirmToast(toast, clickedDismissElements, {
        root,
        delayMs,
        sleepFn,
        onDismiss: options?.onDismissToast,
      });
      if (dismissed) {
        toastsDismissed += 1;
        continue;
      }
    }
    // 再点击下一个可用的完成按钮。
    const doneButton = findDoneButton(root, clickedDoneButtons);
    if (doneButton === undefined) {
      stoppedReason = 'no_more_buttons';
      break;
    }
    options?.onClickDone?.(doneButton);
    clickedDoneButtons.add(doneButton);
    doneButton.click();
    clicksAttempted += 1;
    await sleepFn(delayMs);
  }

  return {
    clicksAttempted,
    toastsDismissed,
    stoppedReason,
  };
}
