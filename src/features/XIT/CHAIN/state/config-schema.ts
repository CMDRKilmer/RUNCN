import {
  DEFAULT_MAX_SURPLUS_MARKET_SHARE,
  DEFAULT_MIN_AVG_BASE_PROFIT,
  DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE,
  DEFAULT_MIN_SINGLE_BASE_PROFIT,
  DEFAULT_MIN_STORAGE_DAYS,
  type ChainBaseManualEdit,
  type ChainManualProductionGroup,
  type ChainNodeOverride,
  type ChainOptimizeMode,
  type ChainPriceMode,
} from '../domain/types';

export interface ChainUiConfig {
  mode: ChainOptimizeMode;
  exchange: string;
  priceMode: ChainPriceMode;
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

export interface ChainBaseOverrideState {
  stoCount?: number;
  manualPlanetId?: string;
  edit?: ChainBaseManualEdit;
}

export interface ChainPlanV2 {
  version: 2;
  id: string;
  name: string;
  savedAt: number;
  targets: UserData.ChainPlanTarget[];
  config: ChainUiConfig;
  existingSiteIds: string[];
  allowNewBases: boolean;
  allowExpandExisting: boolean;
  selectedRouteId?: string;
  nodeOverrides: Record<string, ChainNodeOverride>;
  baseOverrides: Record<string, ChainBaseOverrideState>;
  baseCount?: number;
  summary?: string;
}

/**
 * Legacy v1 flat ChainPlan shape accepted only during defensive normalization / migration tests.
 */
export interface LegacyChainPlanV1 {
  version?: undefined;
  id: string;
  name: string;
  savedAt: number;
  targets: UserData.ChainPlanTarget[];
  config?: Partial<UserData.ChainSavedConfig>;
  existingSiteIds?: string[];
  allowNewBases?: boolean;
  allowExpandExisting?: boolean;
  selectedRouteId?: string;
  nodeOverrides?: Record<string, UserData.ChainSavedNodeOverride>;
  baseOverrides?: Record<string, UserData.ChainSavedBaseOverride>;
  baseCount?: number;
  summary?: string;
  planMode?: 'new' | 'retrofit';
  mode?: 'profit' | 'output';
  exchange?: string;
  priceMode?: string;
  minAvg?: number;
  minSingle?: number;
  mktShare?: string;
  minDays?: number;
  minSelfShare?: number;
  buildingCondition?: number;
  fillSto?: boolean;
  mergeMine?: boolean;
  preferDedicatedBuildings?: boolean;
  useHq?: boolean;
  useCorpHq?: boolean;
  corpHqPlanet?: string;
  maxJumps?: number;
  normalOnly?: boolean;
  allowGas?: boolean;
  reqUnemp?: boolean;
  selectedRetrofitIds?: string[];
  overrides?: Record<string, UserData.ChainSavedNodeOverride>;
  stoOverrides?: Record<string, number>;
  manualPlanets?: Record<string, string>;
  baseEdits?: Record<string, unknown>;
}

export type ChainPlanInput = UserData.ChainPlan | LegacyChainPlanV1;

export interface ChainDraftRuntimeVersions {
  priceAge?: number;
  indexVersion?: number;
  poprVersion?: number;
  retrofitSignature?: string;
  companyHqKey?: string;
  corpHqPlanetId?: string;
}

export interface ChainDraftSnapshot {
  targets: readonly UserData.ChainPlanTarget[];
  config: Readonly<ChainUiConfig>;
  existingSiteIds: readonly string[];
  allowNewBases: boolean;
  allowExpandExisting: boolean;
  selectedRouteId?: string;
  nodeOverrides: Readonly<Record<string, ChainNodeOverride>>;
  baseOverrides: Readonly<Record<string, ChainBaseOverrideState>>;
  runtimeVersions?: ChainDraftRuntimeVersions;
}

export type ChainPlanModeLabel = '新建规划' | '基地改造' | '混合扩展';

const VALID_PRICE_MODES = new Set<ChainPriceMode>([
  'DEFAULT',
  'VWAP7D',
  'VWAP30D',
  'AVG',
  'ASK',
  'BID',
  'ASK_BID',
]);

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

function nonNegNumber(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return value;
}

function normalizePriceMode(value: unknown, fallback: ChainPriceMode = 'DEFAULT'): ChainPriceMode {
  if (typeof value === 'string' && VALID_PRICE_MODES.has(value as ChainPriceMode)) {
    return value as ChainPriceMode;
  }
  return fallback;
}

function normalizeSiteIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    if (typeof raw !== 'string') {
      continue;
    }
    const id = raw.trim().toUpperCase();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function cloneNumberMap(map: unknown, omitIfEmpty = false): Record<string, number> | undefined {
  if (map === null || map === undefined || typeof map !== 'object' || Array.isArray(map)) {
    return undefined;
  }
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(map as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  if (omitIfEmpty && Object.keys(out).length === 0) {
    return undefined;
  }
  return out;
}

function cloneBaseManualEdit(raw: unknown): ChainBaseManualEdit | undefined {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const edit = raw as Record<string, unknown>;
  const out: ChainBaseManualEdit = {};
  if (Array.isArray(edit.productionGroups)) {
    const groups: ChainManualProductionGroup[] = [];
    for (const rawGroup of edit.productionGroups) {
      if (
        rawGroup === null ||
        rawGroup === undefined ||
        typeof rawGroup !== 'object' ||
        Array.isArray(rawGroup)
      ) {
        continue;
      }
      const group = rawGroup as Record<string, unknown>;
      if (
        typeof group.buildingTicker !== 'string' ||
        !group.buildingTicker ||
        typeof group.count !== 'number' ||
        !Number.isFinite(group.count)
      ) {
        continue;
      }
      const lines: { optionId: string; ratio: number }[] = [];
      if (Array.isArray(group.lines)) {
        for (const rawLine of group.lines) {
          if (
            rawLine === null ||
            rawLine === undefined ||
            typeof rawLine !== 'object' ||
            Array.isArray(rawLine)
          ) {
            continue;
          }
          const line = rawLine as Record<string, unknown>;
          if (
            typeof line.optionId === 'string' &&
            line.optionId &&
            typeof line.ratio === 'number' &&
            Number.isFinite(line.ratio)
          ) {
            lines.push({ optionId: line.optionId, ratio: line.ratio });
          }
        }
      }
      groups.push({
        buildingTicker: group.buildingTicker,
        count: group.count,
        lines,
      });
    }
    out.productionGroups = groups;
  }
  const buildingCounts = cloneNumberMap(edit.buildingCounts, true);
  if (buildingCounts !== undefined) {
    out.buildingCounts = buildingCounts;
  }
  const recipeRatios = cloneNumberMap(edit.recipeRatios, true);
  if (recipeRatios !== undefined) {
    out.recipeRatios = recipeRatios;
  }
  const housingCounts = cloneNumberMap(edit.housingCounts);
  if (housingCounts !== undefined) {
    out.housingCounts = housingCounts;
  }
  if (typeof edit.stoCount === 'number' && Number.isFinite(edit.stoCount) && edit.stoCount >= 0) {
    out.stoCount = Math.floor(edit.stoCount);
  }
  if (typeof edit.cogcIndustry === 'string') {
    out.cogcIndustry = edit.cogcIndustry;
  }
  const experts = cloneNumberMap(edit.experts);
  if (experts !== undefined) {
    out.experts = experts;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function createDefaultChainUiConfig(overrides?: Partial<ChainUiConfig>): ChainUiConfig {
  const base: ChainUiConfig = {
    mode: 'profit',
    exchange: 'IC1',
    priceMode: 'DEFAULT',
    minAvg: DEFAULT_MIN_AVG_BASE_PROFIT,
    minSingle: DEFAULT_MIN_SINGLE_BASE_PROFIT,
    mktShare: String(DEFAULT_MAX_SURPLUS_MARKET_SHARE),
    minDays: DEFAULT_MIN_STORAGE_DAYS,
    minSelfShare: Math.round(DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE * 100),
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
  };
  if (!overrides) {
    return base;
  }
  const merged: ChainUiConfig = {
    ...base,
    ...overrides,
  };
  if (merged.maxJumps === undefined) {
    delete merged.maxJumps;
  }
  return merged;
}

function normalizeUiConfig(
  source: Partial<Record<keyof ChainUiConfig, unknown>> | undefined,
): ChainUiConfig {
  const defaults = createDefaultChainUiConfig();
  if (!source || typeof source !== 'object') {
    return defaults;
  }
  const config: ChainUiConfig = {
    mode: source.mode === 'output' ? 'output' : 'profit',
    exchange:
      typeof source.exchange === 'string' && source.exchange.trim()
        ? source.exchange.trim()
        : defaults.exchange,
    priceMode: normalizePriceMode(source.priceMode, defaults.priceMode),
    minAvg: nonNegNumber(source.minAvg, defaults.minAvg),
    minSingle: nonNegNumber(source.minSingle, defaults.minSingle),
    mktShare: typeof source.mktShare === 'string' ? source.mktShare : defaults.mktShare,
    minDays: nonNegNumber(source.minDays, defaults.minDays),
    minSelfShare: clampInt(source.minSelfShare, 0, 100, defaults.minSelfShare),
    buildingCondition: clampInt(source.buildingCondition, 1, 100, defaults.buildingCondition),
    fillSto: typeof source.fillSto === 'boolean' ? source.fillSto : defaults.fillSto,
    mergeMine: typeof source.mergeMine === 'boolean' ? source.mergeMine : defaults.mergeMine,
    preferDedicatedBuildings:
      typeof source.preferDedicatedBuildings === 'boolean'
        ? source.preferDedicatedBuildings
        : defaults.preferDedicatedBuildings,
    useHq: typeof source.useHq === 'boolean' ? source.useHq : defaults.useHq,
    useCorpHq: typeof source.useCorpHq === 'boolean' ? source.useCorpHq : defaults.useCorpHq,
    corpHqPlanet:
      typeof source.corpHqPlanet === 'string' ? source.corpHqPlanet : defaults.corpHqPlanet,
    normalOnly: typeof source.normalOnly === 'boolean' ? source.normalOnly : defaults.normalOnly,
    allowGas: typeof source.allowGas === 'boolean' ? source.allowGas : defaults.allowGas,
    reqUnemp: typeof source.reqUnemp === 'boolean' ? source.reqUnemp : defaults.reqUnemp,
  };
  if (
    typeof source.maxJumps === 'number' &&
    Number.isFinite(source.maxJumps) &&
    source.maxJumps >= 0
  ) {
    config.maxJumps = source.maxJumps;
  }
  return config;
}

function normalizeTargets(rawTargets: unknown): UserData.ChainPlanTarget[] {
  if (!Array.isArray(rawTargets)) {
    return [];
  }
  const out: UserData.ChainPlanTarget[] = [];
  for (const item of rawTargets) {
    if (!item || typeof item !== 'object') {
      continue;
    }
    const target = item as Partial<UserData.ChainPlanTarget>;
    const ticker = typeof target.ticker === 'string' ? target.ticker.trim().toUpperCase() : '';
    if (!ticker) {
      continue;
    }
    const mode: 'bases' | 'output' = target.mode === 'output' ? 'output' : 'bases';
    const normalized: UserData.ChainPlanTarget = {
      ticker,
      mode,
      baseCount: clampInt(target.baseCount, 1, 64, 1),
    };
    if (
      mode === 'output' &&
      typeof target.dailyOutput === 'number' &&
      Number.isFinite(target.dailyOutput) &&
      target.dailyOutput > 0
    ) {
      normalized.dailyOutput = target.dailyOutput;
    }
    out.push(normalized);
  }
  return out;
}

function normalizeNodeOverrides(
  raw: Record<string, UserData.ChainSavedNodeOverride> | undefined,
): Record<string, ChainNodeOverride> {
  const out: Record<string, ChainNodeOverride> = {};
  if (!raw || typeof raw !== 'object') {
    return out;
  }
  for (const [key, value] of Object.entries(raw)) {
    const candidate = value as Partial<UserData.ChainSavedNodeOverride> | null | undefined;
    if (
      candidate !== null &&
      candidate !== undefined &&
      typeof candidate === 'object' &&
      (candidate.mode === 'auto' || candidate.mode === 'buy' || candidate.mode === 'produce')
    ) {
      out[key] =
        typeof candidate.recipeId === 'string' && candidate.recipeId
          ? { mode: candidate.mode, recipeId: candidate.recipeId }
          : { mode: candidate.mode };
    }
  }
  return out;
}

function normalizeBaseOverrides(
  v2Overrides: Record<string, UserData.ChainSavedBaseOverride> | undefined,
  legacy?: {
    stoOverrides?: Record<string, number>;
    manualPlanets?: Record<string, string>;
    baseEdits?: Record<string, unknown>;
  },
): Record<string, ChainBaseOverrideState> {
  const out: Record<string, ChainBaseOverrideState> = {};
  const ensure = (key: string): ChainBaseOverrideState => {
    out[key] ??= {};
    return out[key];
  };

  if (v2Overrides && typeof v2Overrides === 'object') {
    for (const [key, value] of Object.entries(v2Overrides)) {
      const candidate = value as UserData.ChainSavedBaseOverride | null | undefined;
      if (candidate === null || candidate === undefined || typeof candidate !== 'object') {
        continue;
      }
      const entry: ChainBaseOverrideState = {};
      if (
        typeof candidate.stoCount === 'number' &&
        Number.isFinite(candidate.stoCount) &&
        candidate.stoCount >= 0
      ) {
        entry.stoCount = Math.floor(candidate.stoCount);
      }
      if (typeof candidate.manualPlanetId === 'string' && candidate.manualPlanetId.trim()) {
        entry.manualPlanetId = candidate.manualPlanetId.trim();
      }
      const edit = cloneBaseManualEdit(candidate.edit);
      if (edit) {
        entry.edit = edit;
      }
      if (Object.keys(entry).length > 0) {
        out[key] = entry;
      }
    }
  }

  if (legacy) {
    if (legacy.stoOverrides && typeof legacy.stoOverrides === 'object') {
      for (const [key, value] of Object.entries(legacy.stoOverrides)) {
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
          ensure(key).stoCount ??= Math.floor(value);
        }
      }
    }
    if (legacy.manualPlanets && typeof legacy.manualPlanets === 'object') {
      for (const [key, value] of Object.entries(legacy.manualPlanets)) {
        if (typeof value === 'string' && value.trim()) {
          ensure(key).manualPlanetId ??= value.trim();
        }
      }
    }
    if (legacy.baseEdits && typeof legacy.baseEdits === 'object') {
      for (const [key, value] of Object.entries(legacy.baseEdits)) {
        const edit = cloneBaseManualEdit(value);
        if (edit) {
          ensure(key).edit ??= edit;
        }
      }
    }
  }

  for (const [key, entry] of Object.entries(out)) {
    if (
      entry.stoCount === undefined &&
      entry.manualPlanetId === undefined &&
      entry.edit === undefined
    ) {
      delete out[key];
    }
  }
  return out;
}

export function normalizeChainPlanToV2(plan: ChainPlanInput): ChainPlanV2 {
  const isV2 = plan.version === 2;
  const legacy: LegacyChainPlanV1 | undefined = isV2 ? undefined : (plan as LegacyChainPlanV1);
  const isLegacyRetrofit = !isV2 && legacy?.planMode === 'retrofit';

  const existingSiteIds = isV2
    ? normalizeSiteIds(plan.existingSiteIds)
    : isLegacyRetrofit
      ? normalizeSiteIds(legacy?.selectedRetrofitIds)
      : [];

  const allowNewBases = isV2
    ? typeof plan.allowNewBases === 'boolean'
      ? plan.allowNewBases
      : existingSiteIds.length === 0
    : !isLegacyRetrofit;

  const allowExpandExisting =
    isV2 && typeof plan.allowExpandExisting === 'boolean' ? plan.allowExpandExisting : false;

  const config = isV2
    ? normalizeUiConfig(plan.config)
    : normalizeUiConfig({
        ...(legacy ?? {}),
        ...(plan.config ?? {}),
      });

  const nodeOverrides = normalizeNodeOverrides(
    isV2 ? plan.nodeOverrides : (plan.nodeOverrides ?? legacy?.overrides),
  );

  const baseOverrides = isV2
    ? normalizeBaseOverrides(plan.baseOverrides)
    : normalizeBaseOverrides(plan.baseOverrides, {
        stoOverrides: legacy?.stoOverrides,
        manualPlanets: legacy?.manualPlanets,
        baseEdits: legacy?.baseEdits,
      });

  const result: ChainPlanV2 = {
    version: 2,
    id: plan.id,
    name: plan.name,
    savedAt: plan.savedAt,
    targets: normalizeTargets(plan.targets),
    config,
    existingSiteIds,
    allowNewBases,
    allowExpandExisting,
    nodeOverrides,
    baseOverrides,
  };

  if (typeof plan.selectedRouteId === 'string' && plan.selectedRouteId) {
    result.selectedRouteId = plan.selectedRouteId;
  }
  if (typeof plan.baseCount === 'number' && Number.isFinite(plan.baseCount)) {
    result.baseCount = plan.baseCount;
  }
  if (typeof plan.summary === 'string') {
    result.summary = plan.summary;
  }
  return result;
}

export function formatChainPlanModeLabel(
  plan: Pick<UserData.ChainPlan, 'version' | 'existingSiteIds' | 'allowNewBases'> &
    Pick<LegacyChainPlanV1, 'planMode' | 'selectedRetrofitIds'>,
): ChainPlanModeLabel {
  if (
    plan.version === 2 ||
    plan.existingSiteIds !== undefined ||
    plan.allowNewBases !== undefined
  ) {
    const existingCount = normalizeSiteIds(plan.existingSiteIds).length;
    if (existingCount === 0) {
      return '新建规划';
    }
    return plan.allowNewBases === false ? '基地改造' : '混合扩展';
  }
  return plan.planMode === 'retrofit' ? '基地改造' : '新建规划';
}

function areNumberMapsEqual(
  a: Readonly<Record<string, number>> | undefined,
  b: Readonly<Record<string, number>> | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) {
    return false;
  }
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || a[key] !== b[key]) {
      return false;
    }
  }
  return true;
}

