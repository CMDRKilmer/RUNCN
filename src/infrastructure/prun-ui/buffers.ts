import { changeInputValue, clickElement } from '@src/utils/dom';
import { sleep } from '@src/utils/sleep';
import css from '@src/utils/css-utils.module.css';
import onNodeDisconnected from '@src/utils/on-node-disconnected';
import { getLiveTileId, getPrunId, isValidTileId } from '@src/infrastructure/prun-ui/attributes';
import { watchUntil } from '@src/utils/watch';
import { isEmpty } from 'ts-extras';
import { dispatchClientPrunMessage } from '@src/infrastructure/prun-api/prun-api-listener';
import { clamp } from '@src/utils/clamp';
import {
  UI_TILES_CHANGE_COMMAND,
  UI_WINDOWS_REQUEST_FOCUS,
  UI_WINDOWS_UPDATE_SIZE,
} from '@src/infrastructure/prun-api/client-messages';
import { onNodeTreeMutation } from '@src/utils/on-node-tree-mutation';

let isBusy = false;
const pendingResolvers: (() => void)[] = [];

/**
 * 点「新建」后等新窗口出现的上限。
 *
 * 等新窗口的 Promise 只有 resolve 一条出口：如果点完 `create` 之后游戏没有创建
 * 窗口（命令非法、UI 卡住、被别的扩展拦住），这个等待就永不结束 —— 而它在
 * `try` 里，`releaseSlot()` 位于 `finally`，于是全局创建槽位被永久占住，之后
 * 所有 `showBuffer` 调用都在 `acquireSlot` 排队直到刷新页面。
 * 给它一条有限的出口，超时抛错交给调用方处理，`finally` 照常释放槽位。
 */
const WINDOW_CREATE_TIMEOUT = 10000;

/** 等 `Tile.selector` 出现的上限，同样是给无出口的等待留一条退路。 */
const WINDOW_SELECTOR_TIMEOUT = 10000;

interface ShowBufferOptions {
  force?: boolean;
  // 插到等待队列最前面。仍是同一时间只创建一个窗口（seenWindows 检测不能并发），
  // 只是不再排在后面那一串请求之后。给 FB 这类「面板自己的原生磁贴」用。
  priority?: boolean;
  autoSubmit?: boolean;
  autoClose?: boolean;
  closeWhen?: Ref<boolean>;
  /**
   * 窗口建好或复用已有窗口时强制设成这个尺寸。
   *
   * 命令由本函数代填时，游戏的「新建空窗口」会先按屏幕空位给一个大尺寸，
   * 之后 tiles.ts 的默认尺寸又因为磁贴已经激活过而不再介入，结果窗口尺寸
   * 跟玩家手敲同一条命令开出来的不一样。需要与手敲一致时显式传尺寸。
   */
  size?: [number, number];
  /** 新建窗口刚插入 DOM、尚未执行命令提交前触发，供调用方提前登记窗口归属。 */
  onWindowCreated?: (window: HTMLDivElement) => void;
}

export async function showBuffer(command: string, options?: ShowBufferOptions) {
  const parts = command.split(' ');
  correctXitArgs(parts);
  command = parts.join(' ');
  if (!options?.force) {
    // Embedded tiles keep the metadata of their original floating windows.
    const existing = tiles.find(command).find(x => !x.docked && x.container.contains(x.frame));
    const window = existing?.frame.closest<HTMLDivElement>(`.${C.Window.window}`);
    if (existing && window) {
      const existingId = getLiveTileId(existing.frame);
      const focusDispatched = isValidTileId(existingId)
        ? dispatchClientPrunMessage(UI_WINDOWS_REQUEST_FOCUS(existingId))
        : false;
      if (!focusDispatched) {
        const header = _$(window, C.Window.header);
        void clickElement(header);
      }
      if (options?.size && isValidTileId(existingId)) {
        setBufferSize(existingId, options.size[0], options.size[1]);
      }
      return window;
    }
  }
  await acquireSlot(options?.priority);
  const create = await $(document.documentElement, C.Dock.create);

  try {
    const windows = document.getElementsByClassName(C.Window.window);
    const seenWindows = new Set(Array.from(windows));
    const newWindow = await new Promise<HTMLDivElement>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        reject(new Error(`showBuffer: 等待新窗口超时（${command}）`));
      }, WINDOW_CREATE_TIMEOUT);
      const found = (window: HTMLDivElement) => {
        settled = true;
        clearTimeout(timer);
        resolve(window);
      };
      onNodeTreeMutation(document, () => {
        // `onNodeTreeMutation` 没有取消 API，只认回调返回 true 或抛错来摘除自己。
        // 超时后主动返回 true，让 observer 在下一轮变更里把这个已经没用的回调
        // 摘掉 —— 否则每次重复的超时都会往回调集合里再塞一个，之后每个 DOM 变更
        // 都要白扫一遍所有窗口。
        if (settled) {
          return true;
        }
        for (let i = 0; i < windows.length; i++) {
          if (!seenWindows.has(windows[i])) {
            found(windows[i] as HTMLDivElement);
            return true;
          }
        }
        return false;
      });
      create.click();
    });
    options?.onWindowCreated?.(newWindow);
    await processWindow(newWindow, command, options);
    return newWindow;
  } finally {
    releaseSlot();
  }
}

