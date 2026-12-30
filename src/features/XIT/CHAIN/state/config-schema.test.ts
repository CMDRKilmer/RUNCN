import { describe, expect, it } from 'vitest';
import { initialUserData } from '@src/store/user-data';
import { migrateUserData } from '@src/store/user-data-migrations';
import {
  areChainDraftsEqual,
  createDefaultChainUiConfig,
  formatChainPlanModeLabel,
  normalizeChainPlanToV2,
  type ChainDraftSnapshot,
  type ChainPlanV2,
  type LegacyChainPlanV1,
} from './config-schema';

function makeV1Plan(overrides: Partial<LegacyChainPlanV1> = {}): LegacyChainPlanV1 {
  return {
    id: 'plan-v1',
    name: 'HCB 产业链',
    savedAt: 1700000000000,
    planMode: 'new',
    mode: 'profit',
    exchange: 'IC1',
    priceMode: 'VWAP7D',
    targets: [
      { ticker: 'hcb', mode: 'bases', baseCount: 2 },
      { ticker: 'RAT', mode: 'output', baseCount: 1, dailyOutput: 120 },
    ],
    minAvg: 120_000,
    minSingle: 60_000,
    mktShare: '0.25',
    minDays: 10,
    minSelfShare: 30,
    buildingCondition: 95,
    fillSto: true,
    mergeMine: false,
    preferDedicatedBuildings: true,
    useHq: false,
    useCorpHq: true,
    corpHqPlanet: 'OT-580b',
    maxJumps: 6,
    normalOnly: true,
    allowGas: false,
    reqUnemp: true,
    selectedRetrofitIds: ['zv-759b', 'OT-580b', 'ZV-759B'],
    selectedRouteId: 'route-a',
    overrides: {
      FE: { mode: 'buy' },
      AL: { mode: 'produce', recipeId: 'SME#0:AL' },
    },
    stoOverrides: { base0: 2, base1: 4 },
    manualPlanets: { base0: 'OT-580b', base2: 'UV-351a' },
    baseEdits: {
      base0: {
        stoCount: 2,
        experts: { MANUFACTURING: 5 },
      },
      base3: {
        cogcIndustry: 'METALLURGY',
      },
    },
    baseCount: 4,
    summary: '4 座基地',
    ...overrides,
  };
}

function makeDraftSnapshot(overrides: Partial<ChainDraftSnapshot> = {}): ChainDraftSnapshot {
  return {
    targets: [
      { ticker: 'HCB', mode: 'bases', baseCount: 2 },
      { ticker: 'RAT', mode: 'output', baseCount: 1, dailyOutput: 120 },
    ],
    config: createDefaultChainUiConfig(),
    existingSiteIds: ['ZV-759B', 'OT-580B'],
    allowNewBases: true,
    allowExpandExisting: false,
    selectedRouteId: 'route-1',
    nodeOverrides: {
      FE: { mode: 'buy' },
      AL: { mode: 'produce', recipeId: 'SME#0:AL' },
    },
    baseOverrides: {
      base0: {
        stoCount: 2,
        manualPlanetId: 'OT-580b',
        edit: {
          cogcIndustry: 'MANUFACTURING',
          experts: { MANUFACTURING: 5 },
          housingCounts: { HB1: 4 },
          productionGroups: [
            {
              buildingTicker: 'PP1',
              count: 3,
              lines: [{ optionId: 'PP1#0:HCB', ratio: 1 }],
            },
          ],
        },
      },
    },
    runtimeVersions: {
      priceAge: 100,
      indexVersion: 1,
      poprVersion: 2,
      retrofitSignature: 'sig-1',
      companyHqKey: 'hq-1',
      corpHqPlanetId: 'OT-580b',
    },
    ...overrides,
  };
}

