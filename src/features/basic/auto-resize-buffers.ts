import { getLiveTileId, isValidTileId } from '@src/infrastructure/prun-ui/attributes';
import { matchBufferSize } from '@src/infrastructure/prun-ui/buffer-sizes';
import { setBufferSize } from '@src/infrastructure/prun-ui/buffers';

const pastWindows: WeakSet<Element> = new WeakSet();

async function onTileReady(tile: PrunTile) {
  if (tile.docked) {
    return;
  }

  if (!pastWindows.has(tile.container)) {
    // 跳过首次磁贴激活，因为主 tiles.ts 会自行调整大小
    pastWindows.add(tile.container);
    return;
  }

  const size = matchBufferSize(tile.fullCommand) ?? [450, 300];
  const buffer = tile.frame.closest(`.${C.Window.window}`);
  if (!buffer) {
    return;
  }

  const body = await $(buffer, C.Window.body);
  const id = getLiveTileId(tile.frame);
  if (!isValidTileId(id)) {
    return;
  }
  const width = parseInt(body.style.width.replace('px', ''), 10);
  const height = parseInt(body.style.height.replace('px', ''), 10);
  const nextWidth = Number.isFinite(width) ? Math.max(size[0], width) : size[0];
  const nextHeight = Number.isFinite(height) ? Math.max(size[1], height) : size[1];
  setBufferSize(id, nextWidth, nextHeight);
}

function init() {
  tiles.observeAll(onTileReady);
}

features.add(import.meta.url, init, '切换命令时自动调整缓冲区大小。');
