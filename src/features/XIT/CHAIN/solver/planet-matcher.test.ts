import { describe, expect, it, vi } from 'vitest';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import type { PlannedBuilding } from '@src/features/XIT/PLAN/tile-state';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import type {
  ChainConfig,
  ChainEconomics,
  ChainExistingSite,
  ChainPlannedBase,
  ChainRecipeOption,
  ExtractableResourceType,
  PlanetRecommendationOptions,
} from '../domain/types';
import {
  aggregateChainNetConstructionMaterials,
  buildBasePlanForExport,
  buildCbuyQuoteItems,
  buildCbuyQuotePayload,
  buildConstructionActPackage,
  extractPositiveNetMaterials,
  formatActBufferCommand,
  hashCbuyQuote,
  sanitizeActPackageName,
  type ChainBaseConstructionMaterialEntry,
} from '../state/export';
import {
  createPlanetConstraints,
  recommendChainPlanetsUnified,
  solveBipartiteMaxWeightMatching,
} from './planet-matcher';
import {
  buildIndexedPlanetPool,
  createNormalizedPlanetLookup,
  estimateResourceFactor,
  evaluateBaseOnPlanet,
  lookupLiveCogc,
  lookupPlanetEnv,
  scoreTopPlanets,
  selectTopKPlanetsForCx,
} from './planet-pool';

// Star graph for deterministic jump testing across all 4 CXs:
// AI1 = ZV-307, CI1 = UV-351, IC1 = VH-331, NC1 = OT-580
const mockGraph: Record<string, string[]> = {
  'VH-331': ['AA-001', 'BB-002', 'ZV-307', 'UV-351'],
  'AA-001': ['VH-331', 'AA-002'],
  'AA-002': ['AA-001'],
  'BB-002': ['VH-331', 'BB-003'],
  'BB-003': ['BB-002'],
  'ZV-307': ['VH-331', 'CC-001'],
  'CC-001': ['ZV-307'],
  'UV-351': ['VH-331', 'DD-001'],
  'DD-001': ['UV-351', 'OT-580'],
  'OT-580': ['DD-001', 'EE-001'],
  'EE-001': ['OT-580'],
};

vi.mock('@src/infrastructure/fio/routes', () => ({
  routesStore: {
    version: 1,
    getNeighbors: (systemId: string) => mockGraph[systemId.toUpperCase()] ?? [],
  },
}));

const HOUR_MS = 3_600_000;

function makeBuilding(
  ticker: string,
  areaCost: number,
  expertise: string | null,
  pioneers = 50,
  costs: { CommodityTicker: string; Amount: number }[] = [{ CommodityTicker: 'BBH', Amount: 10 }],
): FioBuilding {
  return {
    Ticker: ticker,
    Name: ticker,
    AreaCost: areaCost,
    Expertise: expertise,
    Pioneers: pioneers,
    Settlers: 0,
    Technicians: 0,
    Engineers: 0,
    Scientists: 0,
    BuildingCosts: costs,
    Recipes: [],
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
    plotsTotal: 30,
    plotsUsed: 5,
    ghostSites: 0,
    resources: [],
    ...overrides,
  };
}

function makeBaseConfig(targetTicker = 'RAT'): ChainConfig {
  return {
    targetTicker,
    mode: 'profit',
    minAvgBaseProfit: 50_000,
    minSingleBaseProfit: 20_000,
    baseStorageWeight: 1500,
    baseStorageVolume: 1500,
    minStorageDays: 7,
    fillLeftoverWithSto: false,
    extractionFactor: 0.5,
    defaultExperts: 0,
    allowMiningMerge: false,
    queueSlots: 20,
    overrides: {},
    stoOverrides: {},
  };
}

function makeEcon(prices: Record<string, number>): ChainEconomics {
  return {
    getBuyPrice: t => prices[t] ?? 0,
    getSellPrice: t => prices[t] ?? 0,
    getMaterialMass: () => ({ weight: 1, volume: 1 }),
  };
}

const DEFAULT_PLANET_OPTIONS: PlanetRecommendationOptions = {
  anchorExchange: 'IC1',
  normalEnvOnly: false,
  allowGasPlanets: false,
  requireUnemployedWorkforce: false,
  includeRealFertility: true,
};

function makePlannedBase(params: {
  key: string;
  label?: string;
  building: FioBuilding;
  buildingCount?: number;
  outputTicker: string;
  inputs?: { CommodityTicker: string; Amount: number }[];
  outputAmount?: number;
  dailyBatches?: number;
  cogcIndustry?: string;
  isExtraction?: boolean;
  extractionResourceType?: ExtractableResourceType;
  hasFarming?: boolean;
  isTerminal?: boolean;
  area?: number;
  buildCost?: number;
  dailyProfit?: number;
}): ChainPlannedBase {
  const count = params.buildingCount ?? 10;
  const outputAmount = params.outputAmount ?? 20;
  const dailyBatches = params.dailyBatches ?? count * 4;
  const option: ChainRecipeOption = {
    id: params.isExtraction
      ? `${params.building.Ticker}#EXT:${params.outputTicker}`
      : `${params.building.Ticker}#0:${params.outputTicker}`,
    outputTicker: params.outputTicker,
    building: params.building,
    recipe: {
      RecipeName: params.outputTicker,
      DurationMs: 6 * HOUR_MS,
      Inputs: params.inputs ?? [],
      Outputs: [{ CommodityTicker: params.outputTicker, Amount: outputAmount }],
    },
    recipeIdx: params.isExtraction ? -1 : 0,
    isExtraction: params.isExtraction ?? false,
    extractionResourceType: params.extractionResourceType,
    expertise: params.building.Expertise ?? 'GENERAL',
    netOutput: outputAmount,
    isMultiOutput: false,
    isByproduct: false,
    primaryOutputTicker: params.outputTicker,
    outputValueShare: 1,
    consumesRawResources: [],
  };
  const industry = params.building.Expertise ?? 'GENERAL';
  const cogc = params.cogcIndustry ?? industry;
  const area = params.area ?? 25 + params.building.AreaCost * count + 30;
  const buildCost = params.buildCost ?? 1_500_000;
  const dailyProfit = params.dailyProfit ?? 120_000;
  return {
    key: params.key,
    index: 0,
    label: params.label ?? params.key,
    industry,
    industries: [industry],
    isHybridMining: false,
    cogcIndustry: cogc,
    experts: {},
    area,
    maxArea: 500,
    production: [
      {
        building: params.building,
        count,
        efficiency: cogc === industry ? 1.25 : 1,
        fertilityFactor: params.hasFarming ? 1 : 1,
        lines: [
          {
            option,
            dailyBatches,
            dailyNetOutput: dailyBatches * outputAmount,
            requiredDailyOutput: dailyBatches * outputAmount,
            orderShare: 1,
          },
        ],
      },
    ],
    housing: [{ ticker: 'HB1', count: 3, area: 30 }],
    stoCount: 0,
    stoArea: 0,
    requiredWorkforce: {
      Pioneers: params.building.Pioneers * count,
      Settlers: 0,
      Technicians: 0,
      Engineers: 0,
      Scientists: 0,
    },
    providedWorkforce: { Pioneers: 300, Settlers: 0, Technicians: 0, Engineers: 0, Scientists: 0 },
    billedWorkforce: { PIONEER: 300 },
    workforceConsumption: {},
    revenue: dailyProfit + 10_000,
    materialCost: 10_000,
    workforceCost: 0,
    dailyRepairs: 1_000,
    dailyProfit,
    finDailyProfit: dailyProfit,
    buildCost,
    paybackDays: dailyProfit > 0 ? buildCost / dailyProfit : undefined,
    netFlows: new Map([[params.outputTicker, dailyBatches * outputAmount]]),
    storage: {
      capacityWeight: 1500,
      capacityVolume: 1500,
      importWeight: 0,
      importVolume: 0,
      exportWeight: 0,
      exportVolume: 0,
      cycleDays: 30,
      fillDays: 30,
      cycleLimiting: 't',
      fillLimiting: 't',
      stoCount: 0,
      meetsTargetCycle: true,
    },
    extractsResources: params.isExtraction ? [params.outputTicker] : [],
    extractResourceTypes:
      params.isExtraction && params.extractionResourceType
        ? { [params.outputTicker]: params.extractionResourceType }
        : undefined,
    plannedResourceFactors: params.isExtraction ? { [params.outputTicker]: 0.5 } : {},
    hasFarming: params.hasFarming ?? false,
    isTerminal: params.isTerminal ?? true,
    producedTickers: [params.outputTicker],
  };
}