function normalizeEmptyMapToUndefined(
  map: Readonly<Record<string, number>> | undefined,
): Readonly<Record<string, number>> | undefined {
  return map !== undefined && Object.keys(map).length > 0 ? map : undefined;
}

function isEmptyBaseManualEdit(edit: ChainBaseManualEdit | undefined): boolean {
  return (
    edit === undefined ||
    (edit.productionGroups === undefined &&
      (edit.buildingCounts === undefined || Object.keys(edit.buildingCounts).length === 0) &&
      (edit.recipeRatios === undefined || Object.keys(edit.recipeRatios).length === 0) &&
      edit.housingCounts === undefined &&
      edit.stoCount === undefined &&
      edit.cogcIndustry === undefined &&
      edit.experts === undefined)
  );
}

function areProductionGroupsEqual(
  a: readonly ChainManualProductionGroup[] | undefined,
  b: readonly ChainManualProductionGroup[] | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const ga = a[i];
    const gb = b[i];
    if (
      ga.buildingTicker !== gb.buildingTicker ||
      ga.count !== gb.count ||
      ga.lines.length !== gb.lines.length
    ) {
      return false;
    }
    for (let j = 0; j < ga.lines.length; j++) {
      if (
        ga.lines[j].optionId !== gb.lines[j].optionId ||
        ga.lines[j].ratio !== gb.lines[j].ratio
      ) {
        return false;
      }
    }
  }
  return true;
}

