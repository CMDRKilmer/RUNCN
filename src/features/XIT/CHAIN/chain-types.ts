import type { FioBuilding, FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';
import type { WfTier } from '@src/features/XIT/PLAN/plan-housing';
import type { PlanCompanyHq } from '@src/features/XIT/PLAN/plan-production';
import type { PlanetDetail, SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import type { ExchangeCode } from '@src/features/XIT/PSEARCH/psearch-jumps';

export const MAX_BASE_AREA = 500;
export const CORE_MODULE_AREA_FALLBACK = 25;
export const STO_AREA_FALLBACK = 25;
export const DEFAULT_BASE_STORAGE = { weight: 2500, volume: 2500 } as const;
export const STO_STORAGE_CAPACITY = { weight: 5000, volume: 5000 } as const;
export const DEFAULT_MIN_AVG_BASE_PROFIT = 100_000;
export const DEFAULT_MIN_STORAGE_DAYS = 7;
export const DEFAULT_EXTRACTION_FACTOR = 0.5;
export const DEFAULT_EXPERTS = 0;
export const MAX_FREE_STO_CYCLE_DAYS = 30;
export const DEFAULT_CHAIN_QUEUE_SLOTS = 20;

export type ChainOptimizeMode = 'profit' | 'output';
export type ChainPriceMode = 'DEFAULT' | 'VWAP7D' | 'VWAP30D' | 'AVG' | 'ASK' | 'BID' | 'ASK_BID';
export type ExtractableResourceType = 'MINERAL' | 'LIQUID' | 'GASEOUS';

export interface ChainNodeOverride {
  mode: 'auto' | 'buy' | 'produce';
  recipeId?: string;
}

export interface ChainConfig {
  targetTicker: string;
  /** 留空时按终产物填满 1 座单许可基地作为起点。 */
  targetDailyOutput?: number;
  mode: ChainOptimizeMode;
  minAvgBaseProfit: number;
  baseStorageWeight: number;
  baseStorageVolume: number;
  minStorageDays: number;
  fillLeftoverWithSto: boolean;
  extractionFactor: number;
  /** 农业（FRM/ORC）采用的原始肥力值（来自推荐星球）；undefined 表示按 100% 基准计算。 */
  agricultureFertility?: number;
  /** 公司总部阵营效率加成（复用 XIT BPLAN 的 usePlanCompanyHq，与 BPLAN 保持一致）。 */
  companyHq?: PlanCompanyHq;
  /** 集团总部效率加成 (+10%)。 */
  corporateHq?: boolean;
  defaultExperts: number;
  allowMiningMerge: boolean;
  queueSlots: number;
  overrides: Readonly<Record<string, ChainNodeOverride>>;
  stoOverrides: Readonly<Record<string, number>>;
}

export interface ChainMaterialInfo {
  weight: number;
  volume: number;
}

export interface ChainEconomics {
  getBuyPrice(ticker: string): number | undefined;
  getSellPrice(ticker: string): number | undefined;
  getMaterialMass(ticker: string): ChainMaterialInfo | undefined;
}

export interface ChainRecipeOption {
  id: string;
  outputTicker: string;
  building: FioBuilding;
  recipe: FioRecipe;
  /** 对应 FioBuilding.Recipes 中的索引；开采虚拟配方为 -1。 */
  recipeIdx: number;
  isExtraction: boolean;
  extractionResourceType?: ExtractableResourceType;
  expertise: string;
  netOutput: number;
  /** 本配方直接消耗的可开采原矿/原液/原气代码列表。 */
  consumesRawResources: string[];
}

export interface ChainRecipeBenchmark {
  option: ChainRecipeOption;
  dailyOutputPerBuilding: number;
  fullBaseBuildings: number;
  fullBaseDailyOutput: number;
  fullBaseDailyProfit: number;
  fullBaseArea: number;
  fullBaseStoCount: number;
  profitPerArea: number;
  outputPerArea: number;
  unpricedTickers: string[];
}

export interface ChainStorageSummary {
  capacityWeight: number;
  capacityVolume: number;
  importWeight: number;
  importVolume: number;
  exportWeight: number;
  exportVolume: number;
  cycleDays: number;
  fillDays: number;
  cycleLimiting: 't' | 'm³';
  fillLimiting: 't' | 'm³';
  stoCount: number;
  meetsTargetCycle: boolean;
}

export interface ChainBaseRecipeLine {
  option: ChainRecipeOption;
  /** 该建筑上分配给本配方的等效建筑占比或批次数。 */
  dailyBatches: number;
  dailyNetOutput: number;
  requiredDailyOutput: number;
  orderShare: number;
}

export interface ChainBaseProductionGroup {
  building: FioBuilding;
  count: number;
  efficiency: number;
  fertilityFactor: number;
  lines: ChainBaseRecipeLine[];
}

export interface ChainPlannedBase {
  key: string;
  index: number;
  label: string;
  industry: string;
  industries: string[];
  isHybridMining: boolean;
  cogcIndustry: string;
  experts: Record<string, number>;
  area: number;
  maxArea: number;
  production: ChainBaseProductionGroup[];
  housing: { ticker: string; count: number; area: number }[];
  stoCount: number;
  stoArea: number;
  requiredWorkforce: Record<WfTier, number>;
  providedWorkforce: Record<WfTier, number>;
  billedWorkforce: Record<string, number>;
  revenue: number;
  materialCost: number;
  workforceCost: number;
  dailyRepairs: number;
  dailyProfit: number;
  buildCost: number;
  paybackDays: number | undefined;
  /** 正值 = 对外净产出（可供给下游或外销），负值 = 对外净消耗（原料 + 人口消耗品）。 */
  netFlows: Map<string, number>;
  storage: ChainStorageSummary;
  extractsResources: string[];
  hasFarming: boolean;
  producedTickers: string[];
}

export type ChainNodeStatus =
  | 'produced'
  | 'bought_low_profit'
  | 'bought_negative'
  | 'bought_no_recipe'
  | 'bought_manual'
  | 'bought_unpriced';

export interface ChainNodeResult {
  ticker: string;
  depth: number;
  status: ChainNodeStatus;
  selectedRecipeId?: string;
  selectedBuilding?: string;
  selectedRecipeName?: string;
  candidates: ChainRecipeBenchmark[];
  dailyDemand: number;
  dailyProduced: number;
  dailySurplus: number;
  dailyBought: number;
  baseKeys: string[];
}

export interface ChainFlowEntry {
  ticker: string;
  dailyAmount: number;
  unitPrice: number;
  dailyValue: number;
  dailyWeight: number;
  dailyVolume: number;
  isWorkforce: boolean;
}

export interface ChainRouteSummary {
  id: string;
  label: string;
  recipeMap: Record<string, string>;
  baseCount: number;
  targetDailyOutput: number;
  totalDailyProfit: number;
  avgBaseProfit: number;
  meetsProfitThreshold: boolean;
  minStorageCycleDays: number;
}

export interface ChainPlanResult {
  targetTicker: string;
  bases: ChainPlannedBase[];
  nodes: ChainNodeResult[];
  alternatives: ChainRouteSummary[];
  selectedRouteId: string;
  targetDailyOutput: number;
  totalDailyProfit: number;
  avgBaseProfit: number;
  meetsProfitThreshold: boolean;
  totalBuildCost: number;
  paybackDays: number | undefined;
  minStorageCycleDays: number;
  netPurchases: ChainFlowEntry[];
  workforcePurchases: ChainFlowEntry[];
  netSales: ChainFlowEntry[];
  unpricedTickers: string[];
  cyclesDetected: string[];
}

export interface PlanetRecommendationOptions {
  anchorExchange: ExchangeCode | 'UNIVERSE';
  maxCxJumps?: number;
  normalEnvOnly: boolean;
  allowGasPlanets: boolean;
  requireUnemployedWorkforce: boolean;
  includeRealFertility: boolean;
}

export interface ChainPlanetCandidate {
  planet: SearchPlanet;
  detail?: PlanetDetail;
  cxCode: ExchangeCode;
  cxJumps: number | undefined;
  chainAvgJumps: number | undefined;
  freePlots: number;
  cogcMatched: boolean;
  cogcActive: boolean;
  envTags: string[];
  isNormalEnv: boolean;
  fertilityPercent: number | undefined;
  resourceFactors: Record<string, number>;
  missingResources: string[];
  warnings: string[];
  score: number;
}

export interface ChainBaseRealEvaluation {
  planetId: string;
  dailyProfit: number;
  profitDelta: number;
  dailyProductionFee: number;
  buildCost: number;
  buildCostDelta: number;
  paybackDays: number | undefined;
  storage: ChainStorageSummary;
  resourceFactors: Record<string, number>;
  usedRealFactors: boolean;
  fertilityFactor: number;
  cogcMatched: boolean;
}
