import { getI18nValue } from '@src/infrastructure/prun-ui/i18n';
import {
  confirmAllConditionsInRoot,
  findDoneButton,
  findTerminateButton,
} from '@src/core/contract-confirm';

const CONFIRM_ALL_SELECTOR = 'button[data-rprun-confirm-all]';

const clickedDoneButtons = new WeakSet<HTMLButtonElement>();
const clickedDismissElements = new WeakSet<HTMLElement>();

function init() {
  tiles.observe('CONT', onTileReady);
}

function onTileReady(tile: PrunTile) {
  // 订阅 tile 内新增的按钮：每次 React 渲染出新的原生按钮都尝试插入。
  // 相比订阅单个类名（只在元素首次出现时触发一次），这能容忍
  // 按钮渲染时机不确定的情况。
  subscribe($$(tile.anchor, 'button'), () => {
    insertConfirmAllButton(tile);
  });
}

function insertConfirmAllButton(tile: PrunTile) {
  if (tile.anchor.querySelector(CONFIRM_ALL_SELECTOR) !== null) {
    return;
  }
  const reference =
    findTerminateButton(tile.anchor) ?? findDoneButton(tile.anchor, clickedDoneButtons);
  if (reference === undefined) {
    return;
  }
  const button = document.createElement('button');
  button.className = `${C.Button.btn} ${C.Button.primary}`;
  button.dataset.rprunConfirmAll = '';
  button.textContent = getI18nValue('Contract.ConfirmAll', '全部确认');
  reference.parentElement!.insertBefore(button, reference);
  button.addEventListener('click', () => {
    void confirmAllConditions(tile, button);
  });
}

async function confirmAllConditions(tile: PrunTile, button: HTMLButtonElement) {
  if (button.disabled) {
    return;
  }
  button.disabled = true;
  try {
    await confirmAllConditionsInRoot(tile.anchor, {
      clickedDoneButtons,
      clickedDismissElements,
      onClickDone: import.meta.env.DEV
        ? doneButton =>
            console.log('[cont-confirm-all] completing condition:', doneButton.textContent)
        : undefined,
      onDismissToast: import.meta.env.DEV
        ? target => console.log('[cont-confirm-all] dismissing toast:', target.textContent)
        : undefined,
    });
  } finally {
    button.disabled = false;
  }
}

features.add(import.meta.url, init, 'CONT: 一键确认全部合同条款并接受。');
