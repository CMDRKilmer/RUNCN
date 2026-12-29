import { getTileState } from '@src/store/user-data-tiles';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import tiles from '@src/infrastructure/prun-ui/tiles';
import { formatChainPlanModeLabel } from './state/config-schema';
import {
  CHAIN_WORKSPACE_BLANK_KEY,
  CHAIN_WORKSPACE_KEY,
  CHAIN_WORKSPACE_PLAN_KEY,
  CHAIN_WORKSPACE_REQUEST_ID_KEY,
  CHAIN_WORKSPACE_TARGET_CMD_KEY,
  CHAIN_WORKSPACE_TARGET_EXISTING_KEY,
  CHAIN_WORKSPACE_TARGET_TILE_ID_KEY,
  canTileConsumeChainWorkspace,
  cloneChainPlan,
  formatChainPlanTargets,
  normalizeChainCommand,
} from './state/workspace';

export {
  CHAIN_WORKSPACE_BLANK_KEY,
  CHAIN_WORKSPACE_KEY,
  CHAIN_WORKSPACE_PLAN_KEY,
  CHAIN_WORKSPACE_REQUEST_ID_KEY,
  CHAIN_WORKSPACE_TARGET_CMD_KEY,
  CHAIN_WORKSPACE_TARGET_EXISTING_KEY,
  CHAIN_WORKSPACE_TARGET_TILE_ID_KEY,
  canTileConsumeChainWorkspace,
  cloneChainPlan,
  formatChainPlanModeLabel,
  formatChainPlanTargets,
  normalizeChainCommand,
};

function writeWorkspaceTarget(ws: Record<string, unknown>, command: string) {
  const normalized = normalizeChainCommand(command);
  const existing = tiles.find(command, true).find(x => !x.docked && x.container.contains(x.frame));
  ws[CHAIN_WORKSPACE_TARGET_CMD_KEY] = normalized;
  ws[CHAIN_WORKSPACE_TARGET_TILE_ID_KEY] = existing?.id ?? '';
  ws[CHAIN_WORKSPACE_TARGET_EXISTING_KEY] = existing !== undefined;
  ws[CHAIN_WORKSPACE_REQUEST_ID_KEY] = crypto.randomUUID();
}

export function openChainPlan(plan: UserData.ChainPlan) {
  const command = 'XIT CHAIN';
  const ws = getTileState(CHAIN_WORKSPACE_KEY) as Record<string, unknown>;
  for (const key of Object.keys(ws)) {
    delete ws[key];
  }
  ws[CHAIN_WORKSPACE_PLAN_KEY] = cloneChainPlan(plan);
  writeWorkspaceTarget(ws, command);
  showBuffer(command);
}

export function openBlankChainPlan() {
  const command = 'XIT CHAIN';
  const ws = getTileState(CHAIN_WORKSPACE_KEY) as Record<string, unknown>;
  for (const key of Object.keys(ws)) {
    delete ws[key];
  }
  ws[CHAIN_WORKSPACE_BLANK_KEY] = true;
  writeWorkspaceTarget(ws, command);
  showBuffer(command);
}
