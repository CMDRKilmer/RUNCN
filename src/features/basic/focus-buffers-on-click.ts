import { UI_WINDOWS_REQUEST_FOCUS } from '@src/infrastructure/prun-api/client-messages';
import { dispatchClientPrunMessage } from '@src/infrastructure/prun-api/prun-api-listener';
import { getLiveTileId, isValidTileId } from '@src/infrastructure/prun-ui/attributes';

async function onTileReady(tile: PrunTile) {
  if (tile.docked) {
    return;
  }

  if (tile.command === 'HQ') {
    // https://github.com/refined-prun/refined-prun/issues/68
    return;
  }

  const tileWindow = tile.frame.closest(`.${C.Window.window}`) as HTMLElement;
  tileWindow?.addEventListener('mousedown', () => {
    const id = getLiveTileId(tile.frame);
    if (!isValidTileId(id)) {
      return;
    }
    const command = UI_WINDOWS_REQUEST_FOCUS(id);
    dispatchClientPrunMessage(command);
  });
}

function init() {
  tiles.observeAll(onTileReady);
}

features.add(import.meta.url, init, '点击任意位置即可聚焦缓冲区，而不仅限于标题栏。');
