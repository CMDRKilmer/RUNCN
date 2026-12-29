import { describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import type {
  ChainConfig,
  ChainEconomics,
  ChainExistingSite,
  ExtractableResourceType,
  PlanetRecommendationOptions,
} from '../domain/types';
import { planChainWithPlanets, planIndustrialChain } from './pipeline';
import { selectRoutesForEvaluation, type CandidateRoute } from './route-search';

// Deterministic star graph matching IC1 = VH-331
const mockGraph: Record<string, string[]> = {
  'VH-331': ['AA-001', 'BB-002'],
  'AA-001': ['VH-331', 'AA-002'],
  'AA-002': ['AA-001'],
  'BB-002': ['VH-331'],
};

vi.mock('@src/infrastructure/fio/routes', () => ({
  routesStore: {
    version: 1,
    getNeighbors: (systemId: string) => mockGraph[systemId.toUpperCase()] ?? [],
  },
}));

const HOUR_MS = 3_600_000;

function makeBuilding(overrides: Partial<FioBuilding> & { Ticker: string }): FioBuilding {
  return {
    Name: overrides.Ticker,
    AreaCost: 25,
    Expertise: null,
    Pioneers: 0,
    Settlers: 0,
    Technicians: 0,
    Engineers: 0,
    Scientists: 0,
    BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
    Recipes: [],
    ...overrides,
  };
}

function makeBaseCatalog(): FioBuilding[] {
  return [
    makeBuilding({
      Ticker: 'CM',
      AreaCost: 25,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 8 }],
    }),
    makeBuilding({
      Ticker: 'HB1',
      AreaCost: 10,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 4 }],
    }),
    makeBuilding({
      Ticker: 'HB2',
      AreaCost: 12,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 6 }],
    }),
    makeBuilding({
      Ticker: 'HB3',
      AreaCost: 14,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 8 }],
    }),
    makeBuilding({
      Ticker: 'STO',
      AreaCost: 25,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
    }),
    makeBuilding({
      Ticker: 'EXT',
      AreaCost: 25,
      Expertise: 'RESOURCE_EXTRACTION',
      Pioneers: 60,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 15 }],
    }),
  ];
}

const BASE_WF_NEEDS: WorkforceNeed[] = [
  { WorkforceType: 'PIONEER', Needs: [{ MaterialTicker: 'RAT', Amount: 4 }] },
  { WorkforceType: 'SETTLER', Needs: [{ MaterialTicker: 'RAT', Amount: 4 }] },
  { WorkforceType: 'TECHNICIAN', Needs: [{ MaterialTicker: 'RAT', Amount: 4 }] },
];

function makeEconomics(prices: Record<string, number>): ChainEconomics {
  return {
    getBuyPrice: t => prices[t],
    getSellPrice: t => prices[t],
    getMaterialMass: () => ({ weight: 1, volume: 1 }),
  };
}

function makeConfig(overrides: Partial<ChainConfig> = {}): ChainConfig {
  return {
    targetTicker: 'FIN',
    mode: 'profit',
    minAvgBaseProfit: 50_000,
    minSingleBaseProfit: 20_000,
    baseStorageWeight: 1500,
    baseStorageVolume: 1500,
    minStorageDays: 7,
    fillLeftoverWithSto: false,
    extractionFactor: 0.5,
    defaultExperts: 5,
    allowMiningMerge: false,
    queueSlots: 20,
    overrides: {},
    stoOverrides: {},
    ...overrides,
  };
}

function makePlanet(id: string, overrides: Partial<SearchPlanet> = {}): SearchPlanet {
  return {
    id,
    name: id,
    surface: true,
    gravity: 'NORMAL',
    pressure: 'NORMAL',
    temperature: 'NORMAL',
    fertility: -1,
    cogcStatus: null,
    cogcPrograms: [],
    hasLocalMarket: false,
    hasCogc: false,
    hasWarehouse: false,
    hasAdm: false,
    hasShipyard: false,
    plotsTotal: 40,
    plotsUsed: 5,
    ghostSites: 0,
    resources: [],
    ...overrides,
  };
}

