<script setup lang="ts">
import { toRaw, useId } from 'vue';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import PrunButton from '@src/components/PrunButton.vue';
import PrunLink from '@src/components/PrunLink.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import { withOptionalRareExchanges } from '@src/core/exchange-options';
import { EXPERT_BONUSES } from '@src/core/experts';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { cxStore } from '@src/infrastructure/fio/cx';
import {
  corporationHqPlanetId,
  corporationHqPlanetName,
  corporationProjectsStore,
  corporationStore,
  requestCorporationData,
} from '@src/infrastructure/prun-api/data/corporation';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { materialCategoriesStore } from '@src/infrastructure/prun-api/data/material-categories';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { userData } from '@src/store/user-data';
import { fixed0, fixed02, fixed1, fixed2, percent0, percent1, percent2 } from '@src/utils/format';
import {
  fioBuildingsStore,
  loadFioBuildings,
  type FioBuilding,
} from '@src/features/XIT/PLAN/fio-buildings';
import { ensureSitesLoaded, openBasePlan } from '@src/features/XIT/PLAN/open-plan';
import { loadPlanetEnvironment, type PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import { usePlanCompanyHq } from '@src/features/XIT/PLAN/use-plan-hq';
import {
  loadWorkforceNeeds,
  workforceNeedsStore,
  type WorkforceNeed,
} from '@src/features/XIT/PLAN/workforce-needs';
import {
  isFresh,
  readCache,
  readDetails,
  readPopr,
  refreshDetails,
  refreshIndex,
  refreshPopr,
  type PlanetDetail,
  type SearchPlanet,
  type Workforce,
} from '@src/features/XIT/PSEARCH/psearch-index';
import { CX_SYSTEMS, type ExchangeCode } from '@src/features/XIT/PSEARCH/psearch-jumps';
import { RECIPE_QUOTE_PARAM, recipeQuoteRef } from '@src/features/XIT/RECIPE/recipe-quote';
import {
  applyManualBaseEdit,
  createPackerContext,
  hasManualBaseEdit,
  isCorporateHqPlanet,
} from './chain-packer';
import {
  buildBasePlanForExport,
  buildIndexedPlanetPool,
  createPlanetConstraints,
  evaluateBaseOnPlanet,
  planChainWithPlanets,
} from './chain-planets';
import { inferExtractableResourceTypes } from './chain-recipes';
import {
  computeBaseRetrofitPlan,
  normalizeExistingSite,
  summarizeRetrofitPlans,
} from './chain-retrofit';
import * as T from './chain-types';
import * as H from './chain-ui-helpers';
import s from './CHAIN.module.css';

const listId = `rp-chain-tickers-${useId()}`;
let dead = false;
const hydrated = ref(false);
const planets = shallowRef<SearchPlanet[]>([]);
const details = shallowRef<Record<string, PlanetDetail>>({});
const popr = shallowRef<Record<string, Workforce>>({});
const envs = shallowRef<Record<string, PlanetEnvironment>>({});
const envOf = (id?: string) => (id ? envs.value[id.toUpperCase()] : undefined);
const ver = reactive({ idx: 0, det: 0, popr: 0, env: 0 });
const busy = reactive({ idx: false, detCnt: 0, popr: false, exp: false });
const idxErr = ref<string | undefined>();
const reqDet = new Set<string>();
const reqEnv = new Set<string>();
const selectedRetrofitIds = ref<string[]>([]);
const sitesBusy = ref(false);
const sitesErr = ref<string | undefined>();
const siteEnvInflight = new Map<string, Promise<void>>();

async function ensureIdx(force = false) {
  const c = readCache();
  if (!force && c && isFresh(c)) {
    planets.value = c.planets;
    ver.idx++;
    return;
  }
  if (busy.idx) {
    return;
  }
  busy.idx = true;
  idxErr.value = undefined;
  try {
    const fresh = await refreshIndex();
    if (!dead) {
      planets.value = fresh.planets;
      ver.idx++;
      if (force) {
        reqDet.clear();
        reqEnv.clear();
      }
    }
  } catch (err) {
    if (!dead) {
      idxErr.value = err instanceof Error ? err.message : '星球索引加载失败';
    }
  } finally {
    if (!dead) {
      busy.idx = false;
    }
  }
}

let hydrateT: ReturnType<typeof setTimeout> | undefined;
onMounted(() => {
  hydrateT = setTimeout(() => {
    hydrateT = undefined;
    if (dead) {
      return;
    }
    void loadFioBuildings();
    void loadWorkforceNeeds();
    requestCorporationData();
    const ci = readCache();
    if (ci) {
      planets.value = ci.planets;
      ver.idx++;
    }
    const cd = readDetails();
    if (cd) {
      details.value = cd.byPlanet;
      ver.det++;
    }
    const cp = readPopr();
    if (cp) {
      popr.value = cp.byPlanet;
      ver.popr++;
    }
    hydrated.value = true;
    void ensureIdx(false);
  }, 0);
});

interface TermRow {
  uid: number;
  draft: string;
  ticker: string;
  mode: 'bases' | 'output';
  baseCount: number;
  dailyOutput: number | undefined;
}
let uidSeq = 1;
const mkRow = (t = '', baseCount = 1): TermRow => {
  const n = t.trim().toUpperCase();
  return { uid: uidSeq++, draft: n, ticker: n, mode: 'bases', baseCount, dailyOutput: undefined };
};
const initCnt = new Map<string, number>();
for (const p of useXitParameters()) {
  const n = p.trim().toUpperCase();
  if (n) {
    initCnt.set(n, (initCnt.get(n) ?? 0) + 1);
  }
}
const termRows = ref<TermRow[]>(
  initCnt.size > 0 ? [...initCnt].map(([t, c]) => mkRow(t, H.clampInt(c, 1, 64, 1))) : [mkRow('')],
);
const quickAdd = ref('');
const rowTimers = new Map<number, ReturnType<typeof setTimeout>>();
const stopRowT = (id: number) => {
  clearTimeout(rowTimers.get(id));
  rowTimers.delete(id);
};
const commitRow = (r: TermRow) => {
  stopRowT(r.uid);
  r.ticker = r.draft = r.draft.trim().toUpperCase();
};
const onRowIn = (r: TermRow, e: Event) => {
  r.draft = (e.target as HTMLInputElement).value;
  stopRowT(r.uid);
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
    n && termRows.value.length === 1 && !termRows.value[0].ticker && !termRows.value[0].draft.trim()
      ? termRows.value[0]
      : undefined;
  if (dup) {
    dup.baseCount = H.clampInt(dup.baseCount + 1, 1, 64, dup.baseCount);
  } else if (only) {
    stopRowT(only.uid);
    only.draft = only.ticker = n;
  } else {
    termRows.value.push(mkRow(n, 1));
  }
  if (n) {
    quickAdd.value = '';
  }
};
const delRow = (id: number) => {
  stopRowT(id);
  const i = termRows.value.findIndex(r => r.uid === id);
  if (i >= 0) {
    termRows.value.splice(i, 1);
  }
};

const targets = computed<T.ChainTerminalTarget[]>(() =>
  termRows.value.flatMap<T.ChainTerminalTarget>(r => {
    const t = r.ticker.trim().toUpperCase();
    if (!t) {
      return [];
    }
    return r.mode === 'output'
      ? r.dailyOutput !== undefined && Number.isFinite(r.dailyOutput) && r.dailyOutput > 0
        ? [{ ticker: t, dailyOutput: r.dailyOutput }]
        : []
      : [{ ticker: t, baseCount: H.clampInt(r.baseCount, 1, 64, 1) }];
  }),
);
const exportTag = computed(() => {
  const u = [...new Set(targets.value.map(t => t.ticker))];
  return u.length === 0
    ? '链'
    : u.length <= 3
      ? u.join('+')
      : `${u.slice(0, 2).join('+')}等${u.length}产`;
});

const exOpts = computed(() =>
  withOptionalRareExchanges(['UNIVERSE', 'IC1', 'AI1', 'NC1', 'CI1', 'NC2', 'CI2']),
);
const ui = reactive({
  planMode: 'new' as T.ChainPlanMode,
  mode: 'profit' as T.ChainOptimizeMode,
  exchange: userData.settings.pricing.exchange || 'IC1',
  priceMode: ((userData.settings.pricing.method as T.ChainPriceMode | undefined) ??
    'DEFAULT') as T.ChainPriceMode,
  showAdv: false,
  minAvg: T.DEFAULT_MIN_AVG_BASE_PROFIT,
  minSingle: T.DEFAULT_MIN_SINGLE_BASE_PROFIT,
  mktShare: String(T.DEFAULT_MAX_SURPLUS_MARKET_SHARE),
  minDays: T.DEFAULT_MIN_STORAGE_DAYS,
  minSelfShare: Math.round(T.DEFAULT_MIN_SELF_PRODUCE_FULL_BASE_SHARE * 100),
  buildingCondition: 100,
  fillSto: true,
  mergeMine: true,
  useHq: true,
  useCorpHq: true,
  corpHqPlanet: '',
  maxJumps: undefined as number | undefined,
  normalOnly: false,
  allowGas: true,
  reqUnemp: false,
});
watch(
  exOpts,
  o => {
    if (o.length > 0 && !o.includes(ui.exchange)) {
      ui.exchange = o[0];
    }
  },
  { immediate: true },
);
const advChecks = [
  ['mergeMine', '开采与原矿处理可合并基地'],
  ['fillSto', '边角空地零成本补 STO'],
  ['normalOnly', '仅三正常星'],
  ['allowGas', '允许气态星'],
  ['reqUnemp', '要求失业人口充足'],
] as const;
const companyHq = usePlanCompanyHq();
const deb = reactive({
  minAvg: ui.minAvg,
  minSingle: ui.minSingle,
  minDays: ui.minDays,
  maxJumps: ui.maxJumps,
  corpHqPlanet: '',
});
let numT: ReturnType<typeof setTimeout> | undefined;
let bgT: ReturnType<typeof setTimeout> | undefined;
const flushDeb = () => {
  clearTimeout(numT);
  numT = undefined;
  deb.minAvg = H.nonNeg(ui.minAvg);
  deb.minSingle = H.nonNeg(ui.minSingle);
  deb.minDays = H.nonNeg(ui.minDays);
  deb.maxJumps = ui.maxJumps !== undefined && ui.maxJumps >= 0 ? ui.maxJumps : undefined;
  deb.corpHqPlanet = ui.corpHqPlanet.trim().toUpperCase();
};
watch(
  () => [ui.minAvg, ui.minSingle, ui.minDays, ui.maxJumps, ui.corpHqPlanet],
  () => {
    clearTimeout(numT);
    numT = setTimeout(flushDeb, 150);
  },
);
const commitInputs = () => {
  flushDeb();
  for (const r of termRows.value) {
    commitRow(r);
  }
  if (quickAdd.value.trim()) {
    addRow(quickAdd.value);
  }
};
onBeforeUnmount(() => {
  dead = true;
  for (const t of [hydrateT, numT, bgT, ...rowTimers.values()]) {
    clearTimeout(t);
  }
  rowTimers.clear();
});

const selRoute = ref<string | undefined>();
const nodeOv = reactive<Record<string, T.ChainNodeOverride>>({});
const stoOv = reactive<Record<string, number>>({});
const manPlanets = reactive<Record<string, string>>({});
const baseEdits = reactive<Record<string, T.ChainBaseManualEdit>>({});
const draftEdits = reactive<Record<string, T.ChainBaseManualEdit>>({});
const editing = reactive<Record<string, boolean>>({});
const addPick = reactive<Record<string, string>>({});
const tab = ref<'bases' | 'tree' | 'flows'>('bases');
const notice = reactive({
  ok: undefined as string | undefined,
  err: undefined as string | undefined,
});
const clearObj = (o: Record<string, unknown>) => {
  for (const k of Object.keys(o)) {
    delete o[k];
  }
};
const clearMicroEdits = () => {
  for (const m of [nodeOv, stoOv, manPlanets, baseEdits, draftEdits, editing, addPick]) {
    clearObj(m);
  }
};

const existingSites = computed<T.ChainExistingSite[]>(() => {
  const sites = sitesStore.all.value;
  if (!sites) {
    return [];
  }
  const planetById = new Map(planets.value.map(p => [p.id.toUpperCase(), p]));
  const out: T.ChainExistingSite[] = [];
  for (const site of sites) {
    const planetId = getEntityNaturalIdFromAddress(site.address)?.toUpperCase();
    if (!planetId) {
      continue;
    }
    const normalized = normalizeExistingSite(site, planetById.get(planetId), envOf(planetId));
    if (normalized) {
      out.push(normalized);
    }
  }
  return out.sort((a, b) => a.planetId.localeCompare(b.planetId));
});
const selectedRetrofitSites = computed<T.ChainExistingSite[]>(() => {
  const byPlanet = new Map(existingSites.value.map(site => [site.planetId, site]));
  return selectedRetrofitIds.value
    .map(id => byPlanet.get(id.toUpperCase()))
    .filter((site): site is T.ChainExistingSite => site !== undefined);
});
const selectedSiteByPlanet = computed(
  () => new Map(selectedRetrofitSites.value.map(site => [site.planetId, site])),
);
const isRetrofitSelected = (planetId: string) =>
  selectedRetrofitIds.value.includes(planetId.toUpperCase());
const toggleRetrofitSite = (planetId: string) => {
  const key = planetId.toUpperCase();
  selectedRetrofitIds.value = isRetrofitSelected(key)
    ? selectedRetrofitIds.value.filter(id => id !== key)
    : [...selectedRetrofitIds.value, key];
};
const siteBuildingsText = (site: T.ChainExistingSite) =>
  site.buildings.length > 0
    ? site.buildings.map(b => `${b.ticker}×${b.count}`).join('、')
    : '无建筑';
const siteFertilityText = (site: T.ChainExistingSite) => {
  if (site.fertility === undefined) {
    return '未知';
  }
  return site.fertility <= -1 ? '不可耕' : fixed2(site.fertility);
};
const retrofitSig = computed(() =>
  selectedRetrofitSites.value.map(site => ({
    siteId: site.siteId,
    planetId: site.planetId,
    area: site.area,
    usedArea: site.usedArea,
    investedPermits: site.investedPermits,
    maximumPermits: site.maximumPermits,
    buildings: site.buildings.map(b => ({
      ticker: b.ticker,
      count: b.count,
      area: b.area,
      platforms: b.platforms.map(p => [p.id, p.condition, p.reclaimableMaterials]),
    })),
  })),
);

async function ensureSiteEnvs(ids: readonly string[]) {
  if (!materialsStore.fetched.value) {
    return;
  }
  const need = [...new Set(ids.map(id => id.toUpperCase()))].filter(id => envOf(id) === undefined);
  const loaded: string[] = [];
  await Promise.all(
    need.map(async id => {
      let loading = siteEnvInflight.get(id);
      if (!loading) {
        loading = (async () => {
          const env = await loadPlanetEnvironment(id).catch(() => undefined);
          if (!dead && env) {
            envs.value = { ...envs.value, [id.toUpperCase()]: env };
            loaded.push(id.toUpperCase());
          }
        })().finally(() => siteEnvInflight.delete(id));
        siteEnvInflight.set(id, loading);
      }
      await loading;
    }),
  );
  if (!dead && loaded.length > 0) {
    scheduleRefine(loaded);
  }
}

async function loadExistingSites() {
  if (sitesBusy.value) {
    return;
  }
  sitesBusy.value = true;
  sitesErr.value = undefined;
  try {
    await ensureSitesLoaded();
    if (dead) {
      return;
    }
    if (!sitesStore.fetched.value) {
      sitesErr.value = '未能读取现有基地数据，请重试';
      return;
    }
    const ids = (sitesStore.all.value ?? [])
      .map(site => getEntityNaturalIdFromAddress(site.address)?.toUpperCase())
      .filter((id): id is string => Boolean(id));
    await ensureSiteEnvs(ids);
  } catch (err) {
    if (!dead) {
      sitesErr.value = err instanceof Error ? err.message : '现有基地读取失败';
    }
  } finally {
    if (!dead) {
      sitesBusy.value = false;
    }
  }
}

watch(
  () => ui.planMode,
  mode => {
    notice.ok = notice.err = undefined;
    selRoute.value = undefined;
    planRequest.value = undefined;
    clearMicroEdits();
    if (mode === 'retrofit') {
      void loadExistingSites();
    }
  },
  { flush: 'sync' },
);
watch(
  () => selectedRetrofitIds.value.join(','),
  () => {
    notice.ok = notice.err = undefined;
    selRoute.value = undefined;
    planRequest.value = undefined;
    clearMicroEdits();
    if (ui.planMode === 'retrofit') {
      void ensureSiteEnvs(selectedRetrofitIds.value);
    }
  },
  { flush: 'sync' },
);

interface PlanRequest {
  id: number;
  targets: T.ChainTerminalTarget[];
  cfg: T.ChainConfig;
  economics: T.ChainEconomics;
  planetOptions: T.PlanetRecommendationOptions;
  planets: SearchPlanet[];
  pool: ReturnType<typeof buildIndexedPlanetPool> | undefined;
  retrofitSites: readonly T.ChainExistingSite[];
  extractable: T.ExtractableResourceMap;
  catalog: readonly FioBuilding[];
  workforceNeeds: readonly WorkforceNeed[];
  details: Record<string, PlanetDetail>;
  planetEnvs: Record<string, PlanetEnvironment>;
  popr: Record<string, Workforce>;
  manualSelections: Record<string, string>;
  selectedRouteId?: string;
  exchange: string;
  priceMode: T.ChainPriceMode;
  priceAge: number;
  useHq: boolean;
  companyHq: T.ChainConfig['companyHq'];
  inputSig: string;
  refinePasses: number;
}
const planRequest = shallowRef<PlanRequest | undefined>();
let planReqSeq = 0;

watch(
  () => targets.value.map(t => t.ticker).join(','),
  () => {
    notice.ok = notice.err = undefined;
    selRoute.value = undefined;
    planRequest.value = undefined;
    clearMicroEdits();
  },
  { flush: 'sync' },
);
watch(
  () => [
    ui.mode,
    ui.exchange,
    ui.priceMode,
    deb.minAvg,
    deb.minSingle,
    ui.mktShare,
    deb.minDays,
    ui.mergeMine,
    ui.useHq,
    ui.useCorpHq,
    deb.corpHqPlanet,
    corporationHqPlanetId.value,
    deb.maxJumps,
    ui.normalOnly,
    ui.allowGas,
    ui.reqUnemp,
  ],
  () => {
    selRoute.value = undefined;
  },
);

const knownTickers = computed(() =>
  (materialsStore.all.value ?? []).map(m => m.ticker).sort((a, b) => a.localeCompare(b)),
);
const ready = computed(
  () =>
    fioBuildingsStore.buildings !== undefined &&
    workforceNeedsStore.needs !== undefined &&
    materialsStore.fetched.value &&
    cxStore.fetched &&
    planets.value.length > 0,
);
const bldMap = computed(() => new Map((fioBuildingsStore.buildings ?? []).map(b => [b.Ticker, b])));
const extractable = computed(() =>
  inferExtractableResourceTypes(planets.value, materialCategoriesStore.all.value),
);
const csvSet = (v: string) =>
  new Set(
    v
      .split(',')
      .map(x => x.trim().toUpperCase())
      .filter(Boolean),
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
  H.createChainEconomics(
    toRaw(cxStore.prices),
    ui.exchange,
    ui.priceMode,
    ignoredMats.value,
    mmMats.value,
    massMap.value,
  ),
);
const ownedPlanetIds = computed(() => {
  const sites = sitesStore.all.value;
  if (!sites) {
    return [];
  }
  return [
    ...new Set(
      sites
        .map(s => getEntityNaturalIdFromAddress(s.address)?.toUpperCase())
        .filter((id): id is string => Boolean(id)),
    ),
  ].sort();
});
const planetOpts = computed(() => {
  const code = ui.exchange.toUpperCase();
  return {
    anchorExchange: (code in CX_SYSTEMS ? code : 'UNIVERSE') as ExchangeCode | 'UNIVERSE',
    maxCxJumps: deb.maxJumps,
    normalEnvOnly: ui.normalOnly,
    allowGasPlanets: ui.allowGas,
    requireUnemployedWorkforce: ui.reqUnemp,
    includeRealFertility: true,
    ownedPlanetIds: ownedPlanetIds.value,
    retrofitPlanetIds:
      ui.planMode === 'retrofit'
        ? selectedRetrofitIds.value.map(id => id.toUpperCase())
        : undefined,
  };
});
const mktShareNum = computed(() => H.nonNeg(Number(ui.mktShare)));
const autoCorpHqId = computed(() => {
  const id = corporationHqPlanetId.value?.trim().toUpperCase();
  return id !== undefined && id.length > 0 ? id : undefined;
});
const corpHqPlanetId = computed(() =>
  ui.useCorpHq ? (deb.corpHqPlanet.length > 0 ? deb.corpHqPlanet : autoCorpHqId.value) : undefined,
);
const corpHqPlanetMatch = computed(() =>
  corpHqPlanetId.value !== undefined
    ? planets.value.find(p => p.id.toUpperCase() === corpHqPlanetId.value)
    : undefined,
);
const corpHqSummary = computed(() => {
  if (!ui.useCorpHq) {
    return '';
  }
  if (deb.corpHqPlanet.length > 0) {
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
const cfg = computed<T.ChainConfig>(() => ({
  targetTicker: targets.value[0]?.ticker ?? '',
  targets: targets.value,
  mode: ui.mode,
  planMode: ui.planMode,
  minAvgBaseProfit: deb.minAvg,
  minSingleBaseProfit: deb.minSingle,
  maxSurplusMarketShare: mktShareNum.value > 0 ? mktShareNum.value : undefined,
  minSelfProduceFullBaseShare: H.clampInt(ui.minSelfShare, 0, 100, 20) / 100,
  baseStorageWeight: T.DEFAULT_BASE_STORAGE.weight,
  baseStorageVolume: T.DEFAULT_BASE_STORAGE.volume,
  minStorageDays: deb.minDays,
  fillLeftoverWithSto: ui.fillSto,
  extractionFactor: T.DEFAULT_EXTRACTION_FACTOR,
  buildingCondition: H.clampInt(ui.buildingCondition, 1, 100, 100) / 100,
  companyHq: ui.useHq ? companyHq.value : undefined,
  corporateHqPlanetId: corpHqPlanetId.value,
  defaultExperts: T.DEFAULT_EXPERTS,
  allowMiningMerge: ui.mergeMine,
  queueSlots: T.DEFAULT_CHAIN_QUEUE_SLOTS,
  overrides: { ...nodeOv },
  stoOverrides: { ...stoOv },
  baseEdits: Object.keys(baseEdits).length > 0 ? { ...baseEdits } : undefined,
}));
const cloneConfigSnapshot = (c: T.ChainConfig): T.ChainConfig => ({
  ...c,
  targets: c.targets?.map(t => ({ ...t })),
  companyHq: c.companyHq ? { ...c.companyHq } : undefined,
  overrides: Object.fromEntries(Object.entries(c.overrides).map(([k, v]) => [k, { ...v }])),
  stoOverrides: { ...c.stoOverrides },
  baseEdits: c.baseEdits
    ? Object.fromEntries(
        Object.entries(c.baseEdits).map(([k, v]) => [k, H.cloneBaseEdit(v)] as const),
      )
    : undefined,
});

const activeCfg = computed(() => planRequest.value?.cfg ?? cfg.value);
const activePlanMode = computed<T.ChainPlanMode>(() => activeCfg.value.planMode ?? 'new');
const activeEconomics = computed(() => planRequest.value?.economics ?? economics.value);
const activeTargets = computed(() => planRequest.value?.targets ?? targets.value);
const activeExchange = computed(() => planRequest.value?.exchange ?? ui.exchange);
const activePriceMode = computed(() => planRequest.value?.priceMode ?? ui.priceMode);
const priceStale = computed(
  () => Boolean(planRequest.value) && planRequest.value!.priceAge !== cxStore.age,
);
const finPricingMismatch = computed(() => {
  const pricing = userData.settings.pricing;
  const finMode = (pricing.method as T.ChainPriceMode | undefined) ?? 'DEFAULT';
  return activeExchange.value !== pricing.exchange || activePriceMode.value !== finMode;
});
const activeUseHq = computed(() => planRequest.value?.useHq ?? ui.useHq);
const activeCompanyHq = computed(
  () => planRequest.value?.companyHq ?? (ui.useHq ? companyHq.value : undefined),
);
const planExportTag = computed(() => {
  const u = [...new Set(activeTargets.value.map(t => t.ticker))];
  return u.length === 0
    ? '链'
    : u.length <= 3
      ? u.join('+')
      : `${u.slice(0, 2).join('+')}等${u.length}产`;
});

const draftSig = computed(() => {
  const c = cfg.value;
  return JSON.stringify([
    c.targets,
    c.mode,
    c.planMode,
    ui.exchange,
    ui.priceMode,
    c.minAvgBaseProfit,
    c.minSingleBaseProfit,
    c.maxSurplusMarketShare,
    c.minSelfProduceFullBaseShare,
    c.minStorageDays,
    c.buildingCondition,
    c.fillLeftoverWithSto,
    c.allowMiningMerge,
    c.companyHq,
    c.corporateHqPlanetId,
    ui.useHq,
    ui.useCorpHq,
    planetOpts.value,
    retrofitSig.value,
    Object.entries(c.overrides).sort(([a], [b]) => a.localeCompare(b)),
    Object.entries(c.stoOverrides).sort(([a], [b]) => a.localeCompare(b)),
    c.baseEdits ? Object.entries(c.baseEdits).sort(([a], [b]) => a.localeCompare(b)) : null,
    Object.entries(manPlanets).sort(([a], [b]) => a.localeCompare(b)),
    [...ignoredMats.value].sort(),
    [...mmMats.value].sort(),
    ver.idx,
    ver.popr,
    cxStore.age,
  ]);
});
const dirty = computed(
  () => Boolean(planRequest.value) && draftSig.value !== planRequest.value?.inputSig,
);

const bundle = computed(() => {
  const req = planRequest.value;
  if (!req) {
    return undefined;
  }
  return planChainWithPlanets({
    catalog: req.catalog,
    workforceNeeds: req.workforceNeeds,
    extractableResources: req.extractable,
    economics: req.economics,
    config: req.cfg,
    planets: req.planets,
    pool: req.pool,
    retrofitSites: req.retrofitSites,
    details: req.details,
    planetEnvs: req.planetEnvs,
    popr: req.popr,
    planetOptions: req.planetOptions,
    manualSelections: req.manualSelections,
    selectedRouteId: req.selectedRouteId,
    topN: 5,
  });
});
const plan = computed(() => bundle.value?.plan);
const rec = computed(() => bundle.value?.recommendation);

let cachedPoolKey = '';
let cachedPool: ReturnType<typeof buildIndexedPlanetPool> | undefined;
async function startPlanning() {
  commitInputs();
  if (!ready.value) {
    return;
  }
  notice.ok = notice.err = undefined;
  const t = targets.value;
  if (t.length === 0) {
    planRequest.value = undefined;
    return;
  }
  if (ui.planMode === 'retrofit') {
    if (sitesBusy.value) {
      notice.err = '正在读取现有基地数据，请稍候';
      return;
    }
    if (!sitesStore.fetched.value) {
      notice.err = '尚未读取现有基地数据，请先读取现有基地';
      await loadExistingSites();
      return;
    }
    if (selectedRetrofitIds.value.length === 0) {
      notice.err = '改造模式请先选择至少 1 座现有基地';
      planRequest.value = undefined;
      return;
    }
    const knownIds = new Set(existingSites.value.map(site => site.planetId));
    const missingIds = selectedRetrofitIds.value.filter(id => !knownIds.has(id.toUpperCase()));
    if (missingIds.length > 0) {
      notice.err = `选中的现有基地数据不存在：${missingIds.join('、')}`;
      return;
    }
    await ensureSiteEnvs(selectedRetrofitIds.value);
    if (dead) {
      return;
    }
  }
  const inputSig = draftSig.value;
  if (
    planRequest.value &&
    planRequest.value.inputSig === inputSig &&
    planRequest.value.selectedRouteId === selRoute.value
  ) {
    // 配置与行情都未变化时，重复点击「规划」直接复用上次结果。
    return;
  }
  const opts: T.PlanetRecommendationOptions = { ...planetOpts.value };
  const p = planets.value;
  const poolKey = `${ver.idx}|${p.length}|${JSON.stringify(opts)}`;
  if (poolKey !== cachedPoolKey) {
    cachedPoolKey = poolKey;
    cachedPool = p.length > 0 ? buildIndexedPlanetPool(p, opts) : undefined;
  }
  const pool = cachedPool;
  const econ = H.createChainEconomics(
    toRaw(cxStore.prices),
    ui.exchange,
    ui.priceMode,
    new Set(ignoredMats.value),
    new Set(mmMats.value),
    new Map(massMap.value),
  );
  const snapshotCfg = cloneConfigSnapshot(cfg.value);
  planRequest.value = {
    id: ++planReqSeq,
    targets: snapshotCfg.targets?.map(x => ({ ...x })) ?? t.map(x => ({ ...x })),
    cfg: snapshotCfg,
    economics: econ,
    planetOptions: opts,
    planets: p,
    pool,
    retrofitSites: selectedRetrofitSites.value,
    extractable: new Map(extractable.value),
    catalog: toRaw(fioBuildingsStore.buildings!),
    workforceNeeds: toRaw(workforceNeedsStore.needs!),
    details: { ...details.value },
    planetEnvs: { ...envs.value },
    popr: { ...popr.value },
    manualSelections: { ...manPlanets },
    selectedRouteId: selRoute.value,
    exchange: ui.exchange,
    priceMode: ui.priceMode,
    priceAge: cxStore.age,
    useHq: ui.useHq,
    companyHq: snapshotCfg.companyHq,
    inputSig,
    refinePasses: 0,
  };
}
const commitAll = () => void startPlanning();

function scheduleRefine(ids: readonly string[]) {
  if (dead || !planRequest.value || !plan.value || !rec.value || ids.length === 0) {
    return;
  }
  const req = planRequest.value;
  const set = new Set(ids.map(id => id.toUpperCase()));
  const retrofitRelevant = (req.planetOptions.retrofitPlanetIds ?? []).some(id =>
    set.has(id.toUpperCase()),
  );
  // 只有矿藏丰度/肥力/CoGC 才真正依赖星球详情与环境；纯加工基地的
  // 细节在卡片落地评估里实时计算即可，无需为它重跑整条产业链。
  const relevant =
    retrofitRelevant ||
    plan.value.bases.some(b => {
      const p = rec.value?.selectedByBase.get(b.key);
      return [p?.planet.id, req.manualSelections?.[b.key]].some(
        id => id !== undefined && set.has(id.toUpperCase()),
      );
    });
  if (!relevant) {
    return;
  }
  clearTimeout(bgT);
  bgT = setTimeout(() => {
    bgT = undefined;
    if (dead) {
      return;
    }
    const cur = planRequest.value;
    if (!cur || cur.id !== req.id) {
      return;
    }
    const nextDetails = { ...cur.details, ...details.value };
    const nextEnvs = Object.fromEntries(
      Object.entries({ ...cur.planetEnvs, ...envs.value }).map(([k, v]) => [k.toUpperCase(), v]),
    );
    const nextRetrofitSites =
      cur.planetOptions.retrofitPlanetIds !== undefined
        ? selectedRetrofitSites.value
        : cur.retrofitSites;
    const detailChanged = Object.keys(nextDetails).length !== Object.keys(cur.details).length;
    const envChanged = Object.keys(nextEnvs).length !== Object.keys(cur.planetEnvs).length;
    const retrofitChanged = nextRetrofitSites !== cur.retrofitSites;
    if (!detailChanged && !envChanged && !retrofitChanged) {
      return;
    }
    planRequest.value = {
      ...cur,
      details: nextDetails,
      planetEnvs: nextEnvs,
      retrofitSites: nextRetrofitSites,
      refinePasses: cur.refinePasses + 1,
    };
  }, 120);
}

watch(
  rec,
  r => {
    if (!r) {
      return;
    }
    const uDet = [
      ...new Set(
        [...r.candidatesByBase.values()]
          .flatMap(l => l.map(c => c.planet.id))
          .filter(id => details.value[id] === undefined && !reqDet.has(id)),
      ),
    ];
    if (uDet.length > 0) {
      for (const id of uDet) {
        reqDet.add(id);
      }
      busy.detCnt++;
      void refreshDetails(uDet)
        .then(cache => {
          if (!dead) {
            details.value = { ...details.value, ...cache.byPlanet };
            for (const id of uDet) {
              if (cache.byPlanet[id] === undefined) {
                reqDet.delete(id);
              }
            }
            scheduleRefine(uDet);
          }
        })
        .catch(() => {
          for (const id of uDet) {
            reqDet.delete(id);
          }
        })
        .finally(() => {
          if (!dead) {
            busy.detCnt = Math.max(0, busy.detCnt - 1);
          }
        });
    }
    const uEnv = [
      ...new Set(
        [...r.selectedByBase.values()]
          .map(c => c?.planet.id.toUpperCase())
          .filter((id): id is string => Boolean(id) && envOf(id) === undefined && !reqEnv.has(id!)),
      ),
    ];
    if (uEnv.length > 0) {
      for (const id of uEnv) {
        reqEnv.add(id);
      }
      void Promise.all(
        uEnv.map(async id => [id, await loadPlanetEnvironment(id).catch(() => undefined)] as const),
      ).then(rows => {
        if (dead || !materialsStore.fetched.value) {
          if (!dead) {
            for (const id of uEnv) {
              reqEnv.delete(id);
            }
          }
          return;
        }
        const add: Record<string, PlanetEnvironment> = {};
        for (const [id, env] of rows) {
          if (env) {
            add[id] = env;
          } else {
            reqEnv.delete(id);
          }
        }
        if (Object.keys(add).length > 0) {
          envs.value = { ...envs.value, ...add };
          scheduleRefine(Object.keys(add));
        }
      });
    }
  },
  { immediate: true },
);

// 材料表就绪后再补拉星球环境，避免启动时 materialsStore 未 ready 导致纯加工基地
// 一直用索引里的历史/未来 CoGC 选星。
watch(
  () => materialsStore.fetched.value,
  fetched => {
    if (!fetched || dead) {
      return;
    }
    const ids = new Set<string>();
    if (ui.planMode === 'retrofit') {
      for (const id of selectedRetrofitIds.value) {
        ids.add(id.toUpperCase());
      }
    }
    const r = rec.value;
    if (r) {
      for (const c of r.selectedByBase.values()) {
        if (c) {
          ids.add(c.planet.id.toUpperCase());
        }
      }
    }
    if (ids.size > 0) {
      void ensureSiteEnvs([...ids]);
    }
  },
);

function poprTargetIds() {
  const ids = new Set<string>();
  const r = rec.value;
  if (r) {
    for (const list of r.candidatesByBase.values()) {
      for (const c of list) {
        ids.add(c.planet.id);
      }
    }
  }
  const pool =
    planRequest.value?.pool ??
    (planets.value.length > 0
      ? buildIndexedPlanetPool(planets.value, planetOpts.value)
      : undefined);
  if (pool) {
    for (const b of plan.value?.bases ?? []) {
      if (b.hasFarming) {
        for (const p of pool.fertile) {
          ids.add(p.id);
        }
      }
      for (const res of b.extractsResources) {
        const rt = b.extractResourceTypes?.[res];
        const list = rt ? pool.byTypedResource.get(`${res}:${rt}`) : pool.byResource.get(res);
        if (list) {
          for (const p of list) {
            ids.add(p.id);
          }
        }
      }
    }
    // 要求失业人口充足时，过滤后候选可能暂时为空；此时必须覆盖全部可建星球，
    // 否则 loadPopr 会因拿不到候选 ID 而无法打破“无数据 -> 无候选 -> 不拉取”的死循环。
    if (ids.size === 0 || ui.reqUnemp) {
      for (const p of pool.allBuildable) {
        ids.add(p.id);
      }
    }
  }
  return [...ids].filter(id => popr.value[id] === undefined);
}

async function loadPopr() {
  if (busy.popr) {
    return;
  }
  const ids = poprTargetIds();
  if (ids.length === 0) {
    return;
  }
  busy.popr = true;
  notice.err = undefined;
  try {
    const cache = await refreshPopr(ids);
    if (!dead) {
      popr.value = { ...popr.value, ...cache.byPlanet };
      ver.popr++;
      notice.ok = '失业人口数据已更新，请点击「规划」重新计算';
    }
  } catch (err) {
    if (!dead) {
      notice.err = err instanceof Error ? err.message : '失业人口数据拉取失败';
    }
  } finally {
    if (!dead) {
      busy.popr = false;
    }
  }
}

const exCur = computed(() => exchangesStore.getByCode(activeExchange.value)?.currency.code);
const evalOn = (base: T.ChainPlannedBase, planet: SearchPlanet) =>
  evaluateBaseOnPlanet({
    base,
    planet,
    detail: details.value[planet.id],
    planetEnv: envOf(planet.id),
    marketCurrency: exCur.value,
    allowAnyFeeCurrency: activeExchange.value === 'UNIVERSE',
    buildingByTicker: bldMap.value,
    economics: activeEconomics.value,
    config: activeCfg.value,
    includeRealFertility: true,
  });

const realEvals = computed(() => {
  const m = new Map<string, T.ChainBaseRealEvaluation>();
  for (const b of plan.value?.bases ?? []) {
    const cands = rec.value?.candidatesByBase.get(b.key);
    const pendingId = manPlanets[b.key];
    const pendingCand = pendingId ? cands?.find(c => c.planet.id === pendingId) : undefined;
    const p = pendingCand ?? rec.value?.selectedByBase.get(b.key);
    if (p) {
      m.set(b.key, evalOn(b, p.planet));
    }
  }
  return m;
});

const bldgOpts = computed(() =>
  (fioBuildingsStore.buildings ?? [])
    .filter(b => b.Recipes.length > 0 || b.Ticker in H.BUILDING_TO_EXT_TYPE)
    .map(b => ({ ticker: b.Ticker, label: `${H.bldgLabel(b.Ticker)} (${b.AreaCost}m²)` }))
    .sort((a, b) => a.ticker.localeCompare(b.ticker)),
);
const nonExtRec = computed(() =>
  H.buildNonExtRecipes(
    planRequest.value?.catalog ?? fioBuildingsStore.buildings ?? [],
    activeEconomics.value,
  ),
);
const planCatalogMap = computed(
  () =>
    new Map(
      (planRequest.value?.catalog ?? fioBuildingsStore.buildings ?? []).map(b => [b.Ticker, b]),
    ),
);
const recFor = (ticker: string, planet?: SearchPlanet) =>
  ticker in H.BUILDING_TO_EXT_TYPE
    ? H.buildExtRecipes(
        ticker,
        extractable.value,
        planet,
        planet ? details.value[planet.id] : undefined,
        planet ? envOf(planet.id) : undefined,
      )
    : (nonExtRec.value.get(ticker) ?? []);

const draftCtx = computed(() => {
  const req = planRequest.value;
  if (!req) {
    return undefined;
  }
  const constraints = req.pool
    ? createPlanetConstraints({
        planets: req.planets,
        pool: req.pool,
        details: details.value,
        planetEnvs: envs.value,
        popr: popr.value,
        options: req.planetOptions,
        retrofitSites: req.retrofitSites,
        manualSelections: {
          ...Object.fromEntries(
            [...(rec.value?.selectedByBase ?? [])].flatMap(([k, c]) =>
              c ? [[k, c.planet.id] as const] : [],
            ),
          ),
          ...manPlanets,
        },
        corporateHqPlanetId: req.cfg.corporateHqPlanetId,
      })
    : undefined;
  return createPackerContext(
    req.catalog,
    req.workforceNeeds,
    req.economics,
    { ...req.cfg, stoOverrides: { ...req.cfg.stoOverrides, ...stoOv } },
    constraints,
  );
});

const cards = computed(() =>
  (plan.value?.bases ?? []).map(orig => {
    const manEdit = baseEdits[orig.key];
    const cands = rec.value?.candidatesByBase.get(orig.key) ?? [];
    const pendingId = manPlanets[orig.key];
    const pendingCand = pendingId ? cands.find(c => c.planet.id === pendingId) : undefined;
    const picked = pendingCand ?? rec.value?.selectedByBase.get(orig.key);
    const retrofitMode = activePlanMode.value === 'retrofit';
    const matchedExisting = picked
      ? selectedSiteByPlanet.value.get(picked.planet.id.toUpperCase())
      : undefined;
    const isEd = editing[orig.key] === true;
    const draft = isEd ? draftEdits[orig.key] : undefined;
    const hasMan =
      hasManualBaseEdit(manEdit) ||
      manEdit?.housingCounts !== undefined ||
      stoOv[orig.key] !== undefined ||
      manPlanets[orig.key] !== undefined;
    let base = orig;
    let realEval = realEvals.value.get(orig.key);
    let planetShift = false;
    const previewEdit = isEd ? draft : manEdit;
    const wantsPreview = isEd
      ? hasManualBaseEdit(draft) || draft?.housingCounts !== undefined || manEdit !== undefined
      : hasManualBaseEdit(manEdit) || manEdit?.housingCounts !== undefined;
    if (wantsPreview && draftCtx.value) {
      base = applyManualBaseEdit(draftCtx.value, orig, previewEdit ?? {});
      if (picked) {
        if (
          base.extractsResources.some(r => (picked.resourceFactors[r] ?? 0) <= 0) ||
          (base.hasFarming && (picked.planet.fertility ?? -1) <= -1)
        ) {
          planetShift = true;
          realEval = undefined;
        } else {
          realEval = evalOn(base, picked.planet);
        }
      }
    }
    const pv = H.buildProfitView(base, realEval);
    const st = realEval?.storage ?? base.storage;
    const previewSto = isEd ? draft?.stoCount : stoOv[orig.key];
    const stoCnt = previewSto ?? base.stoCount;
    const capW =
      previewSto !== undefined
        ? T.DEFAULT_BASE_STORAGE.weight + previewSto * T.STO_STORAGE_CAPACITY.weight
        : base.storage.capacityWeight;
    const capV =
      previewSto !== undefined
        ? T.DEFAULT_BASE_STORAGE.volume + previewSto * T.STO_STORAGE_CAPACITY.volume
        : base.storage.capacityVolume;
    const retrofit =
      retrofitMode && matchedExisting
        ? computeBaseRetrofitPlan({
            base,
            existing: matchedExisting,
            planet: picked?.planet,
            planetEnv: picked
              ? (envOf(picked.planet.id) ??
                planRequest.value?.planetEnvs[picked.planet.id.toUpperCase()])
              : undefined,
            planetId: picked?.planet.id ?? matchedExisting.planetId,
            buildingByTicker: planCatalogMap.value,
          })
        : undefined;
    return {
      base,
      draft,
      isEd,
      planetShift,
      hasMan,
      stoCnt,
      capW,
      capV,
      hasStoOv: isEd
        ? draft?.stoCount !== undefined
        : stoOv[base.key] !== undefined || manEdit?.stoCount !== undefined,
      headPills: H.buildHeaderPills(base, hasMan, pv, st, activeCfg.value),
      bonusPills: H.buildBonusPills(
        base,
        activeCfg.value,
        activeUseHq.value,
        activeCompanyHq.value,
        planetShift ? undefined : picked,
        realEval,
      ),
      planetPills: H.buildPlanetPills(picked),
      pv,
      finItems: [
        `收入 ${fixed0(pv.revenue)}`,
        `原料 ${fixed0(pv.materialCost)}`,
        `人口 ${fixed0(pv.workforceCost)}`,
        `日折旧 ${fixed0(pv.dailyRepairs)}`,
        ...(pv.revenue !== 0 ? [`利润率 ${percent2(pv.margin)}`] : []),
        `建造 ${fixed0(pv.buildCost)}（回本 ${H.fmtDays(pv.paybackDays)}）`,
      ],
      logItems: [
        `运入 ${fixed1(st.importWeight)}t / ${fixed1(st.importVolume)}m³`,
        `运出 ${fixed1(st.exportWeight)}t / ${fixed1(st.exportVolume)}m³`,
        `满仓 ${H.fmtDays(st.fillDays)}`,
        `行情 ${activeExchange.value} · ${activePriceMode.value}`,
      ],
      rows: H.buildProdRows(base, isEd, isEd ? draft : manEdit).map(row => {
        const landed = realEval?.lineOutputs?.[row.optionId];
        return landed !== undefined ? { ...row, dailyNetOutput: landed } : row;
      }),
      cands,
      picked,
      realEval,
      retrofit,
      retrofitMissing: retrofitMode && !matchedExisting,
    };
  }),
);

const landed = computed(() =>
  plan.value
    ? H.computeLandedTotals(plan.value, realEvals.value, activeEconomics.value, activeCfg.value)
    : undefined,
);
const profitOk = computed(() =>
  !plan.value
    ? true
    : landed.value
      ? landed.value.avgBaseProfit >= activeCfg.value.minAvgBaseProfit - 1e-2 &&
        landed.value.minBaseProfit >= (activeCfg.value.minSingleBaseProfit ?? 0) - 1e-2
      : plan.value.meetsProfitThreshold,
);
const retrofitSummary = computed(() => {
  if (activePlanMode.value !== 'retrofit' || !plan.value) {
    return undefined;
  }
  const matched = cards.value.flatMap(c => (c.retrofit ? [c.retrofit] : []));
  const materials = summarizeRetrofitPlans(matched);
  const selectedIds = (
    planRequest.value?.planetOptions.retrofitPlanetIds ?? selectedRetrofitIds.value
  ).map(id => id.toUpperCase());
  const unusedSiteIds =
    rec.value?.unusedSiteIds ?? selectedIds.filter(id => !selectedSiteByPlanet.value.has(id));
  return {
    selectedCount: selectedIds.length,
    matchedCount: matched.length,
    unmatchedCount: cards.value.length - matched.length,
    unusedSiteIds,
    demolishedPlatforms: matched.reduce((sum, p) => sum + p.demolishedPlatformIds.length, 0),
    addedPermits: matched.reduce((sum, p) => sum + p.addedPermits, 0),
    materials,
    buildText: H.fmtMaterialBag(materials.build),
    reclaimText: H.fmtMaterialBag(materials.reclaim),
    netText: H.fmtMaterialBag(materials.net),
  };
});
const banners = computed(() => {
  const p = plan.value;
  if (!p) {
    return [];
  }
  const l = landed.value;
  return [
    ...(rec.value?.warnings ?? []).map(text => ({ tone: 'warn' as H.Tone, text })),
    ...(finPricingMismatch.value
      ? [
          {
            tone: 'warn' as H.Tone,
            text: `当前 CHAIN 行情口径（${activeExchange.value} · ${activePriceMode.value}）与 FIN 设置（${userData.settings.pricing.exchange} · ${(userData.settings.pricing.method as T.ChainPriceMode | undefined) ?? 'DEFAULT'}）不同，日利润不可直接比较。`,
          },
        ]
      : []),
    ...(dirty.value
      ? [
          {
            tone: 'warn' as H.Tone,
            text: priceStale.value
              ? '行情数据已更新，当前方案仍按上次计算时的价格；点击上方「规划」按最新价格重新计算以对齐 FIN。'
              : '参数或微调已修改，尚未重新计算；点击上方「规划」应用最新配置。',
          },
        ]
      : []),
    ...(!profitOk.value
      ? [
          {
            tone: 'danger' as H.Tone,
            text: `警告：未满足利润门槛（均利 ${H.fmtProfit(l ? l.avgBaseProfit : p.avgBaseProfit)} / 门槛 ${fixed0(activeCfg.value.minAvgBaseProfit)}；最低单基 ${H.fmtProfit(l ? l.minBaseProfit : p.minBaseProfit)} / 门槛 ${fixed0(activeCfg.value.minSingleBaseProfit ?? 0)}），以下展示参考方案。`,
          },
        ]
      : []),
    ...(p.cyclesDetected.length > 0
      ? [
          {
            tone: 'warn' as H.Tone,
            text: `成环依赖提醒：已自动断开闭环 —— ${p.cyclesDetected.join('、')}`,
          },
        ]
      : []),
    ...(p.marketWarnings.length > 0
      ? [
          {
            tone: 'warn' as H.Tone,
            text: `市场消化提醒（${activeExchange.value}）：${p.marketWarnings.map(H.fmtMktWarn).join('；')}`,
          },
        ]
      : []),
    ...(p.unpricedTickers.length > 0
      ? [
          {
            tone: 'warn' as H.Tone,
            text: `缺价提醒（${activeExchange.value}）：${p.unpricedTickers.join('、')}`,
          },
        ]
      : []),
  ];
});
const cogcCounts = computed(() => H.buildCogcCounts(plan.value?.bases ?? []));
const kpis = computed(() =>
  plan.value
    ? H.buildKpiCards(
        plan.value,
        landed.value,
        activeTargets.value,
        activeCfg.value,
        profitOk.value,
        rec.value,
        busy.detCnt > 0,
        C.ColoredValue.positive,
        C.ColoredValue.negative,
      )
    : [],
);

// ── 编辑与操作 ──
const pinRoute = () => {
  if (selRoute.value === undefined && plan.value?.selectedRouteId) {
    selRoute.value = plan.value.selectedRouteId;
  }
};
const selRouteId = (id: string) => {
  clearMicroEdits();
  selRoute.value = id;
  void startPlanning();
};
const mutEdit = (key: string, fn: (d: T.ChainBaseManualEdit) => T.ChainBaseManualEdit) => {
  if (editing[key]) {
    draftEdits[key] = fn({ ...(draftEdits[key] ?? {}) });
    return;
  }
  pinRoute();
  const next = fn({ ...(baseEdits[key] ?? {}) });
  if (hasManualBaseEdit(next) || next.housingCounts !== undefined) {
    baseEdits[key] = next;
  } else {
    delete baseEdits[key];
  }
};
const toggleEdit = (b: T.ChainPlannedBase) => {
  if (editing[b.key]) {
    const d = draftEdits[b.key];
    delete draftEdits[b.key];
    editing[b.key] = false;
    if (d !== undefined) {
      delete stoOv[b.key];
      if (hasManualBaseEdit(d) || d.housingCounts !== undefined) {
        pinRoute();
        baseEdits[b.key] = d;
      } else {
        delete baseEdits[b.key];
      }
    }
    return;
  }
  const init = baseEdits[b.key] !== undefined ? H.cloneBaseEdit(baseEdits[b.key]) : {};
  if (init.stoCount === undefined && stoOv[b.key] !== undefined) {
    init.stoCount = stoOv[b.key];
  }
  draftEdits[b.key] = init;
  editing[b.key] = true;
};
const resetBase = (k: string) => {
  delete baseEdits[k];
  delete draftEdits[k];
  delete stoOv[k];
  delete manPlanets[k];
  editing[k] = false;
};
const updGrps = (
  b: T.ChainPlannedBase,
  fn: (g: T.ChainManualProductionGroup[]) => T.ChainManualProductionGroup[],
) =>
  mutEdit(b.key, d => {
    const c: T.ChainBaseManualEdit = { ...d, productionGroups: fn(H.snapshotGroups(b, d)) };
    delete c.buildingCounts;
    delete c.recipeRatios;
    return c;
  });
const readInt = (e: Event, min: number, max: number, prev: number) => {
  const el = e.target as HTMLInputElement;
  const v = H.clampInt(el.value, min, max, prev);
  el.value = String(v);
  return v;
};
const evVal = (e: Event) => (e.target as HTMLSelectElement).value;
const setCnt = (b: T.ChainPlannedBase, gi: number, cnt: number) =>
  updGrps(b, gs =>
    gs.map((g, i) => (i === gi ? { ...g, count: H.clampInt(cnt, 0, 60, g.count) } : g)),
  );
const onBldgCh = (b: T.ChainPlannedBase, gi: number, p: SearchPlanet | undefined, e: Event) => {
  const ticker = evVal(e);
  const opt = recFor(ticker, p)[0]?.optionId;
  if (!opt) {
    return;
  }
  updGrps(b, gs => {
    const ex = gs.findIndex((g, i) => i !== gi && g.buildingTicker === ticker);
    return ex >= 0
      ? gs
          .map((g, i) =>
            i === ex ? { ...g, count: g.count + Math.max(1, gs[gi]?.count ?? 1) } : g,
          )
          .filter((_, i) => i !== gi)
      : gs.map((g, i) =>
          i === gi
            ? {
                buildingTicker: ticker,
                count: Math.max(1, g.count),
                lines: [{ optionId: opt, ratio: 1 }],
              }
            : g,
        );
  });
};
const addBldg = (b: T.ChainPlannedBase, p?: SearchPlanet) => {
  const ticker = addPick[b.key] ?? bldgOpts.value[0]?.ticker ?? '';
  const opt = ticker ? recFor(ticker, p)[0]?.optionId : undefined;
  if (!opt) {
    return;
  }
  updGrps(b, gs => {
    const idx = gs.findIndex(g => g.buildingTicker === ticker);
    return idx >= 0
      ? gs.map((g, i) => (i === idx ? { ...g, count: g.count + 1 } : g))
      : [...gs, { buildingTicker: ticker, count: 1, lines: [{ optionId: opt, ratio: 1 }] }];
  });
};
const addRec = (b: T.ChainPlannedBase, gi: number, p?: SearchPlanet) =>
  updGrps(b, gs => {
    if (gi < 0 || gi >= gs.length) {
      return gs;
    }
    const next = recFor(gs[gi].buildingTicker, p).find(
      c => !gs[gi].lines.some(l => l.optionId === c.optionId),
    );
    return next
      ? gs.map((g, i) =>
          i === gi ? { ...g, lines: [...g.lines, { optionId: next.optionId, ratio: 1 }] } : g,
        )
      : gs;
  });
const delRec = (b: T.ChainPlannedBase, gi: number, li: number) =>
  updGrps(b, gs =>
    gs.flatMap((g, i) =>
      i !== gi
        ? [g]
        : g.lines.length > 1
          ? [{ ...g, lines: g.lines.filter((_, j) => j !== li) }]
          : [],
    ),
  );
const setLine = (
  b: T.ChainPlannedBase,
  gi: number,
  li: number,
  patch: { optionId?: string; ratio?: number },
) =>
  updGrps(b, gs =>
    gs.map((g, i) =>
      i === gi ? { ...g, lines: g.lines.map((l, j) => (j === li ? { ...l, ...patch } : l)) } : g,
    ),
  );
const setEditMap = (
  b: T.ChainPlannedBase,
  field: 'experts' | 'housingCounts',
  k: string,
  val: number,
) =>
  mutEdit(b.key, d => {
    const baseMap =
      field === 'experts' ? b.experts : Object.fromEntries(b.housing.map(h => [h.ticker, h.count]));
    const next = { ...(d[field] ?? baseMap) };
    if (val > 0) {
      next[k] = val;
    } else {
      delete next[k];
    }
    return { ...d, [field]: next };
  });
const toggleHab = (b: T.ChainPlannedBase, on: boolean) =>
  mutEdit(b.key, d => {
    if (on) {
      return { ...d, housingCounts: Object.fromEntries(b.housing.map(h => [h.ticker, h.count])) };
    }
    const c = { ...d };
    delete c.housingCounts;
    return c;
  });
const stepSto = (b: T.ChainPlannedBase, delta: number) => {
  const cur =
    (editing[b.key] ? draftEdits[b.key] : baseEdits[b.key])?.stoCount ?? stoOv[b.key] ?? b.stoCount;
  const next = H.clampInt(cur + delta, 0, 12, cur);
  if (editing[b.key] || hasManualBaseEdit(baseEdits[b.key])) {
    mutEdit(b.key, d => ({ ...d, stoCount: next }));
  } else {
    stoOv[b.key] = next;
  }
};
const resetSto = (k: string) => {
  if (!editing[k]) {
    delete stoOv[k];
  }
  if (editing[k] || baseEdits[k]?.stoCount !== undefined) {
    mutEdit(k, d => {
      const c = { ...d };
      delete c.stoCount;
      return c;
    });
  }
};
const setNodeOv = (t: string, e: Event) => {
  const v = evVal(e);
  selRoute.value = undefined;
  if (v === 'auto') {
    delete nodeOv[t];
  } else {
    nodeOv[t] = v === 'buy' ? { mode: 'buy' } : { mode: 'produce', recipeId: v };
  }
};
function resetAll() {
  selRoute.value = undefined;
  planRequest.value = undefined;
  clearMicroEdits();
}
const hasAnyOv = computed(() =>
  [nodeOv, stoOv, manPlanets, baseEdits].some(o => Object.keys(o).length > 0),
);

async function exportPlans(bases: readonly T.ChainPlannedBase[], target: 'bplan' | 'jh') {
  if (busy.exp || bases.length === 0) {
    return;
  }
  busy.exp = true;
  notice.ok = notice.err = undefined;
  try {
    const retrofitMode = activePlanMode.value === 'retrofit';
    const selectedRetrofitSet = new Set(
      (planRequest.value?.planetOptions.retrofitPlanetIds ?? selectedRetrofitIds.value).map(id =>
        id.toUpperCase(),
      ),
    );
    const selMap = new Map(rec.value?.selectedByBase);
    for (const [k, id] of Object.entries(manPlanets)) {
      const cand = rec.value?.candidatesByBase.get(k)?.find(c => c.planet.id === id);
      if (cand) {
        selMap.set(k, cand);
      }
    }
    const plans = await Promise.all(
      bases.map(async base => {
        const pid = selMap.get(base.key)?.planet.id ?? '';
        if (retrofitMode && !pid) {
          throw new Error(`目标基地「${base.label}」尚未匹配所选现有基地，导出已取消。`);
        }
        if (retrofitMode && !selectedRetrofitSet.has(pid.toUpperCase())) {
          throw new Error(`目标基地「${base.label}」的落点 ${pid} 不是所选现有基地，导出已取消。`);
        }
        if (base.extractsResources.length > 0 && !pid) {
          throw new Error('开采基地尚未选择星球，导出已取消。');
        }
        let env = envOf(pid);
        if (pid && !env) {
          env = await loadPlanetEnvironment(pid).catch(() => undefined);
          if (env && !dead && materialsStore.fetched.value) {
            envs.value = { ...envs.value, [pid.toUpperCase()]: env };
          }
        }
        if (base.extractsResources.length > 0 && pid && !env) {
          throw new Error(`无法拉取 ${pid} 星球环境数据，导出已取消。`);
        }
        return buildBasePlanForExport({
          base,
          planName: `[${planExportTag.value}链] ${base.label}${target === 'jh' && pid ? ` · ${pid}` : ''}`,
          exchange: activeExchange.value,
          planetId: pid,
          planetEnv: env,
          corporateHq: isCorporateHqPlanet(pid, activeCfg.value.corporateHqPlanetId),
        });
      }),
    );
    if (dead) {
      return;
    }
    if (target === 'bplan') {
      openBasePlan(plans[0]);
      if (retrofitMode) {
        notice.ok = '已打开 BPLAN（仅写入竣工目标建筑，不包含拆旧动作）';
      }
    } else {
      userData.basePlans.push(...plans);
      const retrofitNote = retrofitMode ? '；仅写入竣工目标建筑，不包含拆旧动作' : '';
      notice.ok =
        plans.length === 1
          ? `已保存「${plans[0].name}」至 XIT JH${retrofitNote}`
          : `已批量保存全部 ${plans.length} 座基地至 XIT JH（可在 XIT BMAT 汇总建材）${retrofitNote}`;
    }
  } catch (err) {
    if (!dead) {
      notice.err = err instanceof Error ? err.message : '导出失败，请稍后重试。';
    }
  } finally {
    if (!dead) {
      busy.exp = false;
    }
  }
}

function sendCbuy(days: number) {
  if (!plan.value) {
    return;
  }
  const map = new Map<string, number>();
  for (const x of [...plan.value.netPurchases, ...plan.value.workforcePurchases]) {
    map.set(x.ticker, (map.get(x.ticker) ?? 0) + x.dailyAmount * days);
  }
  const items = [...map]
    .map(([ticker, a]) => ({ ticker, name: ticker, amount: Math.max(1, Math.ceil(a)) }))
    .filter(x => x.amount > 0);
  if (items.length > 0) {
    recipeQuoteRef.value = { ticker: `${planExportTag.value}×${days}d`, items };
    void showBuffer(`XIT CBUY ${RECIPE_QUOTE_PARAM}`);
  }
}

const tone = (t?: H.Tone) =>
  t === 'good'
    ? s.tGood
    : t === 'warn'
      ? s.tWarn
      : t === 'danger'
        ? s.tDanger
        : t === 'accent'
          ? s.tAccent
          : '';
const nodeVal = (t: string) =>
  nodeOv[t] === undefined || nodeOv[t].mode === 'auto'
    ? 'auto'
    : nodeOv[t].mode === 'buy'
      ? 'buy'
      : (nodeOv[t].recipeId ?? 'auto');
const isLoading = computed(
  () =>
    !hydrated.value ||
    fioBuildingsStore.loading ||
    workforceNeedsStore.loading ||
    !materialsStore.fetched.value ||
    !cxStore.fetched ||
    (busy.idx && planets.value.length === 0),
);
const tabs = computed(() => [
  { id: 'bases' as const, label: `基地蓝图与选址 (${plan.value?.bases.length ?? 0})` },
  { id: 'tree' as const, label: `产业链结构 (${plan.value?.nodes.length ?? 0})` },
  { id: 'flows' as const, label: '全链净物流与采购' },
]);
const flowTables = computed(() =>
  plan.value
    ? [
        {
          title: '对外销售（终产物 + 填满余量 + 副产品）',
          amtCol: '日外销',
          valCol: '有效日销售额',
          depthCol: '实时买单',
          isSell: true,
          depth: true,
          empty: '',
          rows: plan.value.netSales,
        },
        {
          title: '外部采购 — 生产原料',
          amtCol: '日采购',
          valCol: '日支出',
          depthCol: '实时卖单',
          isSell: false,
          depth: true,
          empty: '所有生产原料已由链内自给。',
          rows: plan.value.netPurchases,
        },
        {
          title: '外部采购 — 全链人口消耗品',
          amtCol: '日消耗',
          valCol: '日支出',
          depthCol: '',
          isSell: false,
          depth: false,
          empty: '',
          rows: plan.value.workforcePurchases,
        },
      ]
    : [],
);
const flowSummary = computed(() => {
  const p = plan.value;
  if (!p) {
    return '';
  }
  const sv = (xs: readonly { dailyValue: number }[]) =>
    fixed0(xs.reduce((a, x) => a + x.dailyValue, 0));
  return `日销售 +${sv(p.netSales)} − 外购原料 ${sv(p.netPurchases)} − 人口消耗 ${sv(p.workforcePurchases)} − 日折旧 ${fixed0(p.bases.reduce((a, b) => a + b.dailyRepairs, 0))} = 日净利 ${H.fmtProfit(p.totalDailyProfit)}`;
});
</script>

<template>
  <div :class="s.root">
    <section :class="s.deck">
      <div :class="[s.deckRow, s.row]">
        <label
          :class="s.field"
          title="规划模式从零筛选新星球；改造模式只使用所选现有基地，不会自动改用未选星球"
          ><span :class="s.lbl">规划模式</span
          ><SelectInput v-model="ui.planMode" :options="H.PLAN_MODE_OPTIONS" :width="170"
        /></label>
        <label :class="s.field"
          ><span :class="s.lbl">优化策略</span
          ><SelectInput v-model="ui.mode" :options="H.MODE_OPTIONS" :width="134"
        /></label>
        <label :class="s.field"
          ><span :class="s.lbl">交易所</span
          ><SelectInput v-model="ui.exchange" :options="exOpts" :width="92"
        /></label>
        <label :class="s.field"
          ><span :class="s.lbl">行情口径</span
          ><SelectInput v-model="ui.priceMode" :options="H.PRICE_MODE_OPTIONS" :width="144"
        /></label>
        <label :class="[s.field, s.numMd]" title="低于此日净利润的上游基地直接剪枝为外购"
          ><span :class="s.lbl">单基最低利/天</span><NumberInput v-model="ui.minSingle" :min="0"
        /></label>
        <label :class="s.field" title="非终端多余产物最多按交易所日均成交量的该比例计入有效外销收入"
          ><span :class="s.lbl">余量吃货上限</span
          ><SelectInput v-model="ui.mktShare" :options="H.MARKET_SHARE_OPTIONS" :width="138"
        /></label>
        <span :class="s.row">
          <PrunButton primary :disabled="!ready" @click="commitAll">规划</PrunButton>
          <PrunButton dark @click="ui.showAdv = !ui.showAdv">{{
            ui.showAdv ? '收起参数' : '高级参数'
          }}</PrunButton>
          <PrunButton v-if="hasAnyOv" dark @click="resetAll">重置微调</PrunButton>
        </span>
      </div>

      <div :class="[s.deckRow, s.col]">
        <datalist :id="listId"><option v-for="t in knownTickers" :key="t" :value="t" /></datalist>
        <div :class="[s.row, s.between]">
          <span :class="s.lbl"
            ><strong>终端产物基地</strong>（已设 {{ targets.length }} 个 ·
            低于单基最低利的上游基地直接剪枝）</span
          >
          <span :class="s.row">
            <input
              v-model="quickAdd"
              :class="s.tickerInput"
              :list="listId"
              placeholder="新增如 HCB"
              @keydown.enter="addRow(quickAdd, true)" />
            <PrunButton dark @click="addRow(quickAdd)">+ 添加终端基地</PrunButton>
          </span>
        </div>
        <div :class="s.row">
          <div v-for="r in termRows" :key="r.uid" :class="s.termChip">
            <MaterialIcon v-if="r.ticker" :ticker="r.ticker" size="inline" />
            <input
              :value="r.draft"
              :class="s.tickerInput"
              :list="listId"
              placeholder="物料如 HCB"
              @input="onRowIn(r, $event)"
              @keydown.enter="commitRow(r)"
              @change="commitRow(r)" />
            <select v-model="r.mode" :class="s.sel" style="max-width: 84px"
              ><option value="bases">按基地数</option
              ><option value="output">按日产量</option></select
            >
            <span v-if="r.mode === 'bases'" :class="s.row">
              <PrunButton
                dark
                @click="r.baseCount = H.clampInt(r.baseCount - 1, 1, 64, r.baseCount)"
                >-</PrunButton
              >
              <input
                :class="s.miniInput"
                type="number"
                min="1"
                max="64"
                :value="r.baseCount"
                @change="r.baseCount = readInt($event, 1, 64, r.baseCount)" />
              <PrunButton
                dark
                @click="r.baseCount = H.clampInt(r.baseCount + 1, 1, 64, r.baseCount)"
                >+</PrunButton
              >
              <span :class="s.muted">座</span>
            </span>
            <span v-else :class="[s.row, s.numSm]"
              ><NumberInput v-model="r.dailyOutput" optional :min="0" placeholder="日产量" /><span
                :class="s.muted"
                >/天</span
              ></span
            >
            <PrunButton dark title="移除此终端产物" @click="delRow(r.uid)">×</PrunButton>
          </div>
        </div>
      </div>

      <div :class="[s.deckRow, s.deckSub, s.row]">
        <strong :class="s.lbl">效率加成：</strong>
        <label
          :class="s.check"
          title="全链生效：按个人公司总部所在派系行业与许可证比例作用于全部基地"
          ><input v-model="ui.useHq" type="checkbox" />公司总部（全链）<span
            v-if="ui.useHq"
            :class="[s.pill, companyHq ? s.tGood : '']"
            >{{ H.fmtHqSummary(companyHq) }}</span
          ></label
        >
        <label
          :class="s.check"
          title="单星生效：自动读取所在集团总部星球，仅对落在该星球的基地提供 +10% 全行业效率，与全链生效的公司总部不同"
          ><input v-model="ui.useCorpHq" type="checkbox" />集团总部（单星）<span
            v-if="ui.useCorpHq"
            :class="[
              s.pill,
              corpHqPlanetId !== undefined
                ? corpHqPlanetMatch !== undefined || deb.corpHqPlanet.length === 0
                  ? s.tGood
                  : s.tWarn
                : '',
            ]"
            >{{ corpHqSummary }}</span
          ></label
        >
        <span v-if="ui.useCorpHq" :class="s.row">
          <input
            v-model="ui.corpHqPlanet"
            :class="s.tickerInput"
            :placeholder="autoCorpHqId !== undefined ? `自动 ${autoCorpHqId}` : '手动填星球ID'"
            title="留空自动跟随玩家所在集团的总部星球；填写星球ID可临时覆写试算"
            @keydown.enter="flushDeb"
            @change="flushDeb" />
          <PrunButton
            v-if="ui.corpHqPlanet.trim().length > 0"
            dark
            title="恢复自动识别集团总部星球"
            @click="
              ui.corpHqPlanet = '';
              flushDeb();
            "
            >×</PrunButton
          >
        </span>
        <span :class="[s.pill, s.tGood]"
          >专家 {{ T.DEFAULT_EXPERTS }} 名 (+{{
            percent1(EXPERT_BONUSES[T.DEFAULT_EXPERTS])
          }})</span
        >
        <span :class="[s.pill, activePlanMode === 'retrofit' ? s.tWarn : s.tGood]">{{
          activePlanMode === 'retrofit' ? 'CoGC 按现有基地实际加成' : 'CoGC 自动匹配 (+25%)'
        }}</span>
        <span :class="s.pill">肥力 / 矿产丰度跟随星球</span>
      </div>

      <div v-if="ui.showAdv" :class="[s.deckRow, s.advRow, s.row]">
        <label :class="[s.field, s.numMd]"
          ><span :class="s.lbl">均利底线/基·天</span><NumberInput v-model="ui.minAvg" :min="0"
        /></label>
        <label :class="[s.field, s.numSm]"
          ><span :class="s.lbl">目标库存周期(天)</span><NumberInput v-model="ui.minDays" :min="0"
        /></label>
        <label
          :class="[s.field, s.numSm]"
          title="FIN 的产线效率包含建筑状况；新建基地默认 100%，对照现有 FIN 基地时填入其平均状况（如 93%）">
          <span :class="s.lbl">建筑平均状况(%)</span>
          <NumberInput v-model="ui.buildingCondition" integer :min="1" :max="100"
        /></label>
        <label
          :class="[s.field, s.numSm]"
          title="非终端开采物料需求量低于满编基地日产量的该比例时直接外购，不再自建低负荷基地">
          <span :class="s.lbl">小需求外购阈值(%)</span>
          <NumberInput v-model="ui.minSelfShare" integer :min="0" :max="100"
        /></label>
        <label :class="[s.field, s.numSm]"
          ><span :class="s.lbl">最大距CX跳数</span
          ><NumberInput v-model="ui.maxJumps" integer optional :min="0" placeholder="不限"
        /></label>
        <label v-for="[k, lbl] in advChecks" :key="k" :class="s.check"
          ><input v-model="ui[k]" type="checkbox" />{{ lbl }}</label
        >
      </div>
    </section>

    <div v-if="notice.err" :class="[s.banner, s.tDanger]">{{ notice.err }}</div>
    <div v-if="notice.ok" :class="[s.banner, s.tGood]">{{ notice.ok }}</div>

    <section v-if="ui.planMode === 'retrofit'" :class="[s.deck, s.retrofitDeck]">
      <div :class="[s.deckRow, s.row, s.between]">
        <span :class="s.row">
          <strong>现有基地</strong>
          <span :class="s.muted">改造模式只使用所选现有基地，不会自动改用未选星球</span>
        </span>
        <span :class="s.row">
          <span :class="[s.pill, selectedRetrofitIds.length > 0 ? s.tGood : s.tWarn]">
            已选 {{ selectedRetrofitIds.length }} / {{ existingSites.length }}
          </span>
          <PrunButton
            v-if="existingSites.length > 0 && selectedRetrofitIds.length < existingSites.length"
            dark
            @click="selectedRetrofitIds = existingSites.map(site => site.planetId)">
            全选
          </PrunButton>
          <PrunButton v-if="selectedRetrofitIds.length > 0" dark @click="selectedRetrofitIds = []">
            清空
          </PrunButton>
          <PrunButton dark :disabled="sitesBusy" @click="loadExistingSites">{{
            sitesBusy ? '读取中…' : '重新读取现有基地'
          }}</PrunButton>
        </span>
      </div>
      <div :class="s.deckRow">
        <div v-if="sitesBusy" :class="s.row">
          <LoadingSpinner />
          <span :class="s.muted">正在读取现有基地与星球环境…</span>
        </div>
        <div v-else-if="sitesErr" :class="[s.banner, s.tDanger]">{{ sitesErr }}</div>
        <div v-else-if="existingSites.length === 0" :class="[s.banner, s.tWarn]">
          未读取到现有基地数据。请确认已登录并打开基地列表后重试；改造模式不会改用新星球。
        </div>
        <div v-else :class="s.siteGrid">
          <button
            v-for="site in existingSites"
            :key="site.siteId"
            type="button"
            :aria-pressed="isRetrofitSelected(site.planetId)"
            :class="[s.siteChip, isRetrofitSelected(site.planetId) && s.routeChipActive]"
            @click="toggleRetrofitSite(site.planetId)">
            <span :class="[s.siteLine, s.row, s.between]">
              <span :class="s.row">
                <strong>{{ site.planetId }}</strong>
                <span v-if="site.planetName && site.planetName !== site.planetId">{{
                  site.planetName
                }}</span>
              </span>
              <span :class="[s.pill, isRetrofitSelected(site.planetId) ? s.tGood : '']">
                {{ isRetrofitSelected(site.planetId) ? '已选' : '可选' }}
              </span>
            </span>
            <span :class="[s.siteLine, s.row]">
              <span>面积 {{ site.usedArea }}/{{ site.area }}㎡</span>
              <span>许可 {{ site.investedPermits }}/{{ site.maximumPermits }}</span>
              <span>建筑 {{ siteBuildingsText(site) }}</span>
            </span>
            <span :class="[s.siteLine, s.muted]">
              CoGC {{ site.cogcIndustries.join('/') || '无' }} · 肥力
              {{ siteFertilityText(site) }} · 矿藏 {{ site.resources.join('、') || '无' }}
            </span>
          </button>
        </div>
      </div>
    </section>

    <div v-if="isLoading" :class="s.row"
      ><LoadingSpinner /><span :class="s.muted"
        >正在加载建筑、人口消耗、物料、行情与星球数据…</span
      ></div
    >
    <div v-else-if="fioBuildingsStore.error" :class="[s.banner, s.tDanger]"
      >FIO 建筑数据加载失败。<PrunButton dark @click="loadFioBuildings">重试</PrunButton></div
    >
    <div
      v-else-if="!workforceNeedsStore.loading && workforceNeedsStore.needs === undefined"
      :class="[s.banner, s.tDanger]"
      >人口消耗数据加载失败。<PrunButton dark @click="loadWorkforceNeeds">重试</PrunButton></div
    >
    <div v-else-if="idxErr && planets.length === 0" :class="[s.banner, s.tDanger]"
      >星球索引加载失败（{{ idxErr }}）。<PrunButton dark @click="ensureIdx(true)"
        >重试</PrunButton
      ></div
    >
    <div v-else-if="targets.length === 0" :class="s.empty"
      >请在上方「终端产物基地」中添加至少 1 个终端产物（例如
      <code>HCB</code
      >、<code>RAT</code>、<code>FE</code>、<code>SF</code>），点击「规划」后将统一规划上游供应链并剪枝低利润基地。</div
    >
    <div
      v-else-if="ui.planMode === 'retrofit' && selectedRetrofitIds.length === 0"
      :class="s.empty">
      改造模式请先在上方选择至少 1 座现有基地，再点击「规划」。未选择时不会自动改用新星球。
    </div>
    <div v-else-if="!planRequest" :class="s.empty"
      >参数已就绪。点击上方「<strong>规划</strong>」按钮开始计算产业链方案（修改配置或微调后也需再次点击「规划」才会重新计算）。{{
        ui.planMode === 'retrofit'
          ? `当前仅使用已选的 ${selectedRetrofitIds.length} 座现有基地。`
          : ''
      }}</div
    >
    <div v-else-if="!plan || plan.bases.length === 0" :class="[s.banner, s.tWarn]">
      <template v-if="activePlanMode === 'retrofit'">
        未找到
        <strong>{{ exportTag }}</strong>
        的可生产方案，或所选现有基地无法容纳目标基地（可能是无配方、所选基地缺少矿藏/肥力，或现有基地数量不足）。
      </template>
      <template v-else>
        未找到
        <strong>{{ exportTag }}</strong>
        的可生产方案（可能是无配方、代码有误，或当前星球筛选条件下缺少对应矿藏/可耕星）。
      </template>
      <div v-for="(w, i) in rec?.warnings ?? []" :key="`warn-${i}`">{{ w }}</div>
      <PrunButton v-if="ui.reqUnemp" dark :disabled="busy.popr" @click="loadPopr">{{
        busy.popr ? '查失业人口…' : '拉取候选星失业人口'
      }}</PrunButton>
    </div>

    <template v-else>
      <div v-for="(b, i) in banners" :key="i" :class="[s.banner, tone(b.tone)]">{{ b.text }}</div>
      <div v-if="retrofitSummary" :class="[s.strip, s.col, s.retrofitSummary]">
        <div :class="[s.row, s.between]">
          <span :class="s.row">
            <strong>改造汇总：</strong>
            <span :class="s.pill">已选现有基地 {{ retrofitSummary.selectedCount }}</span>
            <span :class="[s.pill, retrofitSummary.matchedCount > 0 ? s.tGood : s.tWarn]">
              已匹配目标基地 {{ retrofitSummary.matchedCount }}
            </span>
            <span v-if="retrofitSummary.unmatchedCount > 0" :class="[s.pill, s.tDanger]">
              未匹配 {{ retrofitSummary.unmatchedCount }}
            </span>
            <span v-if="retrofitSummary.demolishedPlatforms > 0" :class="[s.pill, s.tWarn]">
              拆除平台 {{ retrofitSummary.demolishedPlatforms }}
            </span>
            <span :class="[s.pill, retrofitSummary.addedPermits > 0 ? s.tWarn : '']">
              新增许可 {{ retrofitSummary.addedPermits }}
            </span>
          </span>
          <span v-if="retrofitSummary.unusedSiteIds.length > 0" :class="[s.pill, s.tWarn]">
            未使用现有基地 {{ retrofitSummary.unusedSiteIds.join('、') }}
          </span>
        </div>
        <div :class="s.row">
          <span><strong>新建建材：</strong>{{ retrofitSummary.buildText }}</span>
        </div>
        <div :class="s.row">
          <span><strong>拆旧回收：</strong>{{ retrofitSummary.reclaimText }}</span>
        </div>
        <div :class="s.row">
          <span>
            <strong>建材净需求：</strong>{{ retrofitSummary.netText }}
            <span :class="s.muted">（正数需补充，负数表示回收有余）</span>
          </span>
        </div>
        <div :class="s.muted">
          BPLAN / JH 只导出竣工目标建筑，不包含拆旧动作；请先按下方各基地清单拆旧。
        </div>
      </div>
      <div :class="s.kpiGrid">
        <div v-for="k in kpis" :key="k.title" :class="[s.kpiCard, k.accent && s.kpiAccent]">
          <span :class="s.kpiTitle">{{ k.title }}</span>
          <span :class="[s.kpiVal, k.cls]">{{ k.val }}</span>
          <span :class="s.kpiSub">{{ k.sub }}</span>
        </div>
      </div>

      <div v-if="cogcCounts.length > 0" :class="[s.strip, s.row]">
        <strong :class="s.lbl">各基地 CoGC 统计：</strong>
        <span
          v-for="c in cogcCounts"
          :key="c.code"
          :class="[s.pill, c.code === 'NONE' ? s.tWarn : s.tGood]">
          {{ c.label }} ×{{ c.count }}
        </span>
      </div>

      <div v-if="plan.alternatives.length > 1" :class="s.row">
        <span :class="s.lbl">备选配方路线：</span>
        <button
          v-for="a in plan.alternatives"
          :key="a.id"
          type="button"
          :aria-pressed="a.id === plan.selectedRouteId"
          :class="[s.routeChip, a.id === plan.selectedRouteId && s.routeChipActive]"
          @click="selRouteId(a.id)">
          {{ a.label }}（{{ a.baseCount }}基 · 均利 {{ fixed0(a.avgBaseProfit) }} · 产
          {{ fixed1(a.targetDailyOutput) }}）
        </button>
      </div>

      <div :class="[s.tabBar, s.row, s.between]">
        <div :class="s.row" role="tablist" aria-label="产业链规划视图">
          <PrunButton
            v-for="t in tabs"
            :key="t.id"
            role="tab"
            :aria-selected="tab === t.id"
            :primary="tab === t.id"
            :dark="tab !== t.id"
            @click="tab = t.id"
            >{{ t.label }}</PrunButton
          >
        </div>
        <div :class="s.row">
          <PrunButton primary :disabled="busy.exp" @click="exportPlans(plan.bases, 'jh')">{{
            busy.exp ? '保存中…' : '全部保存至 XIT JH'
          }}</PrunButton>
          <PrunButton dark :disabled="busy.idx" @click="ensureIdx(true)">{{
            busy.idx ? '更新星图…' : '刷新星球索引'
          }}</PrunButton>
          <PrunButton v-if="rec" dark :disabled="busy.popr" @click="loadPopr">{{
            busy.popr ? '查失业人口…' : '拉取候选星失业人口'
          }}</PrunButton>
        </div>
      </div>

      <div v-if="tab === 'bases'" :class="s.col">
        <div v-if="idxErr" :class="[s.banner, s.tWarn]"
          >星球索引刷新失败（{{ idxErr }}），当前沿用本地缓存数据。</div
        >
        <article
          v-for="c in cards"
          :key="c.base.key"
          :class="[s.baseCard, c.base.isTerminal && s.baseCardTerm]">
          <header :class="[s.baseHead, s.row, s.between]">
            <div :class="s.row">
              <span :class="s.baseTitle">{{ c.base.label }}</span>
              <span
                v-for="p in c.headPills"
                :key="p.text"
                :class="[s.pill, tone(p.tone)]"
                :title="p.title"
                >{{ p.text }}</span
              >
            </div>
            <div :class="s.row">
              <PrunButton :primary="c.isEd" :dark="!c.isEd" @click="toggleEdit(c.base)">{{
                c.isEd ? '完成编辑' : '编辑配置'
              }}</PrunButton>
              <PrunButton
                v-if="c.isEd"
                dark
                @click="
                  delete draftEdits[c.base.key];
                  editing[c.base.key] = false;
                "
                >取消</PrunButton
              >
              <PrunButton v-if="c.hasMan" dark @click="resetBase(c.base.key)">还原自动</PrunButton>
              <PrunButton dark :disabled="busy.exp" @click="exportPlans([c.base], 'bplan')"
                >打开 BPLAN</PrunButton
              >
              <PrunButton dark :disabled="busy.exp" @click="exportPlans([c.base], 'jh')"
                >存至 JH</PrunButton
              >
            </div>
          </header>

          <div :class="[s.strip, s.row]">
            <strong :class="s.lbl">加成：</strong>
            <span v-for="p in c.bonusPills" :key="p.text" :class="[s.pill, tone(p.tone)]">{{
              p.text
            }}</span>
          </div>

          <div v-if="c.isEd" :class="[s.strip, s.editDrawer, s.row]">
            <span :class="s.muted">编辑中（实时预览单基，完成编辑后点击「规划」同步全链）</span>
            <span v-if="c.planetShift" :class="[s.pill, s.tWarn]">{{
              activePlanMode === 'retrofit'
                ? '完成编辑后将重新匹配现有基地'
                : '完成编辑后将重选星球'
            }}</span>
            <label :class="s.field">
              <span :class="s.lbl"
                >CoGC{{
                  H.isDualInd(c.base, bldMap, c.draft) && c.picked ? '（本星现有）' : ''
                }}</span
              >
              <select
                :class="s.sel"
                :value="c.draft?.cogcIndustry ?? c.base.cogcIndustry"
                @change="mutEdit(c.base.key, d => ({ ...d, cogcIndustry: evVal($event) }))">
                <option
                  v-for="o in H.cogcOptionsFor(
                    c.base,
                    bldMap,
                    c.picked?.planet,
                    c.picked ? envOf(c.picked.planet.id) : undefined,
                    c.draft,
                  )"
                  :key="o.value"
                  :value="o.value"
                  >{{ o.label }}</option
                >
              </select>
            </label>
            <span v-for="ind in H.expertIndsFor(c.base, bldMap, c.draft)" :key="ind" :class="s.row">
              <span :class="s.lbl">{{ H.expName(ind) }}专家</span>
              <PrunButton
                dark
                @click="
                  setEditMap(
                    c.base,
                    'experts',
                    ind,
                    H.clampInt(((c.draft?.experts ?? c.base.experts)[ind] ?? 0) - 1, 0, 5, 0),
                  )
                "
                >-</PrunButton
              >
              <strong>{{ (c.draft?.experts ?? c.base.experts)[ind] ?? 0 }}</strong>
              <PrunButton
                dark
                @click="
                  setEditMap(
                    c.base,
                    'experts',
                    ind,
                    H.clampInt(((c.draft?.experts ?? c.base.experts)[ind] ?? 0) + 1, 0, 5, 0),
                  )
                "
                >+</PrunButton
              >
            </span>
            <span :class="s.row">
              <PrunButton
                v-if="c.draft?.housingCounts === undefined"
                dark
                @click="toggleHab(c.base, true)"
                >手动调住房</PrunButton
              >
              <template v-else>
                <PrunButton dark @click="toggleHab(c.base, false)">恢复自动住房</PrunButton>
                <span v-for="hab in H.HAB_TICKERS" :key="hab" :class="s.row">
                  <span>{{ hab }}</span>
                  <input
                    :class="s.miniInput"
                    type="number"
                    min="0"
                    max="40"
                    :value="c.draft.housingCounts[hab] ?? 0"
                    @change="
                      setEditMap(
                        c.base,
                        'housingCounts',
                        hab,
                        readInt($event, 0, 40, c.draft.housingCounts[hab] ?? 0),
                      )
                    " />
                </span>
              </template>
            </span>
          </div>

          <div :class="s.bodyGrid">
            <div :class="s.pane">
              <div :class="s.tableWrap">
                <table :class="s.tbl">
                  <thead
                    ><tr
                      ><th>建筑</th><th :class="s.num">数量</th><th>配方 / 目标产出</th
                      ><th :class="s.num">配方比例</th><th :class="s.num">日净产</th
                      ><th :class="s.num">需求</th></tr
                    ></thead
                  >
                  <tbody>
                    <tr v-for="row in c.rows" :key="row.key">
                      <td>
                        <template v-if="row.li === 0">
                          <span v-if="c.isEd" :class="s.row">
                            <select
                              :class="s.sel"
                              style="max-width: 140px"
                              :value="row.bldg"
                              @change="onBldgCh(c.base, row.gi, c.picked?.planet, $event)">
                              <option v-for="bo in bldgOpts" :key="bo.ticker" :value="bo.ticker">{{
                                bo.label
                              }}</option>
                            </select>
                            <PrunButton dark @click="addRec(c.base, row.gi, c.picked?.planet)"
                              >+配方</PrunButton
                            >
                            <PrunButton
                              dark
                              @click="updGrps(c.base, gs => gs.filter((_, i) => i !== row.gi))"
                              >×</PrunButton
                            >
                          </span>
                          <strong v-else>{{ H.bldgLabel(row.bldg) }}</strong>
                        </template>
                      </td>
                      <td :class="s.num">
                        <template v-if="row.li === 0">
                          <span v-if="c.isEd" :class="s.row">
                            <PrunButton dark @click="setCnt(c.base, row.gi, row.count - 1)"
                              >-</PrunButton
                            >
                            <input
                              :class="s.miniInput"
                              type="number"
                              min="0"
                              max="60"
                              :value="row.count"
                              @change="setCnt(c.base, row.gi, readInt($event, 0, 60, row.count))" />
                            <PrunButton dark @click="setCnt(c.base, row.gi, row.count + 1)"
                              >+</PrunButton
                            >
                          </span>
                          <template v-else>{{ row.count }}</template>
                        </template>
                      </td>
                      <td>
                        <span :class="s.row">
                          <MaterialIcon
                            v-if="row.outputTicker"
                            :ticker="row.outputTicker"
                            size="inline" />
                          <template v-if="c.isEd">
                            <select
                              :class="s.sel"
                              style="max-width: 180px"
                              :value="row.optionId"
                              @change="
                                setLine(c.base, row.gi, row.li, { optionId: evVal($event) })
                              ">
                              <option
                                v-for="ro in recFor(row.bldg, c.picked?.planet)"
                                :key="ro.optionId"
                                :value="ro.optionId"
                                >{{ ro.label }}</option
                              >
                            </select>
                            <PrunButton
                              v-if="row.lineCount > 1"
                              dark
                              @click="delRec(c.base, row.gi, row.li)"
                              >×</PrunButton
                            >
                          </template>
                          <template v-else
                            ><span>{{ row.recipeName }}</span
                            ><span v-if="row.isByproduct" :class="s.pill">副产</span></template
                          >
                        </span>
                      </td>
                      <td :class="s.num" :title="row.ratioTitle">
                        <span v-if="c.isEd && row.lineCount > 1" :class="s.row">
                          <input
                            :class="s.miniInput"
                            type="number"
                            min="0"
                            :max="T.DEFAULT_CHAIN_QUEUE_SLOTS"
                            :value="row.ratioPart"
                            @change="
                              setLine(c.base, row.gi, row.li, {
                                ratio: readInt(
                                  $event,
                                  0,
                                  T.DEFAULT_CHAIN_QUEUE_SLOTS,
                                  row.ratioPart,
                                ),
                              })
                            " />
                          <span :class="s.muted"
                            >({{
                              row.orderShare !== undefined
                                ? percent0(row.orderShare)
                                : row.ratioText
                            }})</span
                          >
                        </span>
                        <template v-else>{{ row.ratioText }}</template>
                      </td>
                      <td
                        :class="s.num"
                        :title="
                          row.dailyNetOutput !== undefined ? fixed2(row.dailyNetOutput) : undefined
                        "
                        >{{
                          row.dailyNetOutput !== undefined ? fixed1(row.dailyNetOutput) : '—'
                        }}</td
                      >
                      <td
                        :class="s.num"
                        :title="
                          row.requiredDailyOutput !== undefined
                            ? fixed2(row.requiredDailyOutput)
                            : undefined
                        "
                        >{{
                          row.requiredDailyOutput !== undefined
                            ? fixed1(row.requiredDailyOutput)
                            : '—'
                        }}</td
                      >
                    </tr>
                  </tbody>
                </table>
              </div>

              <div v-if="c.isEd" :class="s.row">
                <span :class="s.lbl">新增生产建筑：</span>
                <select
                  :class="s.sel"
                  :value="addPick[c.base.key] ?? bldgOpts[0]?.ticker ?? ''"
                  @change="addPick[c.base.key] = evVal($event)">
                  <option v-for="bo in bldgOpts" :key="bo.ticker" :value="bo.ticker">{{
                    bo.label
                  }}</option>
                </select>
                <PrunButton dark @click="addBldg(c.base, c.picked?.planet)">+ 添加建筑</PrunButton>
              </div>

              <div :class="s.row" style="font-size: 11px">
                <span
                  ><strong>住房：</strong
                  >{{
                    c.base.housing.length === 0
                      ? '无'
                      : c.base.housing.map(h => `${h.ticker}×${h.count}`).join('、')
                  }}</span
                >
                <span :class="s.row">
                  <strong>STO：</strong>{{ c.stoCnt }} 座（{{ fixed0(c.capW) }}t /
                  {{ fixed0(c.capV) }}m³）
                  <PrunButton dark @click="stepSto(c.base, -1)">-</PrunButton>
                  <PrunButton dark @click="stepSto(c.base, 1)">+</PrunButton>
                  <PrunButton v-if="c.hasStoOv" dark @click="resetSto(c.base.key)">自动</PrunButton>
                </span>
              </div>
              <div :class="s.row" style="font-size: 11px"
                ><span v-for="x in c.logItems" :key="x">{{ x }}</span></div
              >
              <div :class="[s.strip, s.row, s.muted]"
                ><span v-for="x in c.finItems" :key="x">{{ x }}</span></div
              >
            </div>

            <div :class="[s.pane, s.planetPane]">
              <div :class="s.row">
                <strong>{{ activePlanMode === 'retrofit' ? '改造落点：' : '推荐星球：' }}</strong>
                <template v-if="c.cands.length > 0">
                  <select
                    :class="s.sel"
                    :value="manPlanets[c.base.key] ?? c.picked?.planet.id ?? ''"
                    @change="manPlanets[c.base.key] = evVal($event)">
                    <option v-for="cand in c.cands" :key="cand.planet.id" :value="cand.planet.id">{{
                      H.fmtPlanetOpt(cand)
                    }}</option>
                  </select>
                  <PrunButton
                    v-if="manPlanets[c.base.key] !== undefined"
                    dark
                    @click="delete manPlanets[c.base.key]"
                    >{{ activePlanMode === 'retrofit' ? '恢复优先匹配' : '自动选星' }}</PrunButton
                  >
                  <PrunLink v-if="c.picked" inline :command="`PLI ${c.picked.planet.id}`" />
                </template>
                <span v-else :class="s.muted">{{
                  busy.idx
                    ? '加载星图中…'
                    : activePlanMode === 'retrofit'
                      ? '所选现有基地不满足条件'
                      : '当前筛选条件下无匹配星球'
                }}</span>
              </div>

              <template v-if="c.picked">
                <div :class="s.row"
                  ><span v-for="p in c.planetPills" :key="p.text" :class="[s.pill, tone(p.tone)]">{{
                    p.text
                  }}</span></div
                >
                <div v-if="c.realEval" :class="s.row">
                  <span>
                    <strong>落地日净利：</strong>
                    <span
                      :class="
                        c.realEval.dailyProfit >= 0
                          ? C.ColoredValue.positive
                          : C.ColoredValue.negative
                      "
                      >{{ H.fmtProfit(c.realEval.dailyProfit) }}</span
                    >
                    <span v-if="Math.abs(c.realEval.profitDelta) >= 1" :class="s.muted">
                      ({{ H.fmtProfit(c.realEval.profitDelta) }})</span
                    >
                  </span>
                  <span v-if="c.realEval.profitPerArea !== undefined"
                    ><strong>单面积：</strong>{{ fixed02(c.realEval.profitPerArea) }}/㎡</span
                  >
                  <span
                    ><strong>含环境建造：</strong>{{ fixed0(c.realEval.buildCost) }}
                    <span :class="s.muted"
                      >(回本 {{ H.fmtDays(c.realEval.paybackDays) }})</span
                    ></span
                  >
                  <span
                    ><strong>落地周期：</strong>{{ H.fmtDays(c.realEval.storage.cycleDays) }}</span
                  >
                </div>
                <div v-if="c.pv.productionFeesText" :class="s.feeNote"
                  >本地生产费参考（未计入日利润）：{{ c.pv.productionFeesText }}</div
                >
              </template>
            </div>
          </div>

          <div v-if="activePlanMode === 'retrofit'" :class="[s.strip, s.col]">
            <div :class="s.row">
              <strong>改造方案：</strong>
              <template v-if="c.retrofit">
                <span :class="[s.pill, c.retrofit.existing ? s.tGood : s.tWarn]">
                  {{
                    c.retrofit.existing
                      ? `匹配现有基地 ${c.retrofit.planetId}`
                      : `新建 ${c.retrofit.planetId}`
                  }}
                </span>
                <span>
                  现有 {{ c.retrofit.existingUsedArea }}/{{ c.retrofit.existingArea }}㎡ → 目标
                  {{ c.retrofit.targetArea }}㎡
                </span>
                <span>
                  许可 {{ c.retrofit.existingPermits }} → {{ c.retrofit.targetPermits }}
                  <span v-if="c.retrofit.addedPermits > 0" :class="[s.pill, s.tWarn]">
                    +{{ c.retrofit.addedPermits }}
                  </span>
                </span>
                <span v-if="c.retrofit.demolishedPlatformIds.length > 0" :class="[s.pill, s.tWarn]">
                  拆除 {{ c.retrofit.demolishedPlatformIds.length }} 个平台
                </span>
              </template>
              <span v-else :class="[s.pill, s.tDanger]">未匹配现有基地</span>
            </div>
            <template v-if="c.retrofit">
              <div v-if="c.retrofit.warnings.length > 0" :class="s.row">
                <span v-for="w in c.retrofit.warnings" :key="w" :class="[s.pill, s.tWarn]">
                  {{ w }}
                </span>
              </div>
              <div :class="s.tableWrap">
                <table :class="s.tbl">
                  <thead>
                    <tr>
                      <th>建筑</th>
                      <th :class="s.num">现有</th>
                      <th :class="s.num">目标</th>
                      <th :class="s.num">保留</th>
                      <th :class="s.num">拆除</th>
                      <th :class="s.num">补建</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="d in c.retrofit.buildings" :key="d.ticker">
                      <td>{{ H.bldgLabel(d.ticker) }}</td>
                      <td :class="s.num">{{ d.existingCount }}</td>
                      <td :class="s.num">{{ d.targetCount }}</td>
                      <td :class="s.num">{{ d.keepCount }}</td>
                      <td :class="s.num">{{ d.demolishCount }}</td>
                      <td :class="s.num">{{ d.buildCount }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div :class="s.row">
                <span
                  ><strong>新建建材：</strong
                  >{{ H.fmtMaterialBag(c.retrofit.materials.build) }}</span
                >
              </div>
              <div :class="s.row">
                <span
                  ><strong>拆旧回收：</strong
                  >{{ H.fmtMaterialBag(c.retrofit.materials.reclaim) }}</span
                >
              </div>
              <div :class="s.row">
                <span
                  ><strong>建材净需求：</strong
                  >{{ H.fmtMaterialBag(c.retrofit.materials.net) }}</span
                >
              </div>
              <div :class="s.muted">
                BPLAN / JH 只导出竣工目标建筑，不包含拆旧动作；请在游戏内先拆旧再建造。
              </div>
            </template>
            <span v-else :class="s.muted">
              未能落到所选现有基地，BPLAN / JH
              导出已禁用；请增加所选基地、调整目标数量或手工降低基地占用。
            </span>
          </div>
        </article>
      </div>

      <div v-else-if="tab === 'tree'" :class="s.tableWrap">
        <table :class="s.tbl">
          <thead
            ><tr
              ><th>层级</th><th>物料</th><th>状态</th><th>当前配方 / 手动微调</th
              ><th :class="s.num">日需求</th><th :class="s.num">日产出</th
              ><th :class="s.num">余量外销</th><th :class="s.num">外购量</th><th>归属基地</th></tr
            ></thead
          >
          <tbody>
            <tr v-for="n in plan.nodes" :key="n.ticker">
              <td :class="s.num">L{{ n.depth }}</td>
              <td
                ><span :class="s.row"
                  ><MaterialIcon :ticker="n.ticker" size="inline" /><PrunLink
                    inline
                    :command="`MAT ${n.ticker}`" /></span
              ></td>
              <td
                ><span :class="[s.pill, tone(H.NODE_STATUS_META[n.status].tone)]">{{
                  H.NODE_STATUS_META[n.status].text
                }}</span></td
              >
              <td>
                <select
                  :class="s.sel"
                  :value="nodeVal(n.ticker)"
                  @change="setNodeOv(n.ticker, $event)">
                  <option value="auto"
                    >自动{{
                      n.selectedBuilding
                        ? `（${n.selectedBuilding} · ${n.selectedRecipeName}）`
                        : '（外购）'
                    }}</option
                  >
                  <option v-if="!plan.targetTickers.includes(n.ticker)" value="buy"
                    >强制外购</option
                  >
                  <option
                    v-for="cand in n.candidates"
                    :key="cand.option.id"
                    :value="cand.option.id"
                    >{{ H.fmtCandLabel(cand) }}</option
                  >
                </select>
              </td>
              <td :class="s.num">{{ fixed1(n.dailyDemand) }}</td>
              <td :class="s.num">{{ fixed1(n.dailyProduced) }}</td>
              <td :class="s.num">
                <template v-if="n.dailySurplus > 0.01">
                  {{ fixed1(n.dailySurplus) }}
                  <span
                    v-if="n.surplusMarketStatus && n.surplusMarketStatus !== 'unknown'"
                    :class="[s.pill, tone(H.mktTone(n.surplusMarketStatus))]"
                    :title="
                      n.dailyMarketVolume !== undefined
                        ? `${activeExchange} 日均成交 ${fixed1(n.dailyMarketVolume)}`
                        : ''
                    ">
                    {{
                      n.surplusMarketShare !== undefined && Number.isFinite(n.surplusMarketShare)
                        ? `占日成交 ${percent0(n.surplusMarketShare)}`
                        : '0 成交'
                    }}
                  </span>
                </template>
                <template v-else>—</template>
              </td>
              <td :class="s.num">{{ n.dailyBought > 0.01 ? fixed1(n.dailyBought) : '—' }}</td>
              <td>{{
                n.baseKeys.length === 0
                  ? '—'
                  : n.baseKeys.map(k => plan!.bases.find(b => b.key === k)?.label ?? k).join('、')
              }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <div v-else :class="s.col">
        <div :class="[s.strip, s.row, s.between]">
          <span :class="s.row"
            ><PrunButton primary @click="sendCbuy(7)">按 7 天净采购打开 CBUY</PrunButton
            ><PrunButton dark @click="sendCbuy(14)">按 14 天净采购打开 CBUY</PrunButton></span
          >
          <span :class="s.muted">{{ flowSummary }}</span>
        </div>
        <template v-for="sec in flowTables" :key="sec.title">
          <SectionHeader>{{ sec.title }}</SectionHeader>
          <p v-if="sec.rows.length === 0 && sec.empty" :class="s.muted">{{ sec.empty }}</p>
          <div v-else :class="s.tableWrap">
            <table :class="s.tbl">
              <thead>
                <tr>
                  <th>物料</th><th :class="s.num">{{ sec.amtCol }}</th>
                  <template v-if="sec.depth"
                    ><th :class="s.num">市场日均成交</th
                    ><th :class="s.num">{{ sec.depthCol }}</th></template
                  >
                  <th v-if="sec.isSell">市场消化</th>
                  <th :class="s.num">重量(t/天)</th><th :class="s.num">体积(m³/天)</th
                  ><th :class="s.num">单价</th><th :class="s.num">{{ sec.valCol }}</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="x in sec.rows" :key="`${sec.title}-${x.ticker}`">
                  <td
                    ><span :class="s.row"
                      ><MaterialIcon :ticker="x.ticker" size="inline" /><PrunLink
                        inline
                        :command="`MAT ${x.ticker}`" /><span
                        v-if="sec.isSell && x.isTerminalSale"
                        :class="[s.pill, s.tAccent]"
                        >终端</span
                      ></span
                    ></td
                  >
                  <td :class="s.num">{{ fixed1(x.dailyAmount) }}</td>
                  <template v-if="sec.depth">
                    <td :class="s.num">{{
                      sec.isSell && x.hasMmBuy
                        ? 'MM 无限'
                        : x.dailyMarketVolume !== undefined
                          ? fixed1(x.dailyMarketVolume)
                          : '—'
                    }}</td>
                    <td :class="s.num">{{
                      x.orderBookDepth !== undefined ? fixed0(x.orderBookDepth) : '—'
                    }}</td>
                  </template>
                  <td v-if="sec.isSell"
                    ><span :class="[s.pill, tone(H.mktTone(x.marketStatus))]">{{
                      H.fmtMktBadge(x)
                    }}</span></td
                  >
                  <td :class="s.num">{{ fixed1(x.dailyWeight) }}</td>
                  <td :class="s.num">{{ fixed1(x.dailyVolume) }}</td>
                  <td :class="s.num">{{ fixed2(x.unitPrice) }}</td>
                  <td
                    :class="[
                      s.num,
                      sec.isSell ? C.ColoredValue.positive : C.ColoredValue.negative,
                    ]">
                    {{ sec.isSell ? '+' : '-' }}{{ fixed0(x.dailyValue) }}
                    <span
                      v-if="sec.isSell && x.grossDailyValue !== undefined"
                      :class="s.muted"
                      :title="`全额估值 +${fixed0(x.grossDailyValue)}，超出吃货上限的 ${fixed1(x.unabsorbableAmount ?? 0)}/天 未计入利润`"
                      >(全额 +{{ fixed0(x.grossDailyValue) }})</span
                    >
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </template>
      </div>
    </template>
  </div>
</template>