function areBaseManualEditsEqual(
  a: ChainBaseManualEdit | undefined,
  b: ChainBaseManualEdit | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  const aEmpty = isEmptyBaseManualEdit(a);
  const bEmpty = isEmptyBaseManualEdit(b);
  if (aEmpty && bEmpty) {
    return true;
  }
  if (aEmpty || bEmpty || !a || !b) {
    return false;
  }
  return (
    a.stoCount === b.stoCount &&
    a.cogcIndustry === b.cogcIndustry &&
    areNumberMapsEqual(
      normalizeEmptyMapToUndefined(a.buildingCounts),
      normalizeEmptyMapToUndefined(b.buildingCounts),
    ) &&
    areNumberMapsEqual(
      normalizeEmptyMapToUndefined(a.recipeRatios),
      normalizeEmptyMapToUndefined(b.recipeRatios),
    ) &&
    areNumberMapsEqual(a.housingCounts, b.housingCounts) &&
    areNumberMapsEqual(a.experts, b.experts) &&
    areProductionGroupsEqual(a.productionGroups, b.productionGroups)
  );
}

function isEmptyBaseOverride(entry: ChainBaseOverrideState | undefined): boolean {
  return (
    entry === undefined ||
    (entry.stoCount === undefined &&
      entry.manualPlanetId === undefined &&
      isEmptyBaseManualEdit(entry.edit))
  );
}