function makeExistingSite(params: {
  planetId: string;
  area: number;
  investedPermits?: number;
  maximumPermits?: number;
  buildings: { ticker: string; moduleType?: string; count: number; area: number }[];
  cogcIndustries?: string[];
  resources?: string[];
  currentDailyProfit?: number;
}): ChainExistingSite {
  const buildings = params.buildings.map(b => ({
    ticker: b.ticker,
    moduleType: b.moduleType ?? (b.ticker === 'CM' ? 'CORE' : 'PRODUCTION'),
    count: b.count,
    area: b.area * b.count,
    avgCondition: 1,
    platforms: Array.from({ length: b.count }, (_, idx) => ({
      id: `${params.planetId}-${b.ticker}-${idx}`,
      ticker: b.ticker,
      moduleType: b.moduleType ?? (b.ticker === 'CM' ? 'CORE' : 'PRODUCTION'),
      area: b.area,
      condition: 1,
      reclaimableMaterials: {},
    })),
  }));
  return {
    siteId: `site-${params.planetId}`,
    planetId: params.planetId,
    area: params.area,
    usedArea: buildings.reduce((sum, b) => sum + b.area, 0),
    investedPermits: params.investedPermits ?? 1,
    maximumPermits: params.maximumPermits ?? 3,
    buildings,
    cogcIndustries: params.cogcIndustries ?? [],
    resources: params.resources ?? [],
    ...(params.currentDailyProfit !== undefined
      ? { currentDailyProfit: params.currentDailyProfit }
      : {}),
  };
}

const DEFAULT_PLANET_OPTIONS: PlanetRecommendationOptions = {
  anchorExchange: 'IC1',
  normalEnvOnly: false,
  allowGasPlanets: false,
  requireUnemployedWorkforce: false,
  includeRealFertility: true,
};

