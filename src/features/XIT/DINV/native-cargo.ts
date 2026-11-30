import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { closePrunWindow } from '@src/infrastructure/prun-ui/utils/close-prun-window';
import onNodeDisconnected from '@src/utils/on-node-disconnected';

export type CargoPaneState = 'loading' | 'ready' | 'unavailable';

let pending = Promise.resolve();

export function mountNativeCargo(
  host: HTMLElement,
  command: string,
  hiddenControlsClass: string,
  status: Ref<CargoPaneState>,
) {
  const closeWhen = shallowRef(false);
  let restore: (() => void) | undefined;

  const dispose = () => {
    restore?.();
    restore = undefined;
    closeWhen.value = true;
  };

  // A departing ship can cancel its request before it enters the native window queue.
  pending = pending.then(async () => {
    if (closeWhen.value || !host.isConnected) {
      return;
    }

    let shell: HTMLDivElement | undefined;
    try {
      shell = await showBuffer(command, { force: true, autoClose: true, closeWhen });
      if (closeWhen.value || !host.isConnected) {
        dispose();
        return;
      }

      const tile = _$(shell, C.Tile.tile);
      const parent = tile?.parentElement;
      if (!tile || !parent) {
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
      console.warn('DINV could not open native cargo', error);
    }
  });

  return dispose;
}
