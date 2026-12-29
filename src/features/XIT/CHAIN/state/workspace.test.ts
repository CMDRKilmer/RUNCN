import { describe, expect, it } from 'vitest';
import {
  CHAIN_WORKSPACE_PLAN_KEY,
  CHAIN_WORKSPACE_TARGET_CMD_KEY,
  CHAIN_WORKSPACE_TARGET_EXISTING_KEY,
  CHAIN_WORKSPACE_TARGET_TILE_ID_KEY,
  canTileConsumeChainWorkspace,
  cloneChainPlan,
  formatChainPlanTargets,
} from './workspace';
import { migrateUserData } from '@src/store/user-data-migrations';
import { initialUserData } from '@src/store/user-data';

function makeSamplePlan(): UserData.ChainPlan {
  return {
    version: 2,
    id: 'plan-1',
    name: 'HCB 产业链',
    savedAt: 1700000000000,
    targets: [
      { ticker: 'HCB', mode: 'bases', baseCount: 2 },
      { ticker: 'RAT', mode: 'output', baseCount: 1, dailyOutput: 120 },
    ],
    config: {
      mode: 'profit',
      exchange: 'IC1',
      priceMode: 'DEFAULT',
      minAvg: 100000,
      minSingle: 50000,
      mktShare: '0.5',
      minDays: 7,
      minSelfShare: 20,
      buildingCondition: 100,
      fillSto: true,
      mergeMine: true,
      preferDedicatedBuildings: false,
      useHq: true,
      useCorpHq: true,
      corpHqPlanet: 'OT-580b',
      maxJumps: 6,
      normalOnly: false,
      allowGas: true,
      reqUnemp: false,
    },
    existingSiteIds: ['ZV-759b'],
    allowNewBases: true,
    allowExpandExisting: false,
    selectedRouteId: 'route-a',
    nodeOverrides: { FE: { mode: 'buy' } },
    baseOverrides: {
      base0: {
        stoCount: 2,
        manualPlanetId: 'OT-580b',
        edit: {
          stoCount: 2,
          experts: { MANUFACTURING: 5 },
        },
      },
    },
    baseCount: 3,
  };
}

describe('state/workspace', () => {
  it('isolates workspace handoff to the targeted or newly mounted XIT CHAIN tile', () => {
    const ws = {
      [CHAIN_WORKSPACE_PLAN_KEY]: makeSamplePlan(),
      [CHAIN_WORKSPACE_TARGET_CMD_KEY]: 'XIT CHAIN',
      [CHAIN_WORKSPACE_TARGET_TILE_ID_KEY]: '',
      [CHAIN_WORKSPACE_TARGET_EXISTING_KEY]: false,
    };

    // Unrelated already-open floating tile must not steal a handoff meant for a newly opened tile.
    expect(
      canTileConsumeChainWorkspace(
        ws,
        { id: 'tile-old', fullCommand: 'XIT CHAIN', docked: false },
        false,
      ),
    ).toBe(false);

    // Newly mounted XIT CHAIN tile consumes it.
    expect(
      canTileConsumeChainWorkspace(
        ws,
        { id: 'tile-new', fullCommand: 'XIT CHAIN', docked: false },
        true,
      ),
    ).toBe(true);

    // Docked or parameterized tiles never consume it.
    expect(
      canTileConsumeChainWorkspace(
        ws,
        { id: 'tile-docked', fullCommand: 'XIT CHAIN', docked: true },
        true,
      ),
    ).toBe(false);
    expect(
      canTileConsumeChainWorkspace(
        ws,
        { id: 'tile-param', fullCommand: 'XIT CHAIN HCB', docked: false },
        true,
      ),
    ).toBe(false);

    // When targeting an existing floating tile id, only that tile consumes it.
    const existingWs = {
      ...ws,
      [CHAIN_WORKSPACE_TARGET_TILE_ID_KEY]: 'tile-existing',
      [CHAIN_WORKSPACE_TARGET_EXISTING_KEY]: true,
    };
    expect(
      canTileConsumeChainWorkspace(
        existingWs,
        { id: 'tile-existing', fullCommand: 'XIT CHAIN', docked: false },
        false,
      ),
    ).toBe(true);
    expect(
      canTileConsumeChainWorkspace(
        existingWs,
        { id: 'tile-other', fullCommand: 'XIT CHAIN', docked: false },
        true,
      ),
    ).toBe(false);
  });

  it('deep-clones saved chain plans without sharing nested mutable state', () => {
    const original = makeSamplePlan();
    const cloned = cloneChainPlan(original);

    cloned.targets[0].baseCount = 9;
    cloned.config!.exchange = 'NC1';
    cloned.nodeOverrides!.FE.mode = 'produce';
    cloned.baseOverrides!.base0.manualPlanetId = 'UV-351a';
    (cloned.baseOverrides!.base0.edit as { stoCount: number }).stoCount = 5;
    cloned.existingSiteIds!.push('OT-580b');

    expect(original.targets[0].baseCount).toBe(2);
    expect(original.config!.exchange).toBe('IC1');
    expect(original.nodeOverrides!.FE.mode).toBe('buy');
    expect(original.baseOverrides!.base0.manualPlanetId).toBe('OT-580b');
    expect((original.baseOverrides!.base0.edit as { stoCount: number }).stoCount).toBe(2);
    expect(original.existingSiteIds).toEqual(['ZV-759b']);
  });

  it('formats target summaries for XIT JH display', () => {
    expect(formatChainPlanTargets(makeSamplePlan())).toBe('HCB×2 + RAT 120/天');
    expect(formatChainPlanTargets({ targets: [] })).toBe('—');
  });

  it('initializes chainPlans array when migrating older userData', () => {
    const legacy = structuredClone(initialUserData) as Record<string, unknown>;
    delete legacy.chainPlans;
    legacy.migrations = ['20.12.2026 Persist hidden left sidebar'];
    const migrated = migrateUserData(legacy);
    expect(Array.isArray(migrated.chainPlans)).toBe(true);
    expect(migrated.chainPlans).toEqual([]);
  });
});
