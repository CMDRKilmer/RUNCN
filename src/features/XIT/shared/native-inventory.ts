import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { closePrunWindow } from '@src/infrastructure/prun-ui/utils/close-prun-window';
import onNodeDisconnected from '@src/utils/on-node-disconnected';

export type NativeInventoryState = 'loading' | 'ready' | 'unavailable';

let pending = Promise.resolve();

export function mountNativeInventory(
  host: HTMLElement,
  command: string,
  hiddenControlsClass: string,
  status: Ref<NativeInventoryState>,
) {
  const closeWhen = shallowRef(false);
  let restore: (() => void) | undefined;

  const dispose = () => {
    restore?.();
    restore = undefined;
    closeWhen.value = true;
  };

  // Cancel queued requests if the host unmounts before entering the native window queue.
  pending = pending.then(async () => {
    if (closeWhen.value || !host.isConnected) {
      return;
    }

    let shell: HTMLDivElement | undefined;
    try {
      shell = await showBuffer(command, {
        force: true,
        priority: true,
        autoClose: true,
        closeWhen,
      });
      if (closeWhen.value || !host.isConnected) {
        dispose();
        return;
      }

      const tile = _$(shell, C.Tile.tile);
      const parent = tile?.parentElement;
      const frame = tile ? _$(tile, C.TileFrame.frame) : undefined;
      const warning = tile ? _$(tile, C.Tile.warning) : undefined;
      if (!tile || !parent || !frame || warning) {
        closePrunWindow(shell);
        dispose();
        status.value = 'unavailable';
        return;
      }

      const next = tile.nextSibling;
      const controls = [_$(tile, C.Tile.controls), _$(tile, C.TileFrame.controls)];
      for (const element of controls) {
        element?.classList.add(hiddenControlsClass);
      }

      // Return the tile to its React parent before the native window closes.
      restore = () => {
        for (const element of controls) {
          element?.classList.remove(hiddenControlsClass);
        }
        if (tile.parentElement === host) {
          if (parent.isConnected) {
            parent.insertBefore(tile, next?.parentNode === parent ? next : null);
          } else {
            tile.remove();
          }
        }
      };
      host.appendChild(tile);
      status.value = 'ready';

      onNodeDisconnected(shell, () => {
        if (!closeWhen.value) {
          dispose();
          status.value = 'unavailable';
        }
      });
    } catch (error) {
      dispose();
      if (shell?.isConnected) {
        closePrunWindow(shell);
      }
      status.value = 'unavailable';
      console.warn(`Could not open native inventory for ${command}`, error);
    }
  });

  return dispose;
}
