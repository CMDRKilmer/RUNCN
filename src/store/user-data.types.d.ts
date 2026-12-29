declare namespace UserData {
  type TimeFormat = 'DEFAULT' | '24H' | '12H';

  type CurrencyPreset = 'DEFAULT' | 'AIC' | 'CIS' | 'ICA' | 'NCC' | 'CUSTOM';
  type CurrencyPosition = 'BEFORE' | 'AFTER';
  type CurrencySpacing = 'HAS_SPACE' | 'NO_SPACE';

  type PricingMethod = 'ASK' | 'BID' | 'AVG' | 'VWAP7D' | 'VWAP30D' | 'DEFAULT' | string;

  interface StoreSortingData {
    modes: SortingMode[];
    active?: string;
    cat?: boolean;
    reverse?: boolean;
  }

  interface SortingMode {
    label: string;
    categories: SortingModeCategory[];
    burn: boolean;
    zero: boolean;
  }

  interface SortingModeCategory {
    name: string;
    materials: string[];
  }

  type TileState = Record<string, unknown>;

  interface Note {
    id: string;
    name: string;
    text: string;
  }

  interface SystemMessages {
    chat: string;
    hideJoined: boolean;
    hideDeleted: boolean;
  }

  interface ActionPackageData {
    groups: MaterialGroupData[];
    actions: ActionData[];
    global: {
      name: string;
    };
    // 一次性操作包：执行成功后自动从列表删除。
    autoDelete?: boolean;
  }

  interface CartItem {
    ticker: string;
    amount: number;
  }

  interface ShoppingCartData {
    name: string;
    exchange: string;
    items: CartItem[];
  }

  type MaterialGroupType = 'Manual' | 'Resupply' | 'Repair';

  interface MaterialGroupData {
    type: MaterialGroupType;
    name?: string;
    days?: number | string;
    advanceDays?: number | string;
    planet?: string;
    useBaseInv?: boolean;
    limitToStorage?: boolean;
    cargoWeight?: number;
    cargoVolume?: number;
    materials?: Record<string, number>;
    exclusions?: string[];
    consumablesOnly?: boolean;
    includeConsumables?: boolean;
    includeInputs?: boolean;
  }

  type ActionType =
    | 'CX Buy'
    | 'MTRA'
    | 'Refuel'
    | 'OPEN SFC'
    | 'DEPART'
    | 'BRA Repair'
    | 'CX Sell'
    | 'Verify Ship Cargo';

  interface ActionData {
    type: ActionType;

    name?: string;
    group?: string;

    allowUnfilled?: boolean;
    buyPartial?: boolean;
    exchange?: string;
    useCXInv?: boolean;
    // 已分配给装船的仓库库存，不能再抵扣采购量。
    cxInvReserve?: Record<string, number>;
    priceLimits?: Record<string, number>;

    origin?: string;
    dest?: string;
    // 从选择器仅列出飞船货舱（如卸货包的「从」）。
    originType?: 'SHIP_STORE';

    buyMissingFuel?: boolean;

    destination?: string;
    shipSourceAction?: string;
    // DEPART 专用：要自动发船的飞船注册号。
    registration?: string;

    // BRA Repair 专用。
    base?: string;
    threshold?: number;

    // CX Sell 专用。
    ticker?: string;
    amount?: number;
    /** LIMIT=挂单售卖（压至卖价第 rank 名）；FILL=填单售卖（按买一价立即成交）。 */
    sellMode?: 'LIMIT' | 'FILL';
    /** 挂单排名（1=卖价第一名，默认 1）：压过第 rank 名卖价一档。 */
    rank?: number;

    // Verify Ship Cargo 专用：要确认已离开船舱的飞船注册号。
    registration?: string;
    // Verify Ship Cargo 专用：ticker → 期望剩余 ≤ N（无数量约束时仅校验存在性）。
    verifyRemaining?: Record<string, number>;
  }

  type TriggerMode = 'CONFIRM' | 'AUTO' | 'MANUAL';

  type TriggerEventType =
    'FLIGHT_ENDED' | 'SUPPLIES_LOW' | 'PRODUCTION_FINISHED' | 'BUILDING_CONDITION' | 'INTERVAL';

  type TriggerEventData =
    | { type: 'FLIGHT_ENDED'; ship?: string; planet?: string }
    | { type: 'SUPPLIES_LOW'; planet?: string }
    | { type: 'PRODUCTION_FINISHED'; planet?: string }
    | { type: 'BUILDING_CONDITION'; planet: string; belowPct: number }
    | { type: 'INTERVAL' };

  interface TriggerData {
    id: string;
    name: string;
    enabled: boolean;
    event: TriggerEventData;
    /** 目标操作包名称。 */
    packageName: string;
    mode: TriggerMode;
    /** 触发冷却（分钟）；INTERVAL 源同时作为周期。 */
    cooldownMin: number;
    createdAt: number;
    lastRun?: number;
    runCount?: number;
    /** 最近一次触发异常（如目标操作包缺失）。 */
    lastResult?: string;
    /** 一次性触发器：其操作包执行成功后自动删除（FLEET 到港卸货）。 */
    autoDelete?: boolean;
  }

  interface TaskList {
    id: string;
    name: string;
    tasks: Task[];
  }

  interface Task {
    id: string;
    type: TaskType;
    completed?: boolean;
    text?: string;
    dueDate?: number;
    recurring?: number;
    planet?: string;
    days?: number;
    buildingAge?: number;
    subtasks?: Task[];
  }

  type TaskType = 'Text' | 'Resupply' | 'Repair';

  interface CommandList {
    id: string;
    name: string;
    commands: Command[];
  }

  interface Command {
    id: string;
    label: string;
    command: string;
  }

  type ExchangeChartType = 'SMOOTH' | 'ALIGNED' | 'RAW';

  interface BasePlan {
    id: string;
    name: string;
    savedAt: number;
    planet: string;
    permits: number;
    exchange: string;
    buildings: unknown[];
    experts: Record<string, number>;
    cogcIndustry: string;
    corporateHq?: boolean;
    customInputPrices: Record<string, number>;
    customOutputPrices: Record<string, number>;
    customWfPrices: Record<string, number>;
  }

  interface ChainPlanTarget {
    ticker: string;
    mode: 'bases' | 'output';
    baseCount: number;
    dailyOutput?: number;
  }

  interface ChainSavedNodeOverride {
    mode: 'auto' | 'buy' | 'produce';
    recipeId?: string;
  }

  interface ChainSavedConfig {
    mode: 'profit' | 'output';
    exchange: string;
    priceMode: string;
    minAvg: number;
    minSingle: number;
    mktShare: string;
    minDays: number;
    minSelfShare: number;
    buildingCondition: number;
    fillSto: boolean;
    mergeMine: boolean;
    preferDedicatedBuildings: boolean;
    useHq: boolean;
    useCorpHq: boolean;
    corpHqPlanet: string;
    maxJumps?: number;
    normalOnly: boolean;
    allowGas: boolean;
    reqUnemp: boolean;
  }

  interface ChainSavedBaseOverride {
    stoCount?: number;
    manualPlanetId?: string;
    edit?: unknown;
  }

  interface ChainPlan {
    id: string;
    name: string;
    savedAt: number;
    targets: ChainPlanTarget[];

    // v2 统一模型字段
    version?: 2;
    config?: ChainSavedConfig;
    existingSiteIds?: string[];
    allowNewBases?: boolean;
    allowExpandExisting?: boolean;
    selectedRouteId?: string;
    nodeOverrides?: Record<string, ChainSavedNodeOverride>;
    baseOverrides?: Record<string, ChainSavedBaseOverride>;

    baseCount?: number;
    summary?: string;

    // v1 遗留扁平字段（暂留以兼容旧版 CHAIN.vue，Phase 5 移除）
    /** @deprecated v1 legacy field, migrated to existingSiteIds / allowNewBases */
    planMode?: 'new' | 'retrofit';
    /** @deprecated v1 legacy field, migrated to config.mode */
    mode?: 'profit' | 'output';
    /** @deprecated v1 legacy field, migrated to config.exchange */
    exchange?: string;
    /** @deprecated v1 legacy field, migrated to config.priceMode */
    priceMode?: string;
    /** @deprecated v1 legacy field, migrated to config.minAvg */
    minAvg?: number;
    /** @deprecated v1 legacy field, migrated to config.minSingle */
    minSingle?: number;
    /** @deprecated v1 legacy field, migrated to config.mktShare */
    mktShare?: string;
    /** @deprecated v1 legacy field, migrated to config.minDays */
    minDays?: number;
    /** @deprecated v1 legacy field, migrated to config.minSelfShare */
    minSelfShare?: number;
    /** @deprecated v1 legacy field, migrated to config.buildingCondition */
    buildingCondition?: number;
    /** @deprecated v1 legacy field, migrated to config.fillSto */
    fillSto?: boolean;
    /** @deprecated v1 legacy field, migrated to config.mergeMine */
    mergeMine?: boolean;
    /** @deprecated v1 legacy field, migrated to config.preferDedicatedBuildings */
    preferDedicatedBuildings?: boolean;
    /** @deprecated v1 legacy field, migrated to config.useHq */
    useHq?: boolean;
    /** @deprecated v1 legacy field, migrated to config.useCorpHq */
    useCorpHq?: boolean;
    /** @deprecated v1 legacy field, migrated to config.corpHqPlanet */
    corpHqPlanet?: string;
    /** @deprecated v1 legacy field, migrated to config.maxJumps */
    maxJumps?: number;
    /** @deprecated v1 legacy field, migrated to config.normalOnly */
    normalOnly?: boolean;
    /** @deprecated v1 legacy field, migrated to config.allowGas */
    allowGas?: boolean;
    /** @deprecated v1 legacy field, migrated to config.reqUnemp */
    reqUnemp?: boolean;
    /** @deprecated v1 legacy field, migrated to existingSiteIds */
    selectedRetrofitIds?: string[];
    /** @deprecated v1 legacy field, migrated to nodeOverrides */
    overrides?: Record<string, ChainSavedNodeOverride>;
    /** @deprecated v1 legacy field, migrated to baseOverrides[key].stoCount */
    stoOverrides?: Record<string, number>;
    /** @deprecated v1 legacy field, migrated to baseOverrides[key].manualPlanetId */
    manualPlanets?: Record<string, string>;
    /** @deprecated v1 legacy field, migrated to baseOverrides[key].edit */
    baseEdits?: Record<string, unknown>;
  }

  type TranslationProviderId =
    | 'MICROSOFT'
    | 'GOOGLE'
    | 'DEEP'
    | 'HUGGINGFACE'
    | 'CUSTOM'
    | 'DEEPSEEK'
    | 'MINIMAX'
    | 'ZHIPU'
    | 'QWEN'
    | 'MOONSHOT'
    | 'ERNIE'
    | 'HUNYUAN'
    | 'LINGYI'
    | 'STEPFUN'
    | 'OPENAI_LLM'
    | 'ANTHROPIC'
    | 'GEMINI';

  interface TranslationProviderConfig {
    apiKey: string;
    apiUrl: string;
    apiModel: string;
  }

  interface TranslationSettings {
    enabled: boolean;
    provider: TranslationProviderId;
    targetLanguage: string;
    inputTargetLanguage: string;
    providerConfigs: Record<TranslationProviderId, TranslationProviderConfig>;
    apiPreset: string;
    apiRegion: string;
    translatedColor: string;
    showOriginal: boolean;
  }

  type CloudSyncProviderId = 'ORG' | 'S3';

  interface CloudSyncS3Config {
    endpoint: string;
    region: string;
    bucket: string;
    objectKey: string;
    forcePathStyle: boolean;
    accessKeyId: string;
    secretAccessKey: string;
  }

  interface CloudSyncSettings {
    provider: CloudSyncProviderId;
    s3: CloudSyncS3Config;
  }

  // 界面主题：id / 说明的唯一事实源是 src/features/basic/theme-registry.ts。
  // 新增主题只需改注册表，这里自动跟随；不要在别处再手写一份 id 联合。
  type ThemeId = import('@src/features/basic/theme-registry').ThemeId;

  // 基地别名：siteId → 别名字符串。
  // 玩家在 SFC 目的地输入框键入别名时，会被替换为该基地的行星 naturalId，
  // 从而通过 PrUn 原生搜索定位该基地。
  type BaseAliases = Record<string, string>;

  // 基地产物列表：siteId → ticker 数组。
  // 用于 XIT FLEET 产业链环线的「最终产物提取」读取：在 BSN 面板中手动指定
  // 哪些 ticker 算作本基地的「最终产物」（不参与链上输送，提取后运回出发地）。
  // 未设置时，chain-planner 回落到 burn 推断（output > 0 且无下游边）。
  type BaseProducts = Record<string, string[]>;

  // 基地供应链分组：siteId → 分组名数组。
  // 在 BSN 面板为每基地标注所属分组（自由文本、逗号/空格分隔，数量不限）。
  // XIT FLEET 产业链环线据此按「分组」载入基地，取代按船只分配基地的方式。
  type BaseGroups = Record<string, string[]>;

  interface McpSettings {
    enabled: boolean;
    allowWrite: boolean;
    port: number;
    token: string;
  }
}