describe('solver/pipeline', () => {
  describe('>= 12-node large-graph route search (no single-route collapse)', () => {
    it('selects at least 3 distinct deduplicated representative route archetypes on >= 12-node graphs', () => {
      const dummyTopo = Array.from({ length: 14 }, (_, i) => `M${i}`);
      const makeRoute = (id: string, archetype: CandidateRoute['archetype']): CandidateRoute => ({
        id,
        label: id,
        archetype,
        activeRecipes: new Map(),
        topoOrder: dummyTopo,
        depths: new Map(),
      });
      const routes: CandidateRoute[] = [
        makeRoute('r-profit', 'profit'),
        makeRoute('r-vertical', 'vertical'),
        makeRoute('r-output', 'output'),
        makeRoute('r-same-exp', 'same_expertise'),
        makeRoute('r-branch-1', 'branch'),
      ];

      const { routes: picked, isLargeGraph } = selectRoutesForEvaluation(routes, 'profit');
      expect(isLargeGraph).toBe(true);
      expect(picked.length).toBeGreaterThanOrEqual(3);
      expect(picked.map(r => r.archetype)).toContain('profit');
      expect(picked.map(r => r.archetype)).toContain('vertical');
      expect(picked.map(r => r.archetype)).toContain('same_expertise');
      expect(new Set(picked.map(r => r.id)).size).toBe(picked.length);
    });

    it('evaluates >= 3 distinct representative routes end-to-end on a >= 12-node production DAG', () => {
      // Build a 14-node multi-tier DAG with distinct profit, vertical (same building/industry),
      // and high-output alternative recipes so enumerateCandidateRoutes produces >= 4 routes.
      const catalog: FioBuilding[] = [
        ...makeBaseCatalog(),
        // Terminal building (ELECTRONICS) that can also vertically craft M1 and M2
        makeBuilding({
          Ticker: 'EL1',
          AreaCost: 24,
          Expertise: 'ELECTRONICS',
          Pioneers: 40,
          Recipes: [
            {
              RecipeName: '1xM1 1xM2=>1xEND',
              DurationMs: 6 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M1', Amount: 1 },
                { CommodityTicker: 'M2', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'END', Amount: 1 }],
            },
            {
              RecipeName: '1xM3 1xM4=>1xM1',
              DurationMs: 7 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M3', Amount: 1 },
                { CommodityTicker: 'M4', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'M1', Amount: 1 }],
            },
            {
              RecipeName: '1xM5 1xM6=>1xM2',
              DurationMs: 7 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M5', Amount: 1 },
                { CommodityTicker: 'M6', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'M2', Amount: 1 }],
            },
          ],
        }),
        // Higher-profit cross-industry alternatives for M1/M2 (MANUFACTURING)
        makeBuilding({
          Ticker: 'MF1',
          AreaCost: 22,
          Expertise: 'MANUFACTURING',
          Pioneers: 40,
          Recipes: [
            {
              RecipeName: '1xM3 1xM4=>1xM1',
              DurationMs: 5 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M3', Amount: 1 },
                { CommodityTicker: 'M4', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'M1', Amount: 1 }],
            },
            {
              RecipeName: '1xM5 1xM6=>1xM2',
              DurationMs: 5 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M5', Amount: 1 },
                { CommodityTicker: 'M6', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'M2', Amount: 1 }],
            },
          ],
        }),
        // High-output (lower margin) alternative for END (ELECTRONICS)
        makeBuilding({
          Ticker: 'EL2',
          AreaCost: 24,
          Expertise: 'ELECTRONICS',
          Pioneers: 40,
          Recipes: [
            {
              RecipeName: '3xM1 3xM2=>2xEND',
              DurationMs: 4 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M1', Amount: 3 },
                { CommodityTicker: 'M2', Amount: 3 },
              ],
              Outputs: [{ CommodityTicker: 'END', Amount: 2 }],
            },
          ],
        }),
        // Tier 2 -> Tier 3 nodes (M3..M6 each take 2 inputs from M7..M13 -> 14 total nodes!)
        makeBuilding({
          Ticker: 'CH1',
          AreaCost: 20,
          Expertise: 'CHEMISTRY',
          Pioneers: 40,
          Recipes: [
            {
              RecipeName: '1xM7 1xM8=>1xM3',
              DurationMs: 6 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M7', Amount: 1 },
                { CommodityTicker: 'M8', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'M3', Amount: 1 }],
            },
            {
              RecipeName: '1xM9 1xM10=>1xM4',
              DurationMs: 6 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M9', Amount: 1 },
                { CommodityTicker: 'M10', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'M4', Amount: 1 }],
            },
            {
              RecipeName: '1xM11 1xM12=>1xM5',
              DurationMs: 6 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M11', Amount: 1 },
                { CommodityTicker: 'M12', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'M5', Amount: 1 }],
            },
            {
              RecipeName: '1xM12 1xM13=>1xM6',
              DurationMs: 6 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M12', Amount: 1 },
                { CommodityTicker: 'M13', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'M6', Amount: 1 }],
            },
          ],
        }),
        // Same-expertise (ELECTRONICS) alternative for M3 so same-expertise archetype differs
        makeBuilding({
          Ticker: 'EL3',
          AreaCost: 22,
          Expertise: 'ELECTRONICS',
          Pioneers: 40,
          Recipes: [
            {
              RecipeName: '1xM7 1xM8=>1xM3',
              DurationMs: 7 * HOUR_MS,
              Inputs: [
                { CommodityTicker: 'M7', Amount: 1 },
                { CommodityTicker: 'M8', Amount: 1 },
              ],
              Outputs: [{ CommodityTicker: 'M3', Amount: 1 }],
            },
          ],
        }),
      ];

      const prices: Record<string, number> = {
        BSE: 500,
        RAT: 50,
        M7: 100,
        M8: 100,
        M9: 100,
        M10: 100,
        M11: 100,
        M12: 100,
        M13: 100,
        M3: 1_500,
        M4: 1_500,
        M5: 1_500,
        M6: 1_500,
        M1: 6_000,
        M2: 6_000,
        END: 18_000,
      };

      const plan = planIndustrialChain({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: new Map(),
        economics: makeEconomics(prices),
        config: makeConfig({
          targetTicker: 'END',
          minAvgBaseProfit: 50_000,
          minSingleBaseProfit: 20_000,
        }),
      });

      // Previously, >= 12-node single-target chains collapsed to 1 evaluated route.
      // Now at least 3 distinct deduplicated representative routes are evaluated and returned!
      expect(plan.nodes.length).toBeGreaterThanOrEqual(12);
      expect(plan.alternatives.length).toBeGreaterThanOrEqual(3);
      expect(new Set(plan.alternatives.map(a => a.id)).size).toBe(plan.alternatives.length);
      expect(plan.alternatives.some(a => a.label === '利润优先路线')).toBe(true);
      expect(plan.alternatives.some(a => a.label === '终端垂直产线路线')).toBe(true);
    });
  });

  describe('Pure retrofit maxBaseBudget pruning (bought_base_limit)', () => {
    const makeThreeStageSetup = () => {
      const catalog: FioBuilding[] = [
        ...makeBaseCatalog(),
        makeBuilding({
          Ticker: 'SME',
          AreaCost: 25,
          Expertise: 'METALLURGY',
          Pioneers: 50,
          Recipes: [
            {
              RecipeName: '4xFEO=>4xFE',
              DurationMs: 6 * HOUR_MS,
              Inputs: [{ CommodityTicker: 'FEO', Amount: 4 }],
              Outputs: [{ CommodityTicker: 'FE', Amount: 4 }],
            },
          ],
        }),
        makeBuilding({
          Ticker: 'PP1',
          AreaCost: 25,
          Expertise: 'MANUFACTURING',
          Pioneers: 50,
          Recipes: [
            {
              RecipeName: '2xFE=>2xFIN',
              DurationMs: 6 * HOUR_MS,
              Inputs: [{ CommodityTicker: 'FE', Amount: 2 }],
              Outputs: [{ CommodityTicker: 'FIN', Amount: 2 }],
            },
          ],
        }),
        makeBuilding({
          Ticker: 'CHM_B',
          AreaCost: 25,
          Expertise: 'CHEMISTRY',
          Pioneers: 50,
          Recipes: [
            {
              RecipeName: '=>2xCHM',
              DurationMs: 6 * HOUR_MS,
              Inputs: [],
              Outputs: [{ CommodityTicker: 'CHM', Amount: 2 }],
            },
          ],
        }),
      ];
      const resources = new Map<string, ExtractableResourceType>([['FEO', 'MINERAL']]);
      // All 3 stages (FEO extraction, FE metallurgy, FIN manufacturing) are solidly profitable,
      // with FEO having the lowest per-base profit so budget pruning drops FEO first.
      const economics = makeEconomics({
        BSE: 500,
        RAT: 50,
        FEO: 220,
        FE: 1_500,
        FIN: 6_000,
        CHM: 4_000,
      });
      return { catalog, resources, economics };
    };

    it('converts lowest-value upstream nodes to bought_base_limit to fit within maxBaseBudget', () => {
      const { catalog, resources, economics } = makeThreeStageSetup();

      // Baseline without base budget uses 3 bases (FIN + FE + FEO).
      const unconstrained = planIndustrialChain({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          minAvgBaseProfit: 30_000,
          minSingleBaseProfit: 20_000,
        }),
      });
      expect(unconstrained.bases.length).toBeGreaterThanOrEqual(3);

      // Pure retrofit budget of 2 sites (existingSiteIds.length = 2, allowNewBases = false)
      // prunes the lowest-value upstream (FEO) to 'bought_base_limit' so plan fits in 2 bases!
      const budgeted = planIndustrialChain({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          existingSiteIds: ['AA-001a', 'AA-001b'],
          allowNewBases: false,
          minAvgBaseProfit: 30_000,
          minSingleBaseProfit: 20_000,
        }),
      });
      expect(budgeted.bases.length).toBeLessThanOrEqual(2);
      const feoNode = budgeted.nodes.find(n => n.ticker === 'FEO');
      expect(feoNode?.status).toBe('bought_base_limit');
      expect(budgeted.diagnostics?.some(d => d.code === 'base_limit_pruned')).toBe(true);
      expect(budgeted.diagnostics?.some(d => d.code === 'base_limit_exceeded')).toBe(false);

      // Pure retrofit via planChainWithPlanets with 1 existing site automatically injects maxBaseBudget = 1
      // and converts both FEO and FE to bought_base_limit so FIN fits on the 1 existing site!
      const p1 = makePlanet('AA-001a', {
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        hasCogc: true,
      });
      const site1 = makeExistingSite({
        planetId: 'AA-001a',
        area: 500,
        buildings: [
          { ticker: 'CM', moduleType: 'CORE', count: 1, area: 25 },
          { ticker: 'PP1', count: 10, area: 25 },
        ],
        cogcIndustries: ['MANUFACTURING'],
      });
      const retrofitRun = planChainWithPlanets({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        planets: [p1],
        existingSites: [site1],
        planetOptions: DEFAULT_PLANET_OPTIONS,
        config: makeConfig({
          targetTicker: 'FIN',
          existingSiteIds: ['AA-001a'],
          allowNewBases: false,
          minAvgBaseProfit: 30_000,
          minSingleBaseProfit: 20_000,
        }),
      });
      expect(retrofitRun.plan.bases.length).toBe(1);
      expect(
        retrofitRun.recommendation.selectedByBase.get(retrofitRun.plan.bases[0].key)?.planet.id,
      ).toBe('AA-001a');
      expect(retrofitRun.recommendation.unmatchedBaseKeys).toEqual([]);
      expect(retrofitRun.plan.nodes.find(n => n.ticker === 'FE')?.status).toBe('bought_base_limit');
    });

    it('emits base_limit_exceeded diagnostic when required terminals alone exceed maxBaseBudget', () => {
      const { catalog, resources, economics } = makeThreeStageSetup();

      const overBudget = planIndustrialChain({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          targets: [
            { ticker: 'FIN', baseCount: 1 },
            { ticker: 'CHM', baseCount: 1 },
          ],
          existingSiteIds: ['AA-001a'],
          allowNewBases: false,
          minAvgBaseProfit: 30_000,
          minSingleBaseProfit: 20_000,
        }),
      });

      // Both terminals (FIN in MANUFACTURING + CHM in CHEMISTRY) cannot be pruned away, so 2 > 1.
      expect(overBudget.bases.length).toBe(2);
      const exceededDiag = overBudget.diagnostics?.find(d => d.code === 'base_limit_exceeded');
      expect(exceededDiag?.params).toMatchObject({
        baseCount: 2,
        siteCount: 1,
        maxBaseBudget: 1,
      });
    });

    it('raises average profit floor in pure retrofit mode to prune low-profit upstream and emits retrofit_avg_profit_below_baseline when unbeatable', () => {
      const { catalog, resources, economics } = makeThreeStageSetup();

      // Without baseline: 3 bases (FIN + FE + FEO) all pass minAvgBaseProfit=30,000.
      const baseRun = planIndustrialChain({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          minAvgBaseProfit: 30_000,
          minSingleBaseProfit: 20_000,
        }),
      });
      expect(baseRun.bases.length).toBeGreaterThanOrEqual(3);

      // Compute a preRetrofitAvgProfit slightly above the 3-base average, but below the
      // pruned 1-base FIN average so pruning FEO/FE raises post-retrofit avg above baseline!
      const finOnly = planIndustrialChain({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          overrides: { FE: { mode: 'buy' }, FEO: { mode: 'buy' } },
          minAvgBaseProfit: 30_000,
          minSingleBaseProfit: 20_000,
        }),
      });
      expect(finOnly.avgBaseProfit).toBeGreaterThan(baseRun.avgBaseProfit + 1_000);
      const midBaseline = (baseRun.avgBaseProfit + finOnly.avgBaseProfit) / 2;

      const sitesMid: ChainExistingSite[] = [
        makeExistingSite({
          planetId: 'AA-001a',
          area: 500,
          buildings: [{ ticker: 'CM', moduleType: 'CORE', count: 1, area: 25 }],
          cogcIndustries: ['MANUFACTURING'],
          currentDailyProfit: midBaseline,
        }),
        makeExistingSite({
          planetId: 'AA-001b',
          area: 500,
          buildings: [{ ticker: 'CM', moduleType: 'CORE', count: 1, area: 25 }],
          cogcIndustries: ['METALLURGY'],
          currentDailyProfit: midBaseline,
        }),
        makeExistingSite({
          planetId: 'AA-001c',
          area: 500,
          buildings: [{ ticker: 'CM', moduleType: 'CORE', count: 1, area: 25 }],
          resources: ['FEO'],
          currentDailyProfit: midBaseline,
        }),
      ];

      // Pure retrofit with 3 sites: base budget allows 3 bases, but preRetrofitAvgProfit floor
      // forces pruning low-profit upstream so avgBaseProfit > midBaseline!
      const prunedToBeatBaseline = planIndustrialChain({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        existingSites: sitesMid,
        config: makeConfig({
          targetTicker: 'FIN',
          existingSiteIds: ['AA-001a', 'AA-001b', 'AA-001c'],
          allowNewBases: false,
          minAvgBaseProfit: 30_000,
          minSingleBaseProfit: 20_000,
        }),
      });
      expect(prunedToBeatBaseline.bases.length).toBeLessThan(baseRun.bases.length);
      expect(prunedToBeatBaseline.avgBaseProfit).toBeGreaterThan(midBaseline);
      expect(
        prunedToBeatBaseline.diagnostics?.some(
          d => d.code === 'retrofit_avg_profit_below_baseline',
        ),
      ).toBeFalsy();

      // When preRetrofitAvgProfit is higher than even the best pruned FIN base can earn,
      // planChainWithPlanets emits structured 'retrofit_avg_profit_below_baseline' diagnostic!
      const unbeatableBaseline = finOnly.avgBaseProfit * 2 + 50_000;
      const p1 = makePlanet('AA-001a', {
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        hasCogc: true,
      });
      const unbeatableSite = makeExistingSite({
        planetId: 'AA-001a',
        area: 500,
        buildings: [
          { ticker: 'CM', moduleType: 'CORE', count: 1, area: 25 },
          { ticker: 'PP1', count: 10, area: 25 },
        ],
        cogcIndustries: ['MANUFACTURING'],
        currentDailyProfit: unbeatableBaseline,
      });
      const belowBaselineRun = planChainWithPlanets({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        planets: [p1],
        existingSites: [unbeatableSite],
        planetOptions: DEFAULT_PLANET_OPTIONS,
        config: makeConfig({
          targetTicker: 'FIN',
          existingSiteIds: ['AA-001a'],
          allowNewBases: false,
          minAvgBaseProfit: 30_000,
          minSingleBaseProfit: 20_000,
        }),
      });
      const diag = belowBaselineRun.plan.diagnostics?.find(
        d => d.code === 'retrofit_avg_profit_below_baseline',
      );
      expect(diag).toBeDefined();
      expect(diag?.params?.matchedCount).toBe(1);
      expect(Number(diag?.params?.preAvg)).toBeCloseTo(unbeatableBaseline, 2);
      expect(Number(diag?.params?.postAvg)).toBeLessThan(unbeatableBaseline);
      expect(Number(diag?.params?.delta)).toBeLessThan(0);
    });
  });

  describe('Hybrid competition end-to-end (planChainWithPlanets)', () => {
    const buildHybridFixtures = () => {
      const catalog: FioBuilding[] = [
        ...makeBaseCatalog(),
        makeBuilding({
          Ticker: 'PP1',
          AreaCost: 35,
          Expertise: 'MANUFACTURING',
          Pioneers: 50,
          BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 60 }],
          Recipes: [
            {
              RecipeName: '12xFEO=>4xSTL',
              DurationMs: 6 * HOUR_MS,
              Inputs: [{ CommodityTicker: 'FEO', Amount: 12 }],
              Outputs: [{ CommodityTicker: 'STL', Amount: 4 }],
            },
          ],
        }),
      ];
      const resources = new Map<string, ExtractableResourceType>([['FEO', 'MINERAL']]);
      const economics = makeEconomics({
        BSE: 2_000,
        RAT: 50,
        FEO: 250,
        STL: 2_000,
      });
      // Planets:
      // - AA-001a: existing MANUFACTURING site (260m², investedPermits: 1, pre-built PP1 + HB1 + 2 STO)
      // - AA-001b: new MANUFACTURING planet (500m², identical distance/env/CoGC)
      // - AA-001c: new FEO mining planet (500m², RESOURCE_EXTRACTION CoGC, FEO ore)
      const planets: SearchPlanet[] = [
        makePlanet('AA-001a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
          hasCogc: true,
        }),
        makePlanet('AA-001b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
          hasCogc: true,
        }),
        makePlanet('AA-001c', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
          hasCogc: true,
          resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 45, maxDaily: 60 }],
        }),
      ];
      const existingSite = makeExistingSite({
        planetId: 'AA-001a',
        area: 260,
        investedPermits: 1,
        maximumPermits: 3,
        buildings: [
          { ticker: 'CM', moduleType: 'CORE', count: 1, area: 25 },
          { ticker: 'PP1', count: 5, area: 35 },
          { ticker: 'HB1', moduleType: 'HABITATION', count: 3, area: 10 },
          { ticker: 'STO', moduleType: 'STORAGE', count: 2, area: 25 },
        ],
        cogcIndustries: ['MANUFACTURING'],
      });
      return { catalog, resources, economics, planets, existingSite };
    };

    it('supports hybrid competition with allowExpandExisting=false vs true, Pass-2 dynamic site.area packing, unified addedPermits, and selective retrofit adaptation', () => {
      const { catalog, resources, economics, planets, existingSite } = buildHybridFixtures();
      const companyHq = { faction: 'IC' as const, level: 3, usedPermits: 2, totalPermits: 5 };

      // 1) Hybrid with allowExpandExisting=false and only AA-001a as MANUFACTURING planet
      //    (plus new FEO planet AA-001c):
      //    - Manufacturing base lands on existing 250m² site AA-001a -> Pass-2 forward-packs <= 250m²
      //      AND preserves existing STO/housing via adaptBaseToExistingRetrofitSite!
      //    - Mining base lands on new 500m² planet AA-001c -> packs up to 500m² and is NOT retrofit-adapted!
      //    - Unified addedPermits = 0 (existing AA-001a) + 1 (new AA-001c) = 1!
      const noExpandHybrid = planChainWithPlanets({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        planets: [planets[0], planets[2]],
        existingSites: [existingSite],
        planetOptions: DEFAULT_PLANET_OPTIONS,
        config: makeConfig({
          targetTicker: 'STL',
          existingSiteIds: ['AA-001a'],
          allowNewBases: true,
          allowExpandExisting: false,
          companyHq,
          minAvgBaseProfit: 10_000,
          minSingleBaseProfit: 10_000,
          minStorageDays: 1,
        }),
      });

      const mfgBaseNoExpand = noExpandHybrid.plan.bases.find(b => b.industry === 'MANUFACTURING')!;
      const extBaseNoExpand = noExpandHybrid.plan.bases.find(
        b => b.industry === 'RESOURCE_EXTRACTION',
      )!;
      expect(mfgBaseNoExpand).toBeDefined();
      expect(extBaseNoExpand).toBeDefined();
      expect(noExpandHybrid.recommendation.selectedByBase.get(mfgBaseNoExpand.key)?.planet.id).toBe(
        'AA-001a',
      );
      expect(noExpandHybrid.recommendation.selectedByBase.get(extBaseNoExpand.key)?.planet.id).toBe(
        'AA-001c',
      );

      // Pass-2 dynamic site.area packing strictly respected 260m² on AA-001a vs 500m² on new AA-001c!
      expect(mfgBaseNoExpand.maxArea).toBe(260);
      expect(mfgBaseNoExpand.area).toBeLessThanOrEqual(260);
      expect(extBaseNoExpand.maxArea).toBe(500);
      // Existing AA-001a has 2 STOs; adaptBaseToExistingRetrofitSite preserves existing STOs on AA-001a
      // while leaving the new planet AA-001c untouched.
      expect(mfgBaseNoExpand.stoCount).toBeGreaterThanOrEqual(1);
      expect(extBaseNoExpand.stoCount).toBe(0);
      // Unified calcTotalAddedPermits: AA-001a needs 1 permit (invested=1 -> +0), AA-001c needs 1 (new -> +1).
      expect(noExpandHybrid.plan.plannedAddedPermits).toBe(1);
      // Recalculated totals remain strictly consistent with bases.
      const sumBuildCost = noExpandHybrid.plan.bases.reduce((s, b) => s + b.buildCost, 0);
      expect(noExpandHybrid.plan.totalBuildCost).toBeCloseTo(sumBuildCost, 4);
      expect(noExpandHybrid.plan.paybackDays).toBeCloseTo(
        noExpandHybrid.plan.totalBuildCost / noExpandHybrid.plan.totalDailyProfit,
        4,
      );

      // 2) Hybrid competition when a full 500m² new planet (AA-001b) competes directly against
      //    the 250m² existing site (AA-001a):
      //    - With allowExpandExisting=false: 500m² new planet AA-001b earns ~2x daily profit and wins!
      const noExpandCompete = planChainWithPlanets({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        planets,
        existingSites: [existingSite],
        planetOptions: DEFAULT_PLANET_OPTIONS,
        config: makeConfig({
          targetTicker: 'STL',
          existingSiteIds: ['AA-001a'],
          allowNewBases: true,
          allowExpandExisting: false,
          companyHq,
          minAvgBaseProfit: 10_000,
          minSingleBaseProfit: 10_000,
          minStorageDays: 1,
        }),
      });
      const mfgCompeteNoExp = noExpandCompete.plan.bases.find(b => b.industry === 'MANUFACTURING')!;
      expect(
        noExpandCompete.recommendation.selectedByBase.get(mfgCompeteNoExp.key)?.planet.id,
      ).toBe('AA-001b');
      expect(
        noExpandCompete.recommendation.selectedByBase.get(mfgCompeteNoExp.key)?.isExistingSite,
      ).toBe(false);
      // Both bases landed on new 500m² planets => 2 added permits (1 + 1).
      expect(noExpandCompete.plan.plannedAddedPermits).toBe(2);

      //    - With allowExpandExisting=true: AA-001a can expand to 500m², matches AA-001b's daily profit
      //      AND wins via CapEx savings from existing PP1/HB1/STO! Pass-2 packs it to 500m² (> 250m²),
      //      and unified addedPermits is still 1 (AA-001a already has 1 permit covering 500m² + 1 new AA-001c)!
      const expandCompete = planChainWithPlanets({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        planets,
        existingSites: [existingSite],
        planetOptions: DEFAULT_PLANET_OPTIONS,
        config: makeConfig({
          targetTicker: 'STL',
          existingSiteIds: ['AA-001a'],
          allowNewBases: true,
          allowExpandExisting: true,
          companyHq,
          minAvgBaseProfit: 10_000,
          minSingleBaseProfit: 10_000,
          minStorageDays: 1,
        }),
      });
      const mfgCompeteExp = expandCompete.plan.bases.find(b => b.industry === 'MANUFACTURING')!;
      expect(expandCompete.recommendation.selectedByBase.get(mfgCompeteExp.key)?.planet.id).toBe(
        'AA-001a',
      );
      expect(
        expandCompete.recommendation.selectedByBase.get(mfgCompeteExp.key)?.isExistingSite,
      ).toBe(true);
      expect(mfgCompeteExp.maxArea).toBe(500);
      expect(mfgCompeteExp.area).toBeGreaterThan(260);
      expect(expandCompete.plan.plannedAddedPermits).toBe(1);
    });

    it('still evaluates non-CoGC high-ore planets for mining bases while keeping pure processing strictly CoGC-matched', () => {
      const { catalog, resources, economics } = buildHybridFixtures();
      const nonCogcHighOre = makePlanet('AA-001c', {
        cogcStatus: null,
        cogcPrograms: [],
        resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 60, maxDaily: 70 }],
      });
      const mfgCogc = makePlanet('AA-001b', {
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        hasCogc: true,
      });

      const res = planChainWithPlanets({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        planets: [mfgCogc, nonCogcHighOre],
        planetOptions: DEFAULT_PLANET_OPTIONS,
        config: makeConfig({
          targetTicker: 'STL',
          minAvgBaseProfit: 10_000,
          minSingleBaseProfit: 10_000,
          minStorageDays: 1,
        }),
      });
      const extBase = res.plan.bases.find(b => b.industry === 'RESOURCE_EXTRACTION')!;
      expect(extBase).toBeDefined();
      expect(res.recommendation.selectedByBase.get(extBase.key)?.planet.id).toBe('AA-001c');
    });

    it('keeps Pass-2 auto-matched planets non-manual and enforces hybrid baseline guard after Pass-2', () => {
      const { catalog, resources, economics, planets, existingSite } = buildHybridFixtures();
      const companyHq = { faction: 'IC' as const, level: 3, usedPermits: 2, totalPermits: 5 };

      // 1) Auto-matched bases that undergo Pass-2 sync (AA-001a 260m² existing + AA-001c new)
      //    must NOT be tagged `isManualSelection: true`.
      const autoSync = planChainWithPlanets({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        planets: [planets[0], planets[2]],
        existingSites: [existingSite],
        planetOptions: DEFAULT_PLANET_OPTIONS,
        config: makeConfig({
          targetTicker: 'STL',
          existingSiteIds: ['AA-001a'],
          allowNewBases: true,
          allowExpandExisting: false,
          companyHq,
          minAvgBaseProfit: 10_000,
          minSingleBaseProfit: 10_000,
          minStorageDays: 1,
        }),
      });
      for (const b of autoSync.plan.bases) {
        const picked = autoSync.recommendation.selectedByBase.get(b.key);
        expect(picked).toBeDefined();
        expect(Boolean(picked?.isManualSelection)).toBe(false);
      }

      // 2) Explicitly manually pinned planet stays `isManualSelection: true`, while sibling auto base stays false.
      const extKey = autoSync.plan.bases.find(b => b.industry === 'RESOURCE_EXTRACTION')!.key;
      const mfgKey = autoSync.plan.bases.find(b => b.industry === 'MANUFACTURING')!.key;
      const manualSync = planChainWithPlanets({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        planets: [planets[0], planets[2]],
        existingSites: [existingSite],
        planetOptions: DEFAULT_PLANET_OPTIONS,
        manualSelections: { [extKey]: 'AA-001c' },
        config: makeConfig({
          targetTicker: 'STL',
          existingSiteIds: ['AA-001a'],
          allowNewBases: true,
          allowExpandExisting: false,
          companyHq,
          minAvgBaseProfit: 10_000,
          minSingleBaseProfit: 10_000,
          minStorageDays: 1,
        }),
      });
      expect(manualSync.recommendation.selectedByBase.get(extKey)?.isManualSelection).toBe(true);
      expect(Boolean(manualSync.recommendation.selectedByBase.get(mfgKey)?.isManualSelection)).toBe(
        false,
      );

      // 3) If an existing site has an unbeatable pre-retrofit profit baseline, Pass-2 must NOT
      //    bypass hybrid eviction by treating the Pass-1 auto-match as manual.
      const highBaselineSite: ChainExistingSite = {
        ...existingSite,
        currentDailyProfit: 9_999_999,
      };
      const evicted = planChainWithPlanets({
        catalog,
        workforceNeeds: BASE_WF_NEEDS,
        extractableResources: resources,
        economics,
        planets,
        existingSites: [highBaselineSite],
        planetOptions: DEFAULT_PLANET_OPTIONS,
        config: makeConfig({
          targetTicker: 'STL',
          existingSiteIds: ['AA-001a'],
          allowNewBases: true,
          allowExpandExisting: true,
          companyHq,
          minAvgBaseProfit: 10_000,
          minSingleBaseProfit: 10_000,
          minStorageDays: 1,
        }),
      });
      const mfgEvicted = evicted.plan.bases.find(b => b.industry === 'MANUFACTURING')!;
      expect(evicted.recommendation.selectedByBase.get(mfgEvicted.key)?.planet.id).toBe('AA-001b');
      expect(
        Boolean(evicted.recommendation.selectedByBase.get(mfgEvicted.key)?.isManualSelection),
      ).toBe(false);
    });
  });
});
