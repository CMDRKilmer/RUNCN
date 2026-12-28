export const BPLAN_WORKSPACE_TARGET_CMD_KEY = '_targetCommand';
export const BPLAN_WORKSPACE_TARGET_TILE_ID_KEY = '_targetTileId';
export const BPLAN_WORKSPACE_TARGET_EXISTING_KEY = '_targetExisting';
export const BPLAN_WORKSPACE_REQUEST_ID_KEY = '_requestId';

export function normalizeBplanCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ').toUpperCase();
}

export function canTileConsumeBplanWorkspace(
  ws: Readonly<Record<string, unknown>>,
  tile: Pick<PrunTile, 'id' | 'fullCommand' | 'docked'>,
  isInitialMount: boolean,
): boolean {
  if (Object.keys(ws).length === 0) {
    return false;
  }
  const targetCommand =
    typeof ws[BPLAN_WORKSPACE_TARGET_CMD_KEY] === 'string'
      ? normalizeBplanCommand(ws[BPLAN_WORKSPACE_TARGET_CMD_KEY])
      : '';
  const targetTileId =
    typeof ws[BPLAN_WORKSPACE_TARGET_TILE_ID_KEY] === 'string'
      ? ws[BPLAN_WORKSPACE_TARGET_TILE_ID_KEY]
      : '';
  const targetExisting = ws[BPLAN_WORKSPACE_TARGET_EXISTING_KEY] === true;
  if (!targetCommand && !targetTileId) {
    return isInitialMount;
  }
  if (tile.docked) {
    return false;
  }
  if (targetTileId) {
    return tile.id === targetTileId;
  }
  const tileCmd = normalizeBplanCommand(tile.fullCommand);
  if (tileCmd !== targetCommand) {
    return false;
  }
  // 没有命中已有窗口时，交接数据只给即将挂载的新建窗口，避免无关已打开窗口抢先消费并清空。
  return targetExisting || isInitialMount;
}