function makeExistingSite(params: {
  planetId: string;
  area?: number;
  buildings?: { ticker: string; count: number; area?: number }[];
  cogcIndustries?: string[];
  resources?: string[];
  fertility?: number;
  currentDailyProfit?: number;
}): ChainExistingSite {
  const buildings = (params.buildings ?? [{ ticker: 'CM', count: 1, area: 25 }]).map(b => ({
    ticker: b.ticker,
    moduleType: b.ticker === 'CM' ? 'CORE' : 'PRODUCTION',
    count: b.count,
    area: (b.area ?? 20) * b.count,
    avgCondition: 1,
    platforms: Array.from({ length: b.count }, (_, idx) => ({
      id: `${params.planetId}-${b.ticker}-${idx}`,
      ticker: b.ticker,
      moduleType: b.ticker === 'CM' ? 'CORE' : 'PRODUCTION',
      area: b.area ?? 20,
      condition: 1,
      reclaimableMaterials: {},
    })),
  }));
  return {
    siteId: `site-${params.planetId}`,
    planetId: params.planetId,
    area: params.area ?? 500,
    usedArea: buildings.reduce((s, b) => s + b.area, 0),
    investedPermits: 1,
    maximumPermits: 3,
    buildings,
    cogcIndustries: params.cogcIndustries ?? [],
    fertility: params.fertility,
    resources: params.resources ?? [],
    ...(params.currentDailyProfit !== undefined
      ? { currentDailyProfit: params.currentDailyProfit }
      : {}),
  };
}

