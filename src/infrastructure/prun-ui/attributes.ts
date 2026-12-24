import { refAttributeValue } from '@src/utils/reactive-dom';

export function getPrunId(element: HTMLElement) {
  return element.getAttribute('data-prun-id');
}

/**
 * 从磁贴 DOM 节点实时读取 `data-prun-id`，避免使用 `activateFrame` 阶段可能
 * 为空串的 `tile.id` 快照。
 */
export function getLiveTileId(frame: HTMLElement) {
  return getPrunId(frame.closest<HTMLElement>(`.${C.Tile.tile}`) ?? frame);
}

/**
 * 校验游戏磁贴/窗口 id 是否为非空纯数字字符串。
 * 仓库既有约定将其视为数字 id（见 `user-data-tiles.ts` 的 `isNaN(Number(id))`
 * 持久化区分与 `buffers.ts` 的 `id.padStart(2, '0')` 底栏标题匹配）；
 * 若后续实机确认存在非数字格式，再按实测格式放宽。
 */
export function isValidTileId(id: string | null | undefined): id is string {
  return typeof id === 'string' && /^\d+$/.test(id);
}

export function refPrunId(element: HTMLElement) {
  return refAttributeValue(element, 'data-prun-id');
}
