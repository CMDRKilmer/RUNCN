import { inject, provide, toRaw, type InjectionKey } from 'vue';
import { withOptionalRareExchanges } from '@src/core/exchange-options';
import { useTile } from '@src/hooks/use-tile';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { cxStore, type TickerPriceInfo } from '@src/infrastructure/fio/cx';
import {
  corporationHqPlanetId,
  corporationHqPlanetName,
  corporationProjectsStore,
  corporationStore,
} from '@src/infrastructure/prun-api/data/corporation';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { materialCategoriesStore } from '@src/infrastructure/prun-api/data/material-categories';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { showTileOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { isUserDataReadOnly } from '@src/infrastructure/storage/user-data-serializer';
import { userData } from '@src/store/user-data';
import { getTileState } from '@src/store/user-data-tiles';
import { fioBuildingsStore, type FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import { openBasePlan } from '@src/features/XIT/PLAN/open-plan';
import SavePlanOverlay from '@src/features/XIT/PLAN/SavePlanOverlay.vue';
import { loadPlanetEnvironment, type PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import { usePlanCompanyHq } from '@src/features/XIT/PLAN/use-plan-hq';
import { workforceNeedsStore, type WorkforceNeed } from '@src/features/XIT/PLAN/workforce-needs';
import type {
  PlanetDetail,
  SearchPlanet,
  Workforce,
} from '@src/features/XIT/PSEARCH/psearch-index';
import { CX_SYSTEMS, type ExchangeCode } from '@src/features/XIT/PSEARCH/psearch-jumps';
import { RECIPE_QUOTE_PARAM, setRecipeQuote } from '@src/features/XIT/RECIPE/recipe-quote';
import { createChainEconomics } from '../domain/economics';
import { isCorporateHqPlanet } from '../domain/efficiency';
import { buildNonExtRecipes, inferExtractableResourceTypes } from '../domain/recipes';
import {
  DEFAULT_BASE_STORAGE,
  DEFAULT_CHAIN_QUEUE_SLOTS,
  DEFAULT_EXPERTS,
  DEFAULT_EXTRACTION_FACTOR,
  type ChainBaseManualEdit,
  type ChainConfig,
  type ChainEconomics,
  type ChainExistingSite,
  type ChainNodeOverride,
  type ChainPriceMode,
  type ChainPlannedBase,
  type ChainTerminalTarget,
  type ExtractableResourceMap,
} from '../domain/types';
import { createPackerContext } from '../solver/base-packer';
import { applyManualBaseEdit, hasManualBaseEdit } from '../solver/manual-edits';
import { createPlanetConstraints } from '../solver/planet-matcher';
import {
  buildIndexedPlanetPool,
  estimateResourceFactor,
  isFertilePlanet,
  type IndexedPlanetPool,
  type PlanetPoolOptions,
} from '../solver/planet-pool';
import { computeBaseRetrofitPlan } from '../solver/retrofit';
import {
  areChainDraftsEqual,
  createDefaultChainUiConfig,
  normalizeChainPlanToV2,
  type ChainBaseOverrideState,
  type ChainDraftSnapshot,
  type ChainPlanV2,
  type ChainUiConfig,
} from './config-schema';
import {
  aggregateChainNetConstructionMaterials,
  buildBasePlanForExport,
  buildCbuyQuotePayload,
  type ChainBaseConstructionMaterialEntry,
} from './export';
import { clampInt, cloneBaseEdit, nonNeg } from './selectors';
import { hasMaterialPlanetChanges, usePlanetData } from './use-planet-data';
import {
  buildRefinedPlanRequest,
  canScheduleRefine,
  useChainWorker,
  type ChainPlanBundle,
  type ExtractableResourceEntryValue,
} from './use-chain-worker';
import {
  CHAIN_WORKSPACE_BLANK_KEY,
  CHAIN_WORKSPACE_KEY,
  CHAIN_WORKSPACE_PLAN_KEY,
  CHAIN_WORKSPACE_REQUEST_ID_KEY,
  canTileConsumeChainWorkspace,
  cloneChainPlan,
} from './workspace';

export interface TermRow {
  uid: number;
  draft: string;
  ticker: string;
  mode: 'bases' | 'output';
  baseCount: number;
  dailyOutput: number | undefined;
}

/**
 * Unified per-base UI & override state replacing the 8 legacy parallel maps:
 * `stoOv`, `manPlanets`, `planetDraft`, `planetErr`, `baseEdits`, `draftEdits`,
 * `editing`, and `addPick`.
 */
export interface BaseUiState extends ChainBaseOverrideState {
  draftEdit?: ChainBaseManualEdit;
  editing?: boolean;
  planetDraft?: string;
  planetError?: string;
  addBuildingPick?: string;
}

export interface ChainPlanRequest {
  id: number;
  targets: ChainTerminalTarget[];
  cfg: ChainConfig;
  economics: ChainEconomics;
  cxPrices: Map<string, Map<string, TickerPriceInfo>> | undefined;
  ignoredMats: readonly string[];
  mmMats: readonly string[];
  massEntries: readonly [string, { weight: number; volume: number }][];
  planetOptions: PlanetPoolOptions;
  planetsVersion: number;
  planets: SearchPlanet[];
  pool: IndexedPlanetPool | undefined;
  existingSites: readonly ChainExistingSite[];
  extractable: ExtractableResourceMap;
  extractableEntries: readonly [string, ExtractableResourceEntryValue][];
  catalog: readonly FioBuilding[];
  workforceNeeds: readonly WorkforceNeed[];
  details: Record<string, PlanetDetail>;
  planetEnvs: Record<string, PlanetEnvironment>;
  liveCogcByPlanet: Record<string, readonly string[]>;
  popr: Record<string, Workforce>;
  manualSelections: Record<string, string>;
  selectedRouteId?: string;
  onlyRouteId?: string;
  exchange: string;
  priceMode: ChainPriceMode;
  priceAge: number;
  useHq: boolean;
  companyHq: ChainConfig['companyHq'];
  draftSnapshot: ChainDraftSnapshot;
  refinePasses: number;
}

const MAX_REFINE_PASSES = 1;

const csvSet = (v: string) =>
  new Set(
    v
      .split(',')
      .map(x => x.trim().toUpperCase())
      .filter(Boolean),
  );

function cloneConfigSnapshot(c: ChainConfig): ChainConfig {
  return {
    ...c,
    targets: c.targets?.map(t => ({ ...t })),
    existingSiteIds: c.existingSiteIds ? [...c.existingSiteIds] : undefined,
    companyHq: c.companyHq ? { ...c.companyHq } : undefined,
    overrides: Object.fromEntries(Object.entries(c.overrides).map(([k, v]) => [k, { ...v }])),
    stoOverrides: { ...c.stoOverrides },
    baseEdits: c.baseEdits
      ? Object.fromEntries(
          Object.entries(c.baseEdits).map(([k, v]) => [k, cloneBaseEdit(v)] as const),
        )
      : undefined,
  };
}

function isBaseUiStateEmpty(state: BaseUiState | undefined): boolean {
  if (!state) {
    return true;
  }
  return (
    state.stoCount === undefined &&
    state.manualPlanetId === undefined &&
    state.edit === undefined &&
    state.draftEdit === undefined &&
    state.editing !== true &&
    !state.planetDraft &&
    !state.planetError &&
    !state.addBuildingPick
  );
}

function toSavedBaseOverrides(
  map: Readonly<Record<string, BaseUiState>>,
): Record<string, ChainBaseOverrideState> {
  const out: Record<string, ChainBaseOverrideState> = {};
  for (const [key, entry] of Object.entries(map)) {
    const saved: ChainBaseOverrideState = {};
    if (entry.stoCount !== undefined) {
      saved.stoCount = entry.stoCount;
    }
    if (entry.manualPlanetId) {
      saved.manualPlanetId = entry.manualPlanetId;
    }
    if (entry.edit) {
      saved.edit = cloneBaseEdit(entry.edit);
    }
    if (
      saved.stoCount !== undefined ||
      saved.manualPlanetId !== undefined ||
      saved.edit !== undefined
    ) {
      out[key] = saved;
    }
  }
  return out;
}

export function useChainStore() {
  const tile = useTile();
  const planetData = usePlanetData();
  const companyHq = usePlanCompanyHq();

  let dead = false;
  let restoringSavedPlan = false;
  let uidSeq = 1;
  let planReqSeq = 0;
  let planAttemptSeq = 0;
  let bgRefineTimer: ReturnType<typeof setTimeout> | undefined;
  let cachedPoolKey = '';
  let cachedPool: IndexedPlanetPool | undefined;

  const mkRow = (t = '', baseCount = 1): TermRow => {
    const n = t.trim().toUpperCase();
    return { uid: uidSeq++, draft: n, ticker: n, mode: 'bases', baseCount, dailyOutput: undefined };
  };

  // Initialize target rows from XIT command parameters
  const initCnt = new Map<string, number>();
  for (const p of useXitParameters()) {
    const n = p.trim().toUpperCase();
    if (n) {
      initCnt.set(n, (initCnt.get(n) ?? 0) + 1);
    }
  }
  const termRows = ref<TermRow[]>(
    initCnt.size > 0 ? [...initCnt].map(([t, c]) => mkRow(t, clampInt(c, 1, 64, 1))) : [mkRow('')],
  );
  const quickAdd = ref('');
  const rowTimers = new Map<number, ReturnType<typeof setTimeout>>();

  const stopRowTimer = (id: number) => {
    const timer = rowTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      rowTimers.delete(id);
    }
  };

  const commitRow = (r: TermRow) => {
    stopRowTimer(r.uid);
    r.ticker = r.draft = r.draft.trim().toUpperCase();
  };

  const onRowIn = (r: TermRow, rawValue: string) => {
    r.draft = rawValue;
    stopRowTimer(r.uid);
    const n = r.draft.trim().toUpperCase();
    if (!n) {
      r.ticker = '';
    } else {
      rowTimers.set(
        r.uid,
        setTimeout(() => {
          rowTimers.delete(r.uid);
          r.ticker = n;
        }, 350),
      );
    }
  };

  const addRow = (raw = '', enter = false) => {
    const n = raw.trim().toUpperCase();
    if (enter && !n) {
      quickAdd.value = '';
      return;
    }
    const dup = n ? termRows.value.find(r => r.ticker === n && r.mode === 'bases') : undefined;
    const only =
      n &&
      termRows.value.length === 1 &&
      !termRows.value[0].ticker &&
      !termRows.value[0].draft.trim()
        ? termRows.value[0]
        : undefined;
    if (dup) {
      dup.baseCount = clampInt(dup.baseCount + 1, 1, 64, dup.baseCount);
    } else if (only) {
      stopRowTimer(only.uid);
      only.draft = only.ticker = n;
    } else {
      termRows.value.push(mkRow(n, 1));
    }
    if (n) {
      quickAdd.value = '';
    }
  };

  const delRow = (id: number) => {
    stopRowTimer(id);
    const i = termRows.value.findIndex(r => r.uid === id);
    if (i >= 0) {
      termRows.value.splice(i, 1);
    }
  };

  // Single source of truth for UI config (backed by config-schema.ts)
  const exchangeOptions = computed(() =>
    withOptionalRareExchanges(['UNIVERSE', 'IC1', 'AI1', 'NC1', 'CI1', 'NC2', 'CI2']),
  );

  const uiConfig = reactive<ChainUiConfig>(
    createDefaultChainUiConfig({
      exchange: userData.settings.pricing.exchange || 'IC1',
      priceMode: (userData.settings.pricing.method as ChainPriceMode | undefined) ?? 'DEFAULT',
    }),
  );

  watch(
    exchangeOptions,
    opts => {
      if (opts.length > 0 && !opts.includes(uiConfig.exchange)) {
        uiConfig.exchange = opts[0];
      }
    },
    { immediate: true },
  );

  // Unified planning mode controls
  const existingSiteIds = ref<string[]>([]);
  const allowNewBases = ref(true);
  const allowExpandExisting = ref(false);
  const selectedRouteId = ref<string | undefined>();

  // Overrides: node overrides + ONE unified baseOverrides map
  const nodeOverrides = reactive<Record<string, ChainNodeOverride>>({});
  const baseOverrides = reactive<Record<string, BaseUiState>>({});

  // View UI state
  const showAdv = ref(false);
  const tab = ref<'bases' | 'tree' | 'flows'>('bases');
  const busyExport = ref(false);
  const notice = reactive({
    ok: undefined as string | undefined,
    warn: undefined as string | undefined,
    err: undefined as string | undefined,
  });

  const clearNotice = () => {
    notice.ok = notice.warn = notice.err = undefined;
  };

  const ensureBaseState = (key: string): BaseUiState => {
    baseOverrides[key] ??= {};
    return baseOverrides[key];
  };

  const pruneBaseState = (key: string) => {
    if (isBaseUiStateEmpty(baseOverrides[key])) {
      delete baseOverrides[key];
    }
  };

  const clearMicroEdits = () => {
    for (const k of Object.keys(nodeOverrides)) {
      delete nodeOverrides[k];
    }
    for (const k of Object.keys(baseOverrides)) {
      delete baseOverrides[k];
    }
  };

  const targets = computed<ChainTerminalTarget[]>(() =>
    termRows.value.flatMap<ChainTerminalTarget>(r => {
      const t = r.ticker.trim().toUpperCase();
      if (!t) {
        return [];
      }
      return r.mode === 'output'
        ? r.dailyOutput !== undefined && Number.isFinite(r.dailyOutput) && r.dailyOutput > 0
          ? [{ ticker: t, dailyOutput: r.dailyOutput }]
          : []
        : [{ ticker: t, baseCount: clampInt(r.baseCount, 1, 64, 1) }];
    }),
  );

  const savedTargetsSnapshot = (): UserData.ChainPlanTarget[] =>
    termRows.value.flatMap(r => {
      const ticker = r.ticker.trim().toUpperCase();
      if (!ticker) {
        return [];
      }
      return [
        {
          ticker,
          mode: r.mode,
          baseCount: clampInt(r.baseCount, 1, 64, 1),
          ...(r.mode === 'output' && r.dailyOutput !== undefined && Number.isFinite(r.dailyOutput)
            ? { dailyOutput: r.dailyOutput }
            : {}),
        },
      ];
    });

  const exportTag = computed(() => {
    const u = [...new Set(targets.value.map(t => t.ticker))];
    return u.length === 0
      ? '链'
      : u.length <= 3
        ? u.join('+')
        : `${u.slice(0, 2).join('+')}等${u.length}产`;
  });

  // Existing site selection helpers
  const selectedExistingSites = computed<ChainExistingSite[]>(() => {
    const byPlanet = new Map(planetData.existingSites.value.map(site => [site.planetId, site]));
    return existingSiteIds.value
      .map(id => byPlanet.get(id.toUpperCase()))
      .filter((site): site is ChainExistingSite => site !== undefined);
  });

  const selectedSiteByPlanet = computed(
    () => new Map(selectedExistingSites.value.map(site => [site.planetId, site])),
  );

  const existingSiteByPlanet = computed(
    () => new Map(planetData.existingSites.value.map(site => [site.planetId, site])),
  );

  const isExistingSiteSelected = (planetId: string) =>
    existingSiteIds.value.includes(planetId.toUpperCase());

  const toggleExistingSite = (planetId: string) => {
    const key = planetId.toUpperCase();
    existingSiteIds.value = isExistingSiteSelected(key)
      ? existingSiteIds.value.filter(id => id !== key)
      : [...existingSiteIds.value, key];
  };

  const selectAllExistingSites = () => {
    existingSiteIds.value = planetData.existingSites.value.map(site => site.planetId);
  };

  const clearExistingSites = () => {
    existingSiteIds.value = [];
  };

  const loadExistingSites = () =>
    planetData.loadExistingSites(existingSiteIds.value, ids => scheduleRefine(ids));

  // Market & material metadata
  const knownTickers = computed(() =>
    (materialsStore.all.value ?? []).map(m => m.ticker).sort((a, b) => a.localeCompare(b)),
  );

  const ready = computed(
    () =>
      fioBuildingsStore.buildings !== undefined &&
      workforceNeedsStore.needs !== undefined &&
      materialsStore.fetched.value &&
      cxStore.fetched &&
      planetData.planets.value.length > 0,
  );

  const isLoading = computed(
    () =>
      !planetData.hydrated.value ||
      fioBuildingsStore.loading ||
      workforceNeedsStore.loading ||
      !materialsStore.fetched.value ||
      !cxStore.fetched ||
      (planetData.busy.idx && planetData.planets.value.length === 0),
  );

  const bldMap = computed(
    () => new Map((fioBuildingsStore.buildings ?? []).map(b => [b.Ticker, b])),
  );

  const extractable = computed(() =>
    inferExtractableResourceTypes(planetData.planets.value, materialCategoriesStore.all.value),
  );

  const ignoredMats = computed(() => csvSet(userData.settings.financial.ignoredMaterials));
  const mmMats = computed(() => csvSet(userData.settings.financial.mmMaterials));
  const massMap = computed(
    () =>
      new Map(
        toRaw(materialsStore.all.value ?? []).map(m => [
          m.ticker,
          { weight: m.weight, volume: m.volume },
        ]),
      ),
  );

  const economics = computed(() =>
    createChainEconomics(
      toRaw(cxStore.prices),
      uiConfig.exchange,
      uiConfig.priceMode,
      ignoredMats.value,
      mmMats.value,
      massMap.value,
    ),
  );

  // Corp HQ resolution
  const autoCorpHqId = computed(() => {
    const id = corporationHqPlanetId.value?.trim().toUpperCase();
    return id !== undefined && id.length > 0 ? id : undefined;
  });

  const manualCorpHqPlanet = computed(() => uiConfig.corpHqPlanet.trim().toUpperCase());

  const corpHqPlanetId = computed(() =>
    uiConfig.useCorpHq
      ? manualCorpHqPlanet.value.length > 0
        ? manualCorpHqPlanet.value
        : autoCorpHqId.value
      : undefined,
  );

  const corpHqPlanetMatch = computed(() =>
    corpHqPlanetId.value !== undefined
      ? planetData.planets.value.find(p => p.id.toUpperCase() === corpHqPlanetId.value)
      : undefined,
  );

  const corpHqSummary = computed(() => {
    if (!uiConfig.useCorpHq) {
      return '';
    }
    if (manualCorpHqPlanet.value.length > 0) {
      return corpHqPlanetMatch.value !== undefined
        ? `手动 · 仅 ${corpHqPlanetMatch.value.id} +10%`
        : '未在星图中找到该星球';
    }
    if (corporationProjectsStore.loading.value && autoCorpHqId.value === undefined) {
      return '读取集团总部中…';
    }
    if (autoCorpHqId.value !== undefined) {
      const corpCode = corporationStore.value?.code;
      const corpTag = corpCode !== undefined && corpCode.length > 0 ? `${corpCode} · ` : '';
      const rawName = corporationHqPlanetName.value;
      const pName =
        rawName !== undefined && rawName.toUpperCase() !== autoCorpHqId.value ? ` ${rawName}` : '';
      return `${corpTag}仅 ${autoCorpHqId.value}${pName} +10%`;
    }
    return corporationProjectsStore.fetched.value ? '未检测到集团总部' : '未读取到集团总部';
  });

  const isPureRetrofit = computed(() => existingSiteIds.value.length > 0 && !allowNewBases.value);

  const planetOptions = computed<PlanetPoolOptions>(() => {
    const code = uiConfig.exchange.toUpperCase();
    const maxJumps =
      uiConfig.maxJumps !== undefined && uiConfig.maxJumps >= 0 ? uiConfig.maxJumps : undefined;
    const normalizedExistingIds = existingSiteIds.value.map(id => id.toUpperCase());
    return {
      anchorExchange: (code in CX_SYSTEMS ? code : 'UNIVERSE') as ExchangeCode | 'UNIVERSE',
      maxCxJumps: maxJumps,
      normalEnvOnly: uiConfig.normalOnly,
      allowGasPlanets: uiConfig.allowGas,
      requireUnemployedWorkforce: uiConfig.reqUnemp,
      includeRealFertility: true,
      ownedPlanetIds: planetData.ownedPlanetIds.value,
      existingSiteIds: normalizedExistingIds,
      allowNewBases: allowNewBases.value,
      retrofitPlanetIds: isPureRetrofit.value ? normalizedExistingIds : undefined,
    };
  });

  // Derive legacy-compatible maps from unified baseOverrides for solver consumption
  const manualPlanetsMap = computed<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const [key, st] of Object.entries(baseOverrides)) {
      if (st.manualPlanetId) {
        out[key] = st.manualPlanetId;
      }
    }
    return out;
  });

  const stoOverridesMap = computed<Record<string, number>>(() => {
    const out: Record<string, number> = {};
    for (const [key, st] of Object.entries(baseOverrides)) {
      if (st.stoCount !== undefined) {
        out[key] = st.stoCount;
      }
    }
    return out;
  });

  const baseEditsMap = computed<Record<string, ChainBaseManualEdit>>(() => {
    const out: Record<string, ChainBaseManualEdit> = {};
    for (const [key, st] of Object.entries(baseOverrides)) {
      if (st.edit) {
        out[key] = st.edit;
      }
    }
    return out;
  });

  const mktShareNum = computed(() => nonNeg(Number(uiConfig.mktShare)));

  const solverConfig = computed<ChainConfig>(() => {
    const edits = baseEditsMap.value;
    const normalizedSites = existingSiteIds.value.map(id => id.toUpperCase());
    return {
      targetTicker: targets.value[0]?.ticker ?? '',
      targets: targets.value,
      mode: uiConfig.mode,
      planMode: isPureRetrofit.value ? 'retrofit' : 'new',
      existingSiteIds: normalizedSites,
      allowNewBases: allowNewBases.value,
      allowExpandExisting: allowExpandExisting.value,
      maxBaseBudget: isPureRetrofit.value ? normalizedSites.length : undefined,
      minAvgBaseProfit: nonNeg(uiConfig.minAvg),
      minSingleBaseProfit: nonNeg(uiConfig.minSingle),
      maxSurplusMarketShare: mktShareNum.value > 0 ? mktShareNum.value : undefined,
      minSelfProduceFullBaseShare: clampInt(uiConfig.minSelfShare, 0, 100, 20) / 100,
      baseStorageWeight: DEFAULT_BASE_STORAGE.weight,
      baseStorageVolume: DEFAULT_BASE_STORAGE.volume,
      minStorageDays: nonNeg(uiConfig.minDays),
      fillLeftoverWithSto: uiConfig.fillSto,
      extractionFactor: DEFAULT_EXTRACTION_FACTOR,
      buildingCondition: clampInt(uiConfig.buildingCondition, 1, 100, 100) / 100,
      companyHq: uiConfig.useHq ? companyHq.value : undefined,
      corporateHqPlanetId: corpHqPlanetId.value,
      defaultExperts: DEFAULT_EXPERTS,
      allowMiningMerge: uiConfig.mergeMine,
      preferDedicatedBuildings: uiConfig.preferDedicatedBuildings,
      queueSlots: DEFAULT_CHAIN_QUEUE_SLOTS,
      overrides: { ...nodeOverrides },
      stoOverrides: { ...stoOverridesMap.value },
      baseEdits: Object.keys(edits).length > 0 ? { ...edits } : undefined,
    };
  });

  // Structural draft snapshot for zero-JSON.stringify dirty detection
  const companyHqKey = computed(() => {
    const hq = uiConfig.useHq ? companyHq.value : undefined;
    if (!hq) {
      return '';
    }
    return `${hq.faction ?? ''}|${hq.usedPermits}|${hq.totalPermits}`;
  });

  const existingSitesSignature = computed(() =>
    selectedExistingSites.value
      .map(
        site =>
          `${site.siteId}:${site.planetId}:${site.area}:${site.usedArea}:${site.investedPermits}:${site.cogcIndustries.join(',')}:${site.buildings.map(b => `${b.ticker}x${b.count}`).join(',')}`,
      )
      .join('|'),
  );

  const buildCurrentDraftSnapshot = (): ChainDraftSnapshot => ({
    targets: savedTargetsSnapshot(),
    config: { ...uiConfig },
    existingSiteIds: [...existingSiteIds.value],
    allowNewBases: allowNewBases.value,
    allowExpandExisting: allowExpandExisting.value,
    selectedRouteId: selectedRouteId.value,
    nodeOverrides: Object.fromEntries(Object.entries(nodeOverrides).map(([k, v]) => [k, { ...v }])),
    baseOverrides: toSavedBaseOverrides(baseOverrides),
    runtimeVersions: {
      priceAge: cxStore.age,
      indexVersion: planetData.ver.idx,
      poprVersion: planetData.ver.popr,
      retrofitSignature: existingSitesSignature.value,
      companyHqKey: companyHqKey.value,
      corpHqPlanetId: corpHqPlanetId.value,
    },
  });

  const currentDraftSnapshot = computed<ChainDraftSnapshot>(() => buildCurrentDraftSnapshot());

  // Plan request & async worker-backed solver evaluation
  const chainWorker = useChainWorker();
  const planRequest = shallowRef<ChainPlanRequest | undefined>();
  const settledPlanRequest = shallowRef<ChainPlanRequest | undefined>();
  const bundle = shallowRef<ChainPlanBundle | undefined>();
  const planningBusy = ref(false);
  let solveSeq = 0;

  const dirty = computed(
    () =>
      Boolean(planRequest.value) &&
      !areChainDraftsEqual(currentDraftSnapshot.value, planRequest.value!.draftSnapshot),
  );

  watch(
    planRequest,
    req => {
      const seq = ++solveSeq;
      if (!req || req.refinePasses === 0) {
        clearTimeout(bgRefineTimer);
        bgRefineTimer = undefined;
      }
      if (!req) {
        chainWorker.cancelPending();
        bundle.value = undefined;
        settledPlanRequest.value = undefined;
        planningBusy.value = false;
        return;
      }
      planningBusy.value = true;
      void chainWorker
        .solve({
          catalog: req.catalog,
          workforceNeeds: req.workforceNeeds,
          extractableEntries: req.extractableEntries,
          cxPrices: req.cxPrices,
          exchange: req.exchange,
          priceMode: req.priceMode,
          ignoredMats: req.ignoredMats,
          mmMats: req.mmMats,
          massEntries: req.massEntries,
          config: req.cfg,
          planetsVersion: req.planetsVersion,
          planets: req.planets,
          pool: req.pool,
          economics: req.economics,
          existingSites: req.existingSites,
          details: req.details,
          planetEnvs: req.planetEnvs,
          liveCogcByPlanet: req.liveCogcByPlanet,
          popr: req.popr,
          planetOptions: req.planetOptions,
          manualSelections: req.manualSelections,
          selectedRouteId: req.selectedRouteId,
          onlyRouteId: req.onlyRouteId,
          marketCurrency: exchangesStore.getByCode(req.exchange)?.currency.code,
          allowAnyFeeCurrency: req.exchange === 'UNIVERSE',
          topN: 5,
        })
        .then(result => {
          if (dead || seq !== solveSeq) {
            return;
          }
          if (result !== undefined) {
            const prevSettled = settledPlanRequest.value;
            const prevAlts = bundle.value?.plan.alternatives;
            if (
              req.refinePasses > 0 &&
              req.onlyRouteId &&
              prevSettled?.id === req.id &&
              prevAlts &&
              prevAlts.length > result.plan.alternatives.length
            ) {
              const updatedSelected = result.plan.alternatives.find(
                a => a.id === result.plan.selectedRouteId,
              );
              const mergedAlts = updatedSelected
                ? prevAlts.map(a => (a.id === updatedSelected.id ? updatedSelected : a))
                : prevAlts;
              bundle.value = {
                ...result,
                plan: {
                  ...result.plan,
                  alternatives: mergedAlts,
                },
              };
            } else {
              bundle.value = result;
            }
            settledPlanRequest.value = req;
            // After an explicit user-triggered solve (initial pass), fetch FIO details & FIO envs
            // for matched/candidate planets (no PrUn game-server WS calls) and allow at most 1 refinement pass.
            if (req.refinePasses === 0) {
              const r = result.recommendation;
              const detailIds = [...r.candidatesByBase.values()].flatMap(l =>
                l.map(c => c.planet.id),
              );
              planetData.fetchPlanetDetails(detailIds, ids => scheduleRefine(ids));

              const envIds = [
                ...[...r.selectedByBase.values()]
                  .map(c => c?.planet.id.toUpperCase())
                  .filter((id): id is string => Boolean(id)),
                ...[...r.candidatesByBase.values()].flatMap(l =>
                  l.map(c => c.planet.id.toUpperCase()),
                ),
              ];
              planetData.fetchCandidateEnvs(envIds, ids => scheduleRefine(ids));
            }
          }
          planningBusy.value = false;
        })
        .catch(err => {
          if (dead || seq !== solveSeq) {
            return;
          }
          planningBusy.value = false;
          notice.err = err instanceof Error ? err.message : '产业链规划计算失败，请稍后重试。';
        });
    },
    { flush: 'sync' },
  );

  const plan = computed(() => bundle.value?.plan);
  const rec = computed(() => bundle.value?.recommendation);

  const activeCfg = computed(() => settledPlanRequest.value?.cfg ?? solverConfig.value);
  const activeIsPureRetrofit = computed(
    () =>
      (activeCfg.value.existingSiteIds?.length ?? 0) > 0 && activeCfg.value.allowNewBases === false,
  );
  const activeEconomics = computed(() => settledPlanRequest.value?.economics ?? economics.value);
  const activeTargets = computed(() => settledPlanRequest.value?.targets ?? targets.value);
  const activeExchange = computed(() => settledPlanRequest.value?.exchange ?? uiConfig.exchange);
  const activePriceMode = computed(() => settledPlanRequest.value?.priceMode ?? uiConfig.priceMode);
  const anchorExchangeActive = computed<ExchangeCode | 'UNIVERSE'>(() => {
    const code = activeExchange.value.toUpperCase();
    return (code in CX_SYSTEMS ? code : 'UNIVERSE') as ExchangeCode | 'UNIVERSE';
  });
  const activeUseHq = computed(() => settledPlanRequest.value?.useHq ?? uiConfig.useHq);
  const activeCompanyHq = computed(
    () => settledPlanRequest.value?.companyHq ?? (uiConfig.useHq ? companyHq.value : undefined),
  );
  const priceStale = computed(
    () => Boolean(settledPlanRequest.value) && settledPlanRequest.value!.priceAge !== cxStore.age,
  );
  const finPricingMismatch = computed(() => {
    const pricing = userData.settings.pricing;
    const finMode = (pricing.method as ChainPriceMode | undefined) ?? 'DEFAULT';
    return activeExchange.value !== pricing.exchange || activePriceMode.value !== finMode;
  });
  const planExportTag = computed(() => {
    const u = [...new Set(activeTargets.value.map(t => t.ticker))];
    return u.length === 0
      ? '链'
      : u.length <= 3
        ? u.join('+')
        : `${u.slice(0, 2).join('+')}等${u.length}产`;
  });
  const activeExchangeCurrency = computed(
    () => exchangesStore.getByCode(activeExchange.value)?.currency.code,
  );
  const planCatalogMap = computed(
    () =>
      new Map(
        (settledPlanRequest.value?.catalog ?? fioBuildingsStore.buildings ?? []).map(b => [
          b.Ticker,
          b,
        ]),
      ),
  );
  const nonExtRec = computed(() =>
    buildNonExtRecipes(
      settledPlanRequest.value?.catalog ?? fioBuildingsStore.buildings ?? [],
      activeEconomics.value,
    ),
  );
  const editingKeys = computed(() => {
    const set = new Set<string>();
    for (const [key, st] of Object.entries(baseOverrides)) {
      if (st.editing === true) {
        set.add(key);
      }
    }
    return set;
  });
  const hasAnyEditing = computed(() => editingKeys.value.size > 0);

  // Committed planet selection map (isolated from transient `draftEdit` / `planetDraft` changes)
  const committedBasePlanetMap = computed(() => {
    const out = new Map<string, string>();
    for (const base of plan.value?.bases ?? []) {
      const manId = manualPlanetsMap.value[base.key];
      if (manId) {
        const canonical = planetData.planetByIdUpper.value.get(manId.toUpperCase())?.id ?? manId;
        out.set(base.key, canonical);
        continue;
      }
      const picked = rec.value?.selectedByBase.get(base.key);
      if (picked) {
        out.set(base.key, picked.planet.id);
      }
    }
    return out;
  });

  const committedPlanetUseCount = computed(() => {
    const counts = new Map<string, number>();
    for (const pid of committedBasePlanetMap.value.values()) {
      const upper = pid.toUpperCase();
      counts.set(upper, (counts.get(upper) ?? 0) + 1);
    }
    return counts;
  });

  const hasAnyPlanetConflict = computed(() =>
    [...committedPlanetUseCount.value.values()].some(count => count > 1),
  );

  const hasAnyRetrofitMissing = computed(() => {
    if (!activeIsPureRetrofit.value) {
      return false;
    }
    const allowed = new Set((activeCfg.value.existingSiteIds ?? []).map(id => id.toUpperCase()));
    return (plan.value?.bases ?? []).some(base => {
      const pid = committedBasePlanetMap.value.get(base.key);
      return !pid || !allowed.has(pid.toUpperCase());
    });
  });

  // Packer context for per-base manual-edit preview; intentionally ignores `draftEdit` mutations
  const draftCtx = computed(() => {
    const req = settledPlanRequest.value;
    if (!req) {
      return undefined;
    }
    const constraints = req.pool
      ? createPlanetConstraints({
          planets: req.planets,
          pool: req.pool,
          details: planetData.details.value,
          planetEnvs: planetData.envs.value,
          liveCogcByPlanet: planetData.liveCogcByPlanet.value,
          popr: planetData.popr.value,
          options: req.planetOptions,
          existingSites: req.existingSites,
          allowNewBases: req.cfg.allowNewBases,
          manualSelections: {
            ...Object.fromEntries(
              [...(rec.value?.selectedByBase ?? [])].flatMap(([k, c]) =>
                c ? [[k, c.planet.id] as const] : [],
              ),
            ),
            ...manualPlanetsMap.value,
          },
          corporateHqPlanetId: req.cfg.corporateHqPlanetId,
        })
      : undefined;
    const editingSet = editingKeys.value;
    const effectiveStoOv = Object.fromEntries(
      Object.entries({ ...req.cfg.stoOverrides, ...stoOverridesMap.value }).filter(
        ([k]) => !editingSet.has(k),
      ),
    );
    return createPackerContext(
      req.catalog,
      req.workforceNeeds,
      req.economics,
      {
        ...req.cfg,
        stoOverrides: effectiveStoOv,
        companyHqAddedPermits: plan.value?.plannedAddedPermits ?? req.cfg.companyHqAddedPermits,
      },
      constraints,
    );
  });

  // Prune stale baseOverrides keys when a new plan changes the base roster
  watch(plan, p => {
    if (!p || p.bases.length === 0) {
      return;
    }
    const validKeys = new Set(p.bases.map(b => b.key));
    for (const key of Object.keys(baseOverrides)) {
      if (!validKeys.has(key)) {
        delete baseOverrides[key];
      }
    }
  });

  // Reset selectedRouteId when core planning parameters change
  watch(
    () => [
      uiConfig.mode,
      uiConfig.exchange,
      uiConfig.priceMode,
      uiConfig.minAvg,
      uiConfig.minSingle,
      uiConfig.mktShare,
      uiConfig.minDays,
      uiConfig.minSelfShare,
      uiConfig.buildingCondition,
      uiConfig.fillSto,
      uiConfig.mergeMine,
      uiConfig.preferDedicatedBuildings,
      uiConfig.useHq,
      uiConfig.useCorpHq,
      uiConfig.corpHqPlanet,
      corporationHqPlanetId.value,
      uiConfig.maxJumps,
      uiConfig.normalOnly,
      uiConfig.allowGas,
      uiConfig.reqUnemp,
      allowNewBases.value,
      allowExpandExisting.value,
    ],
    () => {
      if (restoringSavedPlan) {
        return;
      }
      selectedRouteId.value = undefined;
    },
    { flush: 'sync' },
  );

  watch(
    () => [existingSiteIds.value.join(','), isPureRetrofit.value] as const,
    () => {
      if (restoringSavedPlan) {
        return;
      }
      planAttemptSeq++;
      clearNotice();
      selectedRouteId.value = undefined;
      if (existingSiteIds.value.length > 0) {
        void planetData.ensureSiteEnvs(existingSiteIds.value);
      }
      if (isPureRetrofit.value) {
        const keep = new Set(existingSiteIds.value.map(id => id.toUpperCase()));
        for (const [key, st] of Object.entries(baseOverrides)) {
          if (st.manualPlanetId && !keep.has(st.manualPlanetId.toUpperCase())) {
            delete st.manualPlanetId;
            delete st.planetDraft;
            delete st.planetError;
            pruneBaseState(key);
          }
        }
      }
    },
    { flush: 'sync' },
  );

  // Smart async refinement: ONLY trigger Pass-2 re-plan when active plan planets materially changed
  function scheduleRefine(ids: readonly string[]) {
    if (
      dead ||
      !plan.value ||
      !rec.value ||
      ids.length === 0 ||
      !canScheduleRefine({
        planningBusy: planningBusy.value,
        planRequestId: planRequest.value?.id,
        settledPlanRequestId: settledPlanRequest.value?.id,
        refinePasses: planRequest.value?.refinePasses,
        maxRefinePasses: MAX_REFINE_PASSES,
      })
    ) {
      return;
    }
    const req = planRequest.value!;
    clearTimeout(bgRefineTimer);
    bgRefineTimer = setTimeout(() => {
      bgRefineTimer = undefined;
      if (dead) {
        return;
      }
      const cur = planRequest.value;
      if (
        !cur ||
        cur.id !== req.id ||
        !canScheduleRefine({
          planningBusy: planningBusy.value,
          planRequestId: cur.id,
          settledPlanRequestId: settledPlanRequest.value?.id,
          refinePasses: cur.refinePasses,
          maxRefinePasses: MAX_REFINE_PASSES,
        })
      ) {
        return;
      }
      const nextDetails = { ...cur.details, ...planetData.details.value };
      const nextEnvs = Object.fromEntries(
        Object.entries({ ...cur.planetEnvs, ...planetData.envs.value }).map(([k, v]) => [
          k.toUpperCase(),
          v,
        ]),
      );
      const nextLiveCogc = { ...cur.liveCogcByPlanet, ...planetData.liveCogcByPlanet.value };
      if (!hasMaterialPlanetChanges(plan.value, rec.value, nextDetails, nextEnvs, nextLiveCogc)) {
        return;
      }
      planRequest.value = buildRefinedPlanRequest({
        currentRequest: cur,
        currentSelectedRouteId: plan.value?.selectedRouteId,
        nextDetails,
        nextEnvs,
        nextLiveCogc,
        existingSites:
          existingSiteIds.value.length > 0 ? selectedExistingSites.value : cur.existingSites,
      });
    }, 120);
  }

  // Editing & override actions
  const pinRoute = () => {
    if (selectedRouteId.value === undefined && plan.value?.selectedRouteId) {
      selectedRouteId.value = plan.value.selectedRouteId;
    }
  };

  const flushOpenDrafts = () => {
    for (const [key, st] of Object.entries(baseOverrides)) {
      if (!st.editing) {
        continue;
      }
      const draft = st.draftEdit;
      delete st.draftEdit;
      st.editing = false;
      if (draft !== undefined) {
        delete st.stoCount;
        if (hasManualBaseEdit(draft) || draft.housingCounts !== undefined) {
          pinRoute();
          st.edit = draft;
        } else {
          delete st.edit;
        }
      }
      pruneBaseState(key);
    }
  };

  const commitInputs = () => {
    flushOpenDrafts();
    for (const r of termRows.value) {
      commitRow(r);
    }
    if (quickAdd.value.trim()) {
      addRow(quickAdd.value);
    }
  };

  const onRowModeChange = (r: TermRow) => {
    if (
      r.mode === 'output' &&
      (r.dailyOutput === undefined || !Number.isFinite(r.dailyOutput) || r.dailyOutput <= 0)
    ) {
      const cur = r.ticker ? (plan.value?.targetDailyOutputs[r.ticker] ?? 0) : 0;
      r.dailyOutput = cur > 0 ? Math.max(1, Math.round(cur)) : 100;
    }
  };

  const mutEdit = (key: string, fn: (d: ChainBaseManualEdit) => ChainBaseManualEdit) => {
    const st = ensureBaseState(key);
    if (st.editing) {
      st.draftEdit = fn({ ...(st.draftEdit ?? {}) });
      return;
    }
    pinRoute();
    const next = fn({ ...(st.edit ?? {}) });
    if (hasManualBaseEdit(next) || next.housingCounts !== undefined) {
      st.edit = next;
    } else {
      delete st.edit;
      pruneBaseState(key);
    }
  };

  const toggleEdit = (base: ChainPlannedBase) => {
    const st = ensureBaseState(base.key);
    if (st.editing) {
      const draft = st.draftEdit;
      delete st.draftEdit;
      st.editing = false;
      if (draft !== undefined) {
        delete st.stoCount;
        if (hasManualBaseEdit(draft) || draft.housingCounts !== undefined) {
          pinRoute();
          st.edit = draft;
        } else {
          delete st.edit;
        }
      }
      pruneBaseState(base.key);
      return;
    }
    const init = st.edit !== undefined ? cloneBaseEdit(st.edit) : {};
    if (init.stoCount === undefined && st.stoCount !== undefined) {
      init.stoCount = st.stoCount;
    }
    st.draftEdit = init;
    st.editing = true;
  };

  const cancelEdit = (key: string) => {
    const st = baseOverrides[key] as BaseUiState | undefined;
    if (st === undefined) {
      return;
    }
    delete st.draftEdit;
    st.editing = false;
    pruneBaseState(key);
  };

  const resetBase = (key: string) => {
    delete baseOverrides[key];
  };

  const setPlanetDraft = (baseKey: string, value: string) => {
    const st = ensureBaseState(baseKey);
    st.planetDraft = value;
    delete st.planetError;
    if (!value) {
      pruneBaseState(baseKey);
    }
  };

  const setAddBuildingPick = (baseKey: string, ticker: string) => {
    const st = ensureBaseState(baseKey);
    st.addBuildingPick = ticker;
  };

  const onSelectPlanet = (baseKey: string, planetId: string) => {
    const st = baseOverrides[baseKey] as BaseUiState | undefined;
    if (st !== undefined) {
      delete st.planetError;
    }
    if (!planetId) {
      clearManualPlanet(baseKey);
      return;
    }
    setManualPlanet(baseKey, planetId);
  };

  const setManualPlanet = (baseKey: string, planetId: string) => {
    pinRoute();
    const upper = planetId.toUpperCase();
    for (const [otherKey, otherSt] of Object.entries(baseOverrides)) {
      if (otherKey !== baseKey && otherSt.manualPlanetId?.toUpperCase() === upper) {
        delete otherSt.manualPlanetId;
        delete otherSt.planetDraft;
        delete otherSt.planetError;
        pruneBaseState(otherKey);
      }
    }
    const st = ensureBaseState(baseKey);
    st.manualPlanetId = planetId;
    st.planetDraft = planetId;
    delete st.planetError;
    void planetData.ensureSiteEnvs([planetId], undefined, { requestLiveCogc: true });
    planetData.fetchPlanetDetails([planetId]);
  };

  const clearManualPlanet = (baseKey: string) => {
    const st = baseOverrides[baseKey] as BaseUiState | undefined;
    if (st === undefined) {
      return;
    }
    delete st.manualPlanetId;
    delete st.planetDraft;
    delete st.planetError;
    pruneBaseState(baseKey);
  };

  const findPlanetByInput = (raw: string): SearchPlanet | undefined => {
    const q = raw.trim().toUpperCase();
    if (!q) {
      return undefined;
    }
    const direct =
      planetData.planetByIdUpper.value.get(q) ?? planetData.planetByNameUpper.value.get(q);
    if (direct) {
      return direct;
    }
    const firstToken = q.split(/\s+/)[0];
    return firstToken ? planetData.planetByIdUpper.value.get(firstToken) : undefined;
  };

  const applyManualPlanetInput = (baseKey: string, rawInput?: string) => {
    const st = ensureBaseState(baseKey);
    const raw = (rawInput ?? st.planetDraft ?? '').trim();
    if (!raw) {
      clearManualPlanet(baseKey);
      return;
    }
    const matched = findPlanetByInput(raw);
    if (!matched) {
      st.planetError = `未在星图中找到星球「${raw}」`;
      return;
    }
    if (activeIsPureRetrofit.value && !selectedSiteByPlanet.value.has(matched.id.toUpperCase())) {
      st.planetError = `纯改造模式仅可指定已选现有基地（${matched.id} 未被选中）`;
      return;
    }
    delete st.planetError;
    setManualPlanet(baseKey, matched.id);
  };

  const stepSto = (base: ChainPlannedBase, delta: number) => {
    const st = baseOverrides[base.key];
    const cur = (st?.editing ? st.draftEdit : st?.edit)?.stoCount ?? st?.stoCount ?? base.stoCount;
    const next = clampInt(cur + delta, 0, 12, cur);
    if (st?.editing || hasManualBaseEdit(st?.edit)) {
      mutEdit(base.key, d => ({ ...d, stoCount: next }));
    } else {
      pinRoute();
      ensureBaseState(base.key).stoCount = next;
    }
  };

  const resetSto = (key: string) => {
    const st = baseOverrides[key] as BaseUiState | undefined;
    if (st === undefined) {
      return;
    }
    if (!st.editing) {
      delete st.stoCount;
    }
    if (st.editing || st.edit?.stoCount !== undefined) {
      mutEdit(key, d => {
        const c = { ...d };
        delete c.stoCount;
        return c;
      });
    }
    pruneBaseState(key);
  };

  const setNodeOverride = (ticker: string, value: string) => {
    selectedRouteId.value = undefined;
    if (value === 'auto') {
      delete nodeOverrides[ticker];
    } else {
      nodeOverrides[ticker] =
        value === 'buy' ? { mode: 'buy' } : { mode: 'produce', recipeId: value };
    }
  };

  const selectRoute = (id: string) => {
    clearMicroEdits();
    selectedRouteId.value = id;
    void startPlanning();
  };

  const enableAllowNewBasesAndReplan = () => {
    allowNewBases.value = true;
    void startPlanning();
  };

  const resetAllOverrides = () => {
    planAttemptSeq++;
    selectedRouteId.value = undefined;
    planRequest.value = undefined;
    clearMicroEdits();
  };

  const hasAnyOverride = computed(
    () =>
      Object.keys(nodeOverrides).length > 0 ||
      Object.values(baseOverrides).some(
        st => st.stoCount !== undefined || st.manualPlanetId !== undefined || st.edit !== undefined,
      ),
  );

  // Core planning trigger
  async function startPlanning() {
    const attempt = ++planAttemptSeq;
    commitInputs();
    if (!ready.value) {
      return;
    }
    clearNotice();
    const initT = targets.value;
    if (initT.length === 0) {
      planRequest.value = undefined;
      return;
    }

    const prevTickers = planRequest.value
      ? [...new Set(planRequest.value.targets.map(x => x.ticker))].sort().join(',')
      : undefined;
    const nextTickers = [...new Set(initT.map(x => x.ticker))].sort().join(',');
    if (prevTickers !== undefined && prevTickers !== nextTickers) {
      selectedRouteId.value = undefined;
      clearMicroEdits();
    }

    if (existingSiteIds.value.length > 0) {
      if (planetData.sitesBusy.value) {
        notice.err = '正在读取现有基地数据，请稍候';
        return;
      }
      if (!sitesStore.fetched.value) {
        notice.err = '尚未读取现有基地数据，正在尝试读取…';
        await planetData.loadExistingSites(existingSiteIds.value, ids => scheduleRefine(ids));
        if (dead || attempt !== planAttemptSeq) {
          return;
        }
        if (sitesStore.fetched.value) {
          notice.err = undefined;
          notice.ok = '现有基地已读取，请点击「规划」重新计算';
        }
        return;
      }
      const knownIds = new Set(planetData.existingSites.value.map(site => site.planetId));
      const missingIds = existingSiteIds.value.filter(id => !knownIds.has(id.toUpperCase()));
      if (missingIds.length > 0) {
        notice.err = `选中的现有基地数据不存在：${missingIds.join('、')}`;
        return;
      }
      await planetData.ensureSiteEnvs(existingSiteIds.value, undefined, { requestLiveCogc: true });
      if (dead || attempt !== planAttemptSeq || !ready.value) {
        return;
      }
    }

    const currentTargets = targets.value;
    if (currentTargets.length === 0) {
      planRequest.value = undefined;
      return;
    }

    const draftSnapshot = buildCurrentDraftSnapshot();
    if (
      planRequest.value &&
      (bundle.value !== undefined || planningBusy.value) &&
      areChainDraftsEqual(draftSnapshot, planRequest.value.draftSnapshot)
    ) {
      return;
    }

    const opts: PlanetPoolOptions = { ...planetOptions.value };
    const p = planetData.planets.value;
    const poolKey = `${planetData.ver.idx}|${p.length}|${opts.anchorExchange}|${opts.maxCxJumps ?? ''}|${opts.normalEnvOnly ? 1 : 0}|${opts.allowGasPlanets ? 1 : 0}|${opts.requireUnemployedWorkforce ? 1 : 0}|${opts.allowNewBases === false ? 0 : 1}|${(opts.existingSiteIds ?? []).join(',')}|${(opts.ownedPlanetIds ?? []).join(',')}|${(opts.retrofitPlanetIds ?? []).join(',')}`;
    if (poolKey !== cachedPoolKey) {
      cachedPoolKey = poolKey;
      cachedPool = p.length > 0 ? buildIndexedPlanetPool(p, opts) : undefined;
    }

    const rawCxPrices = toRaw(cxStore.prices);
    const ignoredList = [...ignoredMats.value];
    const mmList = [...mmMats.value];
    const massEntries = [...massMap.value.entries()];
    const extractableEntries = [...extractable.value.entries()];

    const econ = createChainEconomics(
      rawCxPrices,
      uiConfig.exchange,
      uiConfig.priceMode,
      new Set(ignoredList),
      new Set(mmList),
      new Map(massEntries),
    );
    const snapshotCfg = cloneConfigSnapshot(solverConfig.value);

    planRequest.value = {
      id: ++planReqSeq,
      targets: snapshotCfg.targets?.map(x => ({ ...x })) ?? currentTargets.map(x => ({ ...x })),
      cfg: snapshotCfg,
      economics: econ,
      cxPrices: rawCxPrices,
      ignoredMats: ignoredList,
      mmMats: mmList,
      massEntries,
      planetOptions: opts,
      planetsVersion: planetData.ver.idx,
      planets: p,
      pool: cachedPool,
      existingSites: selectedExistingSites.value,
      extractable: new Map(extractableEntries),
      extractableEntries,
      catalog: toRaw(fioBuildingsStore.buildings!),
      workforceNeeds: toRaw(workforceNeedsStore.needs!),
      details: { ...planetData.details.value },
      planetEnvs: { ...planetData.envs.value },
      liveCogcByPlanet: { ...planetData.liveCogcByPlanet.value },
      popr: { ...planetData.popr.value },
      manualSelections: { ...manualPlanetsMap.value },
      selectedRouteId: selectedRouteId.value,
      onlyRouteId: undefined,
      exchange: uiConfig.exchange,
      priceMode: uiConfig.priceMode,
      priceAge: cxStore.age,
      useHq: uiConfig.useHq,
      companyHq: snapshotCfg.companyHq,
      draftSnapshot,
      refinePasses: 0,
    };
  }

  // ── JH Persistence (Native v2 UserData.ChainPlan) ──
  const jhChainPlanId = ref<string | undefined>();
  const savedChainPlans = computed(() =>
    [...userData.chainPlans].sort((a, b) => b.savedAt - a.savedAt),
  );
  const savedChainPlan = computed(() =>
    jhChainPlanId.value ? userData.chainPlans.find(p => p.id === jhChainPlanId.value) : undefined,
  );
  const restorePlanId = ref('');

  watch(
    [savedChainPlans, jhChainPlanId],
    ([list, currentId]) => {
      if (currentId !== undefined && list.some(p => p.id === currentId)) {
        restorePlanId.value = currentId;
        return;
      }
      if (!list.some(p => p.id === restorePlanId.value)) {
        restorePlanId.value = list[0]?.id ?? '';
      }
    },
    { immediate: true },
  );

  function buildSavedChainPlanV2(id: string, name: string): ChainPlanV2 {
    const planV2: ChainPlanV2 = {
      version: 2,
      id,
      name,
      savedAt: Date.now(),
      targets: savedTargetsSnapshot(),
      config: { ...uiConfig },
      existingSiteIds: [...existingSiteIds.value],
      allowNewBases: allowNewBases.value,
      allowExpandExisting: allowExpandExisting.value,
      nodeOverrides: Object.fromEntries(
        Object.entries(nodeOverrides).map(([k, v]) => [k, { ...v }]),
      ),
      baseOverrides: toSavedBaseOverrides(baseOverrides),
    };
    if (selectedRouteId.value) {
      planV2.selectedRouteId = selectedRouteId.value;
    }
    if (plan.value) {
      planV2.baseCount = plan.value.bases.length;
    }
    return cloneChainPlan(planV2 as UserData.ChainPlan) as ChainPlanV2;
  }

  function saveToJH(ev: Event) {
    commitInputs();
    clearNotice();
    if (targets.value.length === 0) {
      notice.err = '请先设置至少 1 个终端产物再保存规划';
      return;
    }
    const existing = savedChainPlan.value;
    const modeSuffix =
      existingSiteIds.value.length === 0 ? '' : allowNewBases.value ? '（混合）' : '（改造）';
    const defaultName = existing?.name ?? `${exportTag.value} 产业链${modeSuffix}`;
    showTileOverlay(ev, SavePlanOverlay, {
      title: '保存产业链规划',
      initialName: defaultName,
      isExisting: existing !== undefined,
      onSave(name: string, saveAsNew: boolean) {
        if (isUserDataReadOnly()) {
          notice.warn =
            '当前存储处于只读保护模式，未写入用户数据；请解除只读保护后再保存产业链规划';
          return;
        }
        const id = saveAsNew || !existing ? crypto.randomUUID() : existing.id;
        const saved = buildSavedChainPlanV2(id, name);
        const idx = userData.chainPlans.findIndex(p => p.id === id);
        if (idx >= 0) {
          userData.chainPlans[idx] = saved as UserData.ChainPlan;
        } else {
          userData.chainPlans.push(saved as UserData.ChainPlan);
        }
        jhChainPlanId.value = saved.id;
        notice.ok = `已保存产业链规划「${saved.name}」至 XIT JH，下次可从 XIT JH 重新打开读取`;
      },
    });
  }

  function restoreFromJH(rawPlanOrId?: UserData.ChainPlan | string) {
    const rawPlan =
      typeof rawPlanOrId === 'string'
        ? userData.chainPlans.find(p => p.id === rawPlanOrId)
        : rawPlanOrId !== undefined
          ? rawPlanOrId
          : userData.chainPlans.find(p => p.id === restorePlanId.value);
    if (!rawPlan) {
      notice.err = '请先选择要恢复的已保存产业链规划';
      return;
    }
    const saved = normalizeChainPlanToV2(cloneChainPlan(rawPlan));
    restoringSavedPlan = true;
    try {
      planAttemptSeq++;
      planRequest.value = undefined;
      clearNotice();
      clearMicroEdits();
      for (const timer of rowTimers.values()) {
        clearTimeout(timer);
      }
      rowTimers.clear();

      jhChainPlanId.value = saved.id;
      Object.assign(uiConfig, saved.config);
      if (saved.config.maxJumps === undefined) {
        delete uiConfig.maxJumps;
      }

      const restoredRows: TermRow[] = saved.targets.map(t => ({
        uid: uidSeq++,
        draft: t.ticker,
        ticker: t.ticker,
        mode: t.mode,
        baseCount: t.baseCount,
        dailyOutput: t.mode === 'output' ? t.dailyOutput : undefined,
      }));
      termRows.value = restoredRows.length > 0 ? restoredRows : [mkRow('')];
      quickAdd.value = '';

      existingSiteIds.value = [...saved.existingSiteIds];
      allowNewBases.value = saved.allowNewBases;
      allowExpandExisting.value = saved.allowExpandExisting;
      selectedRouteId.value = saved.selectedRouteId;

      for (const [k, v] of Object.entries(saved.nodeOverrides)) {
        nodeOverrides[k] = { ...v };
      }
      for (const [k, v] of Object.entries(saved.baseOverrides)) {
        const entry: BaseUiState = {};
        if (v.stoCount !== undefined) {
          entry.stoCount = v.stoCount;
        }
        if (v.manualPlanetId) {
          entry.manualPlanetId = v.manualPlanetId;
          entry.planetDraft = v.manualPlanetId;
        }
        if (v.edit) {
          entry.edit = cloneBaseEdit(v.edit);
        }
        if (!isBaseUiStateEmpty(entry)) {
          baseOverrides[k] = entry;
        }
      }
    } finally {
      restoringSavedPlan = false;
    }

    notice.ok = `已读取产业链规划「${saved.name}」，点击上方「规划」开始计算`;
  }

  function resetToBlank() {
    restoringSavedPlan = true;
    try {
      planAttemptSeq++;
      planRequest.value = undefined;
      jhChainPlanId.value = undefined;
      clearNotice();
      clearMicroEdits();
      for (const timer of rowTimers.values()) {
        clearTimeout(timer);
      }
      rowTimers.clear();

      const defaultExchange = exchangeOptions.value.includes(
        userData.settings.pricing.exchange || 'IC1',
      )
        ? userData.settings.pricing.exchange || 'IC1'
        : (exchangeOptions.value[0] ?? 'IC1');
      const defaults = createDefaultChainUiConfig({
        exchange: defaultExchange,
        priceMode: (userData.settings.pricing.method as ChainPriceMode | undefined) ?? 'DEFAULT',
      });
      Object.assign(uiConfig, defaults);
      delete uiConfig.maxJumps;

      existingSiteIds.value = [];
      allowNewBases.value = true;
      allowExpandExisting.value = false;
      selectedRouteId.value = undefined;
      termRows.value = [mkRow('')];
      quickAdd.value = '';
    } finally {
      restoringSavedPlan = false;
    }
  }

  // Chain workspace consumption (JH -> CHAIN handoff)
  const chainWorkspace = getTileState(CHAIN_WORKSPACE_KEY) as Record<string, unknown>;
  let chainWorkspaceInitialMount = true;

  function loadFromChainWorkspace() {
    const isInitialMount = chainWorkspaceInitialMount;
    chainWorkspaceInitialMount = false;
    if (!canTileConsumeChainWorkspace(chainWorkspace, tile, isInitialMount)) {
      return;
    }
    const isBlank = chainWorkspace[CHAIN_WORKSPACE_BLANK_KEY] === true;
    const incoming = chainWorkspace[CHAIN_WORKSPACE_PLAN_KEY] as UserData.ChainPlan | undefined;
    for (const key of Object.keys(chainWorkspace)) {
      delete chainWorkspace[key];
    }
    if (isBlank) {
      resetToBlank();
      return;
    }
    if (incoming && typeof incoming === 'object') {
      restoreFromJH(incoming);
    }
  }

  watch(
    () => chainWorkspace[CHAIN_WORKSPACE_REQUEST_ID_KEY],
    () => {
      loadFromChainWorkspace();
    },
    { immediate: true, flush: 'sync' },
  );

  // ── BPLAN / JH / CBUY Exports ──
  async function exportPlansToBplanOrJh(
    bases: readonly ChainPlannedBase[],
    target: 'bplan' | 'jh',
  ) {
    if (busyExport.value || bases.length === 0) {
      return;
    }
    busyExport.value = true;
    clearNotice();
    try {
      const activeExistingSiteIds = activeCfg.value.existingSiteIds ?? [];
      const pureRetrofit =
        activeExistingSiteIds.length > 0 && activeCfg.value.allowNewBases === false;
      const tag = planExportTag.value;
      const exportExchange = activeExchange.value;
      const exportCorpHqPlanetId = activeCfg.value.corporateHqPlanetId;
      const selectedExistingSet = new Set(activeExistingSiteIds.map(id => id.toUpperCase()));

      const selMap = new Map<string, string>();
      for (const [k, cand] of rec.value?.selectedByBase ?? []) {
        if (cand) {
          selMap.set(k, cand.planet.id);
        }
      }
      for (const [k, id] of Object.entries(manualPlanetsMap.value)) {
        const canonical = planetData.planetByIdUpper.value.get(id.toUpperCase())?.id ?? id;
        selMap.set(k, canonical);
      }

      const seenExportPlanets = new Set<string>();
      for (const base of bases) {
        const pid = selMap.get(base.key) ?? '';
        const upper = pid.toUpperCase();
        if (upper) {
          if (seenExportPlanets.has(upper)) {
            throw new Error(
              `多座基地落在同一星球 ${pid}，请先点击「规划」重新分配或修改落点后再导出。`,
            );
          }
          seenExportPlanets.add(upper);
        }
      }

      let hasRetrofitExport = false;
      const exportedPlans = await Promise.all(
        bases.map(async base => {
          const pid = selMap.get(base.key) ?? '';
          const upper = pid.toUpperCase();
          if (pureRetrofit && !pid) {
            throw new Error(`目标基地「${base.label}」尚未匹配所选现有基地，导出已取消。`);
          }
          if (pureRetrofit && !selectedExistingSet.has(upper)) {
            throw new Error(
              `目标基地「${base.label}」的落点 ${pid} 不是所选现有基地，导出已取消。`,
            );
          }
          if (upper && existingSiteByPlanet.value.has(upper)) {
            hasRetrofitExport = true;
          }
          if (base.extractsResources.length > 0 && !pid) {
            throw new Error('开采基地尚未选择星球，导出已取消。');
          }
          let env = planetData.envOf(pid);
          if (pid && !env) {
            env = await loadPlanetEnvironment(pid).catch(() => undefined);
            if (env && !dead && materialsStore.fetched.value) {
              planetData.envs.value = { ...planetData.envs.value, [upper]: env };
            }
          }
          if (base.extractsResources.length > 0 && pid && !env) {
            throw new Error(`无法拉取 ${pid} 星球环境数据，导出已取消。`);
          }
          return buildBasePlanForExport({
            base,
            planName: `[${tag}链] ${base.label}${target === 'jh' && pid ? ` · ${pid}` : ''}`,
            exchange: exportExchange,
            planetId: pid,
            planetEnv: env,
            corporateHq: isCorporateHqPlanet(pid, exportCorpHqPlanetId),
          });
        }),
      );

      if (dead) {
        return;
      }

      if (target === 'bplan') {
        openBasePlan(exportedPlans[0]);
        if (hasRetrofitExport) {
          notice.ok = '已打开 BPLAN（仅写入竣工目标建筑，不包含拆旧动作）';
        }
      } else {
        if (isUserDataReadOnly()) {
          notice.warn = '当前存储处于只读保护模式，未写入 XIT JH 用户数据；请解除只读保护后再导出';
          return;
        }
        userData.basePlans.push(...exportedPlans);
        const retrofitNote = hasRetrofitExport ? '；仅写入竣工目标建筑，不包含拆旧动作' : '';
        notice.ok =
          exportedPlans.length === 1
            ? `已保存「${exportedPlans[0].name}」至 XIT JH${retrofitNote}`
            : `已批量保存全部 ${exportedPlans.length} 座基地至 XIT JH（可在 XIT BMAT 汇总建材）${retrofitNote}`;
      }
    } catch (err) {
      if (!dead) {
        notice.err = err instanceof Error ? err.message : '导出失败，请稍后重试。';
      }
    } finally {
      if (!dead) {
        busyExport.value = false;
      }
    }
  }

  async function exportAllToJh() {
    const currentPlan = plan.value;
    if (!currentPlan || currentPlan.bases.length === 0) {
      return;
    }
    if (hasAnyEditing.value) {
      notice.err = '请先完成或取消正在编辑的基地配置后再导出';
      return;
    }
    const ctx = draftCtx.value;
    const effectiveBases: ChainPlannedBase[] = [];
    for (const orig of currentPlan.bases) {
      const st = baseOverrides[orig.key];
      const manEdit = st?.edit;
      const hasSto = st?.stoCount !== undefined;
      const wantsPreview =
        hasManualBaseEdit(manEdit) || manEdit?.housingCounts !== undefined || hasSto;
      if (wantsPreview && ctx) {
        const previewEdit = hasSto ? { ...(manEdit ?? {}), stoCount: st.stoCount } : manEdit;
        const live = applyManualBaseEdit(ctx, orig, previewEdit ?? {});
        const pid = committedBasePlanetMap.value.get(orig.key);
        const planet = pid ? planetData.planetByIdUpper.value.get(pid.toUpperCase()) : undefined;
        if (planet) {
          const pickedEnv = planetData.envOf(planet.id);
          const pickedDet = planetData.details.value[planet.id];
          const shifted =
            live.extractsResources.some(
              r =>
                (estimateResourceFactor(
                  planet,
                  r,
                  pickedDet,
                  pickedEnv,
                  live.extractResourceTypes?.[r],
                ) ?? 0) <= 0,
            ) ||
            (live.hasFarming && !isFertilePlanet(planet, pickedEnv));
          if (shifted) {
            notice.err = `基地「${live.label}」修改后的产线与当前落点 ${planet.id} 不兼容，请先点击「规划」重算后再导出`;
            return;
          }
        }
        effectiveBases.push(live);
      } else {
        effectiveBases.push(orig);
      }
    }
    await exportPlansToBplanOrJh(effectiveBases, 'jh');
  }

  const committedEffectiveBaseMap = computed(() => {
    const out = new Map<string, ChainPlannedBase>();
    const currentPlan = plan.value;
    if (!currentPlan) {
      return out;
    }
    const ctx = draftCtx.value;
    for (const orig of currentPlan.bases) {
      const st = baseOverrides[orig.key];
      const manEdit = st?.edit;
      const hasSto = st?.stoCount !== undefined;
      const wantsPreview =
        hasManualBaseEdit(manEdit) || manEdit?.housingCounts !== undefined || hasSto;
      out.set(
        orig.key,
        wantsPreview && ctx
          ? applyManualBaseEdit(
              ctx,
              orig,
              hasSto ? { ...(manEdit ?? {}), stoCount: st.stoCount } : (manEdit ?? {}),
            )
          : orig,
      );
    }
    return out;
  });

  const hasAnyPlanetShift = computed(() => {
    const currentPlan = plan.value;
    if (!currentPlan) {
      return false;
    }
    const byId = planetData.planetByIdUpper.value;
    for (const orig of currentPlan.bases) {
      const effective = committedEffectiveBaseMap.value.get(orig.key);
      if (!effective || effective === orig) {
        continue;
      }
      const pid = committedBasePlanetMap.value.get(orig.key);
      const planet = pid ? byId.get(pid.toUpperCase()) : undefined;
      if (!planet) {
        continue;
      }
      const pickedEnv = planetData.envOf(planet.id);
      const pickedDet = planetData.details.value[planet.id];
      const shifted =
        effective.extractsResources.some(
          r =>
            (estimateResourceFactor(
              planet,
              r,
              pickedDet,
              pickedEnv,
              effective.extractResourceTypes?.[r],
            ) ?? 0) <= 0,
        ) ||
        (effective.hasFarming && !isFertilePlanet(planet, pickedEnv));
      if (shifted) {
        return true;
      }
    }
    return false;
  });

  const globalConstructionMaterialEntries = computed<ChainBaseConstructionMaterialEntry[]>(() => {
    const currentPlan = plan.value;
    if (!currentPlan || currentPlan.bases.length === 0) {
      return [];
    }
    const byId = planetData.planetByIdUpper.value;
    const reqEnvs = settledPlanRequest.value?.planetEnvs;
    const catalogMap = planCatalogMap.value;
    const out: ChainBaseConstructionMaterialEntry[] = [];
    for (const orig of currentPlan.bases) {
      const effectiveBase = committedEffectiveBaseMap.value.get(orig.key) ?? orig;
      const pid = committedBasePlanetMap.value.get(orig.key);
      const upper = pid?.toUpperCase();
      const existing = upper ? existingSiteByPlanet.value.get(upper) : undefined;
      const planet = upper ? byId.get(upper) : undefined;
      const envKey = planet?.id ?? upper;
      const planetEnv = envKey
        ? (planetData.envOf(envKey) ?? (upper ? reqEnvs?.[upper] : undefined))
        : undefined;
      const retrofit = computeBaseRetrofitPlan({
        base: effectiveBase,
        existing,
        planet,
        planetEnv,
        liveCogcPrograms: envKey ? planetData.liveCogcOf(envKey) : undefined,
        planetId: planet?.id ?? existing?.planetId,
        buildingByTicker: catalogMap,
      });
      out.push({
        baseKey: orig.key,
        baseLabel: effectiveBase.label,
        planetId: planet?.id ?? existing?.planetId,
        isRetrofit: existing !== undefined,
        hasEnv: planetEnv !== undefined || planet !== undefined,
        netMaterials: retrofit.materials.net,
      });
    }
    return out;
  });

  const hasAnyGlobalNetMaterials = computed(
    () =>
      Object.keys(
        aggregateChainNetConstructionMaterials(globalConstructionMaterialEntries.value).materials,
      ).length > 0,
  );

  function openCbuyQuote(days: number) {
    if (!plan.value) {
      return;
    }
    const payload = buildCbuyQuotePayload(
      plan.value.netPurchases,
      plan.value.workforcePurchases,
      planExportTag.value,
      days,
    );
    if (payload) {
      setRecipeQuote(payload);
      void showBuffer(`XIT CBUY ${RECIPE_QUOTE_PARAM}`);
    } else {
      notice.warn = notice.err = undefined;
      notice.ok = '当前方案无需外部采购原料或人口消耗品';
    }
  }

  async function refreshPoprData() {
    const res = await planetData.loadPopr({
      plan: plan.value,
      rec: rec.value,
      pool: settledPlanRequest.value?.pool ?? planRequest.value?.pool,
      planetOptions: planetOptions.value,
      requireUnemployedWorkforce: uiConfig.reqUnemp,
    });
    if (res.err) {
      notice.err = res.err;
    } else if (res.ok) {
      notice.err = undefined;
      notice.ok = res.ok;
    }
  }

  onBeforeUnmount(() => {
    dead = true;
    clearTimeout(bgRefineTimer);
    for (const timer of rowTimers.values()) {
      clearTimeout(timer);
    }
    rowTimers.clear();
  });

  return {
    planetData,
    companyHq,
    // Config & targets
    uiConfig,
    exchangeOptions,
    termRows,
    quickAdd,
    targets,
    exportTag,
    planExportTag,
    commitRow,
    onRowIn,
    addRow,
    delRow,
    onRowModeChange,
    // Unified existing sites controls
    existingSiteIds,
    allowNewBases,
    allowExpandExisting,
    isPureRetrofit,
    activeIsPureRetrofit,
    selectedExistingSites,
    selectedSiteByPlanet,
    existingSiteByPlanet,
    isExistingSiteSelected,
    toggleExistingSite,
    selectAllExistingSites,
    clearExistingSites,
    loadExistingSites,
    enableAllowNewBasesAndReplan,
    // Overrides & UI state
    selectedRouteId,
    nodeOverrides,
    baseOverrides,
    manualPlanetsMap,
    stoOverridesMap,
    baseEditsMap,
    hasAnyOverride,
    hasAnyEditing,
    committedBasePlanetMap,
    committedPlanetUseCount,
    committedEffectiveBaseMap,
    hasAnyPlanetConflict,
    hasAnyRetrofitMissing,
    hasAnyPlanetShift,
    showAdv,
    tab,
    busyExport,
    notice,
    // Market & HQ metadata
    knownTickers,
    ready,
    isLoading,
    bldMap,
    planCatalogMap,
    nonExtRec,
    extractable,
    economics,
    autoCorpHqId,
    manualCorpHqPlanet,
    corpHqPlanetId,
    corpHqPlanetMatch,
    corpHqSummary,
    planetOptions,
    solverConfig,
    draftCtx,
    // Active plan state
    planRequest,
    settledPlanRequest,
    planningBusy,
    dirty,
    priceStale,
    finPricingMismatch,
    bundle,
    plan,
    rec,
    activeCfg,
    activeEconomics,
    activeTargets,
    activeExchange,
    activePriceMode,
    anchorExchangeActive,
    activeUseHq,
    activeCompanyHq,
    activeExchangeCurrency,
    // Actions
    commitInputs,
    startPlanning,
    selectRoute,
    mutEdit,
    toggleEdit,
    cancelEdit,
    resetBase,
    setManualPlanet,
    onSelectPlanet,
    setPlanetDraft,
    setAddBuildingPick,
    clearManualPlanet,
    applyManualPlanetInput,
    stepSto,
    resetSto,
    setNodeOverride,
    resetAllOverrides,
    refreshPoprData,
    // JH persistence
    jhChainPlanId,
    savedChainPlans,
    savedChainPlan,
    restorePlanId,
    buildSavedChainPlanV2,
    saveToJH,
    restoreFromJH,
    resetToBlank,
    // Exports
    globalConstructionMaterialEntries,
    hasAnyGlobalNetMaterials,
    exportPlansToBplanOrJh,
    exportAllToJh,
    openCbuyQuote,
  };
}

export type ChainStore = ReturnType<typeof useChainStore>;

export const CHAIN_STORE_KEY: InjectionKey<ChainStore> = Symbol('XIT_CHAIN_STORE');

export function provideChainStore(store: ChainStore): void {
  provide(CHAIN_STORE_KEY, store);
}

export function useChainStoreContext(): ChainStore {
  const store = inject(CHAIN_STORE_KEY);
  if (!store) {
    throw new Error('useChainStoreContext() must be called inside a CHAIN.vue subtree');
  }
  return store;
}
