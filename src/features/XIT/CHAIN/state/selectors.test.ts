import { describe, expect, it, vi } from 'vitest';

vi.mock('@src/infrastructure/prun-api/data/screens', () => ({
  screenHash: { value: undefined },
  context: { value: undefined },
  screensStore: { current: { value: undefined }, all: { value: [] } },
}));

vi.mock('@src/infrastructure/fio/routes', () => ({
  routesStore: {
    version: 1,
    getNeighbors: () => [],
  },
}));

vi.mock('@src/core/profitability', () => ({
  calculateSiteProfitability: () => undefined,
}));
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import type { PlanetDetail, SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import type {
  ChainBaseRealEvaluation,
  ChainBaseRetrofitPlan,
  ChainConfig,
  ChainDiagnosticCode,
  ChainEconomics,
  ChainExistingSite,
  ChainNodeResult,
  ChainPlanetCandidate,
  ChainPlanResult,
  ChainPlannedBase,
} from '../domain/types';
import type { UnifiedPlanetCandidate } from '../solver/planet-matcher';
import { fmtPlanetOpt, formatChainDiagnostic, NODE_STATUS_META } from '../ui/formatters';
import {
  buildCogcCounts,
  buildFlowSummary,
  buildFlowTables,
  buildKpiCards,
  buildNodeRows,
  computeDeploymentSummary,
} from './selectors';
import { hasMaterialPlanetChanges } from './use-planet-data';

function makeBase(overrides: Partial<ChainPlannedBase> & { key: string }): ChainPlannedBase {
  return {
    index: 1,
    label: overrides.key,
    industry: 'METALLURGY',
    industries: ['METALLURGY'],
    isHybridMining: false,
    cogcIndustry: 'METALLURGY',
    experts: { METALLURGY: 5 },
    area: 450,
    maxArea: 500,
    production: [],
    housing: [],
    stoCount: 1,
    stoArea: 25,
    requiredWorkforce: { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
    providedWorkforce: { Pioneers: 0, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
    billedWorkforce: {},
    workforceConsumption: {},
    revenue: 300_000,
    materialCost: 100_000,
    workforceCost: 20_000,
    dailyRepairs: 10_000,
    dailyProfit: 170_000,
    buildCost: 1_000_000,
    paybackDays: 1_000_000 / 170_000,
    netFlows: new Map(),
    storage: {
      capacityWeight: 6500,
      capacityVolume: 6500,
      importWeight: 100,
      importVolume: 100,
      exportWeight: 100,
      exportVolume: 100,
      cycleDays: 12,
      fillDays: 30,
      cycleLimiting: 't',
      fillLimiting: 't',
      stoCount: 1,
      meetsTargetCycle: true,
    },
    extractsResources: [],
    plannedResourceFactors: {},
    hasFarming: false,
    producedTickers: ['FE'],
    ...overrides,
  };
}

function makePlan(bases: ChainPlannedBase[]): ChainPlanResult {
  const totalDailyProfit = bases.reduce((s, b) => s + b.dailyProfit, 0);
  const totalBuildCost = bases.reduce((s, b) => s + b.buildCost, 0);
  return {
    targetTicker: 'FE',
    targetTickers: ['FE'],
    targetDailyOutputs: { FE: 100 },
    bases,
    nodes: [],
    alternatives: [],
    selectedRouteId: 'r1',
    targetDailyOutput: 100,
    totalDailyProfit,
    avgBaseProfit: bases.length > 0 ? totalDailyProfit / bases.length : 0,
    minBaseProfit: bases.length > 0 ? Math.min(...bases.map(b => b.dailyProfit)) : 0,
    meetsProfitThreshold: true,
    meetsSingleBaseProfitThreshold: true,
    totalBuildCost,
    paybackDays: totalDailyProfit > 0 ? totalBuildCost / totalDailyProfit : undefined,
    minStorageCycleDays: 12,
    netPurchases: [],
    workforcePurchases: [],
    netSales: [],
    marketWarnings: [],
    unpricedTickers: [],
    cyclesDetected: [],
  };
}

function makeConfig(overrides?: Partial<ChainConfig>): ChainConfig {
  return {
    targetTicker: 'FE',
    mode: 'profit',
    minAvgBaseProfit: 100_000,
    minSingleBaseProfit: 50_000,
    baseStorageWeight: 1500,
    baseStorageVolume: 1500,
    minStorageDays: 7,
    fillLeftoverWithSto: false,
    extractionFactor: 0.5,
    defaultExperts: 5,
    allowMiningMerge: true,
    queueSlots: 20,
    overrides: {},
    stoOverrides: {},
    ...overrides,
  };
}

function makeExistingSite(
  planetId: string,
  overrides?: Partial<ChainExistingSite>,
): ChainExistingSite {
  return {
    siteId: `site-${planetId}`,
    planetId,
    planetName: `Planet ${planetId}`,
    area: 500,
    usedArea: 400,
    investedPermits: 1,
    maximumPermits: 3,
    buildings: [],
    cogcIndustries: ['METALLURGY'],
    resources: [],
    ...overrides,
  };
}

function makeRetrofitPlan(
  planetId: string,
  overrides?: Partial<ChainBaseRetrofitPlan>,
): ChainBaseRetrofitPlan {
  return {
    planetId,
    isNewBase: false,
    buildings: [],
    demolishedPlatformIds: ['p1', 'p2'],
    materials: {
      build: { BSE: 10, BBH: 4 },
      reclaim: { BSE: 4 },
      net: { BSE: 6, BBH: 4 },
    },
    existingArea: 500,
    existingUsedArea: 400,
    targetArea: 450,
    existingPermits: 1,
    targetPermits: 1,
    addedPermits: 0,
    warnings: [],
    ...overrides,
  };
}

function makeSearchPlanet(id: string, overrides?: Partial<SearchPlanet>): SearchPlanet {
  return {
    id,
    name: `Name ${id}`,
    surface: true,
    gravity: 'NORMAL',
    pressure: 'NORMAL',
    temperature: 'NORMAL',
    fertility: -1,
    plots: 100,
    usedPlots: 10,
    cogcStatus: 'ACTIVE',
    cogcPrograms: ['ADVERTISING_METALLURGY'],
    resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 35, maxDaily: 52.5 }],
    ...overrides,
  } as SearchPlanet;
}

function makeCandidate(
  planet: SearchPlanet,
  overrides?: Partial<ChainPlanetCandidate>,
): ChainPlanetCandidate {
  return {
    planet,
    cxCode: 'IC1',
    cxJumps: 2,
    chainAvgJumps: 1,
    freePlots: 50,
    cogcMatched: true,
    cogcActive: true,
    activeCogc: ['METALLURGY'],
    envTags: ['三正常'],
    isNormalEnv: true,
    fertilityPercent: undefined,
    resourceFactors: {},
    missingResources: [],
    warnings: [],
    score: 100,
    ...overrides,
  };
}

const mockEconomics: Pick<ChainEconomics, 'getBuyPrice'> = {
  getBuyPrice: ticker => ({ BSE: 1000, BBH: 500, BDE: 200 })[ticker] ?? 100,
};

describe('CHAIN state selectors', () => {
  describe('computeDeploymentSummary', () => {
    it('aggregates hybrid matched existing + new bases, unused sites, permits, and net CapEx', () => {
      const b1 = makeBase({ key: 'b1', area: 450, buildCost: 1_000_000 });
      const b2 = makeBase({ key: 'b2', area: 600, buildCost: 1_200_000 }); // expanded existing (needs 2 permits, has 1)
      const b3 = makeBase({ key: 'b3', area: 480, buildCost: 900_000 }); // new base (needs 1 permit)

      const existingByPlanet = new Map<string, ChainExistingSite>([
        ['OT-580B', makeExistingSite('OT-580B', { investedPermits: 1 })],
        ['UV-351A', makeExistingSite('UV-351A', { investedPermits: 1 })],
        ['ZV-759C', makeExistingSite('ZV-759C', { investedPermits: 1 })],
      ]);

      const basePlanetMap = new Map<string, string>([
        ['b1', 'OT-580B'],
        ['b2', 'UV-351A'],
        ['b3', 'NEW-01A'],
      ]);

      const retrofitPlansByBase = new Map<string, ChainBaseRetrofitPlan>([
        [
          'b1',
          makeRetrofitPlan('OT-580B', {
            demolishedPlatformIds: ['p1', 'p2'],
            materials: {
              build: { BSE: 10 },
              reclaim: { BSE: 4, BDE: 5 },
              net: { BSE: 6, BDE: -5 },
            },
          }),
        ],
        [
          'b2',
          makeRetrofitPlan('UV-351A', {
            demolishedPlatformIds: ['p3'],
            materials: {
              build: { BBH: 4, BDE: 2 },
              reclaim: {},
              net: { BBH: 4, BDE: 2 },
            },
          }),
        ],
      ]);

      const evalByBase = new Map<string, ChainBaseRealEvaluation>([
        ['b3', { buildCost: 950_000 } as ChainBaseRealEvaluation],
      ]);

      const summary = computeDeploymentSummary({
        bases: [b1, b2, b3],
        selectedExistingIds: ['OT-580B', 'UV-351A', 'ZV-759C'],
        existingByPlanet,
        basePlanetMap,
        retrofitPlansByBase,
        evalByBase,
        economics: mockEconomics,
      });

      expect(summary.selectedExistingCount).toBe(3);
      expect(summary.matchedExistingCount).toBe(2);
      expect(summary.newBaseCount).toBe(1);
      expect(summary.unmatchedCount).toBe(0);
      expect(summary.unusedExistingSiteIds).toEqual(['ZV-759C']);
      expect(summary.demolishedPlatforms).toBe(3);
      // b1: max(0, 1-1)=0, b2 (600m² -> 2 permits): max(0, 2-1)=1, b3 (new): 1 => total 2
      expect(summary.addedPermits).toBe(2);
      // Net materials across b1+b2: BSE=6 (6000), BBH=4 (2000), BDE=-3 (ignored as negative) => 8000
      expect(summary.retrofitNetCost).toBe(8_000);
      expect(summary.newBuildCost).toBe(950_000);
      expect(summary.totalNetCapex).toBe(958_000);
      expect(summary.buildText).toContain('BSE×10');
      expect(summary.reclaimText).toContain('BSE×4');
    });

    it('keeps unmatched bases strictly in unmatchedCount without miscounting as new bases', () => {
      const b1 = makeBase({ key: 'b1', area: 450, buildCost: 1_000_000 });
      const b2 = makeBase({ key: 'b2', area: 450, buildCost: 900_000 });
      const existingByPlanet = new Map<string, ChainExistingSite>([
        ['OT-580B', makeExistingSite('OT-580B', { investedPermits: 1 })],
      ]);
      const basePlanetMap = new Map<string, string>([['b1', 'OT-580B']]);
      const retrofitPlansByBase = new Map<string, ChainBaseRetrofitPlan>([
        ['b1', makeRetrofitPlan('OT-580B')],
      ]);

      const summary = computeDeploymentSummary({
        bases: [b1, b2],
        selectedExistingIds: ['OT-580B'],
        existingByPlanet,
        basePlanetMap,
        retrofitPlansByBase,
        economics: mockEconomics,
      });

      expect(summary.matchedExistingCount).toBe(1);
      expect(summary.newBaseCount).toBe(0);
      expect(summary.unmatchedCount).toBe(1);
      expect(summary.newBuildCost).toBe(0);
      expect(summary.totalNetCapex).toBe(summary.retrofitNetCost);

      const cards = buildKpiCards({
        plan: makePlan([b1, b2]),
        landed: undefined,
        targets: [{ ticker: 'FE', baseCount: 1 }],
        config: makeConfig(),
        profitOk: true,
        deployment: summary,
      });

      expect(cards[0].val).toBe('2 座（改造 · 1 未匹配）');
      expect(cards[5].title).toBe('预估改造净投入 / 回本');
      expect(cards[5].sub).toContain('1座未匹配');
    });

    it('computes pre/post retrofit average profit metrics and flags postAvg <= preAvg', () => {
      const b1 = makeBase({ key: 'b1', dailyProfit: 180_000 });
      const b2 = makeBase({ key: 'b2', dailyProfit: 120_000 });
      const basePlanetMap = new Map([
        ['b1', 'OT-580B'],
        ['b2', 'UV-351A'],
      ]);
      const retrofitPlansByBase = new Map([
        ['b1', makeRetrofitPlan('OT-580B')],
        ['b2', makeRetrofitPlan('UV-351A')],
      ]);

      // Case 1: postAvg (150k) > preAvg (100k) => retrofitAvgProfitBelowBaseline = false
      const improvedSites = new Map<string, ChainExistingSite>([
        ['OT-580B', makeExistingSite('OT-580B', { currentDailyProfit: 120_000 })],
        ['UV-351A', makeExistingSite('UV-351A', { currentDailyProfit: 80_000 })],
      ]);
      const improved = computeDeploymentSummary({
        bases: [b1, b2],
        selectedExistingIds: ['OT-580B', 'UV-351A'],
        existingByPlanet: improvedSites,
        basePlanetMap,
        retrofitPlansByBase,
        economics: mockEconomics,
      });
      expect(improved.hasPreRetrofitBaseline).toBe(true);
      expect(improved.preRetrofitTotalProfit).toBe(200_000);
      expect(improved.postRetrofitTotalProfit).toBe(300_000);
      expect(improved.preRetrofitAvgProfit).toBe(100_000);
      expect(improved.postRetrofitAvgProfit).toBe(150_000);
      expect(improved.retrofitAvgProfitDelta).toBe(50_000);
      expect(improved.retrofitAvgProfitBelowBaseline).toBe(false);

      const improvedCards = buildKpiCards({
        plan: makePlan([b1, b2]),
        landed: undefined,
        targets: [{ ticker: 'FE', baseCount: 1 }],
        config: makeConfig(),
        profitOk: true,
        deployment: improved,
      });
      expect(improvedCards[3].sub).toContain('改造均利 Δ +50,000/天');

      // Case 2: exact equality postAvg (150k) === preAvg (150k) => strictly flagged true!
      const equalSites = new Map<string, ChainExistingSite>([
        ['OT-580B', makeExistingSite('OT-580B', { currentDailyProfit: 150_000 })],
        ['UV-351A', makeExistingSite('UV-351A', { currentDailyProfit: 150_000 })],
      ]);
      const equal = computeDeploymentSummary({
        bases: [b1, b2],
        selectedExistingIds: ['OT-580B', 'UV-351A'],
        existingByPlanet: equalSites,
        basePlanetMap,
        retrofitPlansByBase,
        economics: mockEconomics,
      });
      expect(equal.retrofitAvgProfitDelta).toBe(0);
      expect(equal.retrofitAvgProfitBelowBaseline).toBe(true);
    });
  });

  describe('buildKpiCards', () => {
    it('renders pure new plan KPIs correctly', () => {
      const b1 = makeBase({ key: 'b1', area: 450, dailyProfit: 150_000, buildCost: 1_000_000 });
      const b2 = makeBase({ key: 'b2', area: 480, dailyProfit: 200_000, buildCost: 1_200_000 });
      const plan = makePlan([b1, b2]);
      const cards = buildKpiCards({
        plan,
        landed: undefined,
        targets: [{ ticker: 'FE', baseCount: 1 }],
        config: makeConfig(),
        profitOk: true,
        rec: { anchorCx: 'IC1', avgCxJumps: 2.5 },
      });

      expect(cards[0].val).toBe('2 座');
      expect(cards[0].sub).toContain('新增 2 许可');
      expect(cards[5].title).toBe('预估建造投入 / 回本');
      expect(cards[6].val).toBe('IC1 星域');
    });

    it('renders pure retrofit plan KPIs with 0 added permits', () => {
      const b1 = makeBase({ key: 'b1', area: 450, dailyProfit: 150_000, buildCost: 1_000_000 });
      const b2 = makeBase({ key: 'b2', area: 450, dailyProfit: 180_000, buildCost: 1_000_000 });
      const plan = makePlan([b1, b2]);
      const existingByPlanet = new Map<string, ChainExistingSite>([
        ['OT-580B', makeExistingSite('OT-580B', { investedPermits: 1 })],
        ['UV-351A', makeExistingSite('UV-351A', { investedPermits: 1 })],
      ]);
      const basePlanetMap = new Map([
        ['b1', 'OT-580B'],
        ['b2', 'UV-351A'],
      ]);
      const deployment = computeDeploymentSummary({
        bases: [b1, b2],
        selectedExistingIds: ['OT-580B', 'UV-351A'],
        existingByPlanet,
        basePlanetMap,
        retrofitPlansByBase: new Map([
          ['b1', makeRetrofitPlan('OT-580B')],
          ['b2', makeRetrofitPlan('UV-351A')],
        ]),
        economics: mockEconomics,
      });

      const cards = buildKpiCards({
        plan,
        landed: undefined,
        targets: [{ ticker: 'FE', baseCount: 1 }],
        config: makeConfig(),
        profitOk: true,
        deployment,
      });

      expect(cards[0].val).toBe('2 座（改造）');
      expect(cards[0].sub).toContain('新增 0 许可');
      expect(cards[5].title).toBe('预估改造净投入 / 回本');
    });

    it('renders hybrid plan KPIs as "3 座 · 2 改造 / 1 新建" with unified CapEx', () => {
      const b1 = makeBase({ key: 'b1', area: 450, dailyProfit: 150_000, buildCost: 1_000_000 });
      const b2 = makeBase({ key: 'b2', area: 450, dailyProfit: 180_000, buildCost: 1_000_000 });
      const b3 = makeBase({ key: 'b3', area: 480, dailyProfit: 210_000, buildCost: 900_000 });
      const plan = makePlan([b1, b2, b3]);
      const existingByPlanet = new Map<string, ChainExistingSite>([
        ['OT-580B', makeExistingSite('OT-580B', { investedPermits: 1 })],
        ['UV-351A', makeExistingSite('UV-351A', { investedPermits: 1 })],
      ]);
      const basePlanetMap = new Map([
        ['b1', 'OT-580B'],
        ['b2', 'UV-351A'],
        ['b3', 'NEW-01A'],
      ]);
      const deployment = computeDeploymentSummary({
        bases: [b1, b2, b3],
        selectedExistingIds: ['OT-580B', 'UV-351A'],
        existingByPlanet,
        basePlanetMap,
        retrofitPlansByBase: new Map([
          ['b1', makeRetrofitPlan('OT-580B')],
          ['b2', makeRetrofitPlan('UV-351A')],
        ]),
        economics: mockEconomics,
      });

      const cards = buildKpiCards({
        plan,
        landed: undefined,
        targets: [{ ticker: 'FE', baseCount: 1 }],
        config: makeConfig(),
        profitOk: true,
        deployment,
      });

      expect(cards[0].val).toBe('3 座 · 2 改造 / 1 新建');
      expect(cards[0].sub).toContain('新增 1 许可');
      expect(cards[5].title).toBe('预估净投入（改造+新建）/ 回本');
      expect(cards[5].sub).toContain('改造净建材');
      expect(cards[5].sub).toContain('新建');
    });
  });

  describe('buildCogcCounts, buildFlowTables, buildFlowSummary, buildNodeRows', () => {
    it('projects CoGC counts, flow tables, flow summary, and bought_base_limit node status', () => {
      const b1 = makeBase({ key: 'b1', cogcIndustry: 'METALLURGY', dailyRepairs: 10_000 });
      const b2 = makeBase({ key: 'b2', cogcIndustry: '', dailyRepairs: 5_000 });
      const cogcs = buildCogcCounts([b1, b2]);
      expect(cogcs).toHaveLength(2);
      expect(cogcs.map(c => c.code).sort()).toEqual(['METALLURGY', 'NONE']);

      const plan = makePlan([b1, b2]);
      plan.netSales = [
        {
          ticker: 'FE',
          dailyAmount: 100,
          unitPrice: 1000,
          dailyValue: 100_000,
          dailyWeight: 10,
          dailyVolume: 10,
          isWorkforce: false,
        },
      ];
      const tables = buildFlowTables(plan);
      expect(tables).toHaveLength(3);
      expect(tables[0].rows).toHaveLength(1);
      expect(buildFlowSummary(plan)).toContain('日销售 +100,000');

      const nodes: ChainNodeResult[] = [
        {
          ticker: 'FEO',
          depth: 1,
          status: 'bought_base_limit',
          candidates: [],
          dailyDemand: 50,
          dailyProduced: 0,
          dailySurplus: 0,
          dailyBought: 50,
          baseKeys: [],
        },
      ];
      const rows = buildNodeRows(nodes, {});
      expect(rows[0].statusText).toBe('基地上限外购');
      expect(rows[0].statusTone).toBe('warn');
      expect(NODE_STATUS_META.bought_base_limit.text).toBe('基地上限外购');
    });
  });
});

describe('hasMaterialPlanetChanges', () => {
  it('returns false when an unrelated planet loads details, env, or live CoGC', () => {
    const activePlanet = makeSearchPlanet('OT-580B', {
      cogcPrograms: ['ADVERTISING_METALLURGY'],
    });
    const base = makeBase({
      key: 'b1',
      extractsResources: ['FEO'],
      plannedResourceFactors: { FEO: 0.5 },
    });
    const prevPlan = { bases: [base] };
    const prevRec = {
      selectedByBase: new Map<string, ChainPlanetCandidate>([
        ['b1', makeCandidate(activePlanet, { resourceFactors: { FEO: 0.5 } })],
      ]),
    };

    const unrelatedDetail = {
      factors: { FEO: 0.9 },
    } as unknown as PlanetDetail;
    const unrelatedEnv = {
      fertility: 0.5,
      resources: [],
      cogcPrograms: [],
    } as unknown as PlanetEnvironment;

    expect(
      hasMaterialPlanetChanges(
        prevPlan,
        prevRec,
        { 'OTHER-01': unrelatedDetail },
        { 'OTHER-01': unrelatedEnv },
        { 'OTHER-01': ['ADVERTISING_CHEMISTRY'] },
      ),
    ).toBe(false);
  });

  it('returns true when an active extraction base planet resource factor changes', () => {
    const activePlanet = makeSearchPlanet('OT-580B');
    const base = makeBase({
      key: 'b1',
      extractsResources: ['FEO'],
      extractResourceTypes: { FEO: 'MINERAL' },
      plannedResourceFactors: { FEO: 0.5 },
    });
    const prevPlan = { bases: [base] };
    const prevRec = {
      selectedByBase: new Map<string, ChainPlanetCandidate>([
        ['b1', makeCandidate(activePlanet, { resourceFactors: { FEO: 0.5 } })],
      ]),
    };

    const nextDetail = {
      factors: { FEO: 0.85 },
    } as unknown as PlanetDetail;

    expect(hasMaterialPlanetChanges(prevPlan, prevRec, { 'OT-580B': nextDetail }, {}, {})).toBe(
      true,
    );
  });

  it('matches mixed-case planet IDs between candidate and nextDetails/nextEnvs/nextLiveCogc', () => {
    const activePlanet = makeSearchPlanet('OT-580B');
    const base = makeBase({
      key: 'b1',
      extractsResources: ['FEO'],
      extractResourceTypes: { FEO: 'MINERAL' },
      plannedResourceFactors: { FEO: 0.5 },
    });
    const prevPlan = { bases: [base] };
    const prevRec = {
      selectedByBase: new Map<string, ChainPlanetCandidate>([
        ['b1', makeCandidate(activePlanet, { resourceFactors: { FEO: 0.5 } })],
      ]),
    };

    const nextDetail = {
      factors: { FEO: 0.85 },
    } as unknown as PlanetDetail;

    expect(hasMaterialPlanetChanges(prevPlan, prevRec, { 'OT-580b': nextDetail }, {}, {})).toBe(
      true,
    );
  });

  it('returns true when an active base planet live CoGC changes', () => {
    const activePlanet = makeSearchPlanet('OT-580B');
    const base = makeBase({ key: 'b1' });
    const prevPlan = { bases: [base] };
    const prevRec = {
      selectedByBase: new Map<string, ChainPlanetCandidate>([
        ['b1', makeCandidate(activePlanet, { activeCogc: ['METALLURGY'] })],
      ]),
    };

    expect(
      hasMaterialPlanetChanges(
        prevPlan,
        prevRec,
        {},
        {},
        { 'OT-580B': ['ADVERTISING_MANUFACTURING'] },
      ),
    ).toBe(true);
  });

  it('returns true when an active farming base planet fertility changes', () => {
    const farmPlanet = makeSearchPlanet('PROM-01', { fertility: 0.1 });
    const base = makeBase({ key: 'b1', hasFarming: true, plannedFertility: 0.1 });
    const prevPlan = { bases: [base] };
    const prevRec = {
      selectedByBase: new Map<string, ChainPlanetCandidate>([
        ['b1', makeCandidate(farmPlanet, { fertilityPercent: 103 })],
      ]),
    };

    const nextEnv = {
      fertility: 0.5,
      resources: [],
      cogcPrograms: undefined,
    } as unknown as PlanetEnvironment;

    expect(hasMaterialPlanetChanges(prevPlan, prevRec, {}, { 'PROM-01': nextEnv }, {})).toBe(true);
  });
});

describe('formatChainDiagnostic & fmtPlanetOpt', () => {
  it('formats all structured ChainDiagnostic codes into readable Chinese messages', () => {
    const allCodes: ChainDiagnosticCode[] = [
      'area_exceeded',
      'housing_insufficient',
      'experts_exceeded',
      'missing_building_data',
      'missing_planet_env',
      'retrofit_area_exceeded',
      'retrofit_permits_exceeded',
      'missing_resource',
      'resource_type_mismatch',
      'planet_infertile',
      'cogc_mismatch',
      'cogc_none',
      'base_limit_exceeded',
      'base_limit_pruned',
      'unmatched_bases',
      'no_matching_planet',
      'cycle_detected',
      'unpriced_materials',
      'market_overload',
      'retrofit_avg_profit_below_baseline',
    ];

    for (const code of allCodes) {
      const text = formatChainDiagnostic({ code });
      expect(text.length).toBeGreaterThan(3);
    }

    expect(
      formatChainDiagnostic({
        code: 'base_limit_exceeded',
        params: { baseCount: 4, siteCount: 2 },
      }),
    ).toContain('4 座基地');
    expect(
      formatChainDiagnostic({
        code: 'retrofit_area_exceeded',
        params: { planetId: 'OT-580B', targetArea: 500, existingArea: 300 },
      }),
    ).toContain('OT-580B');
    expect(
      formatChainDiagnostic({
        code: 'cogc_mismatch',
        params: { planetId: 'OT-580B', activeCogc: 'CHEMISTRY' },
      }),
    ).toContain('OT-580B');
    const belowBaselineMsg = formatChainDiagnostic({
      code: 'retrofit_avg_profit_below_baseline',
      params: { preAvg: 200_000, postAvg: 150_000, delta: -50_000, matchedCount: 2 },
    });
    expect(belowBaselineMsg).toContain('2 座改造基地');
    expect(belowBaselineMsg).toContain('+150,000');
    expect(belowBaselineMsg).toContain('+200,000');
    expect(belowBaselineMsg).toContain('-50,000');
  });

  it('formats planet option with [改造] vs [新建] tag and economic figures', () => {
    const planet = makeSearchPlanet('OT-580B');
    const retrofitCand: UnifiedPlanetCandidate = {
      ...makeCandidate(planet, { isExistingSite: true }),
      estimatedDailyProfit: 185_000,
      estimatedNetCapex: 120_000,
      capexSavings: 880_000,
    };
    const newCand: UnifiedPlanetCandidate = {
      ...makeCandidate(makeSearchPlanet('NEW-01A'), { isExistingSite: false }),
      estimatedDailyProfit: 190_000,
      estimatedNetCapex: 1_000_000,
    };

    const retroText = fmtPlanetOpt(retrofitCand);
    expect(retroText).toContain('[改造]');
    expect(retroText).toContain('日利 +185,000');
    expect(retroText).toContain('净投入 120,000（省 880,000）');

    const newText = fmtPlanetOpt(newCand);
    expect(newText).toContain('[新建]');
    expect(newText).toContain('日利 +190,000');
    expect(newText).toContain('净投入 1,000,000');
  });
});