describe('solver/planet-matcher', () => {
  const cm = makeBuilding('CM', 25, null, 0, [{ CommodityTicker: 'BBH', Amount: 20 }]);
  const hb1 = makeBuilding('HB1', 10, null, 0, [{ CommodityTicker: 'BBH', Amount: 10 }]);
  const pp1 = makeBuilding('PP1', 19, 'MANUFACTURING', 30, [
    { CommodityTicker: 'BBH', Amount: 100 },
  ]);
  const ext = makeBuilding('EXT', 25, 'RESOURCE_EXTRACTION', 30, [
    { CommodityTicker: 'BBH', Amount: 80 },
  ]);
  const buildingByTicker = new Map<string, FioBuilding>([
    ['CM', cm],
    ['HB1', hb1],
    ['PP1', pp1],
    ['EXT', ext],
  ]);
  const econ = makeEcon({
    BBH: 2_000,
    MCG: 10,
    RAT: 200,
    FEO: 150,
    STL: 400,
  });

  describe('Pure New planning', () => {
    it('recommends top new planets respecting CoGC, resources, and supply-link proximity', () => {
      const miningBase = makePlannedBase({
        key: 'ext:FEO#1',
        building: ext,
        buildingCount: 8,
        outputTicker: 'FEO',
        isExtraction: true,
        extractionResourceType: 'MINERAL',
        isTerminal: false,
      });
      const procBase = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 10,
        outputTicker: 'STL',
        inputs: [{ CommodityTicker: 'FEO', Amount: 5 }],
        isTerminal: true,
      });

      const planets = [
        // Processing planets: AA-001a (1 jump from IC1, MFG CoGC) vs BB-003a (2 jumps, no CoGC)
        makePlanet('AA-001a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
        makePlanet('BB-003a', { cogcStatus: null, cogcPrograms: [] }),
        // FEO planets: AA-001b (same system as AA-001a!, EXT CoGC) vs BB-003b (farther, same FEO)
        makePlanet('AA-001b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
          resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 42, maxDaily: 60 }],
        }),
        makePlanet('BB-003b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
          resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 42, maxDaily: 60 }],
        }),
      ];

      const rec = recommendChainPlanetsUnified({
        bases: [procBase, miningBase],
        planets,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('STL'),
      });

      expect(rec.selectedByBase.get('ind:MANUFACTURING#1')?.planet.id).toBe('AA-001a');
      expect(rec.selectedByBase.get('ext:FEO#1')?.planet.id).toBe('AA-001b');
      expect(rec.selectedByBase.get('ext:FEO#1')?.terminalJumps).toBe(0);
      expect(rec.selectedByBase.get('ext:FEO#1')?.chainAvgJumps).toBe(0);
      expect(rec.unmatchedBaseKeys).toEqual([]);
    });

    it('co-locates supply-linked bases in the same system without Pass B cross-swap oscillation', () => {
      const miningBase = makePlannedBase({
        key: 'ext:FEO#1',
        building: ext,
        buildingCount: 8,
        outputTicker: 'FEO',
        isExtraction: true,
        extractionResourceType: 'MINERAL',
        isTerminal: false,
      });
      const procBase = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 10,
        outputTicker: 'STL',
        inputs: [{ CommodityTicker: 'FEO', Amount: 5 }],
        isTerminal: true,
      });

      // Two symmetric 1-jump systems from IC1: AA-001 and BB-002 (2 jumps apart).
      // Each system has an identical MFG planet and an identical FEO planet.
      // Pass B must cluster miningBase into whichever system procBase picked (0 jumps apart).
      const planets = [
        makePlanet('AA-001a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
        makePlanet('BB-002a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
        makePlanet('BB-002b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
          resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 42, maxDaily: 60 }],
        }),
        makePlanet('AA-001b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
          resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 42, maxDaily: 60 }],
        }),
      ];

      const rec = recommendChainPlanetsUnified({
        bases: [procBase, miningBase],
        planets,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('STL'),
      });

      const procId = rec.selectedByBase.get('ind:MANUFACTURING#1')?.planet.id;
      const mineId = rec.selectedByBase.get('ext:FEO#1')?.planet.id;
      expect(procId).toBeDefined();
      expect(mineId).toBeDefined();
      expect(procId!.slice(0, 6)).toBe(mineId!.slice(0, 6));
      expect(rec.selectedByBase.get('ext:FEO#1')?.terminalJumps).toBe(0);
      expect(rec.selectedByBase.get('ext:FEO#1')?.chainAvgJumps).toBe(0);
    });
  });

  describe('Pure Retrofit planning', () => {
    it('matches strictly within selected existing sites and avoids stealing scarce mining sites via MCMF', () => {
      const procBase = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 10,
        outputTicker: 'STL',
        isTerminal: true,
      });
      const miningBase = makePlannedBase({
        key: 'ext:FEO#1',
        building: ext,
        buildingCount: 8,
        outputTicker: 'FEO',
        isExtraction: true,
        extractionResourceType: 'MINERAL',
        isTerminal: false,
      });

      // Site 1 (AA-001a): ONLY site with FEO, AND also has MFG CoGC + PP1s (tempting to procBase!).
      // Site 2 (BB-002a): No FEO, no CoGC (can ONLY host procBase).
      // Unselected super new planet (AA-001c): MUST NOT be used in pure retrofit mode!
      const planets = [
        makePlanet('AA-001a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
          resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 50, maxDaily: 60 }],
        }),
        makePlanet('BB-002a', { cogcStatus: null, cogcPrograms: [] }),
        makePlanet('AA-001c', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
      ];
      const existingSites = [
        makeExistingSite({
          planetId: 'AA-001a',
          buildings: [
            { ticker: 'CM', count: 1, area: 25 },
            { ticker: 'PP1', count: 10, area: 19 },
            { ticker: 'HB1', count: 3, area: 10 },
          ],
          cogcIndustries: ['MANUFACTURING'],
          resources: ['FEO'],
        }),
        makeExistingSite({
          planetId: 'BB-002a',
          buildings: [{ ticker: 'CM', count: 1, area: 25 }],
        }),
      ];

      const rec = recommendChainPlanetsUnified({
        bases: [procBase, miningBase],
        planets,
        existingSites,
        allowNewBases: false,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('STL'),
      });

      // SPFA MCMF guarantees both bases are matched by assigning miningBase -> AA-001a and procBase -> BB-002a!
      expect(rec.selectedByBase.get('ext:FEO#1')?.planet.id).toBe('AA-001a');
      expect(rec.selectedByBase.get('ind:MANUFACTURING#1')?.planet.id).toBe('BB-002a');
      expect(rec.unmatchedBaseKeys).toEqual([]);
      // Unselected planet AA-001c must never appear in pure retrofit candidates.
      expect(
        rec.candidatesByBase.get('ind:MANUFACTURING#1')?.some(c => c.planet.id === 'AA-001c'),
      ).toBe(false);
      // Diagnostic emitted for BB-002a lacking CoGC.
      expect(rec.diagnostics.some(d => d.code === 'cogc_none')).toBe(true);
    });

    it('emits structured base_limit_exceeded and unmatched_bases diagnostics when sites are fewer than bases', () => {
      const b1 = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        outputTicker: 'RAT',
      });
      const b2 = makePlannedBase({
        key: 'ind:MANUFACTURING#2',
        building: pp1,
        outputTicker: 'STL',
      });
      const planets = [makePlanet('AA-001a'), makePlanet('AA-001b')];
      const existingSites = [makeExistingSite({ planetId: 'AA-001a' })];

      const rec = recommendChainPlanetsUnified({
        bases: [b1, b2],
        planets,
        existingSites,
        allowNewBases: false,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('RAT'),
      });

      expect(rec.unmatchedBaseKeys).toHaveLength(1);
      expect(rec.diagnostics.some(d => d.code === 'base_limit_exceeded')).toBe(true);
      expect(rec.diagnostics.some(d => d.code === 'unmatched_bases')).toBe(true);
      expect(rec.diagnostics.some(d => d.code === 'no_matching_planet')).toBe(true);
    });
  });

  describe('Hybrid Competition (existing sites vs new planets on unified yardstick)', () => {
    it('(a) picks existing site when daily profit is comparable thanks to CapEx savings tie-breaker', () => {
      const base = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 10,
        outputTicker: 'RAT',
        buildCost: 2_100_000,
      });

      // Both planets have identical distance (1 jump from IC1), normal env, and MANUFACTURING CoGC.
      // AA-001a is an existing site with all buildings already built (netCapex ≈ 0)!
      // AA-001b is a brand-new planet (netCapex > 2,000,000).
      const planets = [
        makePlanet('AA-001a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
        makePlanet('AA-001b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
      ];
      const existingSites = [
        makeExistingSite({
          planetId: 'AA-001a',
          area: 500,
          buildings: [
            { ticker: 'CM', count: 1, area: 25 },
            { ticker: 'PP1', count: 10, area: 19 },
            { ticker: 'HB1', count: 3, area: 10 },
          ],
          cogcIndustries: ['MANUFACTURING'],
        }),
      ];

      const rec = recommendChainPlanetsUnified({
        bases: [base],
        planets,
        existingSites,
        allowNewBases: true,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('RAT'),
      });

      const picked = rec.selectedByBase.get(base.key);
      expect(picked?.planet.id).toBe('AA-001a');
      expect(picked?.isExistingSite).toBe(true);
      expect(picked?.estimatedNetCapex).toBe(0);
      expect(picked?.capexSavings).toBeGreaterThan(1_000_000);

      // (c) Candidate list contains BOTH [改造] and [新建] options with economic annotations!
      const cands = rec.candidatesByBase.get(base.key) ?? [];
      expect(cands.some(c => c.isExistingSite === true && c.planet.id === 'AA-001a')).toBe(true);
      expect(cands.some(c => c.isExistingSite === false && c.planet.id === 'AA-001b')).toBe(true);
      expect(cands[0].economicScore!).toBeGreaterThan(cands[1].economicScore!);
    });

    it('(b) picks new planet when matching CoGC yields much higher daily profit than inferior existing site', () => {
      const base = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 10,
        outputTicker: 'RAT',
        outputAmount: 50,
        dailyBatches: 40,
        buildCost: 2_100_000,
      });

      // Existing site AA-001a has NO CoGC (loses 20% output => massive daily profit drop).
      // New planet AA-001b has active MANUFACTURING CoGC (+25%).
      const planets = [
        makePlanet('AA-001a', { cogcStatus: null, cogcPrograms: [] }),
        makePlanet('AA-001b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
      ];
      const existingSites = [
        makeExistingSite({
          planetId: 'AA-001a',
          area: 500,
          buildings: [
            { ticker: 'CM', count: 1, area: 25 },
            { ticker: 'PP1', count: 10, area: 19 },
            { ticker: 'HB1', count: 3, area: 10 },
          ],
        }),
      ];

      const rec = recommendChainPlanetsUnified({
        bases: [base],
        planets,
        existingSites,
        allowNewBases: true,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('RAT'),
      });

      const picked = rec.selectedByBase.get(base.key);
      expect(picked?.planet.id).toBe('AA-001b');
      expect(picked?.isExistingSite).toBe(false);
      // Unused existing site is still retained in the dropdown so users can switch freely!
      const cands = rec.candidatesByBase.get(base.key) ?? [];
      expect(cands.some(c => c.isExistingSite === true && c.planet.id === 'AA-001a')).toBe(true);
      expect(cands.some(c => c.isExistingSite === false && c.planet.id === 'AA-001b')).toBe(true);
      expect(rec.unusedSiteIds).toEqual(['AA-001a']);
    });

    it('respects existing site areaLimit when allowExpandExisting is false vs true', () => {
      const base = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 16,
        outputTicker: 'RAT',
        outputAmount: 50,
        dailyBatches: 64,
        area: 480,
        buildCost: 3_300_000,
      });
      const planets = [
        makePlanet('AA-001a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
        makePlanet('AA-001b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
      ];
      const smallExisting = [
        makeExistingSite({
          planetId: 'AA-001a',
          area: 250,
          buildings: [
            { ticker: 'CM', count: 1, area: 25 },
            { ticker: 'PP1', count: 8, area: 19 },
            { ticker: 'HB1', count: 2, area: 10 },
          ],
          cogcIndustries: ['MANUFACTURING'],
        }),
      ];

      // Without expansion: 250m² site scales profit down ~50%, so 500m² new planet wins!
      const noExpand = recommendChainPlanetsUnified({
        bases: [base],
        planets,
        existingSites: smallExisting,
        allowNewBases: true,
        allowExpandExisting: false,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('RAT'),
      });
      expect(noExpand.selectedByBase.get(base.key)?.planet.id).toBe('AA-001b');
      const smallCand = noExpand.candidatesByBase
        .get(base.key)
        ?.find(c => c.planet.id === 'AA-001a');
      expect(smallCand?.areaLimit).toBe(250);
      expect(smallCand?.exceedsExistingArea).toBe(true);

      // With expansion allowed (500m²): existing site gets full profit + CapEx savings and wins!
      const withExpand = recommendChainPlanetsUnified({
        bases: [base],
        planets,
        existingSites: smallExisting,
        allowNewBases: true,
        allowExpandExisting: true,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('RAT'),
      });
      expect(withExpand.selectedByBase.get(base.key)?.planet.id).toBe('AA-001a');
      expect(withExpand.selectedByBase.get(base.key)?.areaLimit).toBe(500);
      expect(withExpand.selectedByBase.get(base.key)?.exceedsExistingArea).toBeUndefined();
    });

    it('(d) does not let manually pinned off-filter planets distort UNIVERSE anchor CX selection with score:0', () => {
      const pinnedBase = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 10,
        outputTicker: 'RAT',
        outputAmount: 40,
        dailyBatches: 40,
      });
      const freeBase = makePlannedBase({
        key: 'ind:MANUFACTURING#2',
        building: pp1,
        buildingCount: 10,
        outputTicker: 'STL',
        outputAmount: 40,
        dailyBatches: 40,
      });

      // Pinned planet CC-001a is 1 jump from AI1 (ZV-307) and harsh (low temp) so it wouldn't
      // be in a normalEnvOnly auto shortlist.
      // Free planets:
      // - EE-001a is 1 jump from NC1 (OT-580), normal env, HAS MANUFACTURING CoGC (+25% => much higher profit!)
      // - CC-001b is 1 jump from AI1 (ZV-307), normal env, NO CoGC (much lower profit).
      const planets = [
        makePlanet('CC-001a', {
          temperature: 'LOW',
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
        makePlanet('CC-001b', { cogcStatus: null, cogcPrograms: [] }),
        makePlanet('EE-001a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
      ];

      const rec = recommendChainPlanetsUnified({
        bases: [pinnedBase, freeBase],
        planets,
        manualSelections: { 'ind:MANUFACTURING#1': 'CC-001a' },
        options: {
          anchorExchange: 'UNIVERSE',
          maxCxJumps: 2,
          normalEnvOnly: true,
          allowGasPlanets: false,
          requireUnemployedWorkforce: false,
          includeRealFertility: true,
        },
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('RAT'),
      });

      // Real economic evaluation of pinnedBase keeps both CX trials symmetric on profit, so
      // freeBase's massive CoGC profit advantage near NC1 wins cleanly!
      expect(rec.anchorCx).toBe('NC1');
      const pinnedPicked = rec.selectedByBase.get('ind:MANUFACTURING#1');
      expect(pinnedPicked?.planet.id).toBe('CC-001a');
      expect(pinnedPicked?.isManualSelection).toBe(true);
      expect(pinnedPicked?.economicScore).not.toBe(0);
      expect(pinnedPicked?.estimatedDailyProfit).toBeGreaterThan(0);
      expect(rec.selectedByBase.get('ind:MANUFACTURING#2')?.planet.id).toBe('EE-001a');
    });

    it('drops an existing site whose high currentDailyProfit would make postAvg <= preAvg and switches to a new planet', () => {
      const base = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 10,
        outputTicker: 'RAT',
        buildCost: 2_100_000,
      });

      const planets = [
        makePlanet('AA-001a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
        makePlanet('AA-001b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
      ];

      // AA-001a has all buildings built (would normally win via CapEx savings),
      // EXCEPT it already earns 500,000/day, higher than the retrofitted profit (~200,000/day).
      const highBaselineSite = makeExistingSite({
        planetId: 'AA-001a',
        area: 500,
        buildings: [
          { ticker: 'CM', count: 1, area: 25 },
          { ticker: 'PP1', count: 10, area: 19 },
          { ticker: 'HB1', count: 3, area: 10 },
        ],
        cogcIndustries: ['MANUFACTURING'],
        currentDailyProfit: 500_000,
      });

      const guarded = recommendChainPlanetsUnified({
        bases: [base],
        planets,
        existingSites: [highBaselineSite],
        allowNewBases: true,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('RAT'),
      });

      // Hybrid guard excludes AA-001a from auto-assignment and moves the base to new planet AA-001b!
      expect(guarded.selectedByBase.get(base.key)?.planet.id).toBe('AA-001b');
      expect(guarded.selectedByBase.get(base.key)?.isExistingSite).toBe(false);
      // AA-001a remains visible in dropdown candidates so the user can inspect or manually override.
      expect(guarded.candidatesByBase.get(base.key)?.some(c => c.planet.id === 'AA-001a')).toBe(
        true,
      );

      // Conversely, when AA-001a's pre-retrofit profit is lower than post-retrofit profit, keep retrofitting AA-001a!
      const lowBaselineSite = makeExistingSite({
        planetId: 'AA-001a',
        area: 500,
        buildings: [
          { ticker: 'CM', count: 1, area: 25 },
          { ticker: 'PP1', count: 10, area: 19 },
          { ticker: 'HB1', count: 3, area: 10 },
        ],
        cogcIndustries: ['MANUFACTURING'],
        currentDailyProfit: 10_000,
      });
      const profitable = recommendChainPlanetsUnified({
        bases: [base],
        planets,
        existingSites: [lowBaselineSite],
        allowNewBases: true,
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('RAT'),
      });
      expect(profitable.selectedByBase.get(base.key)?.planet.id).toBe('AA-001a');
      expect(profitable.selectedByBase.get(base.key)?.isExistingSite).toBe(true);

      // Explicit manualSelections pinning AA-001a MUST be respected even when postAvg <= preAvg!
      const manualPinned = recommendChainPlanetsUnified({
        bases: [base],
        planets,
        existingSites: [highBaselineSite],
        allowNewBases: true,
        manualSelections: { [base.key]: 'AA-001a' },
        options: DEFAULT_PLANET_OPTIONS,
        economics: econ,
        buildingByTicker,
        config: makeBaseConfig('RAT'),
      });
      expect(manualPinned.selectedByBase.get(base.key)?.planet.id).toBe('AA-001a');
      expect(manualPinned.selectedByBase.get(base.key)?.isManualSelection).toBe(true);
    });
  });

  describe('planet-pool & constraints consistency', () => {
    it('pre-normalizes planetEnvs and liveCogcByPlanet keys case-insensitively in O(1)', () => {
      const env: PlanetEnvironment = {
        surface: true,
        gravity: 1,
        pressure: 1,
        temperature: 20,
        fertility: 0.5,
        resources: [],
        cogcPrograms: [],
      };
      const lookup = createNormalizedPlanetLookup({
        planetEnvs: { 'aa-001a': env },
        liveCogcByPlanet: { 'aa-001a': ['ADVERTISING_MANUFACTURING'] },
        now: 1_700_000_000_000,
      });

      expect(lookupPlanetEnv(lookup, 'AA-001A')).toBe(env);
      expect(lookupLiveCogc(lookup, 'AA-001a')).toEqual(['ADVERTISING_MANUFACTURING']);
    });

    it('uses unified multi-CoGC matching in evaluateBaseOnPlanet', () => {
      const base = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 5,
        outputTicker: 'RAT',
        cogcIndustry: '', // Empty planned CoGC must NOT falsely report cogcMatched=true on a planet with no CoGC!
      });
      const noCogcPlanet = makePlanet('AA-001a', { cogcStatus: null, cogcPrograms: [] });
      const wfCogcPlanet = makePlanet('AA-001b', {
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['WORKFORCE_PIONEERS'],
      });

      const evNone = evaluateBaseOnPlanet({
        base,
        planet: noCogcPlanet,
        buildingByTicker,
        economics: econ,
        config: makeBaseConfig('RAT'),
        includeRealFertility: true,
      });
      expect(evNone.cogcMatched).toBe(false);

      const evWf = evaluateBaseOnPlanet({
        base,
        planet: wfCogcPlanet,
        buildingByTicker,
        economics: econ,
        config: makeBaseConfig('RAT'),
        includeRealFertility: true,
      });
      expect(evWf.cogcMatched).toBe(true);
      expect(evWf.activeCogc).toEqual(['WORKFORCE_PIONEERS']);
    });

    it('handles competing and probe base keys cleanly in createPlanetConstraints', () => {
      const p1 = makePlanet('AA-001a', {
        resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 40, maxDaily: 60 }],
      });
      const p2 = makePlanet('AA-001b', {
        resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 35, maxDaily: 60 }],
      });
      const pinned = new Map([
        [
          'ext:FEO#1',
          {
            planetId: 'AA-001a',
            resourceFactors: { FEO: 0.6 },
          },
        ],
      ]);
      const constraints = createPlanetConstraints({
        planets: [p1, p2],
        options: DEFAULT_PLANET_OPTIONS,
        pinnedSites: pinned,
      });

      // Competing hybrid key should NOT be blocked by ext:FEO#1's pinned site!
      const hybridSite = constraints.resolveSite({
        extractsResources: ['FEO'],
        hasFarming: false,
        baseKey: 'hybrid:MANUFACTURING#1',
      });
      expect(hybridSite?.planetId).toBe('AA-001a');

      // Probe key should also not exclude pinned sites.
      const probeSite = constraints.resolveSite({
        extractsResources: ['FEO'],
        hasFarming: false,
        baseKey: 'probe:FEO',
      });
      expect(probeSite?.planetId).toBe('AA-001a');

      // Unrelated second extraction base SHOULD avoid AA-001a and pick AA-001b.
      const otherSite = constraints.resolveSite({
        extractsResources: ['FEO'],
        hasFarming: false,
        baseKey: 'ext:FEO#2',
      });
      expect(otherSite?.planetId).toBe('AA-001b');
    });

    it('solves bipartite max-cardinality max-weight matching optimally', () => {
      // L0 prefers R0 (100) over R1 (90); L1 can ONLY match R0 (50).
      // Optimal matching: L1 -> R0, L0 -> R1 (cardinality 2, weight 140).
      const m = solveBipartiteMaxWeightMatching(2, 2, (i, j) => {
        if (i === 0 && j === 0) {
          return 100;
        }
        if (i === 0 && j === 1) {
          return 90;
        }
        if (i === 1 && j === 0) {
          return 50;
        }
        return undefined;
      });
      expect(m.get(0)).toBe(1);
      expect(m.get(1)).toBe(0);
    });
  });

  describe('O(K) lazy per-CX indices, dynamic overrides, and landedEvalByBase', () => {
    const frm = makeBuilding('FRM', 30, 'AGRICULTURE', 50, [
      { CommodityTicker: 'BBH', Amount: 60 },
    ]);
    const fullBldMap = new Map<string, FioBuilding>([...buildingByTicker, ['FRM', frm]]);
    const fullEcon = makeEcon({
      BBH: 2_000,
      MCG: 10,
      INS: 50,
      SEA: 150,
      BL: 800,
      RAT: 200,
      FEO: 150,
      STL: 400,
      GRN: 300,
    });

    it('exposes landedEvalByBase matching evaluateBaseOnPlanet for pure new, pure retrofit, and hybrid modes', () => {
      const procBase = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: pp1,
        buildingCount: 10,
        outputTicker: 'STL',
        inputs: [{ CommodityTicker: 'FEO', Amount: 5 }],
        isTerminal: true,
      });
      const miningBase = makePlannedBase({
        key: 'ext:FEO#1',
        building: ext,
        buildingCount: 8,
        outputTicker: 'FEO',
        isExtraction: true,
        extractionResourceType: 'MINERAL',
        isTerminal: false,
      });
      const farmBase = makePlannedBase({
        key: 'ind:AGRICULTURE#1',
        building: frm,
        buildingCount: 6,
        outputTicker: 'GRN',
        hasFarming: true,
        isTerminal: false,
      });
      const bases = [procBase, miningBase, farmBase];
      const cfg = makeBaseConfig('STL');
      const now = 1_700_000_000_000;

      const planets = [
        makePlanet('AA-001a', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
          temperature: 'LOW',
        }),
        makePlanet('AA-001b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_RESOURCE_EXTRACTION'],
          resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 49, maxDaily: 60 }],
        }),
        makePlanet('BB-002a', {
          fertility: 0.66,
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_AGRICULTURE'],
        }),
        makePlanet('BB-002b', {
          cogcStatus: 'ACTIVE',
          cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        }),
      ];
      const planetEnvs: Record<string, PlanetEnvironment> = {
        'AA-001a': {
          surface: true,
          gravity: 1,
          pressure: 1,
          temperature: -50,
          resources: [],
          cogcPrograms: [
            {
              ProgramType: 'ADVERTISING_MANUFACTURING',
              StartEpochMs: now - 1000,
              EndEpochMs: now + 60_000,
            },
          ],
          productionFees: [
            {
              Category: 'MANUFACTURING',
              WorkforceLevel: 'PIONEER',
              FeeAmount: 100,
              FeeCurrency: 'CIS',
            },
          ],
        },
      };
      const existingSites = [
        makeExistingSite({
          planetId: 'AA-001a',
          area: 500,
          buildings: [
            { ticker: 'CM', count: 1, area: 25 },
            { ticker: 'PP1', count: 10, area: 19 },
            { ticker: 'HB1', count: 3, area: 10 },
          ],
          cogcIndustries: ['MANUFACTURING'],
        }),
        makeExistingSite({
          planetId: 'AA-001b',
          area: 500,
          buildings: [{ ticker: 'CM', count: 1, area: 25 }],
          resources: ['FEO'],
        }),
        makeExistingSite({
          planetId: 'BB-002a',
          area: 500,
          buildings: [{ ticker: 'CM', count: 1, area: 25 }],
          fertility: 0.66,
        }),
      ];

      const verifyMatchesDirect = (
        rec: ReturnType<typeof recommendChainPlanetsUnified>,
        opts: { marketCurrency?: string; allowAnyFeeCurrency?: boolean },
      ) => {
        for (const base of bases) {
          const picked = rec.selectedByBase.get(base.key);
          expect(picked).toBeDefined();
          const landed = rec.landedEvalByBase.get(base.key);
          expect(landed).toBeDefined();
          const direct = evaluateBaseOnPlanet({
            base,
            planet: picked!.planet,
            planetEnv: planetEnvs[picked!.planet.id],
            marketCurrency: opts.marketCurrency,
            allowAnyFeeCurrency: opts.allowAnyFeeCurrency,
            buildingByTicker: fullBldMap,
            economics: fullEcon,
            config: cfg,
            includeRealFertility: true,
            now,
          });
          expect(landed!.planetId).toBe(direct.planetId);
          expect(landed!.dailyProfit).toBeCloseTo(direct.dailyProfit, 6);
          expect(landed!.effectiveDailyProfit).toBeCloseTo(direct.effectiveDailyProfit, 6);
          expect(landed!.buildCost).toBeCloseTo(direct.buildCost, 6);
          expect(landed!.dailyRepairs).toBeCloseTo(direct.dailyRepairs, 6);
          expect(landed!.dailyProductionFee).toBeCloseTo(direct.dailyProductionFee, 6);
          expect(landed!.cogcMatched).toBe(direct.cogcMatched);
          expect(landed!.activeCogc).toEqual(direct.activeCogc);
          expect(landed!.fertilityFactor).toBeCloseTo(direct.fertilityFactor, 6);
          expect(landed!.resourceFactors).toEqual(direct.resourceFactors);
          expect(landed!.storage.cycleDays).toBeCloseTo(direct.storage.cycleDays, 6);
        }
      };

      // 1) Pure New
      const pureNew = recommendChainPlanetsUnified({
        bases,
        planets,
        planetEnvs,
        options: DEFAULT_PLANET_OPTIONS,
        economics: fullEcon,
        buildingByTicker: fullBldMap,
        config: cfg,
        marketCurrency: 'CIS',
        allowAnyFeeCurrency: false,
        now,
      });
      verifyMatchesDirect(pureNew, { marketCurrency: 'CIS', allowAnyFeeCurrency: false });

      // 2) Pure Retrofit
      const pureRetrofit = recommendChainPlanetsUnified({
        bases,
        planets,
        planetEnvs,
        existingSites,
        allowNewBases: false,
        options: DEFAULT_PLANET_OPTIONS,
        economics: fullEcon,
        buildingByTicker: fullBldMap,
        config: cfg,
        marketCurrency: 'CIS',
        allowAnyFeeCurrency: false,
        now,
      });
      verifyMatchesDirect(pureRetrofit, { marketCurrency: 'CIS', allowAnyFeeCurrency: false });
      // AA-001a has CIS production fee, so CIS fee must be reflected accurately
      expect(
        pureRetrofit.landedEvalByBase.get('ind:MANUFACTURING#1')!.dailyProductionFee,
      ).toBeGreaterThan(0);

      // 3) Hybrid (with manual pin on harsh fee planet + auto new/existing)
      const hybrid = recommendChainPlanetsUnified({
        bases,
        planets,
        planetEnvs,
        existingSites: [existingSites[0]],
        allowNewBases: true,
        options: { ...DEFAULT_PLANET_OPTIONS, anchorExchange: 'UNIVERSE' },
        economics: fullEcon,
        buildingByTicker: fullBldMap,
        config: cfg,
        allowAnyFeeCurrency: true,
        now,
      });
      verifyMatchesDirect(hybrid, { allowAnyFeeCurrency: true });
    });

    it('lazily populates O(K) per-CX sorted indices, matches brute-force top-K, and respects CoGC rotation, env overrides, owned zero-plot, and Corp HQ', () => {
      const systems = ['VH-331', 'AA-001', 'BB-002', 'ZV-307', 'UV-351', 'OT-580'];
      const planets: SearchPlanet[] = [];
      for (let i = 0; i < 180; i++) {
        const sys = systems[i % systems.length];
        planets.push(
          makePlanet(`${sys}${String.fromCharCode(97 + (i % 6))}${i}`, {
            gravity: i % 5 === 0 ? 'HIGH' : 'NORMAL',
            pressure: i % 7 === 0 ? 'LOW' : 'NORMAL',
            fertility: i % 9 === 0 ? 0.1 + (i % 5) * 0.15 : -1,
            cogcStatus: i % 3 === 0 ? 'ACTIVE' : null,
            cogcPrograms:
              i % 3 === 0
                ? [i % 6 === 0 ? 'ADVERTISING_MANUFACTURING' : 'ADVERTISING_RESOURCE_EXTRACTION']
                : [],
            hasLocalMarket: i % 4 === 0,
            hasWarehouse: false,
            plotsTotal: 50,
            plotsUsed: 10 + (i % 35),
            resources:
              i % 4 === 0
                ? [{ ticker: 'FEO', type: 'MINERAL', daily: 15 + (i % 45), maxDaily: 60 }]
                : [],
          }),
        );
      }
      // Owned zero-plot planet far away (would lose on static sortKey, must NEVER be dropped!)
      const ownedZeroPlot = makePlanet('EE-001z', {
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        plotsTotal: 10,
        plotsUsed: 10,
      });
      // Rotating CoGC planet: CHEMISTRY at t=1000 -> MANUFACTURING at t=3000
      const rotatingPlanet = makePlanet('VH-331r', {
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_CHEMISTRY', 'ADVERTISING_MANUFACTURING'],
        cogcProgramWindows: [
          { programType: 'ADVERTISING_CHEMISTRY', startEpochMs: 0, endEpochMs: 2000 },
          { programType: 'ADVERTISING_MANUFACTURING', startEpochMs: 2000, endEpochMs: 4000 },
        ],
        hasLocalMarket: true,
        hasWarehouse: true,
        plotsTotal: 60,
        plotsUsed: 0,
      });
      // Static non-CoGC planet that will be activated via liveCogcByPlanet
      const liveActivated = makePlanet('VH-331l', {
        cogcStatus: null,
        cogcPrograms: [],
        hasLocalMarket: true,
        hasWarehouse: true,
        plotsTotal: 60,
        plotsUsed: 0,
      });
      // Static barren planet made fertile via planetEnvs override
      const envFertile = makePlanet('VH-331f', {
        fertility: -1,
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_AGRICULTURE'],
        hasLocalMarket: true,
        hasWarehouse: true,
        plotsTotal: 60,
        plotsUsed: 0,
      });
      // Corp HQ planet (slightly farther, gets +15 bonus)
      const corpHqPlanet = makePlanet('AA-001q', {
        cogcStatus: 'ACTIVE',
        cogcPrograms: ['ADVERTISING_MANUFACTURING'],
        hasLocalMarket: true,
        hasWarehouse: true,
        plotsTotal: 60,
        plotsUsed: 0,
      });

      const allPlanets = [
        ...planets,
        ownedZeroPlot,
        rotatingPlanet,
        liveActivated,
        envFertile,
        corpHqPlanet,
      ];
      const poolOpts = {
        ...DEFAULT_PLANET_OPTIONS,
        anchorExchange: 'UNIVERSE' as const,
        ownedPlanetIds: ['EE-001z'],
      };
      const pool = buildIndexedPlanetPool(allPlanets, poolOpts);

      // Indices are lazily populated: empty immediately after pool build!
      expect(pool.byCogcAndCx.size).toBe(0);
      expect(pool.byTypedResourceAndCx.size).toBe(0);
      expect(pool.fertileByCx.size).toBe(0);

      // 1) CoGC query at t=1000: rotatingPlanet is CHEMISTRY (not MANUFACTURING), owned zero-plot & Corp HQ kept!
      const lookup1000 = createNormalizedPlanetLookup({ now: 1000 });
      const ctx1000 = {
        pool,
        lookup: lookup1000,
        options: poolOpts,
        corporateHqPlanetId: 'AA-001q',
      };
      const mfgReq = {
        extracts: [],
        hasFarming: false,
        cogcIndustry: 'MANUFACTURING',
      };
      const fastMfg1000 = selectTopKPlanetsForCx(pool, mfgReq, ctx1000, 'IC1', {
        limit: 8,
        preferCogc: true,
        requireCogcMatch: true,
      });
      const bruteMfg1000 = scoreTopPlanets(mfgReq, pool.allBuildable, ctx1000, ['IC1'], {
        limit: 8,
        preferCogc: true,
        requireCogcMatch: true,
      });
      expect(pool.byCogcAndCx.size).toBe(1);
      expect(fastMfg1000.map(x => x.score)).toEqual(bruteMfg1000.map(x => x.score));
      expect(fastMfg1000.some(x => x.planet.id === 'EE-001z')).toBe(true);
      expect(fastMfg1000.some(x => x.planet.id === 'AA-001q')).toBe(true);
      expect(fastMfg1000.some(x => x.planet.id === 'VH-331r')).toBe(false);

      // 2) Reused pool at t=3000: rotatingPlanet now has active MANUFACTURING CoGC and jumps to #1!
      const ctx3000 = {
        pool,
        lookup: createNormalizedPlanetLookup({
          now: 3000,
          liveCogcByPlanet: {
            'VH-331l': ['ADVERTISING_MANUFACTURING'],
            'AA-001q': [], // live-cleared CoGC must be excluded!
          },
        }),
        options: poolOpts,
        corporateHqPlanetId: 'AA-001q',
      };
      const fastMfg3000 = selectTopKPlanetsForCx(pool, mfgReq, ctx3000, 'IC1', {
        limit: 8,
        preferCogc: true,
        requireCogcMatch: true,
      });
      expect(fastMfg3000.some(x => x.planet.id === 'VH-331r')).toBe(true);
      expect(fastMfg3000.some(x => x.planet.id === 'VH-331l')).toBe(true);
      expect(fastMfg3000.some(x => x.planet.id === 'AA-001q')).toBe(false);

      // 3) Mining O(K) index matches brute-force exact scores
      const feoReq = {
        extracts: ['FEO'],
        extractTypes: { FEO: 'MINERAL' as const },
        hasFarming: false,
        cogcIndustry: 'RESOURCE_EXTRACTION',
      };
      const fastFeo = selectTopKPlanetsForCx(pool, feoReq, ctx1000, 'IC1', {
        limit: 6,
        preferCogc: false,
        requireCogcMatch: false,
      });
      const bruteFeo = scoreTopPlanets(feoReq, pool.allBuildable, ctx1000, ['IC1'], {
        limit: 6,
        preferCogc: false,
        requireCogcMatch: false,
      });
      expect(pool.byTypedResourceAndCx.size).toBe(1);
      expect(fastFeo.map(x => x.score)).toEqual(bruteFeo.map(x => x.score));

      // 4) Farming O(K) index + planetEnvs fertility override discovers VH-331f!
      const farmCtx = {
        pool,
        lookup: createNormalizedPlanetLookup({
          now: 1000,
          planetEnvs: {
            'VH-331f': {
              surface: true,
              gravity: 1,
              pressure: 1,
              temperature: 20,
              fertility: 0.99,
              resources: [],
              cogcPrograms: [
                {
                  ProgramType: 'ADVERTISING_AGRICULTURE',
                  StartEpochMs: 0,
                  EndEpochMs: 5000,
                },
              ],
            },
          },
        }),
        options: poolOpts,
      };
      const farmReq = {
        extracts: [],
        hasFarming: true,
        cogcIndustry: 'AGRICULTURE',
      };
      const fastFarm = selectTopKPlanetsForCx(pool, farmReq, farmCtx, 'IC1', {
        limit: 5,
        preferCogc: true,
        requireCogcMatch: true,
      });
      expect(pool.fertileByCx.size).toBe(1);
      expect(fastFarm[0]?.planet.id).toBe('VH-331f');
    });

    it('produces consistent UNIVERSE hybrid results across reused pools with cross-CX eval memoization', () => {
      const systems = ['VH-331', 'AA-001', 'BB-002', 'ZV-307', 'UV-351', 'OT-580'];
      const bigPlanets: SearchPlanet[] = [];
      const progs = [
        'ADVERTISING_MANUFACTURING',
        'ADVERTISING_RESOURCE_EXTRACTION',
        'ADVERTISING_AGRICULTURE',
      ];
      for (let i = 0; i < 4576; i++) {
        const sys = systems[i % systems.length];
        bigPlanets.push(
          makePlanet(`${sys}${String.fromCharCode(97 + (i % 6))}${i}`, {
            gravity: i % 5 === 0 ? 'HIGH' : 'NORMAL',
            pressure: i % 7 === 0 ? 'LOW' : 'NORMAL',
            fertility: i % 15 === 0 ? 0.4 + (i % 4) * 0.1 : -1,
            cogcStatus: i % 4 === 0 ? 'ACTIVE' : null,
            cogcPrograms: i % 4 === 0 ? [progs[i % progs.length]] : [],
            hasLocalMarket: i % 8 === 0,
            hasWarehouse: i % 10 === 0,
            resources:
              i % 5 === 0
                ? [{ ticker: 'FEO', type: 'MINERAL', daily: 25 + (i % 30), maxDaily: 60 }]
                : [],
          }),
        );
      }

      const bases = [
        makePlannedBase({
          key: 'ind:MANUFACTURING#1',
          building: pp1,
          buildingCount: 10,
          outputTicker: 'STL',
          inputs: [{ CommodityTicker: 'FEO', Amount: 5 }],
          isTerminal: true,
        }),
        makePlannedBase({
          key: 'ext:FEO#1',
          building: ext,
          buildingCount: 8,
          outputTicker: 'FEO',
          isExtraction: true,
          extractionResourceType: 'MINERAL',
          isTerminal: false,
        }),
        makePlannedBase({
          key: 'ind:AGRICULTURE#1',
          building: frm,
          buildingCount: 6,
          outputTicker: 'GRN',
          hasFarming: true,
          isTerminal: false,
        }),
      ];
      const existingSites = Array.from({ length: 12 }, (_, idx) =>
        makeExistingSite({
          planetId: bigPlanets[idx * 30].id,
          area: 500,
          buildings: [
            { ticker: 'CM', count: 1, area: 25 },
            { ticker: 'HB1', count: 3, area: 10 },
          ],
          currentDailyProfit: idx % 3 === 0 ? 5_000_000 : 10_000,
        }),
      );
      const cfg = makeBaseConfig('STL');
      const universeOpts: PlanetRecommendationOptions = {
        ...DEFAULT_PLANET_OPTIONS,
        anchorExchange: 'UNIVERSE',
      };
      const sharedPool = buildIndexedPlanetPool(bigPlanets, {
        ...universeOpts,
        existingSiteIds: existingSites.map(s => s.planetId),
        allowNewBases: true,
      });

      const first = recommendChainPlanetsUnified({
        bases,
        planets: bigPlanets,
        pool: sharedPool,
        existingSites,
        allowNewBases: true,
        options: universeOpts,
        economics: fullEcon,
        buildingByTicker: fullBldMap,
        config: cfg,
        allowAnyFeeCurrency: true,
      });
      const second = recommendChainPlanetsUnified({
        bases,
        planets: bigPlanets,
        pool: sharedPool,
        existingSites,
        allowNewBases: true,
        options: universeOpts,
        economics: fullEcon,
        buildingByTicker: fullBldMap,
        config: cfg,
        allowAnyFeeCurrency: true,
      });

      expect(first.anchorCx).toBe(second.anchorCx);
      expect(first.unmatchedBaseKeys).toEqual([]);
      expect(first.landedEvalByBase.size).toBe(bases.length);
      for (const b of bases) {
        expect(first.selectedByBase.get(b.key)?.planet.id).toBe(
          second.selectedByBase.get(b.key)?.planet.id,
        );
        const ev = first.landedEvalByBase.get(b.key)!;
        const direct = evaluateBaseOnPlanet({
          base: b,
          planet: first.selectedByBase.get(b.key)!.planet,
          buildingByTicker: fullBldMap,
          economics: fullEcon,
          config: cfg,
          allowAnyFeeCurrency: true,
          includeRealFertility: true,
        });
        expect(ev.dailyProfit).toBeCloseTo(direct.dailyProfit, 6);
        expect(ev.buildCost).toBeCloseTo(direct.buildCost, 6);
      }
    });
  });

  describe('state/export', () => {
    it('exports planned base to UserData.BasePlan and generates deterministic CBUY quotes', () => {
      const ppWithRecipes: FioBuilding = {
        ...pp1,
        Recipes: [
          {
            RecipeName: 'RAT',
            DurationMs: 6 * HOUR_MS,
            Inputs: [],
            Outputs: [{ CommodityTicker: 'RAT', Amount: 20 }],
          },
        ],
      };
      const base = makePlannedBase({
        key: 'ind:MANUFACTURING#1',
        building: ppWithRecipes,
        buildingCount: 6,
        outputTicker: 'RAT',
      });

      const exported = buildBasePlanForExport({
        base,
        planName: 'RAT Base',
        exchange: 'IC1',
        planetId: 'AA-001a',
      });
      expect(exported.name).toBe('RAT Base');
      expect(exported.planet).toBe('AA-001a');
      expect(exported.exchange).toBe('IC1');
      const exportedBuildings = exported.buildings as PlannedBuilding[];
      expect(exportedBuildings.map(b => b.ticker)).toEqual(['CM', 'PP1', 'HB1']);
      expect(exportedBuildings[1].recipes).toEqual([{ recipeIdx: 0, count: 1 }]);

      const items = buildCbuyQuoteItems(
        [{ ticker: 'FEO', dailyAmount: 10.2 }],
        [
          { ticker: 'RAT', dailyAmount: 5 },
          { ticker: 'FEO', dailyAmount: 1.5 },
        ],
        7,
      );
      expect(items).toEqual([
        { ticker: 'FEO', name: 'FEO', amount: 82 },
        { ticker: 'RAT', name: 'RAT', amount: 35 },
      ]);
      expect(hashCbuyQuote(items, 'STL', 7)).toBe(hashCbuyQuote([...items].reverse(), 'STL', 7));

      const payload = buildCbuyQuotePayload([{ ticker: 'FEO', dailyAmount: 10 }], [], 'STL', 14);
      expect(payload?.ticker).toMatch(/^STL×14d [0-9A-Z]{1,6}$/);
      expect(buildCbuyQuotePayload([], [], 'STL', 7)).toBeUndefined();
    });

    it('treats PlanetEnvironment.resources as authoritative in estimateResourceFactor with or without reqType', () => {
      const planet = makePlanet('AA-001a', {
        resources: [{ ticker: 'FEO', type: 'MINERAL', daily: 50, maxDaily: 70 }],
      });
      const detail = {
        factors: { FEO: 0.7 },
        facilities: {
          hasLocalMarket: false,
          hasCogc: false,
          hasWarehouse: false,
          hasAdm: false,
          hasShipyard: false,
        },
        savedAt: Date.now(),
      };
      const envWithoutFeo: PlanetEnvironment = {
        surface: true,
        gravity: 1,
        pressure: 1,
        temperature: 20,
        fertility: -1,
        resources: [{ ticker: 'ALO', factor: 0.5, type: 'MINERAL' }],
      };

      expect(estimateResourceFactor(planet, 'FEO', detail, undefined)).toBeCloseTo(0.7, 6);
      expect(estimateResourceFactor(planet, 'FEO', detail, envWithoutFeo)).toBeUndefined();
      expect(
        estimateResourceFactor(planet, 'FEO', detail, envWithoutFeo, 'MINERAL'),
      ).toBeUndefined();
      expect(estimateResourceFactor(planet, 'ALO', detail, envWithoutFeo)).toBeCloseTo(0.5, 6);
    });

    it('extracts positive net construction materials and aggregates global & per-base ACT packages', () => {
      // Space-separated global.name (matching xit-commands.ts /[_ ]+/g split & ACT.vue space join)
      expect(sanitizeActPackageName('  GOUCAI / AIR + CCD  ')).toBe('GOUCAI AIR + CCD');
      expect(sanitizeActPackageName('GOUCAI_CHAIN_AIR')).toBe('GOUCAI CHAIN AIR');
      expect(sanitizeActPackageName('   ', 'GOUCAI_FALLBACK')).toBe('GOUCAI FALLBACK');
      // Guard / strip reserved ACT leading tokens (GEN / EDIT) so ACT.vue never mistakes it for editor mode
      expect(sanitizeActPackageName('EDIT_AIR')).toBe('AIR');
      expect(sanitizeActPackageName('gen edit ZV-307c')).toBe('ZV-307c');
      expect(sanitizeActPackageName('GEN', 'EDIT')).toBe('GOUCAI CHAIN');

      expect(
        extractPositiveNetMaterials({
          BSE: 6,
          RDE: -48,
          INS: 0,
          MCG: 10.2,
          TRU: 6.0000001,
        }),
      ).toEqual({
        BSE: 6,
        MCG: 11,
        TRU: 6,
      });

      const entries: ChainBaseConstructionMaterialEntry[] = [
        {
          baseKey: 'base1',
          baseLabel: '制造 #1',
          planetId: 'ZV-307c',
          isRetrofit: true,
          hasEnv: true,
          netMaterials: { RDE: -48, BSE: 12, MCG: 100 },
        },
        {
          baseKey: 'base2',
          baseLabel: '电子 #1',
          planetId: 'ZV-307a',
          isRetrofit: true,
          hasEnv: true,
          netMaterials: { RDE: 30, BSE: -5, INS: 200 },
        },
        {
          baseKey: 'base3',
          baseLabel: '化工 #1',
          planetId: undefined,
          isRetrofit: false,
          hasEnv: false,
          netMaterials: { RDE: 20, MCG: 50 },
        },
      ];

      // Default: scope='all', per-base positive sum (no teleportation of reclaimed surplus across planets)
      const allPerBase = aggregateChainNetConstructionMaterials(entries);
      expect(allPerBase.baseCount).toBe(3);
      expect(allPerBase.retrofitBaseCount).toBe(2);
      expect(allPerBase.newBaseCount).toBe(1);
      expect(allPerBase.hasCrossBaseSurplus).toBe(true);
      expect(allPerBase.missingEnvLabels).toEqual(['化工 #1']);
      expect(allPerBase.materials).toEqual({
        BSE: 12,
        INS: 200,
        MCG: 150,
        RDE: 50,
      });

      // Cross-base surplus offset enabled: RDE = -48 + 30 + 20 = 2, BSE = 12 - 5 = 7
      const allOffset = aggregateChainNetConstructionMaterials(entries, {
        scope: 'all',
        offsetAcrossBases: true,
      });
      expect(allOffset.materials).toEqual({
        BSE: 7,
        INS: 200,
        MCG: 150,
        RDE: 2,
      });

      // Retrofit-only scope with cross-base offset: RDE = -48 + 30 = -18 (filtered out!), BSE = 7
      const retrofitOnlyOffset = aggregateChainNetConstructionMaterials(entries, {
        scope: 'retrofit_only',
        offsetAcrossBases: true,
      });
      expect(retrofitOnlyOffset.baseCount).toBe(2);
      expect(retrofitOnlyOffset.newBaseCount).toBe(0);
      expect(retrofitOnlyOffset.missingEnvLabels).toEqual([]);
      expect(retrofitOnlyOffset.materials).toEqual({
        BSE: 7,
        INS: 200,
        MCG: 100,
      });

      // Simulate xit-commands.ts:22 (/^XIT / stripped -> split /[_ ]+/g) + ACT.vue:11-20 lookup
      const assertActCommandRoundTrip = (pkgName: string) => {
        const bufferCmd = formatActBufferCommand(pkgName);
        expect(bufferCmd).toBe(`XIT ACT_${pkgName.split(' ').join('_')}`);
        const cmd = bufferCmd.replace(/^XIT\s+/i, '');
        const tokens = cmd.split(/[_ ]+/g);
        const firstArg = tokens[1]?.toLowerCase();
        expect(firstArg).not.toBe('gen');
        expect(firstArg).not.toBe('edit');
        expect(tokens.slice(1).join(' ')).toBe(pkgName);
      };

      // ACT package payload (with transfer & fallback exchange for UNIVERSE)
      const pkg = buildConstructionActPackage({
        packageName: 'GOUCAI_CHAIN_AIR',
        exchange: 'UNIVERSE',
        useCXInv: true,
        materials: { BSE: 12, RDE: -5 },
      });
      expect(pkg.global.name).toBe('GOUCAI CHAIN AIR');
      assertActCommandRoundTrip(pkg.global.name);
      expect(pkg.groups).toEqual([
        {
          type: 'Manual',
          name: 'Construction',
          materials: { BSE: 12 },
        },
      ]);
      expect(pkg.actions).toHaveLength(2);
      expect(pkg.actions[0]).toMatchObject({
        type: 'CX Buy',
        exchange: 'IC1',
        useCXInv: true,
      });
      expect(pkg.actions[1]).toMatchObject({
        type: 'MTRA',
        origin: 'Hortus Station Warehouse',
      });

      // ACT package without transfer step
      const pkgBuyOnly = buildConstructionActPackage({
        packageName: 'GOUCAI ZV-307c',
        exchange: 'AI1',
        useCXInv: false,
        includeTransfer: false,
        materials: { MCG: 100 },
      });
      expect(pkgBuyOnly.global.name).toBe('GOUCAI ZV-307c');
      assertActCommandRoundTrip(pkgBuyOnly.global.name);
      expect(pkgBuyOnly.actions).toHaveLength(1);
      expect(pkgBuyOnly.actions[0]).toMatchObject({
        type: 'CX Buy',
        exchange: 'AI1',
        useCXInv: false,
      });

      // Reserved leading token package name still round-trips in execute mode (not editor mode)
      const pkgReserved = buildConstructionActPackage({
        packageName: 'EDIT_GEN_ZV-307c',
        exchange: 'IC1',
        useCXInv: true,
        materials: { BSE: 4 },
      });
      expect(pkgReserved.global.name).toBe('ZV-307c');
      assertActCommandRoundTrip(pkgReserved.global.name);
    });
  });
});
