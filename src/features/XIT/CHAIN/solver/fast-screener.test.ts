import { describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import { buildChainRecipeIndex, expandReachableMaterials } from '../domain/recipes';
import type {
  ChainEconomics,
  ChainExistingSite,
  ChainRecipeBenchmark,
  ExtractableResourceType,
  PlanetRecommendationOptions,
} from '../domain/types';
import {
  HOUR_MS,
  MOCK_ROUTE_GRAPH,
  TEST_CATALOG,
  TEST_RESOURCES,
  TEST_WORKFORCE_NEEDS,
  makeBuilding,
  makeConfig,
  makeEconomics,
  makeSearchPlanet,
} from '../__tests__/fixtures';
import {
  benchmarkSingleRecipe,
  clearBenchmarkCache,
  createPackerContext,
  getOrCreatePermitContext,
} from './base-packer';
import { screenPruneRouteFast, screenRouteFast, type FastScreenContext } from './fast-screener';
import { planChainWithPlanets, planIndustrialChain } from './pipeline';
import {
  buildAcyclicRoute,
  normalizeTerminalTargets,
  resolveSmoothPruneBudget,
  selectNonDominatedCandidates,
} from './route-search';

vi.mock('@src/infrastructure/fio/routes', () => ({
  routesStore: {
    version: 1,
    getNeighbors: (systemId: string) => MOCK_ROUTE_GRAPH[systemId.toUpperCase()] ?? [],
  },
}));

function buildFastContext(params: {
  catalog: readonly FioBuilding[];
  workforceNeeds: readonly WorkforceNeed[];
  extractableResources: Map<string, ExtractableResourceType>;
  economics: ChainEconomics;
  config: ReturnType<typeof makeConfig>;
  preRetrofitAvgProfit?: number;
}): FastScreenContext {
  const { catalog, workforceNeeds, extractableResources, economics, config, preRetrofitAvgProfit } =
    params;
  const terminals = normalizeTerminalTargets(config);
  const targetTickers = terminals.map(t => t.ticker);
  const targetSet = new Set(targetTickers);
  const ctx = createPackerContext(catalog, workforceNeeds, economics, config);
  const { index: recipeIndex, unavailableTickers } = buildChainRecipeIndex(
    catalog,
    extractableResources,
    config.extractionFactor,
    undefined,
    economics,
  );
  const { depths, expandedOptions } = expandReachableMaterials(
    targetTickers,
    recipeIndex,
    economics,
    config.overrides,
  );
  const allBenches = new Map<string, ChainRecipeBenchmark[]>();
  const benchmarksById = new Map<string, ChainRecipeBenchmark>();
  for (const ticker of depths.keys()) {
    const opts = expandedOptions.get(ticker) ?? recipeIndex.get(ticker) ?? [];
    const benches = opts.map(opt => {
      const b = benchmarkSingleRecipe(ctx, opt, undefined, targetSet.has(ticker));
      benchmarksById.set(opt.id, b);
      return b;
    });
    benches.sort((a, b) => b.attributedDailyProfit - a.attributedDailyProfit);
    allBenches.set(ticker, benches);
  }
  const termBlds = new Set(
    targetTickers.flatMap(t =>
      (allBenches.get(t) ?? [])
        .filter(b => b.fullBaseBuildings > 0 && !b.option.isExtraction)
        .map(b => b.option.building.Ticker),
    ),
  );
  const nonDom = new Map(
    [...allBenches].map(([t, bs]) => [
      t,
      selectNonDominatedCandidates(t, targetSet, termBlds, bs, config),
    ]),
  );
  const rawChoice = new Map(
    [...nonDom].filter(([, c]) => c.length > 0).map(([t, c]) => [t, c[0].option]),
  );
  const built = buildAcyclicRoute(targetTickers, rawChoice, nonDom);

  return {
    economics: ctx.economics,
    config: ctx.config,
    coreArea: ctx.coreArea,
    terminals,
    targetTickers,
    targetSet,
    activeRecipes: built.activeRecipes,
    topoOrder: built.topoOrder,
    allBenches,
    benchmarksById,
    unavailableTickers,
    preRetrofitAvgProfit,
  };
}

describe('solver/fast-screener', () => {
  it('propagates linear demands, base counts, ASK-BID spread savings, and market sell caps accurately', () => {
    const basePrices: Record<string, number> = {
      BSE: 500,
      RAT: 80,
      FEO: 120,
      H2O: 50,
      FE: 3_300,
      STL: 3_400,
      GAD: 4_200,
    };
    const config = makeConfig({
      targetTicker: 'GAD',
      defaultExperts: 5,
      minAvgBaseProfit: 10_000,
      minSingleBaseProfit: 5_000,
      minStorageDays: 0,
    });

    // 1) Balanced prices: demand propagates GAD -> STL -> FE -> FEO
    const sctx = buildFastContext({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: makeEconomics(basePrices),
      config,
    });
    const fullSet = new Set(sctx.topoOrder);
    const res = screenRouteFast(sctx, fullSet);
    expect(res.baseCount).toBeGreaterThanOrEqual(3);
    expect(res.targetDailyOutput).toBeGreaterThan(0);
    expect(res.demands.get('STL') ?? 0).toBeGreaterThan(0);
    expect(res.demands.get('FE') ?? 0).toBeGreaterThan(0);
    expect(res.demands.get('FEO') ?? 0).toBeGreaterThan(0);
    expect(res.totalDailyProfit).toBeGreaterThan(0);

    // 2) ASK-BID spread on self-consumed STL increases consolidated profit when self-produced
    const spreadEcon: ChainEconomics = {
      getBuyPrice: t => (t === 'STL' ? 3_550 : basePrices[t]),
      getSellPrice: t => (t === 'STL' ? 3_250 : basePrices[t]),
      getMaterialMass: () => ({ weight: 0.5, volume: 0.5 }),
    };
    const sctxSpread = buildFastContext({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: spreadEcon,
      config,
    });
    const spreadRes = screenRouteFast(sctxSpread, new Set(['GAD', 'STL', 'FE', 'FEO']));
    const buyStlRes = screenRouteFast(sctxSpread, new Set(['GAD']));
    expect(spreadRes.totalDailyProfit).toBeGreaterThan(buyStlRes.totalDailyProfit);

    // 3) Tight market sell-cap penalizes oversupplied non-terminal surplus
    const uncappedEcon: ChainEconomics = {
      getBuyPrice: t => basePrices[t],
      getSellPrice: t => basePrices[t],
      getMaterialMass: () => ({ weight: 0.5, volume: 0.5 }),
      getMarketLiquidity: t => ({
        dailyMarketVolume: t === 'FE' || t === 'STL' ? 5 : 100_000,
        hasMmBuy: false,
      }),
    };
    const sctxCapped = buildFastContext({
      catalog: TEST_CATALOG,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: TEST_RESOURCES,
      economics: uncappedEcon,
      config: makeConfig({
        targetTicker: 'GAD',
        defaultExperts: 5,
        minAvgBaseProfit: 10_000,
        minStorageDays: 0,
        maxSurplusMarketShare: 0.1,
      }),
    });
    const cappedRes = screenRouteFast(sctxCapped, fullSet);
    expect(cappedRes.totalDailyProfit).toBeLessThanOrEqual(res.totalDailyProfit + 1e-3);
  });

  it('prunes to maxBaseBudget, preRetrofitAvgProfit, minSingleBaseProfit, and minSelfProduceFullBaseShare', () => {
    const catalog: FioBuilding[] = [
      ...TEST_CATALOG.filter(b => ['CM', 'HB1', 'HB2', 'STO', 'EXT'].includes(b.Ticker)),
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
    ];
    const resources = new Map<string, ExtractableResourceType>([['FEO', 'MINERAL']]);
    const economics = makeEconomics({
      BSE: 500,
      RAT: 50,
      FEO: 220,
      FE: 1_500,
      FIN: 6_000,
    });

    // Unconstrained builds all 3 stages (FIN + FE + FEO)
    const unconstrained = screenPruneRouteFast(
      buildFastContext({
        catalog,
        workforceNeeds: TEST_WORKFORCE_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          minAvgBaseProfit: 20_000,
          minSingleBaseProfit: 10_000,
          allowMiningMerge: false,
          minStorageDays: 0,
        }),
      }),
    );
    expect(unconstrained.screen.baseCount).toBeGreaterThanOrEqual(3);
    expect(unconstrained.selfProduceSet.has('FEO')).toBe(true);

    // 1) maxBaseBudget = 2 prunes FEO with 'bought_base_limit'
    const budgeted = screenPruneRouteFast(
      buildFastContext({
        catalog,
        workforceNeeds: TEST_WORKFORCE_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          minAvgBaseProfit: 20_000,
          minSingleBaseProfit: 10_000,
          maxBaseBudget: 2,
          allowMiningMerge: false,
          minStorageDays: 0,
        }),
      }),
    );
    expect(budgeted.screen.baseCount).toBeLessThanOrEqual(2);
    expect(budgeted.selfProduceSet.has('FEO')).toBe(false);
    expect(budgeted.pruneReasons.get('FEO')).toBe('bought_base_limit');

    // 2) preRetrofitAvgProfit forces pruning low-profit upstream to beat baseline average
    const finOnly = screenPruneRouteFast(
      buildFastContext({
        catalog,
        workforceNeeds: TEST_WORKFORCE_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          minAvgBaseProfit: 20_000,
          minSingleBaseProfit: 10_000,
          overrides: { FE: { mode: 'buy' }, FEO: { mode: 'buy' } },
          allowMiningMerge: false,
          minStorageDays: 0,
        }),
      }),
    );
    const midFloor = (unconstrained.screen.avgBaseProfit + finOnly.screen.avgBaseProfit) / 2;
    const retrofitScreened = screenPruneRouteFast(
      buildFastContext({
        catalog,
        workforceNeeds: TEST_WORKFORCE_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          minAvgBaseProfit: 20_000,
          minSingleBaseProfit: 10_000,
          allowMiningMerge: false,
          minStorageDays: 0,
        }),
        preRetrofitAvgProfit: midFloor,
      }),
    );
    expect(retrofitScreened.screen.avgBaseProfit).toBeGreaterThan(midFloor);
    expect(retrofitScreened.screen.baseCount).toBeLessThan(unconstrained.screen.baseCount);

    // 3) minSelfProduceFullBaseShare prunes tiny standalone extraction to 'bought_small_demand'
    const smallShare = screenPruneRouteFast(
      buildFastContext({
        catalog,
        workforceNeeds: TEST_WORKFORCE_NEEDS,
        extractableResources: resources,
        economics,
        config: makeConfig({
          targetTicker: 'FIN',
          targets: [{ ticker: 'FIN', baseCount: 0, dailyOutput: 5 }],
          minAvgBaseProfit: 0,
          minSingleBaseProfit: 0,
          minSelfProduceFullBaseShare: 0.5,
          allowMiningMerge: false,
          minStorageDays: 0,
        }),
      }),
    );
    expect(smallShare.selfProduceSet.has('FEO')).toBe(false);
    expect(smallShare.pruneReasons.get('FEO')).toBe('bought_small_demand');
  });

  it('pools permit contexts without wiping caches and invalidates benchmark LRU cache on price/config changes', () => {
    clearBenchmarkCache();
    const prices: Record<string, number> = {
      BSE: 500,
      RAT: 80,
      FEO: 120,
      FE: 600,
      STL: 1_400,
      GAD: 4_200,
    };
    const econ = makeEconomics(prices);
    const cfg = makeConfig({
      targetTicker: 'GAD',
      defaultExperts: 5,
      companyHq: { faction: 'IC', usedPermits: 2, totalPermits: 6 },
    });
    const ctx1 = createPackerContext(TEST_CATALOG, TEST_WORKFORCE_NEEDS, econ, cfg);

    // Permit context pool returns identical pooled instance & preserves per-permit caches
    const p3a = getOrCreatePermitContext(ctx1, 3);
    p3a.c.eff.set('probe-key', 1.23);
    const p3b = getOrCreatePermitContext(ctx1, 3);
    const p5 = getOrCreatePermitContext(ctx1, 5);
    expect(p3b).toBe(p3a);
    expect(p3b.c.eff.get('probe-key')).toBe(1.23);
    expect(p5).not.toBe(p3a);
    expect(p5.c.bc).toBe(ctx1.c.bc);
    expect(p5.c.hab).toBe(ctx1.c.hab);
    expect(p5.c.eff.has('probe-key')).toBe(false);

    // Persistent cross-run benchmark LRU cache: invalidates immediately on in-place price mutation & config changes
    const { index } = buildChainRecipeIndex(TEST_CATALOG, TEST_RESOURCES, 0.5, undefined, econ);
    const gadOpt = index.get('GAD')![0];
    const b1 = benchmarkSingleRecipe(ctx1, gadOpt, undefined, true);
    const ctxSame = createPackerContext(TEST_CATALOG, TEST_WORKFORCE_NEEDS, econ, cfg);
    const b2 = benchmarkSingleRecipe(ctxSame, gadOpt, undefined, true);
    expect(b2.fullBaseDailyProfit).toBeCloseTo(b1.fullBaseDailyProfit, 6);

    // Mutate GAD price in place on the SAME economics closure -> MUST NOT serve stale profit!
    prices.GAD = 6_200;
    const ctxPriceChanged = createPackerContext(TEST_CATALOG, TEST_WORKFORCE_NEEDS, econ, cfg);
    const b3 = benchmarkSingleRecipe(ctxPriceChanged, gadOpt, undefined, true);
    expect(b3.fullBaseDailyProfit).toBeGreaterThan(b1.fullBaseDailyProfit + 10_000);

    // Change defaultExperts -> MUST recompute with lower efficiency!
    const ctxExpChanged = createPackerContext(
      TEST_CATALOG,
      TEST_WORKFORCE_NEEDS,
      econ,
      makeConfig({ ...cfg, defaultExperts: 0 }),
    );
    const b4 = benchmarkSingleRecipe(ctxExpChanged, gadOpt, undefined, true);
    expect(b4.fullBaseDailyOutput).toBeLessThan(b3.fullBaseDailyOutput);
  });

  it('uses smooth progressive pruning budgets with no <12 cliff', () => {
    const b5 = resolveSmoothPruneBudget(5, false);
    const b8 = resolveSmoothPruneBudget(8, false);
    const b10 = resolveSmoothPruneBudget(10, false);
    const b11 = resolveSmoothPruneBudget(11, false);
    const b12 = resolveSmoothPruneBudget(12, false);
    expect(b5.maxThreshEvals).toBeGreaterThanOrEqual(b8.maxThreshEvals);
    expect(b8.maxThreshEvals).toBeGreaterThanOrEqual(b10.maxThreshEvals);
    expect(b10.maxThreshEvals).toBeGreaterThanOrEqual(b11.maxThreshEvals);
    expect(b11.maxThreshEvals - b12.maxThreshEvals).toBeLessThanOrEqual(4);

    const w10 = resolveSmoothPruneBudget(10, true);
    expect(w10.maxNegEvals).toBeLessThan(b10.maxNegEvals);
    expect(w10.maxThreshEvals).toBeLessThan(b10.maxThreshEvals);
  });

  it('solves 10-node medium multi-recipe chain and hybrid multi-target (AIRx2+CCDx1, 18 sites) rapidly', () => {
    // 10-node multi-recipe DAG (formerly hitting <12 cliff: 10 routes x 120 prune evals)
    const medCatalog: FioBuilding[] = [
      makeBuilding({ Ticker: 'CM', AreaCost: 25 }),
      makeBuilding({ Ticker: 'HB1', AreaCost: 10 }),
      makeBuilding({ Ticker: 'HB2', AreaCost: 12 }),
      makeBuilding({ Ticker: 'HB3', AreaCost: 14 }),
      makeBuilding({ Ticker: 'HBB', AreaCost: 12 }),
      makeBuilding({ Ticker: 'STO', AreaCost: 25 }),
      makeBuilding({ Ticker: 'EXT', AreaCost: 25, Expertise: 'RESOURCE_EXTRACTION', Pioneers: 60 }),
      makeBuilding({ Ticker: 'RIG', AreaCost: 10, Expertise: 'RESOURCE_EXTRACTION', Pioneers: 30 }),
      makeBuilding({ Ticker: 'COL', AreaCost: 15, Expertise: 'RESOURCE_EXTRACTION', Pioneers: 50 }),
    ];
    const inds = ['METALLURGY', 'CHEMISTRY', 'MANUFACTURING', 'ELECTRONICS', 'CONSTRUCTION'];
    const medPrices: Record<string, number> = {
      BSE: 500,
      RAT: 90,
      DW: 60,
      R0: 140,
      R1: 110,
      R2: 180,
      L1_0: 750,
      L1_1: 680,
      L1_2: 920,
      L2_0: 2_900,
      L2_1: 2_400,
      L2_2: 3_400,
      MED_END: 14_000,
    };
    const defs: { out: string; ins: [string, string]; layer: number }[] = [
      { out: 'L1_0', ins: ['R0', 'R1'], layer: 1 },
      { out: 'L1_1', ins: ['R1', 'R2'], layer: 1 },
      { out: 'L1_2', ins: ['R0', 'R2'], layer: 1 },
      { out: 'L2_0', ins: ['L1_0', 'L1_1'], layer: 2 },
      { out: 'L2_1', ins: ['L1_1', 'L1_2'], layer: 2 },
      { out: 'L2_2', ins: ['L1_0', 'L1_2'], layer: 2 },
      { out: 'MED_END', ins: ['L2_0', 'L2_1'], layer: 3 },
    ];
    for (let di = 0; di < defs.length; di++) {
      const def = defs[di];
      for (let alt = 0; alt < 3; alt++) {
        medCatalog.push(
          makeBuilding({
            Ticker: `MB_${di}_${alt}`,
            AreaCost: 22 + def.layer * 3 + alt,
            Expertise: inds[(di + alt) % inds.length],
            Pioneers: def.layer === 1 ? 50 : 20,
            Settlers: def.layer >= 2 ? 35 : 0,
            Technicians: def.layer >= 3 ? 25 : 0,
            Recipes: [
              {
                RecipeName: `MR${alt}=>${def.out}`,
                DurationMs: (5 + alt * 2) * HOUR_MS,
                Inputs:
                  def.out === 'MED_END'
                    ? [
                        { CommodityTicker: 'L2_0', Amount: 2 + alt },
                        { CommodityTicker: 'L2_1', Amount: 1 + alt },
                        { CommodityTicker: 'L2_2', Amount: 1 },
                      ]
                    : [
                        { CommodityTicker: def.ins[0], Amount: 2 + alt },
                        { CommodityTicker: def.ins[1], Amount: 1 + alt },
                      ],
                Outputs: [{ CommodityTicker: def.out, Amount: 2 + alt }],
              },
            ],
          }),
        );
      }
    }
    const medRes = new Map<string, ExtractableResourceType>([
      ['R0', 'MINERAL'],
      ['R1', 'LIQUID'],
      ['R2', 'GASEOUS'],
    ]);
    const wfNeeds: WorkforceNeed[] = [
      { WorkforceType: 'PIONEER', Needs: [{ MaterialTicker: 'RAT', Amount: 4 }] },
      {
        WorkforceType: 'SETTLER',
        Needs: [
          { MaterialTicker: 'RAT', Amount: 4 },
          { MaterialTicker: 'DW', Amount: 5 },
        ],
      },
      {
        WorkforceType: 'TECHNICIAN',
        Needs: [
          { MaterialTicker: 'RAT', Amount: 4 },
          { MaterialTicker: 'DW', Amount: 7 },
        ],
      },
    ];

    const tMed0 = performance.now();
    const medPlan = planIndustrialChain({
      catalog: medCatalog,
      workforceNeeds: wfNeeds,
      extractableResources: medRes,
      economics: makeEconomics(medPrices),
      config: makeConfig({
        targetTicker: 'MED_END',
        defaultExperts: 5,
        minAvgBaseProfit: 180_000,
        minSingleBaseProfit: 80_000,
        companyHq: { faction: 'IC', usedPermits: 4, totalPermits: 12 },
      }),
    });
    const medMs = performance.now() - tMed0;
    expect(medPlan.bases.length).toBeGreaterThan(0);
    expect(medPlan.meetsProfitThreshold).toBe(true);
    expect(medPlan.alternatives.length).toBeGreaterThanOrEqual(3);
    expect(medMs).toBeLessThan(2500);

    // Hybrid multi-target AIRx2 + CCDx1 with 18 existing sites + Pass-2 reuse
    const hybCatalog: FioBuilding[] = [
      ...medCatalog.slice(0, 9),
      makeBuilding({
        Ticker: 'SME',
        AreaCost: 30,
        Expertise: 'METALLURGY',
        Pioneers: 50,
        Recipes: [
          {
            RecipeName: '6xALO=>3xAL',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'ALO', Amount: 6 }],
            Outputs: [{ CommodityTicker: 'AL', Amount: 3 }],
          },
          {
            RecipeName: '6xSIO=>3xSI',
            DurationMs: 6 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'SIO', Amount: 6 }],
            Outputs: [{ CommodityTicker: 'SI', Amount: 3 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'PP3',
        AreaCost: 30,
        Expertise: 'MANUFACTURING',
        Settlers: 40,
        Technicians: 30,
        Recipes: [
          {
            RecipeName: '2xAL=>1xAIR',
            DurationMs: 8 * HOUR_MS,
            Inputs: [{ CommodityTicker: 'AL', Amount: 2 }],
            Outputs: [{ CommodityTicker: 'AIR', Amount: 1 }],
          },
        ],
      }),
      makeBuilding({
        Ticker: 'SCA',
        AreaCost: 28,
        Expertise: 'ELECTRONICS',
        Technicians: 40,
        Recipes: [
          {
            RecipeName: '2xSI 1xAL=>1xCCD',
            DurationMs: 8 * HOUR_MS,
            Inputs: [
              { CommodityTicker: 'SI', Amount: 2 },
              { CommodityTicker: 'AL', Amount: 1 },
            ],
            Outputs: [{ CommodityTicker: 'CCD', Amount: 1 }],
          },
        ],
      }),
    ];
    const hybRes = new Map<string, ExtractableResourceType>([
      ['ALO', 'MINERAL'],
      ['SIO', 'MINERAL'],
    ]);
    const hybPrices: Record<string, number> = {
      BSE: 500,
      RAT: 90,
      DW: 60,
      ALO: 140,
      SIO: 110,
      AL: 900,
      SI: 850,
      AIR: 7_500,
      CCD: 9_500,
    };
    const systems = ['VH-331', 'AA-001', 'BB-002'];
    const hybInds = ['MANUFACTURING', 'ELECTRONICS', 'METALLURGY', 'RESOURCE_EXTRACTION'];
    const planets: SearchPlanet[] = [];
    const existingSites: ChainExistingSite[] = [];
    for (let i = 0; i < 60; i++) {
      const pid = `${systems[i % systems.length]}p${i}`;
      const ind = hybInds[i % hybInds.length];
      const resT = i % 2 === 0 ? 'ALO' : 'SIO';
      planets.push(
        makeSearchPlanet(pid, {
          cogcStatus: 'ACTIVE',
          cogcPrograms: [`ADVERTISING_${ind}`],
          hasCogc: true,
          resources:
            i % 2 === 0
              ? [{ ticker: resT, type: 'MINERAL', daily: 45, maxDaily: 60 }]
              : [{ ticker: resT, type: 'MINERAL', daily: 40, maxDaily: 60 }],
        }),
      );
      if (i < 18) {
        existingSites.push({
          siteId: `site-${pid}`,
          planetId: pid,
          area: i % 2 === 0 ? 500 : 300,
          usedArea: 65,
          investedPermits: 1,
          maximumPermits: 3,
          buildings: [
            {
              ticker: 'CM',
              moduleType: 'CORE',
              count: 1,
              area: 25,
              avgCondition: 1,
              platforms: [
                {
                  id: `${pid}-CM-0`,
                  ticker: 'CM',
                  moduleType: 'CORE',
                  area: 25,
                  condition: 1,
                  reclaimableMaterials: {},
                },
              ],
            },
          ],
          cogcIndustries: [ind],
          resources: [resT],
        });
      }
    }
    const planetOptions: PlanetRecommendationOptions = {
      anchorExchange: 'IC1',
      normalEnvOnly: false,
      allowGasPlanets: false,
      requireUnemployedWorkforce: false,
      includeRealFertility: true,
    };

    const tHyb0 = performance.now();
    const hybResRun = planChainWithPlanets({
      catalog: hybCatalog,
      workforceNeeds: wfNeeds,
      extractableResources: hybRes,
      economics: makeEconomics(hybPrices),
      planets,
      existingSites,
      planetOptions,
      config: makeConfig({
        targetTicker: 'AIR',
        targets: [
          { ticker: 'AIR', baseCount: 2 },
          { ticker: 'CCD', baseCount: 1 },
        ],
        defaultExperts: 5,
        minAvgBaseProfit: 40_000,
        minSingleBaseProfit: 15_000,
        existingSiteIds: existingSites.map(s => s.planetId),
        allowNewBases: true,
        allowExpandExisting: true,
        companyHq: { faction: 'IC', usedPermits: 18, totalPermits: 26 },
      }),
    });
    const hybMs = performance.now() - tHyb0;
    expect(hybResRun.plan.bases.length).toBeGreaterThanOrEqual(3);
    expect(hybResRun.recommendation.selectedByBase.size).toBe(hybResRun.plan.bases.length);
    expect(hybMs).toBeLessThan(2500);
  });

  it('preserves non-extraction baseEdits (buildingCounts/experts/stoCount) even when Stage 1 would prune the unedited base', () => {
    const catalog: FioBuilding[] = [
      ...TEST_CATALOG.filter(b => ['CM', 'HB1', 'HB2', 'STO'].includes(b.Ticker)),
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
    ];
    // FE (METALLURGY) earns modest profit (~15k-25k), well below minSingleBaseProfit = 80_000,
    // while FIN (MANUFACTURING) earns >120k. Without manual edits, Stage 1 & Stage 2 prune FE!
    const economics = makeEconomics({
      BSE: 500,
      RAT: 50,
      FEO: 200,
      FE: 420,
      FIN: 5_000,
    });
    const baseCfg = makeConfig({
      targetTicker: 'FIN',
      minAvgBaseProfit: 80_000,
      minSingleBaseProfit: 80_000,
      maxBaseBudget: 1,
      allowMiningMerge: false,
      minStorageDays: 0,
    });

    // Without manual edits: FE is pruned away
    const unedited = planIndustrialChain({
      catalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: new Map(),
      economics,
      config: baseCfg,
    });
    expect(unedited.bases.some(b => b.industry === 'METALLURGY')).toBe(false);

    // With non-extraction baseEdits containing ONLY buildingCounts + stoCount + experts
    // (no productionGroups/recipeRatios, so collectEditSeedTickers is empty!):
    // Stage 1 must retain FE in warmStartSet so Stage 2 applies and protects the edited base.
    const editedCfg = makeConfig({
      ...baseCfg,
      baseEdits: {
        'ind:METALLURGY#1': {
          buildingCounts: { SME: 6 },
          stoCount: 2,
          experts: { METALLURGY: 5 },
        },
      },
    });
    const fastScreened = screenPruneRouteFast({
      ...buildFastContext({
        catalog,
        workforceNeeds: TEST_WORKFORCE_NEEDS,
        extractableResources: new Map(),
        economics,
        config: editedCfg,
      }),
      hasManualEdits: true,
    });
    expect(fastScreened.selfProduceSet.has('FE')).toBe(false);
    expect(fastScreened.warmStartSet.has('FE')).toBe(true);

    const editedPlan = planIndustrialChain({
      catalog,
      workforceNeeds: TEST_WORKFORCE_NEEDS,
      extractableResources: new Map(),
      economics,
      config: editedCfg,
    });
    const smeBase = editedPlan.bases.find(b => b.key === 'ind:METALLURGY#1');
    expect(smeBase).toBeDefined();
    expect(smeBase?.isManuallyEdited).toBe(true);
    expect(smeBase?.production.find(g => g.building.Ticker === 'SME')?.count).toBe(6);
    expect(smeBase?.stoCount).toBe(2);
    expect(smeBase?.experts.METALLURGY).toBe(5);
  });
});