describe('XIT CHAIN config-schema & v2 migration', () => {
  it('creates default UI config and applies partial overrides', () => {
    const defaults = createDefaultChainUiConfig();
    expect(defaults).toEqual({
      mode: 'profit',
      exchange: 'IC1',
      priceMode: 'DEFAULT',
      minAvg: 100_000,
      minSingle: 50_000,
      mktShare: '0.5',
      minDays: 7,
      minSelfShare: 20,
      buildingCondition: 100,
      fillSto: false,
      mergeMine: true,
      preferDedicatedBuildings: false,
      useHq: true,
      useCorpHq: true,
      corpHqPlanet: '',
      normalOnly: false,
      allowGas: true,
      reqUnemp: false,
    });
    expect('maxJumps' in defaults).toBe(false);

    const custom = createDefaultChainUiConfig({
      exchange: 'NC1',
      priceMode: 'ASK_BID',
      maxJumps: 4,
    });
    expect(custom.exchange).toBe('NC1');
    expect(custom.priceMode).toBe('ASK_BID');
    expect(custom.maxJumps).toBe(4);
  });

  it('normalizes v1 new plan to v2 with merged baseOverrides and cleared existingSiteIds', () => {
    const v1 = makeV1Plan({ planMode: 'new' });
    const v2 = normalizeChainPlanToV2(v1);

    expect(v2.version).toBe(2);
    expect(v2.id).toBe('plan-v1');
    expect(v2.name).toBe('HCB 产业链');
    expect(v2.savedAt).toBe(1700000000000);
    expect(v2.allowNewBases).toBe(true);
    expect(v2.existingSiteIds).toEqual([]);
    expect(v2.allowExpandExisting).toBe(false);
    expect(v2.selectedRouteId).toBe('route-a');
    expect(v2.baseCount).toBe(4);
    expect(v2.summary).toBe('4 座基地');
    expect(v2.targets).toEqual([
      { ticker: 'HCB', mode: 'bases', baseCount: 2 },
      { ticker: 'RAT', mode: 'output', baseCount: 1, dailyOutput: 120 },
    ]);
    expect(v2.config).toEqual({
      mode: 'profit',
      exchange: 'IC1',
      priceMode: 'VWAP7D',
      minAvg: 120_000,
      minSingle: 60_000,
      mktShare: '0.25',
      minDays: 10,
      minSelfShare: 30,
      buildingCondition: 95,
      fillSto: true,
      mergeMine: false,
      preferDedicatedBuildings: true,
      useHq: false,
      useCorpHq: true,
      corpHqPlanet: 'OT-580b',
      maxJumps: 6,
      normalOnly: true,
      allowGas: false,
      reqUnemp: true,
    });
    expect(v2.nodeOverrides).toEqual({
      FE: { mode: 'buy' },
      AL: { mode: 'produce', recipeId: 'SME#0:AL' },
    });
    expect(v2.baseOverrides).toEqual({
      base0: {
        stoCount: 2,
        manualPlanetId: 'OT-580b',
        edit: { stoCount: 2, experts: { MANUFACTURING: 5 } },
      },
      base1: { stoCount: 4 },
      base2: { manualPlanetId: 'UV-351a' },
      base3: { edit: { cogcIndustry: 'METALLURGY' } },
    });

    // Ensure deep clone isolation from v1 input
    v2.targets[0].baseCount = 9;
    (v2.baseOverrides.base0.edit!.experts as Record<string, number>).MANUFACTURING = 1;
    expect(v1.targets[0].baseCount).toBe(2);
    expect((v1.baseEdits!.base0 as { experts: Record<string, number> }).experts.MANUFACTURING).toBe(
      5,
    );
  });

  it('normalizes v1 retrofit plan to v2 with deduplicated uppercase existingSiteIds and allowNewBases=false', () => {
    const v1 = makeV1Plan({ planMode: 'retrofit' });
    const v2 = normalizeChainPlanToV2(v1);

    expect(v2.version).toBe(2);
    expect(v2.allowNewBases).toBe(false);
    expect(v2.allowExpandExisting).toBe(false);
    expect(v2.existingSiteIds).toEqual(['ZV-759B', 'OT-580B']);
  });

  it('preserves hybrid v2 plan cleanly when normalizing', () => {
    const hybrid: ChainPlanV2 = {
      version: 2,
      id: 'plan-hybrid',
      name: '混合扩展方案',
      savedAt: 1700000000500,
      targets: [{ ticker: 'HCB', mode: 'bases', baseCount: 3 }],
      config: createDefaultChainUiConfig({ exchange: 'AI1', mode: 'output' }),
      existingSiteIds: ['zv-759b', 'OT-580b'],
      allowNewBases: true,
      allowExpandExisting: true,
      nodeOverrides: { FE: { mode: 'buy' } },
      baseOverrides: {
        base0: { stoCount: 3, manualPlanetId: 'ZV-759b' },
      },
      baseCount: 5,
    };

    const normalized = normalizeChainPlanToV2(hybrid);
    expect(normalized).toEqual({
      ...hybrid,
      existingSiteIds: ['ZV-759B', 'OT-580B'],
    });
    expect(normalized).not.toBe(hybrid);
    expect(normalized.config).not.toBe(hybrid.config);
  });

  it('migrates v1 new and retrofit chainPlans to v2 via migrateUserData and stays idempotent', () => {
    const userData = structuredClone(initialUserData) as Record<string, unknown>;
    userData.migrations = ['28.12.2026 Add chainPlans'];
    userData.chainPlans = [
      makeV1Plan({ id: 'v1-new', planMode: 'new', selectedRetrofitIds: ['ZV-759b'] }),
      makeV1Plan({
        id: 'v1-retrofit',
        planMode: 'retrofit',
        selectedRetrofitIds: ['zv-759b', 'OT-580b'],
      }),
      {
        version: 2,
        id: 'v2-hybrid',
        name: '已是 v2',
        savedAt: 1700000001000,
        targets: [{ ticker: 'RAT', mode: 'bases', baseCount: 1 }],
        config: createDefaultChainUiConfig({ exchange: 'NC1' }),
        existingSiteIds: ['OT-580B'],
        allowNewBases: true,
        allowExpandExisting: true,
        nodeOverrides: { DW: { mode: 'buy' } },
        baseOverrides: { b0: { stoCount: 1, manualPlanetId: 'OT-580B' } },
        baseCount: 2,
        summary: '2 座基地',
      },
    ];

    const migrated = migrateUserData(userData);
    const plans = migrated.chainPlans as UserData.ChainPlan[];
    expect(plans).toHaveLength(3);

    const [pNew, pRetro, pHybrid] = plans;
    expect(pNew.version).toBe(2);
    expect(pNew.allowNewBases).toBe(true);
    expect(pNew.existingSiteIds).toEqual([]);
    expect(pNew.allowExpandExisting).toBe(false);
    expect(pNew.config?.exchange).toBe('IC1');
    expect(pNew.config?.priceMode).toBe('VWAP7D');
    expect(pNew.nodeOverrides).toEqual({
      FE: { mode: 'buy' },
      AL: { mode: 'produce', recipeId: 'SME#0:AL' },
    });
    expect(pNew.baseOverrides).toEqual({
      base0: {
        stoCount: 2,
        manualPlanetId: 'OT-580b',
        edit: { stoCount: 2, experts: { MANUFACTURING: 5 } },
      },
      base1: { stoCount: 4 },
      base2: { manualPlanetId: 'UV-351a' },
      base3: { edit: { cogcIndustry: 'METALLURGY' } },
    });
    expect('planMode' in pNew).toBe(false);
    expect('overrides' in pNew).toBe(false);
    expect('stoOverrides' in pNew).toBe(false);
    expect('manualPlanets' in pNew).toBe(false);
    expect('baseEdits' in pNew).toBe(false);
    expect('selectedRetrofitIds' in pNew).toBe(false);

    expect(pRetro.version).toBe(2);
    expect(pRetro.allowNewBases).toBe(false);
    expect(pRetro.existingSiteIds).toEqual(['ZV-759B', 'OT-580B']);
    expect(pRetro.allowExpandExisting).toBe(false);
    expect(pRetro.baseCount).toBe(4);
    expect(pRetro.summary).toBe('4 座基地');

    expect(pHybrid.version).toBe(2);
    expect(pHybrid.allowNewBases).toBe(true);
    expect(pHybrid.allowExpandExisting).toBe(true);
    expect(pHybrid.existingSiteIds).toEqual(['OT-580B']);
    expect(pHybrid.config?.exchange).toBe('NC1');

    // Re-running the migration directly (simulating duplicate execution) must be idempotent.
    const snapshotBefore = structuredClone(migrated.chainPlans);
    migrated.migrations = ['28.12.2026 Add chainPlans'];
    migrateUserData(migrated);
    expect(migrated.chainPlans).toEqual(snapshotBefore);
  });

  it('formats mode labels accurately for v1 and v2 plans', () => {
    expect(formatChainPlanModeLabel({ version: 2, existingSiteIds: [], allowNewBases: true })).toBe(
      '新建规划',
    );
    expect(
      formatChainPlanModeLabel({ version: 2, existingSiteIds: [], allowNewBases: false }),
    ).toBe('新建规划');
    expect(
      formatChainPlanModeLabel({
        version: 2,
        existingSiteIds: ['ZV-759B'],
        allowNewBases: false,
      }),
    ).toBe('基地改造');
    expect(
      formatChainPlanModeLabel({
        version: 2,
        existingSiteIds: ['ZV-759B'],
        allowNewBases: true,
      }),
    ).toBe('混合扩展');
    expect(formatChainPlanModeLabel({ planMode: 'new' })).toBe('新建规划');
    expect(formatChainPlanModeLabel({ planMode: 'retrofit' })).toBe('基地改造');
  });

  it('compares drafts structurally without relying on key order or empty base overrides', () => {
    const a = makeDraftSnapshot();
    const b = makeDraftSnapshot({
      existingSiteIds: ['ot-580b', 'zv-759b'],
      nodeOverrides: {
        AL: { mode: 'produce', recipeId: 'SME#0:AL' },
        FE: { mode: 'buy' },
      },
      baseOverrides: {
        baseEmpty: {},
        base0: {
          manualPlanetId: 'OT-580b',
          stoCount: 2,
          edit: {
            cogcIndustry: 'MANUFACTURING',
            experts: { MANUFACTURING: 5 },
            housingCounts: { HB1: 4 },
            productionGroups: [
              {
                buildingTicker: 'PP1',
                count: 3,
                lines: [{ optionId: 'PP1#0:HCB', ratio: 1 }],
              },
            ],
          },
        },
      },
    });
    expect(areChainDraftsEqual(a, b)).toBe(true);

    // Config change
    expect(
      areChainDraftsEqual(
        a,
        makeDraftSnapshot({ config: createDefaultChainUiConfig({ minAvg: 99_999 }) }),
      ),
    ).toBe(false);

    // Unified mode flag change
    expect(areChainDraftsEqual(a, makeDraftSnapshot({ allowNewBases: false }))).toBe(false);
    expect(areChainDraftsEqual(a, makeDraftSnapshot({ allowExpandExisting: true }))).toBe(false);

    // Existing sites change
    expect(areChainDraftsEqual(a, makeDraftSnapshot({ existingSiteIds: ['ZV-759B'] }))).toBe(false);

    // Nested base override edit change
    expect(
      areChainDraftsEqual(
        a,
        makeDraftSnapshot({
          baseOverrides: {
            base0: {
              ...a.baseOverrides.base0,
              edit: {
                ...a.baseOverrides.base0.edit,
                experts: { MANUFACTURING: 4 },
              },
            },
          },
        }),
      ),
    ).toBe(false);

    // Runtime version change
    expect(
      areChainDraftsEqual(
        a,
        makeDraftSnapshot({
          runtimeVersions: { ...a.runtimeVersions, priceAge: 101 },
        }),
      ),
    ).toBe(false);
  });

  it('distinguishes empty experts/housingCounts from undefined and treats empty edit objects as empty', () => {
    const baseUndefined = makeDraftSnapshot({
      baseOverrides: {
        base0: { stoCount: 2, edit: { cogcIndustry: 'MANUFACTURING' } },
      },
    });
    const baseZeroExperts = makeDraftSnapshot({
      baseOverrides: {
        base0: { stoCount: 2, edit: { cogcIndustry: 'MANUFACTURING', experts: {} } },
      },
    });
    const baseZeroHousing = makeDraftSnapshot({
      baseOverrides: {
        base0: { stoCount: 2, edit: { cogcIndustry: 'MANUFACTURING', housingCounts: {} } },
      },
    });

    expect(areChainDraftsEqual(baseUndefined, baseZeroExperts)).toBe(false);
    expect(areChainDraftsEqual(baseUndefined, baseZeroHousing)).toBe(false);

    // Empty `{ edit: {} }` override equals omitted base override
    const withEmptyEdit = makeDraftSnapshot({
      baseOverrides: {
        ...baseUndefined.baseOverrides,
        baseGhost: { edit: {} },
      },
    });
    expect(areChainDraftsEqual(baseUndefined, withEmptyEdit)).toBe(true);

    // Stale dailyOutput on mode='bases' target does not trigger false dirty diff
    const baseWithStaleOutput = makeDraftSnapshot({
      targets: [
        { ticker: 'HCB', mode: 'bases', baseCount: 2, dailyOutput: 999 },
        { ticker: 'RAT', mode: 'output', baseCount: 1, dailyOutput: 120 },
      ],
    });
    expect(areChainDraftsEqual(makeDraftSnapshot(), baseWithStaleOutput)).toBe(true);
  });

  it('defensively handles malformed baseEdits in normalizeChainPlanToV2', () => {
    const malformed = makeV1Plan({
      baseEdits: {
        arrEdit: ['bad'] as unknown,
        badMaps: {
          buildingCounts: ['not-a-map'],
          recipeRatios: {},
          experts: ['not-a-map'],
          housingCounts: null,
        },
        badGroups: {
          productionGroups: [
            null,
            'bad',
            { buildingTicker: '', count: 2, lines: [] },
            {
              buildingTicker: 'PP1',
              count: 2,
              lines: [null, 'bad', { optionId: 'PP1#0:HCB', ratio: 1 }],
            },
          ],
        },
      },
      stoOverrides: {},
      manualPlanets: {},
    });

    const v2 = normalizeChainPlanToV2(malformed);
    expect(v2.baseOverrides.arrEdit).toBeUndefined();
    expect(v2.baseOverrides.badMaps).toBeUndefined();
    expect(v2.baseOverrides.badGroups).toEqual({
      edit: {
        productionGroups: [
          {
            buildingTicker: 'PP1',
            count: 2,
            lines: [{ optionId: 'PP1#0:HCB', ratio: 1 }],
          },
        ],
      },
    });
  });

  it('skips empty baseEdits, trims exchange, rejects array overrides, and validates priceMode in migrateUserData', () => {
    const userData = structuredClone(initialUserData) as Record<string, unknown>;
    userData.migrations = ['28.12.2026 Add chainPlans'];
    userData.chainPlans = [
      makeV1Plan({
        id: 'v1-edge',
        exchange: '  NC1  ',
        priceMode: 'INVALID_MODE',
        overrides: ['bad'] as unknown as Record<string, UserData.ChainSavedNodeOverride>,
        stoOverrides: {},
        manualPlanets: {},
        baseEdits: {
          emptyObj: {},
          arrEdit: ['bad'] as unknown,
          validEdit: { cogcIndustry: 'CHEMISTRY' },
        },
      }),
    ];

    const migrated = migrateUserData(userData);
    const [plan] = migrated.chainPlans as UserData.ChainPlan[];
    expect(plan.config?.exchange).toBe('NC1');
    expect(plan.config?.priceMode).toBe('DEFAULT');
    expect(plan.nodeOverrides).toEqual({});
    expect(plan.baseOverrides).toEqual({
      validEdit: { edit: { cogcIndustry: 'CHEMISTRY' } },
    });
  });
});