function areUiConfigsEqual(a: Readonly<ChainUiConfig>, b: Readonly<ChainUiConfig>): boolean {
  return (
    a.mode === b.mode &&
    a.exchange === b.exchange &&
    a.priceMode === b.priceMode &&
    a.minAvg === b.minAvg &&
    a.minSingle === b.minSingle &&
    a.mktShare === b.mktShare &&
    a.minDays === b.minDays &&
    a.minSelfShare === b.minSelfShare &&
    a.buildingCondition === b.buildingCondition &&
    a.fillSto === b.fillSto &&
    a.mergeMine === b.mergeMine &&
    a.preferDedicatedBuildings === b.preferDedicatedBuildings &&
    a.useHq === b.useHq &&
    a.useCorpHq === b.useCorpHq &&
    a.corpHqPlanet === b.corpHqPlanet &&
    a.maxJumps === b.maxJumps &&
    a.normalOnly === b.normalOnly &&
    a.allowGas === b.allowGas &&
    a.reqUnemp === b.reqUnemp
  );
}

function areTargetsEqual(
  a: readonly UserData.ChainPlanTarget[],
  b: readonly UserData.ChainPlanTarget[],
): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    const ta = a[i];
    const tb = b[i];
    if (
      ta.ticker !== tb.ticker ||
      ta.mode !== tb.mode ||
      ta.baseCount !== tb.baseCount ||
      (ta.mode === 'output' && ta.dailyOutput !== tb.dailyOutput)
    ) {
      return false;
    }
  }
  return true;
}

