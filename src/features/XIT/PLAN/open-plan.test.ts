import { describe, expect, it } from 'vitest';
import {
  BPLAN_WORKSPACE_REQUEST_ID_KEY,
  BPLAN_WORKSPACE_TARGET_CMD_KEY,
  BPLAN_WORKSPACE_TARGET_EXISTING_KEY,
  BPLAN_WORKSPACE_TARGET_TILE_ID_KEY,
  canTileConsumeBplanWorkspace,
} from './plan-workspace';

describe('canTileConsumeBplanWorkspace', () => {
  it('blocks unrelated existing BPLAN windows from consuming another planet blank-plan handoff', () => {
    const ws: Record<string, unknown> = {
      planet: 'BB-002b',
      cogcIndustry: 'CHEMISTRY',
      [BPLAN_WORKSPACE_TARGET_CMD_KEY]: 'XIT BPLAN BB-002B',
      [BPLAN_WORKSPACE_TARGET_TILE_ID_KEY]: '',
      [BPLAN_WORKSPACE_TARGET_EXISTING_KEY]: false,
      [BPLAN_WORKSPACE_REQUEST_ID_KEY]: 'req-1',
    };

    const existingOther = { id: 'tile-1', fullCommand: 'XIT BPLAN AA-001a', docked: false };
    const dockedSame = { id: 'tile-2', fullCommand: 'XIT BPLAN BB-002b', docked: true };
    const newlyOpenedTarget = { id: 'tile-3', fullCommand: 'XIT BPLAN BB-002b', docked: false };

    expect(canTileConsumeBplanWorkspace(ws, existingOther, false)).toBe(false);
    expect(canTileConsumeBplanWorkspace(ws, existingOther, true)).toBe(false);
    expect(canTileConsumeBplanWorkspace(ws, dockedSame, false)).toBe(false);
    expect(canTileConsumeBplanWorkspace(ws, dockedSame, true)).toBe(false);
    expect(canTileConsumeBplanWorkspace(ws, newlyOpenedTarget, false)).toBe(false);
    expect(canTileConsumeBplanWorkspace(ws, newlyOpenedTarget, true)).toBe(true);
  });

  it('allows only the exact targeted floating tile id to consume when reusing an open window', () => {
    const ws: Record<string, unknown> = {
      planet: 'CC-003c',
      buildings: [],
      cogcIndustry: 'MANUFACTURING',
      [BPLAN_WORKSPACE_TARGET_CMD_KEY]: 'XIT BPLAN',
      [BPLAN_WORKSPACE_TARGET_TILE_ID_KEY]: 'tile-target',
      [BPLAN_WORKSPACE_TARGET_EXISTING_KEY]: true,
      [BPLAN_WORKSPACE_REQUEST_ID_KEY]: 'req-2',
    };

    const targetTile = { id: 'tile-target', fullCommand: 'XIT BPLAN', docked: false };
    const otherSameCmd = { id: 'tile-other', fullCommand: 'XIT BPLAN', docked: false };
    const dockedSameId = { id: 'tile-target', fullCommand: 'XIT BPLAN', docked: true };

    expect(canTileConsumeBplanWorkspace(ws, otherSameCmd, false)).toBe(false);
    expect(canTileConsumeBplanWorkspace(ws, dockedSameId, false)).toBe(false);
    expect(canTileConsumeBplanWorkspace(ws, targetTile, false)).toBe(true);
  });
});
