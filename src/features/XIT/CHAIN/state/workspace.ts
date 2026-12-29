export const CHAIN_WORKSPACE_KEY = 'chain-workspace';
export const CHAIN_WORKSPACE_PLAN_KEY = 'plan';
export const CHAIN_WORKSPACE_BLANK_KEY = 'blank';
export const CHAIN_WORKSPACE_TARGET_CMD_KEY = '_targetCommand';
export const CHAIN_WORKSPACE_TARGET_TILE_ID_KEY = '_targetTileId';
export const CHAIN_WORKSPACE_TARGET_EXISTING_KEY = '_targetExisting';
export const CHAIN_WORKSPACE_REQUEST_ID_KEY = '_requestId';

export function normalizeChainCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ').toUpperCase();
}

export function canTileConsumeChainWorkspace(
  ws: Readonly<Record<string, unknown>>,
  tile: Pick<PrunTile, 'id' | 'fullCommand' | 'docked'>,
  isInitialMount: boolean,
): boolean {
  if (Object.keys(ws).length === 0) {
    return false;
  }
  const targetCommand =
    typeof ws[CHAIN_WORKSPACE_TARGET_CMD_KEY] === 'string'
      ? normalizeChainCommand(ws[CHAIN_WORKSPACE_TARGET_CMD_KEY])
      : '';
  const targetTileId =
    typeof ws[CHAIN_WORKSPACE_TARGET_TILE_ID_KEY] === 'string'
      ? ws[CHAIN_WORKSPACE_TARGET_TILE_ID_KEY]
      : '';
  const targetExisting = ws[CHAIN_WORKSPACE_TARGET_EXISTING_KEY] === true;
  if (!targetCommand && !targetTileId) {
    return isInitialMount;
  }
  if (tile.docked) {
    return false;
  }
  if (targetTileId) {
    return tile.id === targetTileId;
  }
  const tileCmd = normalizeChainCommand(tile.fullCommand);
  if (tileCmd !== targetCommand) {
    return false;
  }
  return targetExisting || isInitialMount;
}

export function cloneChainPlan(plan: UserData.ChainPlan): UserData.ChainPlan {
  return JSON.parse(JSON.stringify(plan)) as UserData.ChainPlan;
}

export function formatChainPlanTargets(plan: Pick<UserData.ChainPlan, 'targets'>): string {
  if (!Array.isArray(plan.targets) || plan.targets.length === 0) {
    return '—';
  }
  return plan.targets
    .map(t =>
      t.mode === 'output' && t.dailyOutput !== undefined
        ? `${t.ticker} ${t.dailyOutput}/天`
        : `${t.ticker}×${t.baseCount}`,
    )
    .join(' + ');
}