function areSiteIdListsEqual(a: readonly string[], b: readonly string[]): boolean {
  const normA = normalizeSiteIds(a);
  const normB = normalizeSiteIds(b);
  if (normA.length !== normB.length) {
    return false;
  }
  const setB = new Set(normB);
  for (const id of normA) {
    if (!setB.has(id)) {
      return false;
    }
  }
  return true;
}

function areNodeOverridesEqual(
  a: Readonly<Record<string, ChainNodeOverride>>,
  b: Readonly<Record<string, ChainNodeOverride>>,
): boolean {
  if (a === b) {
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) {
      return false;
    }
    const va = a[key];
    const vb = b[key];
    if (va.mode !== vb.mode || (va.recipeId ?? '') !== (vb.recipeId ?? '')) {
      return false;
    }
  }
  return true;
}

function areBaseOverridesEqual(
  a: Readonly<Record<string, ChainBaseOverrideState>>,
  b: Readonly<Record<string, ChainBaseOverrideState>>,
): boolean {
  if (a === b) {
    return true;
  }
  const keysA = Object.keys(a).filter(k => !isEmptyBaseOverride(a[k]));
  const keysB = Object.keys(b).filter(k => !isEmptyBaseOverride(b[k]));
  if (keysA.length !== keysB.length) {
    return false;
  }
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) {
      return false;
    }
    const va = a[key];
    const vb = b[key];
    if (
      va.stoCount !== vb.stoCount ||
      va.manualPlanetId !== vb.manualPlanetId ||
      !areBaseManualEditsEqual(va.edit, vb.edit)
    ) {
      return false;
    }
  }
  return true;
}

