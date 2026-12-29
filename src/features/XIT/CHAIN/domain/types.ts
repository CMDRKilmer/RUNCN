import type { FioBuilding, FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';
import type { WfTier } from '@src/features/XIT/PLAN/plan-housing';
import type { PlanCompanyHq } from '@src/features/XIT/PLAN/plan-production';
import type { PlanetDetail, SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import type { ExchangeCode } from '@src/features/XIT/PSEARCH/psearch-jumps';

export const MAX_BASE_AREA = 500;
export const CORE_MODULE_AREA_FALLBACK = 25;
export const STO_AREA_FALLBACK = 25;
export const DEFAULT_BASE_STORAGE = { weight: 1500, volume: 1500 } as const;
export const STO_STORAGE_CAPACITY = { weight: 5000, volume: 5000 } as const;
export const DEFAULT_MIN_AVG_BASE_PROFIT = 100_000;
export const DEFAULT_MIN_SINGLE_BASE_PROFIT = 50_000;
export const DEFAULT_MIN_STORAGE_DAYS = 7;
export const DEFAULT_EXTRACTION_FACTOR = 0.5;
export const DEFAULT_EXPERTS = 5;
export const DEFAULT_MAX_SURPLUS_MARKET_SHARE = 0.5;
export const DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE = 0.2;
export const MAX_FREE_STO_CYCLE_DAYS = 30;
export const MAX_AUTO_STO = 8;
export const DEFAULT_CHAIN_QUEUE_SLOTS = 20;

export type ChainOptimizeMode = 'profit' | 'output';
export type ChainPlanMode = 'new' | 'retrofit';
export type ChainPriceMode = 'DEFAULT' | 'VWAP7D' | 'VWAP30D' | 'AVG' | 'ASK' | 'BID' | 'ASK_BID';
export type ExtractableResourceType = 'MINERAL' | 'LIQUID' | 'GASEOUS';
export type ExtractableResourceMap = ReadonlyMap<
  string,
  | ExtractableResourceType
  | readonly ExtractableResourceType[]
  | ReadonlySet<ExtractableResourceType>
>;
export type ChainMarketStatus = 'ok' | 'tight' | 'overload' | 'unknown';
export type ChainNodeStatus =
  | 'produced'
  | 'bought_low_profit'
  | 'bought_small_demand'
  | 'bought_negative'
  | 'bought_no_recipe'
  | 'bought_no_planet'
  | 'bought_manual'
  | 'bought_unpriced'
  | 'bought_base_limit';

export type ChainDiagnosticCode =
  | 'area_exceeded'
  | 'housing_insufficient'
  | 'experts_exceeded'
  | 'missing_building_data'
  | 'missing_planet_env'
  | 'retrofit_area_exceeded'
  | 'retrofit_permits_exceeded'
  | 'missing_resource'
  | 'resource_type_mismatch'
  | 'planet_infertile'
  | 'cogc_mismatch'
  | 'cogc_none'
  | 'base_limit_exceeded'
  | 'base_limit_pruned'
  | 'unmatched_bases'
  | 'no_matching_planet'
  | 'cycle_detected'
  | 'unpriced_materials'
  | 'market_overload'
  | 'retrofit_avg_profit_below_baseline';

export interface ChainDiagnostic {
  code: ChainDiagnosticCode;
  params?: Record<string, string | number>;
}

export type RecipeRef =
  | {
      kind: 'extraction';
      buildingTicker: string;
      resourceTicker: string;
    }
  | {
      kind: 'production';
      buildingTicker: string;
      recipeIdx: number;
      outputTicker: string;
    };

export interface BasePackingConstraints {
  maxArea: number;
  existingSite?: ChainExistingSite;
  fixedCogc?: string;
  permitBaseline: number;
}

export interface TargetBuildingCount {
  ticker: string;
  count: number;
}

export interface ChainNodeOverride {
  mode: 'auto' | 'buy' | 'produce';
  recipeId?: string;
}
export interface ChainManualProductionLine {
  optionId: string;
  ratio: number;
}
export interface ChainManualProductionGroup {
  buildingTicker: string;
  count: number;
  lines: readonly ChainManualProductionLine[];
}
export interface ChainBaseManualEdit {
  productionGroups?: readonly ChainManualProductionGroup[];
  buildingCounts?: Readonly<Record<string, number>>;
  recipeRatios?: Readonly<Record<string, number>>;
  housingCounts?: Readonly<Record<string, number>>;
  stoCount?: number;
  cogcIndustry?: string;
  experts?: Readonly<Record<string, number>>;
}
export interface ChainBaseSiteSpec {
  planetId: string;
  fertility?: number;
  resourceFactors: Readonly<Record<string, number>>;
  resourceTypes?: Readonly<Record<string, ExtractableResourceType>>;
  cogcIndustries?: readonly string[];
  hasCorporateHq?: boolean;
  /** 可选面积上限（如既有改造基地当前面积；缺省按 MAX_BASE_AREA 计算）。 */
  maxArea?: number;
}
export interface ChainPlanetConstraints {
  hasResource?(ticker: string, resourceType?: ExtractableResourceType): boolean;
  hasFertilePlanet?(): boolean;
  hasCogcProgram?(programType: string): boolean;
  resolveSite(req: {
    extractsResources: readonly string[];
    resourceTypes?: Readonly<Record<string, ExtractableResourceType>>;
    hasFarming: boolean;
    cogcIndustry?: string;
    baseKey?: string;
  }): ChainBaseSiteSpec | undefined;
}
export interface ChainTerminalTarget {
  ticker: string;
  baseCount?: number;
  dailyOutput?: number;
  recipeId?: string;
}
export interface ChainConfig {
  targetTicker: string;
  targetDailyOutput?: number;
  targets?: readonly ChainTerminalTarget[];
  mode: ChainOptimizeMode;
  /** 规划模式：new = 从零规划（默认），retrofit = 基于选中的现有基地改造（过渡期保留兼容） */
  planMode?: ChainPlanMode;
  /** 参与统一规划的现有基地 ID 列表（空表示纯新规划）。 */
  existingSiteIds?: readonly string[];
  /** 是否允许自动新建基地补齐（默认 true；false 且 existingSiteIds 非空时为纯改造模式）。 */
  allowNewBases?: boolean;
  /** 是否允许既有基地扩地至 500m²（默认 false，按现有面积装箱）。 */
  allowExpandExisting?: boolean;
  /** 规划器基地数上限约束（例如纯改造模式下自动注入 existingSiteIds.length）。 */
  maxBaseBudget?: number;
  minAvgBaseProfit: number;
  minSingleBaseProfit?: number;
  maxSurplusMarketShare?: number;
  /** 非终端开采物料需求量低于满编基地日产量的该比例时，直接外购而不建基地 */
  minSelfProduceFullBaseShare?: number;
  baseStorageWeight: number;
  baseStorageVolume: number;
  minStorageDays: number;
  fillLeftoverWithSto: boolean;
  extractionFactor: number;
  /** 建筑平均状况系数（0–1，默认 1）：FIN 的产线效率包含建筑状况，规划新基地默认 100%。 */
  buildingCondition?: number;
  agricultureFertility?: number;
  companyHq?: PlanCompanyHq;
  /** 全链方案新增许可证总数覆盖（未指定时新基地模式默认 1、改造模式默认 0；规划器会自动按整套方案新增许可收敛）。 */
  companyHqAddedPermits?: number;
  corporateHq?: boolean;
  corporateHqPlanetId?: string;
  defaultExperts: number;
  allowMiningMerge: boolean;
  /** 同厂优先：开启后仅合并相同建筑或存在垂直上下游关系的产线，不把无关建筑混建到同一基地（可能增加基地数）。 */
  preferDedicatedBuildings?: boolean;
  queueSlots: number;
  overrides: Readonly<Record<string, ChainNodeOverride>>;
  stoOverrides: Readonly<Record<string, number>>;
  baseEdits?: Readonly<Record<string, ChainBaseManualEdit>>;
}
export interface ChainMaterialInfo {
  weight: number;
  volume: number;
}
export interface ChainMarketLiquidity {
  dailyTraded7D?: number;
  dailyTraded30D?: number;
  dailyMarketVolume?: number;
  orderBookDemand?: number;
  orderBookSupply?: number;
  hasMmBuy?: boolean;
}
export interface ChainEconomics {
  getBuyPrice(ticker: string): number | undefined;
  getSellPrice(ticker: string): number | undefined;
  getMaterialMass(ticker: string): ChainMaterialInfo | undefined;
  getMarketLiquidity?(ticker: string): ChainMarketLiquidity | undefined;
}
export interface ChainRecipeOption {
  id: string;
  outputTicker: string;
  building: FioBuilding;
  recipe: FioRecipe;
  recipeIdx: number;
  isExtraction: boolean;
  extractionResourceType?: ExtractableResourceType;
  expertise: string;
  netOutput: number;
  isMultiOutput: boolean;
  isByproduct: boolean;
  primaryOutputTicker: string;
  outputValueShare: number;
  consumesRawResources: string[];
}
export interface ChainRecipeBenchmark {
  option: ChainRecipeOption;
  dailyOutputPerBuilding: number;
  fullBaseBuildings: number;
  fullBaseDailyOutput: number;
  fullBaseDailyProfit: number;
  attributedDailyProfit: number;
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
  workforceConsumption: Record<string, number>;
  revenue: number;
  grossRevenue?: number;
  materialCost: number;
  workforceCost: number;
  dailyRepairs: number;
  dailyProfit: number;
  finDailyProfit?: number;
  buildCost: number;
  paybackDays: number | undefined;
  netFlows: Map<string, number>;
  storage: ChainStorageSummary;
  extractsResources: string[];
  extractResourceTypes?: Record<string, ExtractableResourceType>;
  plannedResourceFactors: Record<string, number>;
  hasFarming: boolean;
  plannedFertility?: number;
  hasCorporateHq?: boolean;
  isTerminal?: boolean;
  isVerticalLine?: boolean;
  isManuallyEdited?: boolean;
  editWarnings?: string[];
  unabsorbableSurplusValue?: number;
  producedTickers: string[];
}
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
  dailyMarketVolume?: number;
  surplusMarketShare?: number;
  surplusMarketStatus?: ChainMarketStatus;
  baseKeys: string[];
}
export interface ChainFlowEntry {
  ticker: string;
  dailyAmount: number;
  unitPrice: number;
  dailyValue: number;
  grossDailyValue?: number;
  absorbableAmount?: number;
  unabsorbableAmount?: number;
  dailyMarketVolume?: number;
  orderBookDepth?: number;
  marketShare?: number;
  hasMmBuy?: boolean;
  marketStatus?: ChainMarketStatus;
  isTerminalSale?: boolean;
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
  targetDailyOutputs?: Record<string, number>;
  totalDailyProfit: number;
  avgBaseProfit: number;
  minBaseProfit: number;
  meetsProfitThreshold: boolean;
  minStorageCycleDays: number;
}
export interface ChainPlanResult {
  targetTicker: string;
  targetTickers: string[];
  targetDailyOutputs: Record<string, number>;
  bases: ChainPlannedBase[];
  nodes: ChainNodeResult[];
  alternatives: ChainRouteSummary[];
  selectedRouteId: string;
  targetDailyOutput: number;
  totalDailyProfit: number;
  avgBaseProfit: number;
  minBaseProfit: number;
  meetsProfitThreshold: boolean;
  meetsSingleBaseProfitThreshold: boolean;
  totalBuildCost: number;
  paybackDays: number | undefined;
  minStorageCycleDays: number;
  /** 规划器计算公司总部加成时采用的整套方案新增许可证总数。 */
  plannedAddedPermits?: number;
  netPurchases: ChainFlowEntry[];
  workforcePurchases: ChainFlowEntry[];
  netSales: ChainFlowEntry[];
  marketWarnings: ChainFlowEntry[];
  unpricedTickers: string[];
  cyclesDetected: string[];
  diagnostics?: ChainDiagnostic[];
}
export interface PlanetRecommendationOptions {
  anchorExchange: ExchangeCode | 'UNIVERSE';
  maxCxJumps?: number;
  normalEnvOnly: boolean;
  allowGasPlanets: boolean;
  requireUnemployedWorkforce: boolean;
  includeRealFertility: boolean;
  /** 玩家已有基地的星球 ID：即使没有空余地块，也要保留在推荐候选里供选择。 */
  ownedPlanetIds?: readonly string[];
  /** 改造模式选中的现有基地星球 ID：强制保留在候选池，并在选星时优先匹配现有基地。 */
  retrofitPlanetIds?: readonly string[];
}
export interface ChainPlanetCandidate {
  planet: SearchPlanet;
  detail?: PlanetDetail;
  cxCode: ExchangeCode;
  cxJumps: number | undefined;
  chainAvgJumps: number | undefined;
  /** 距最近终端基地所在星系的跳数；终端基地本身尚未有已选终端时为 undefined。 */
  terminalJumps?: number;
  freePlots: number;
  cogcMatched: boolean;
  cogcActive: boolean;
  /** 该星当前实际生效的 CoGC 代码（无环境数据时回退到索引时间窗）。 */
  activeCogc: string[];
  /** 改造模式：该候选是否为选中的现有基地星球。 */
  isExistingSite?: boolean;
  /** 是否为手动输入/指定的星球。 */
  isManualSelection?: boolean;
  envTags: string[];
  isNormalEnv: boolean;
  fertilityPercent: number | undefined;
  resourceFactors: Record<string, number>;
  missingResources: string[];
  warnings: string[];
  score: number;
}

export interface ChainRetrofitPlatform {
  id: string;
  ticker: string;
  moduleType: string;
  area: number;
  condition: number;
  reclaimableMaterials: Readonly<Record<string, number>>;
}

export interface ChainRetrofitBuilding {
  ticker: string;
  moduleType: string;
  count: number;
  area: number;
  avgCondition: number;
  platforms: readonly ChainRetrofitPlatform[];
}

export interface ChainExistingSite {
  siteId: string;
  planetId: string;
  planetName?: string;
  area: number;
  usedArea: number;
  investedPermits: number;
  maximumPermits: number;
  buildings: readonly ChainRetrofitBuilding[];
  cogcIndustries: readonly string[];
  fertility?: number;
  resources: readonly string[];
  resourceTypes?: Readonly<Record<string, readonly ExtractableResourceType[]>>;
  /** 改造前当前日利润（XIT FIN 口径；闲置/无产线站点为 0）。 */
  currentDailyProfit?: number;
}

export interface ChainRetrofitBuildingDiff {
  ticker: string;
  existingCount: number;
  targetCount: number;
  keepCount: number;
  demolishCount: number;
  buildCount: number;
}

export interface ChainRetrofitMaterialSummary {
  build: Readonly<Record<string, number>>;
  reclaim: Readonly<Record<string, number>>;
  net: Readonly<Record<string, number>>;
}

export interface ChainBaseRetrofitPlan {
  planetId: string;
  isNewBase: boolean;
  existing?: ChainExistingSite;
  buildings: readonly ChainRetrofitBuildingDiff[];
  demolishedPlatformIds: readonly string[];
  materials: ChainRetrofitMaterialSummary;
  existingArea: number;
  existingUsedArea: number;
  targetArea: number;
  existingPermits: number;
  targetPermits: number;
  addedPermits: number;
  warnings: string[];
}
export interface ChainProductionFeeDetail {
  currency: string;
  dailyAmount: number;
}
export interface ChainBaseRealEvaluation {
  planetId: string;
  revenue: number;
  materialCost: number;
  workforceCost: number;
  dailyProfit: number;
  effectiveDailyProfit: number;
  unabsorbableSurplusValue?: number;
  margin: number;
  profitPerArea: number | undefined;
  profitDelta: number;
  dailyProductionFee: number;
  productionFees: ChainProductionFeeDetail[];
  dailyRepairs: number;
  buildCost: number;
  buildCostDelta: number;
  paybackDays: number | undefined;
  netFlows: Map<string, number>;
  storage: ChainStorageSummary;
  resourceFactors: Record<string, number>;
  usedRealFactors: boolean;
  fertilityFactor: number;
  cogcMatched: boolean;
  /** 落星后星球当前实际生效的 CoGC 代码列表。 */
  activeCogc?: string[];
  corporateHqActive?: boolean;
  /** 落星后按真实 CoGC/星球条件折算的各产线日净产（key: 配方 option id）。 */
  lineOutputs?: Record<string, number>;
}