async function acquireSlot(priority = false) {
  if (!isBusy) {
    isBusy = true;
    return;
  }

  // 刷新时 FLEET/PROD 会为每个基地触发 requestBS()，一口气排十几个
  // showBuffer('BS <星球>', { autoClose: true })。普通 FIFO 会把 FB 面板自己
  // 的 BS/SHPI 磁贴排到最后，右下角空好几秒。priority 只改变排队顺序，
  // 串行创建窗口的约束不变，避免两个调用抢到同一个新窗口。
  await new Promise<void>(resolve => {
    if (priority) {
      pendingResolvers.unshift(resolve);
    } else {
      pendingResolvers.push(resolve);
    }
  });
}

function releaseSlot() {
  if (isEmpty(pendingResolvers)) {
    isBusy = false;
  } else {
    setTimeout(pendingResolvers.shift()!, 0);
  }
}

async function processWindow(window: HTMLDivElement, command: string, options?: ShowBufferOptions) {
  const input = _$(window, C.PanelSelector.input) as HTMLInputElement | undefined;
  const form = input?.form;
  if (!input || !form?.isConnected) {
    if (options?.autoClose) {
      void closeWhenDone(window, options);
    }
    return;
  }
  if (!(options?.autoSubmit ?? true)) {
    changeInputValue(input, command);
    return;
  }
  window.classList.add(css.hidden);
  const tile = _$(window, C.Tile.tile);
  const id = tile ? getPrunId(tile) : null;
  const validId = isValidTileId(id) ? id : undefined;
  // 记住被临时隐藏的底栏标签：提前退出时要把窗口和标签一起恢复，
  // 只恢复窗口会让那个标签一直空着。
  let hiddenDockTab: Element | undefined;
  if (options?.autoClose && validId) {
    const dockLabel = validId.padStart(2, '0');
    const dockTab = _$$(document, C.Dock.buffer).find(
      x => _$(x, C.Dock.title)?.textContent === dockLabel,
    );
    if (dockTab) {
      dockTab.classList.add(css.hidden);
      hiddenDockTab = dockTab;
    }
  }
  const restoreVisibility = () => {
    if (window.isConnected) {
      window.classList.remove(css.hidden);
    }
    hiddenDockTab?.classList.remove(css.hidden);
  };
  // 新建窗口的磁贴偶尔还没拿到有效的数字 id。此时注入 UI_TILES_CHANGE_COMMAND
  // 会让游戏用无效值作为窗口键，底栏多出标题为 NaN 的坏按钮（点开是空白窗口）。
  // 没有有效 id 就退回游戏原生的表单提交，不要发这条消息。
  const applied = validId
    ? dispatchClientPrunMessage(UI_TILES_CHANGE_COMMAND(validId, command))
    : false;
  if (!applied) {
    changeInputValue(input, command);
    await sleep(0);
    form.requestSubmit();
  }
  // 等 selector 这一步也要有出口：窗口可能在它出现之前就被关闭（命令被取消、
  // 游戏重排），那样这里会一直等下去，showBuffer 卡住、槽位不释放。
  const selector = await Promise.race([
    $(window, C.Tile.selector),
    new Promise<undefined>(resolve => {
      onNodeDisconnected(window, () => resolve(undefined));
    }),
    new Promise<undefined>(resolve => {
      setTimeout(() => resolve(undefined), WINDOW_SELECTOR_TIMEOUT);
    }),
  ]);
  if (!selector) {
    // selector 没出现（窗口已关，或等超时）：不再等 warning，把可见性恢复回去。
    restoreVisibility();
    return;
  }
  await Promise.race([
    Promise.any([
      new Promise<void>(resolve => onNodeDisconnected(input, resolve)),
      $(selector, C.Tile.warning),
    ]),
    // selector 已出现但 input 一直不断开、也没有 warning 时，这里同样不能无限等。
    new Promise<void>(resolve => {
      setTimeout(resolve, WINDOW_SELECTOR_TIMEOUT);
    }),
  ]);
  if (!options?.autoClose) {
    window.classList.remove(css.hidden);
    // 尺寸放在解除隐藏之后：窗口隐藏期间游戏不排版，此时设的尺寸会被
    // 解除隐藏时的那次排版按「新建窗口」默认尺寸覆盖掉。
    if (options?.size && validId) {
      await new Promise<void>(resolve => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      setBufferSize(validId, options.size[0], options.size[1]);
    }
    return;
  }
  void closeWhenDone(window, options);
}

async function closeWhenDone(window: HTMLDivElement, options?: ShowBufferOptions) {
  await sleep(0);
  const closeWhen = options?.closeWhen;
  if (closeWhen) {
    await watchUntil(closeWhen);
  }
  const buttons = _$$(window, C.Window.button);
  const closeButton = buttons.find(x => x.textContent === 'x');
  if (closeButton) {
    closeButton?.click();
  }
  await new Promise<void>(resolve => onNodeDisconnected(window, resolve));
}

export function correctXitArgs(parts: string[]) {
  if (parts[0].toUpperCase() !== 'XIT') {
    return;
  }

  const args = parts.slice(1);
  if (args.length < 5 && args.every(x => x.length > 1)) {
    return;
  }

  parts.splice(1);
  parts.push(args.filter(x => x).join('_'));
}

export function setBufferSize(id: string, width: number, height: number) {
  if (!isValidTileId(id) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return;
  }
  dispatchClientPrunMessage(
    UI_WINDOWS_UPDATE_SIZE(
      id,
      clamp(width, 100, document.body.clientWidth - 50),
      clamp(height, 50, document.body.clientHeight - 50),
    ),
  );
}