function areRuntimeVersionsEqual(
  a: ChainDraftRuntimeVersions | undefined,
  b: ChainDraftRuntimeVersions | undefined,
): boolean {
  if (a === b) {
    return true;
  }
  return (
    a?.priceAge === b?.priceAge &&
    a?.indexVersion === b?.indexVersion &&
    a?.poprVersion === b?.poprVersion &&
    a?.retrofitSignature === b?.retrofitSignature &&
    a?.companyHqKey === b?.companyHqKey &&
    a?.corpHqPlanetId === b?.corpHqPlanetId
  );
}

export function areChainDraftsEqual(a: ChainDraftSnapshot, b: ChainDraftSnapshot): boolean {
  if (a === b) {
    return true;
  }
  return (
    a.allowNewBases === b.allowNewBases &&
    a.allowExpandExisting === b.allowExpandExisting &&
    (a.selectedRouteId ?? '') === (b.selectedRouteId ?? '') &&
    areUiConfigsEqual(a.config, b.config) &&
    areTargetsEqual(a.targets, b.targets) &&
    areSiteIdListsEqual(a.existingSiteIds, b.existingSiteIds) &&
    areNodeOverridesEqual(a.nodeOverrides, b.nodeOverrides) &&
    areBaseOverridesEqual(a.baseOverrides, b.baseOverrides) &&
    areRuntimeVersionsEqual(a.runtimeVersions, b.runtimeVersions)
  );
}
