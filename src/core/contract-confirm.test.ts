import { describe, expect, it } from 'vitest';
import {
  confirmAllConditionsInRoot,
  findDoneButton,
  findSuccessToast,
  findTerminateButton,
} from './contract-confirm';

type FakeButton = {
  textContent: string;
  disabled: boolean;
  clicked: number;
  click: () => void;
};

type FakeToast = {
  textContent: string;
  children: unknown[];
  parentElement: FakeToast | null;
  clicked: number;
  click: () => void;
};

function makeRoot(params: { buttons?: FakeButton[]; toasts?: FakeToast[]; isConnected?: boolean }) {
  const buttons = params.buttons ?? [];
  const toasts = params.toasts ?? [];
  return {
    isConnected: params.isConnected ?? true,
    contains: (node: unknown) => {
      if (toasts.includes(node as FakeToast) || buttons.includes(node as FakeButton)) {
        return true;
      }
      return toasts.some(t => t.parentElement === node);
    },
    querySelectorAll(selector: string) {
      if (selector === 'button') {
        return buttons;
      }
      if (selector === 'div') {
        return toasts;
      }
      return [];
    },
  } as unknown as HTMLElement;
}

function makeButton(textContent: string, options?: { disabled?: boolean; onClick?: () => void }) {
  const button: FakeButton = {
    textContent,
    disabled: options?.disabled ?? false,
    clicked: 0,
    click() {
      button.clicked += 1;
      options?.onClick?.();
    },
  };
  return button;
}

function makeToast(
  textContent: string,
  options?: { parent?: FakeToast | null; onClick?: () => void },
) {
  const toast: FakeToast = {
    textContent,
    children: [],
    parentElement: options?.parent ?? null,
    clicked: 0,
    click() {
      toast.clicked += 1;
      options?.onClick?.();
    },
  };
  return toast;
}

describe('core/contract-confirm', () => {
  it('matches existing Chinese/terminate button rules without inventing English done labels', () => {
    const doneBtn = makeButton('完成');
    const enDoneBtn = makeButton('Done');
    const fulfillBtn = makeButton('Fulfill');
    const termBtn = makeButton('Request Termination');
    const cnTermBtn = makeButton('请求终止');
    const root = makeRoot({ buttons: [enDoneBtn, fulfillBtn, doneBtn, termBtn, cnTermBtn] });

    expect(findDoneButton(root)).toBe(doneBtn as unknown as HTMLButtonElement);
    expect(findTerminateButton(root)).toBe(cnTermBtn as unknown as HTMLButtonElement);

    const enOnlyRoot = makeRoot({ buttons: [enDoneBtn, fulfillBtn] });
    expect(findDoneButton(enOnlyRoot)).toBeUndefined();
  });

  it('dismisses success toast ancestor chain before clicking next done button', async () => {
    const toasts: FakeToast[] = [];
    const parentToast = makeToast('wrapper');
    const leafToast = makeToast('操作成功！（点击以清除）', {
      parent: parentToast,
      onClick: () => {
        // First click leaves toast visible; parent click clears it.
      },
    });
    parentToast.click = () => {
      parentToast.clicked += 1;
      toasts.length = 0;
    };

    const firstDone = makeButton('完成 #1', {
      onClick: () => {
        toasts.push(leafToast);
      },
    });
    const secondDone = makeButton('完成 #2');
    const root = makeRoot({ buttons: [firstDone, secondDone], toasts });

    expect(findSuccessToast(root)).toBeUndefined();
    const result = await confirmAllConditionsInRoot(root, {
      sleepFn: async () => {},
    });

    expect(firstDone.clicked).toBe(1);
    expect(leafToast.clicked).toBe(1);
    expect(parentToast.clicked).toBe(1);
    expect(secondDone.clicked).toBe(1);
    expect(result).toEqual({
      clicksAttempted: 2,
      toastsDismissed: 2,
      stoppedReason: 'no_more_buttons',
    });
  });

  it('respects maxIterations and disconnected root', async () => {
    const btnA = makeButton('完成 #1');
    const btnB = makeButton('完成 #2');
    const root = makeRoot({ buttons: [btnA, btnB] });

    const capped = await confirmAllConditionsInRoot(root, {
      maxIterations: 1,
      sleepFn: async () => {},
    });
    expect(capped).toEqual({
      clicksAttempted: 1,
      toastsDismissed: 0,
      stoppedReason: 'max_iterations',
    });

    const disconnectedRoot = makeRoot({ buttons: [btnB], isConnected: false });
    const stopped = await confirmAllConditionsInRoot(disconnectedRoot, {
      sleepFn: async () => {},
    });
    expect(stopped).toEqual({
      clicksAttempted: 0,
      toastsDismissed: 0,
      stoppedReason: 'disconnected',
    });
  });

  it('never climbs toast clicks past root boundary', async () => {
    const outsideParent = makeToast('window-chrome');
    const rootToast = makeToast('操作成功！（点击以清除）', { parent: outsideParent });
    const root = {
      isConnected: true,
      contains: (node: unknown) => node === rootToast,
      querySelectorAll(selector: string) {
        return selector === 'div' ? [rootToast] : [];
      },
    } as unknown as HTMLElement;
    rootToast.parentElement = root as unknown as FakeToast;
    const rootClick = makeButton('root');
    (root as unknown as { click: () => void; parentElement: FakeToast | null }).click = () => {
      rootClick.click();
    };
    (root as unknown as { parentElement: FakeToast | null }).parentElement = outsideParent;

    const result = await confirmAllConditionsInRoot(root, {
      maxIterations: 5,
      sleepFn: async () => {},
    });

    expect(rootToast.clicked).toBe(1);
    expect(rootClick.clicked).toBe(1);
    expect(outsideParent.clicked).toBe(0);
    expect(result).toEqual({
      clicksAttempted: 0,
      toastsDismissed: 2,
      stoppedReason: 'no_more_buttons',
    });
  });
});
