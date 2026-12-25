<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import PrunButton from '@src/components/PrunButton.vue';
import PrunLink from '@src/components/PrunLink.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import { withOptionalRareExchanges } from '@src/core/exchange-options';
import { EXPERTISE_LABELS } from '@src/core/experts';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { cxStore, type TickerPriceInfo } from '@src/infrastructure/fio/cx';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { materialCategoriesStore } from '@src/infrastructure/prun-api/data/material-categories';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { userData } from '@src/store/user-data';
import { fixed0, fixed1, fixed2, percent0 } from '@src/utils/format';
import { BUILDING_NAMES_ZH } from '@src/features/XIT/PLAN/building-names-zh';
import { fioBuildingsStore, loadFioBuildings } from '@src/features/XIT/PLAN/fio-buildings';
import { openBasePlan } from '@src/features/XIT/PLAN/open-plan';
import { loadPlanetEnvironment, type PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import { usePlanCompanyHq } from '@src/features/XIT/PLAN/use-plan-hq';
import { loadWorkforceNeeds, workforceNeedsStore } from '@src/features/XIT/PLAN/workforce-needs';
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
  buildBasePlanForExport,
  evaluateBaseOnPlanet,
  pickRecommendedAgriculturePlanet,
  recommendChainPlanets,
} from './chain-planets';
import { planIndustrialChain } from './chain-planner';
import { inferExtractableResources } from './chain-recipes';
import {
  DEFAULT_BASE_STORAGE,
  DEFAULT_CHAIN_QUEUE_SLOTS,
  DEFAULT_EXPERTS,
  DEFAULT_EXTRACTION_FACTOR,
  DEFAULT_MIN_AVG_BASE_PROFIT,
  DEFAULT_MIN_STORAGE_DAYS,
  type ChainBaseRealEvaluation,
  type ChainConfig,
  type ChainEconomics,
  type ChainNodeOverride,
  type ChainNodeStatus,
  type ChainOptimizeMode,
  type ChainPlannedBase,
  type ChainPriceMode,
} from './chain-types';
import $style from './CHAIN.module.css';

// ── 启动时异步加载所需外部与缓存数据 ──
void loadFioBuildings();
void loadWorkforceNeeds();

const planetIndex = shallowRef<SearchPlanet[]>(readCache()?.planets ?? []);
const planetIndexLoading = ref(false);
const planetIndexError = ref<string | undefined>();
const planetDetails = shallowRef<Record<string, PlanetDetail>>(readDetails()?.byPlanet ?? {});
const planetDetailsLoading = ref(false);
const planetPopr = shallowRef<Record<string, Workforce>>(readPopr()?.byPlanet ?? {});
const planetPoprLoading = ref(false);

async function ensurePlanetIndex(force = false) {
  const cached = readCache();
  if (!force && cached !== undefined && isFresh(cached)) {
    planetIndex.value = cached.planets;
    return;
  }
  if (planetIndexLoading.value) {
    return;
  }
  planetIndexLoading.value = true;
  planetIndexError.value = undefined;
  try {
    const fresh = await refreshIndex();
    planetIndex.value = fresh.planets;
  } catch (err) {
    planetIndexError.value = err instanceof Error ? err.message : '星球索引加载失败';
  } finally {
    planetIndexLoading.value = false;
  }
}

void ensurePlanetIndex(false);

// ── 输入参数状态（输入防抖 + 回车/按钮立即提交，避免逐字触发重算） ──
const initialParam = (useXitParameters()[0] ?? '').trim().toUpperCase();
const tickerInput = ref(initialParam);
const targetTicker = ref(initialParam);
let tickerDebounceTimer: ReturnType<typeof setTimeout> | undefined;

function commitTickerInput() {
  if (tickerDebounceTimer !== undefined) {
    clearTimeout(tickerDebounceTimer);
    tickerDebounceTimer = undefined;
  }
  targetTicker.value = tickerInput.value.trim().toUpperCase();
}

watch(tickerInput, val => {
  if (tickerDebounceTimer !== undefined) {
    clearTimeout(tickerDebounceTimer);
  }
  const normalized = val.trim().toUpperCase();
  if (normalized === '') {
    targetTicker.value = '';
    return;
  }
  tickerDebounceTimer = setTimeout(() => {
    tickerDebounceTimer = undefined;
    targetTicker.value = normalized;
  }, 350);
});

onBeforeUnmount(() => {
  if (tickerDebounceTimer !== undefined) {
    clearTimeout(tickerDebounceTimer);
  }
});

const targetDailyOutput = ref<number | undefined>();
const optimizeMode = ref<ChainOptimizeMode>('profit');
const exchange = ref<string>(userData.settings.pricing.exchange || 'IC1');
const priceMode = ref<ChainPriceMode>(
  (userData.settings.pricing.method as ChainPriceMode | undefined) ?? 'DEFAULT',
);
const showAdvanced = ref(false);

// 高级设定（全部带确认后的默认值）
const minAvgBaseProfit = ref<number>(DEFAULT_MIN_AVG_BASE_PROFIT);
const baseStorageCapacity = ref<number>(DEFAULT_BASE_STORAGE.weight);
const minStorageDays = ref<number>(DEFAULT_MIN_STORAGE_DAYS);
const fillLeftoverWithSto = ref<boolean>(true);
const extractionFactorPercent = ref<number>(Math.round(DEFAULT_EXTRACTION_FACTOR * 100));
const defaultExperts = ref<number>(DEFAULT_EXPERTS);
const allowMiningMerge = ref<boolean>(true);
const includeCompanyHq = ref<boolean>(true);
const corporateHq = ref<boolean>(false);
const companyHq = usePlanCompanyHq();

// 自动推荐星球参数
const autoRecommendPlanets = ref<boolean>(true);
const maxCxJumps = ref<number | undefined>();
const normalEnvOnly = ref<boolean>(false);
const allowGasPlanets = ref<boolean>(false);
const requireUnemployedWorkforce = ref<boolean>(false);
const includeRealFertility = ref<boolean>(true);

// 用户手动覆盖状态
const selectedRouteId = ref<string | undefined>();
const nodeOverrides = reactive<Record<string, ChainNodeOverride>>({});
const stoOverrides = reactive<Record<string, number>>({});
const manualPlanets = reactive<Record<string, string>>({});
const activeTab = ref<'bases' | 'tree' | 'flows'>('bases');
const saveNotice = ref<string | undefined>();

// 目标物料切换时清理与旧产物绑定的路线/手动覆盖
watch(targetTicker, () => {
  selectedRouteId.value = undefined;
  for (const key of Object.keys(nodeOverrides)) {
    delete nodeOverrides[key];
  }
  for (const key of Object.keys(stoOverrides)) {
    delete stoOverrides[key];
  }
  for (const key of Object.keys(manualPlanets)) {
    delete manualPlanets[key];
  }
  saveNotice.value = undefined;
});

const exchangeOptions = computed(() =>
  withOptionalRareExchanges(['UNIVERSE', 'IC1', 'AI1', 'NC1', 'CI1', 'NC2', 'CI2']),
);

const modeOptions = [
  { value: 'profit', label: '利润最大（默认）' },
  { value: 'output', label: '产量最大' },
];

const priceModeOptions = [
  { value: 'DEFAULT', label: '跟随默认（7日优先）' },
  { value: 'VWAP7D', label: '7 日均价' },
  { value: 'VWAP30D', label: '30 日均价' },
  { value: 'AVG', label: '日均价' },
  { value: 'ASK', label: '实时卖一 (ASK)' },
  { value: 'BID', label: '实时买一 (BID)' },
  { value: 'ASK_BID', label: '买一/卖一（保守）' },
];

const knownTickers = computed(() => {
  const list = (materialsStore.all.value ?? []).map(m => m.ticker);
  return list.sort((a, b) => a.localeCompare(b));
});

const isDataReady = computed(
  () =>
    fioBuildingsStore.buildings !== undefined &&
    workforceNeedsStore.needs !== undefined &&
    cxStore.fetched,
);

const buildingByTicker = computed(() => {
  const map = new Map<string, NonNullable<typeof fioBuildingsStore.buildings>[number]>();
  for (const b of fioBuildingsStore.buildings ?? []) {
    map.set(b.Ticker, b);
  }
  return map;
});

const extractableResources = computed(() =>
  inferExtractableResources(planetIndex.value, materialCategoriesStore.all.value),
);

function readPositive(value: number | null | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

const ignoredMaterials = computed(
  () =>
    new Set(
      userData.settings.financial.ignoredMaterials
        .split(',')
        .map(x => x.trim().toUpperCase())
        .filter(x => x !== ''),
    ),
);
const mmMaterials = computed(
  () =>
    new Set(
      userData.settings.financial.mmMaterials
        .split(',')
        .map(x => x.trim().toUpperCase())
        .filter(x => x !== ''),
    ),
);

function pickFromTickerInfo(
  info: TickerPriceInfo | undefined,
  mode: ChainPriceMode,
  side: 'buy' | 'sell',
): number | undefined {
  if (info === undefined) {
    return undefined;
  }
  switch (mode) {
    case 'ASK_BID': {
      const primary = side === 'buy' ? readPositive(info.Ask) : readPositive(info.Bid);
      return (
        primary ??
        readPositive(info.VWAP7D) ??
        readPositive(info.VWAP30D) ??
        readPositive(info.PriceAverage)
      );
    }
    case 'ASK':
      return readPositive(info.Ask);
    case 'BID':
      return readPositive(info.Bid);
    case 'AVG':
      return readPositive(info.PriceAverage);
    case 'VWAP7D':
      return readPositive(info.VWAP7D);
    case 'VWAP30D':
      return readPositive(info.VWAP30D);
    case 'DEFAULT':
      return (
        readPositive(info.VWAP7D) ??
        readPositive(info.VWAP30D) ??
        readPositive(info.PriceAverage) ??
        readPositive(info.Ask) ??
        readPositive(info.Bid)
      );
  }
}

const economics = computed<ChainEconomics>(() => {
  const cxMap = cxStore.prices?.get(exchange.value);
  const universeMap = cxStore.prices?.get('UNIVERSE');
  const mode = priceMode.value;
  const ignored = ignoredMaterials.value;
  const mm = mmMaterials.value;

  const lookupPrice = (ticker: string, side: 'buy' | 'sell'): number | undefined => {
    const upper = ticker.toUpperCase();
    if (ignored.has(upper)) {
      return 0;
    }
    const localInfo = cxMap?.get(ticker);
    if (mm.has(upper)) {
      return (
        readPositive(localInfo?.MMBuy) ??
        readPositive(universeMap?.get(ticker)?.MMBuy) ??
        pickFromTickerInfo(localInfo, 'DEFAULT', side)
      );
    }
    // 优先取所选交易所按当前口径的价格，缺价时回退同所 DEFAULT，再回退 UNIVERSE（防止原料缺价被当 0 元白嫖）
    return (
      pickFromTickerInfo(localInfo, mode, side) ??
      pickFromTickerInfo(localInfo, 'DEFAULT', side) ??
      pickFromTickerInfo(universeMap?.get(ticker), mode, side) ??
      pickFromTickerInfo(universeMap?.get(ticker), 'DEFAULT', side)
    );
  };

  return {
    getBuyPrice: ticker => lookupPrice(ticker, 'buy'),
    getSellPrice: ticker => lookupPrice(ticker, 'sell'),
    getMaterialMass: ticker => {
      const mat = materialsStore.getByTicker(ticker);
      if (mat === undefined) {
        return undefined;
      }
      return { weight: mat.weight, volume: mat.volume };
    },
  };
});

// ── 自动推荐星球参数（先算出农业推荐星肥力，直接反哺主规划引擎） ──
const anchorExchange = computed<ExchangeCode | 'UNIVERSE'>(() => {
  const code = exchange.value.toUpperCase();
  if (code in CX_SYSTEMS) {
    return code as ExchangeCode;
  }
  return 'UNIVERSE';
});

const planetRecOptions = computed(() => ({
  anchorExchange: anchorExchange.value,
  maxCxJumps:
    maxCxJumps.value !== undefined && maxCxJumps.value >= 0 ? maxCxJumps.value : undefined,
  normalEnvOnly: normalEnvOnly.value,
  allowGasPlanets: allowGasPlanets.value,
  requireUnemployedWorkforce: requireUnemployedWorkforce.value,
  includeRealFertility: includeRealFertility.value,
}));

const manualAgriPlanetId = computed(() => {
  for (const [key, pid] of Object.entries(manualPlanets)) {
    if (key.includes('AGRICULTURE') && pid !== '') {
      return pid;
    }
  }
  return undefined;
});

const recommendedAgriPlanet = computed(() => {
  if (
    !autoRecommendPlanets.value ||
    !includeRealFertility.value ||
    planetIndex.value.length === 0
  ) {
    return undefined;
  }
  return pickRecommendedAgriculturePlanet({
    planets: planetIndex.value,
    details: {},
    popr: planetPopr.value,
    options: planetRecOptions.value,
    manualPlanetId: manualAgriPlanetId.value,
  });
});

const chainConfig = computed<ChainConfig>(() => ({
  targetTicker: targetTicker.value,
  targetDailyOutput:
    targetDailyOutput.value !== undefined && targetDailyOutput.value > 0
      ? targetDailyOutput.value
      : undefined,
  mode: optimizeMode.value,
  minAvgBaseProfit: Math.max(0, minAvgBaseProfit.value ?? DEFAULT_MIN_AVG_BASE_PROFIT),
  baseStorageWeight: Math.max(0, baseStorageCapacity.value ?? DEFAULT_BASE_STORAGE.weight),
  baseStorageVolume: Math.max(0, baseStorageCapacity.value ?? DEFAULT_BASE_STORAGE.volume),
  minStorageDays: Math.max(0, minStorageDays.value ?? DEFAULT_MIN_STORAGE_DAYS),
  fillLeftoverWithSto: fillLeftoverWithSto.value,
  extractionFactor: Math.max(0.05, Math.min(2, (extractionFactorPercent.value ?? 50) / 100)),
  agricultureFertility: recommendedAgriPlanet.value?.planet.fertility,
  companyHq: includeCompanyHq.value ? companyHq.value : undefined,
  corporateHq: corporateHq.value,
  defaultExperts: Math.max(0, Math.min(5, Math.floor(defaultExperts.value ?? DEFAULT_EXPERTS))),
  allowMiningMerge: allowMiningMerge.value,
  queueSlots: DEFAULT_CHAIN_QUEUE_SLOTS,
  overrides: { ...nodeOverrides },
  stoOverrides: { ...stoOverrides },
}));

const chainPlan = computed(() => {
  if (!isDataReady.value || targetTicker.value === '') {
    return undefined;
  }
  return planIndustrialChain({
    catalog: fioBuildingsStore.buildings!,
    workforceNeeds: workforceNeedsStore.needs!,
    extractableResources: extractableResources.value,
    economics: economics.value,
    config: chainConfig.value,
    selectedRouteId: selectedRouteId.value,
  });
});

const planetRecommendation = computed(() => {
  if (!autoRecommendPlanets.value || !chainPlan.value || planetIndex.value.length === 0) {
    return undefined;
  }
  return recommendChainPlanets({
    bases: chainPlan.value.bases,
    planets: planetIndex.value,
    details: planetDetails.value,
    popr: planetPopr.value,
    options: planetRecOptions.value,
    manualSelections: { ...manualPlanets },
    topN: 5,
  });
});

// 懒拉推荐候选星球的精确矿藏丰度（只拉 Top5 中缺缓存的星球，单次极轻量）
const requestedDetailIds = new Set<string>();
watch(
  planetRecommendation,
  rec => {
    if (rec === undefined) {
      return;
    }
    const missing: string[] = [];
    for (const list of rec.candidatesByBase.values()) {
      for (const cand of list) {
        if (
          planetDetails.value[cand.planet.id] === undefined &&
          !requestedDetailIds.has(cand.planet.id)
        ) {
          requestedDetailIds.add(cand.planet.id);
          missing.push(cand.planet.id);
        }
      }
    }
    if (missing.length === 0) {
      return;
    }
    planetDetailsLoading.value = true;
    void refreshDetails(missing)
      .then(cache => {
        planetDetails.value = { ...planetDetails.value, ...cache.byPlanet };
      })
      .catch(() => {
        for (const id of missing) {
          requestedDetailIds.delete(id);
        }
      })
      .finally(() => {
        planetDetailsLoading.value = false;
      });
  },
  { immediate: true },
);

async function loadRecommendedPopr() {
  const rec = planetRecommendation.value;
  if (rec === undefined || planetPoprLoading.value) {
    return;
  }
  const ids = new Set<string>();
  for (const list of rec.candidatesByBase.values()) {
    for (const cand of list) {
      ids.add(cand.planet.id);
    }
  }
  if (ids.size === 0) {
    return;
  }
  planetPoprLoading.value = true;
  try {
    const cache = await refreshPopr([...ids]);
    planetPopr.value = { ...planetPopr.value, ...cache.byPlanet };
  } catch {
    // 静默回退，不影响主规划
  } finally {
    planetPoprLoading.value = false;
  }
}

// 懒拉当前选中推荐星球的完整环境数据（获取真实行星生产税与精确丰度，使落地日净利与 BPLAN 逐项对齐）
const planetEnvs = shallowRef<Record<string, PlanetEnvironment>>({});
const requestedEnvIds = new Set<string>();
watch(
  planetRecommendation,
  rec => {
    if (rec === undefined) {
      return;
    }
    for (const cand of rec.selectedByBase.values()) {
      if (cand === undefined) {
        continue;
      }
      const pid = cand.planet.id;
      if (planetEnvs.value[pid] !== undefined || requestedEnvIds.has(pid)) {
        continue;
      }
      requestedEnvIds.add(pid);
      void loadPlanetEnvironment(pid)
        .then(env => {
          if (env !== undefined) {
            planetEnvs.value = { ...planetEnvs.value, [pid]: env };
          } else {
            requestedEnvIds.delete(pid);
          }
        })
        .catch(() => {
          requestedEnvIds.delete(pid);
        });
    }
  },
  { immediate: true },
);

const exchangeCurrency = computed(() => exchangesStore.getByCode(exchange.value)?.currency.code);
const isUniverseExchange = computed(() => exchange.value === 'UNIVERSE');

// 阶段 2：按当前选定推荐星球实时回算真实利润、真实建造成本（含环境建材）、生产税与仓储周期
const realEvalByBase = computed(() => {
  const result = new Map<string, ChainBaseRealEvaluation>();
  if (!chainPlan.value || !planetRecommendation.value) {
    return result;
  }
  for (const base of chainPlan.value.bases) {
    const picked = planetRecommendation.value.selectedByBase.get(base.key);
    if (picked === undefined) {
      continue;
    }
    result.set(
      base.key,
      evaluateBaseOnPlanet({
        base,
        planet: picked.planet,
        detail: planetDetails.value[picked.planet.id],
        planetEnv: planetEnvs.value[picked.planet.id],
        marketCurrency: exchangeCurrency.value,
        allowAnyFeeCurrency: isUniverseExchange.value,
        buildingByTicker: buildingByTicker.value,
        economics: economics.value,
        config: chainConfig.value,
        includeRealFertility: includeRealFertility.value,
      }),
    );
  }
  return result;
});

const landedTotals = computed(() => {
  if (!chainPlan.value || realEvalByBase.value.size === 0) {
    return undefined;
  }
  let dailyProfit = 0;
  let buildCost = 0;
  for (const base of chainPlan.value.bases) {
    const ev = realEvalByBase.value.get(base.key);
    dailyProfit += ev?.dailyProfit ?? base.dailyProfit;
    buildCost += ev?.buildCost ?? base.buildCost;
  }
  const count = chainPlan.value.bases.length;
  return {
    dailyProfit,
    avgBaseProfit: count > 0 ? dailyProfit / count : 0,
    buildCost,
    paybackDays: dailyProfit > 0 && buildCost > 0 ? buildCost / dailyProfit : undefined,
  };
});

// ── 操作函数 ──
function adjustSto(base: ChainPlannedBase, delta: number) {
  const current = stoOverrides[base.key] ?? base.stoCount;
  stoOverrides[base.key] = Math.max(0, Math.min(12, current + delta));
}

function resetSto(baseKey: string) {
  delete stoOverrides[baseKey];
}

function setNodeOverride(ticker: string, value: string) {
  selectedRouteId.value = undefined;
  if (value === 'auto') {
    delete nodeOverrides[ticker];
  } else if (value === 'buy') {
    nodeOverrides[ticker] = { mode: 'buy' };
  } else {
    nodeOverrides[ticker] = { mode: 'produce', recipeId: value };
  }
}

function resetAllOverrides() {
  selectedRouteId.value = undefined;
  for (const key of Object.keys(nodeOverrides)) {
    delete nodeOverrides[key];
  }
  for (const key of Object.keys(stoOverrides)) {
    delete stoOverrides[key];
  }
  for (const key of Object.keys(manualPlanets)) {
    delete manualPlanets[key];
  }
}

const hasAnyOverride = computed(
  () =>
    Object.keys(nodeOverrides).length > 0 ||
    Object.keys(stoOverrides).length > 0 ||
    Object.keys(manualPlanets).length > 0,
);

async function openInBplan(base: ChainPlannedBase) {
  const picked = planetRecommendation.value?.selectedByBase.get(base.key);
  const planetId = picked?.planet.id ?? '';
  const planetEnv = planetId !== '' ? await loadPlanetEnvironment(planetId) : undefined;
  const plan = buildBasePlanForExport({
    base,
    planName: `[${targetTicker.value}链] ${base.label}`,
    exchange: exchange.value,
    planetId,
    planetEnv,
    corporateHq: corporateHq.value,
  });
  openBasePlan(plan);
}

async function saveSingleToJh(base: ChainPlannedBase) {
  const picked = planetRecommendation.value?.selectedByBase.get(base.key);
  const planetId = picked?.planet.id ?? '';
  const planetEnv = planetId !== '' ? await loadPlanetEnvironment(planetId) : undefined;
  const plan = buildBasePlanForExport({
    base,
    planName: `[${targetTicker.value}链] ${base.label}${planetId !== '' ? ` · ${planetId}` : ''}`,
    exchange: exchange.value,
    planetId,
    planetEnv,
    corporateHq: corporateHq.value,
  });
  userData.basePlans.push(plan);
  saveNotice.value = `已保存「${plan.name}」至 XIT JH`;
}

async function saveAllToJh() {
  if (!chainPlan.value || chainPlan.value.bases.length === 0) {
    return;
  }
  let saved = 0;
  for (const base of chainPlan.value.bases) {
    const picked = planetRecommendation.value?.selectedByBase.get(base.key);
    const planetId = picked?.planet.id ?? '';
    const planetEnv = planetId !== '' ? await loadPlanetEnvironment(planetId) : undefined;
    const plan = buildBasePlanForExport({
      base,
      planName: `[${targetTicker.value}链] ${base.label}${planetId !== '' ? ` · ${planetId}` : ''}`,
      exchange: exchange.value,
      planetId,
      planetEnv,
      corporateHq: corporateHq.value,
    });
    userData.basePlans.push(plan);
    saved++;
  }
  saveNotice.value = `已批量保存全部 ${saved} 座基地至 XIT JH（可在 XIT BMAT 汇总建材）`;
}

function sendPurchasesToCbuy(days: number) {
  if (!chainPlan.value) {
    return;
  }
  const combined = new Map<string, number>();
  for (const item of [...chainPlan.value.netPurchases, ...chainPlan.value.workforcePurchases]) {
    combined.set(item.ticker, (combined.get(item.ticker) ?? 0) + item.dailyAmount * days);
  }
  const items = [...combined.entries()]
    .map(([ticker, amount]) => ({
      ticker,
      name: ticker,
      amount: Math.max(1, Math.ceil(amount)),
    }))
    .filter(x => x.amount > 0);
  if (items.length === 0) {
    return;
  }
  recipeQuoteRef.value = {
    ticker: `${targetTicker.value}×${days}d`,
    items,
  };
  void showBuffer(`XIT CBUY ${RECIPE_QUOTE_PARAM}`);
}

// ── 展示格式化工具 ──
function formatProfit(val: number): string {
  const sign = val > 0 ? '+' : '';
  return `${sign}${fixed0(val)}`;
}

function formatDays(days: number | undefined): string {
  if (days === undefined || !Number.isFinite(days)) {
    return '∞';
  }
  return `${fixed1(days)} 天`;
}

function expertiseName(code: string): string {
  return EXPERTISE_LABELS[code] ?? (code === 'GENERAL' ? '通用' : code);
}

function buildingLabel(ticker: string): string {
  const zh = BUILDING_NAMES_ZH[ticker];
  return zh !== undefined ? `${ticker} ${zh}` : ticker;
}

function formatExpertsText(experts: Readonly<Record<string, number>>): string {
  const entries = Object.entries(experts).filter(([, c]) => c > 0);
  if (entries.length === 0) {
    return '0 专家';
  }
  return entries.map(([k, c]) => `${expertiseName(k)}×${c}`).join(' / ');
}

function statusMeta(status: ChainNodeStatus): { text: string; cls: string } {
  switch (status) {
    case 'produced':
      return { text: '自产', cls: $style.tagGood };
    case 'bought_low_profit':
      return { text: '外购（未达均利门槛）', cls: $style.tagWarn };
    case 'bought_negative':
      return { text: '外购（自产亏损）', cls: $style.tagDanger };
    case 'bought_no_recipe':
      return { text: '外购（无配方）', cls: $style.tag };
    case 'bought_manual':
      return { text: '外购（手动锁定）', cls: $style.tag };
    case 'bought_unpriced':
      return { text: '外购（缺价）', cls: $style.tagWarn };
  }
}

function selectValueForNode(ticker: string): string {
  const ov = nodeOverrides[ticker];
  if (ov === undefined || ov.mode === 'auto') {
    return 'auto';
  }
  if (ov.mode === 'buy') {
    return 'buy';
  }
  return ov.recipeId ?? 'auto';
}
</script>

<template>
  <div :class="$style.root">
    <!-- 顶部主参数栏 -->
    <div :class="$style.toolbar">
      <label :class="$style.field">
        <span :class="$style.fieldLabel">目标产物</span>
        <input
          v-model="tickerInput"
          :class="$style.tickerInput"
          list="rp-chain-tickers"
          placeholder="如 HCB / RAT"
          @keydown.enter="commitTickerInput"
          @change="commitTickerInput" />
        <datalist id="rp-chain-tickers">
          <option v-for="t in knownTickers" :key="t" :value="t" />
        </datalist>
      </label>
      <PrunButton primary @click="commitTickerInput">规划</PrunButton>

      <label :class="[$style.field, $style.compactNumber]">
        <span :class="$style.fieldLabel">目标日产量</span>
        <NumberInput v-model="targetDailyOutput" optional placeholder="自动满1基" />
      </label>

      <label :class="$style.field">
        <span :class="$style.fieldLabel">优化策略</span>
        <SelectInput
          :model-value="optimizeMode"
          :options="modeOptions"
          :width="136"
          @update:model-value="v => (optimizeMode = (v ?? 'profit') as ChainOptimizeMode)" />
      </label>

      <label :class="$style.field">
        <span :class="$style.fieldLabel">交易所</span>
        <SelectInput
          :model-value="exchange"
          :options="exchangeOptions"
          :width="96"
          @update:model-value="v => (exchange = v ?? 'IC1')" />
      </label>

      <label :class="$style.field">
        <span :class="$style.fieldLabel">行情口径</span>
        <SelectInput
          :model-value="priceMode"
          :options="priceModeOptions"
          :width="148"
          @update:model-value="v => (priceMode = (v ?? 'VWAP7D') as ChainPriceMode)" />
      </label>

      <PrunButton dark @click="showAdvanced = !showAdvanced">
        {{ showAdvanced ? '收起参数' : '高级参数' }}
      </PrunButton>
      <PrunButton v-if="hasAnyOverride" dark @click="resetAllOverrides">重置微调</PrunButton>
    </div>

    <!-- 折叠高级参数区 -->
    <div v-if="showAdvanced" :class="$style.advancedPanel">
      <label :class="[$style.field, $style.wideNumber]">
        <span :class="$style.fieldLabel">均利底线/基·天</span>
        <NumberInput
          :model-value="minAvgBaseProfit"
          :min="0"
          @update:model-value="v => (minAvgBaseProfit = v ?? DEFAULT_MIN_AVG_BASE_PROFIT)" />
      </label>
      <label :class="[$style.field, $style.compactNumber]">
        <span :class="$style.fieldLabel">自带仓储(t/m³)</span>
        <NumberInput
          :model-value="baseStorageCapacity"
          :min="0"
          @update:model-value="v => (baseStorageCapacity = v ?? DEFAULT_BASE_STORAGE.weight)" />
      </label>
      <label :class="[$style.field, $style.compactNumber]">
        <span :class="$style.fieldLabel">目标库存周期(天)</span>
        <NumberInput
          :model-value="minStorageDays"
          :min="0"
          @update:model-value="v => (minStorageDays = v ?? DEFAULT_MIN_STORAGE_DAYS)" />
      </label>
      <label :class="[$style.field, $style.compactNumber]">
        <span :class="$style.fieldLabel">开采丰度(%)</span>
        <NumberInput
          :model-value="extractionFactorPercent"
          :min="5"
          :max="200"
          @update:model-value="v => (extractionFactorPercent = v ?? 50)" />
      </label>
      <label :class="[$style.field, $style.compactNumber]">
        <span :class="$style.fieldLabel">默认专家(0~5)</span>
        <NumberInput
          :model-value="defaultExperts"
          integer
          :min="0"
          :max="5"
          @update:model-value="v => (defaultExperts = v ?? DEFAULT_EXPERTS)" />
      </label>
      <label :class="$style.checkboxLabel">
        <input v-model="includeCompanyHq" type="checkbox" />
        计入公司总部加成
      </label>
      <label :class="$style.checkboxLabel">
        <input v-model="corporateHq" type="checkbox" />
        集团总部 (+10%)
      </label>
      <label :class="$style.checkboxLabel">
        <input v-model="allowMiningMerge" type="checkbox" />
        开采与原矿处理可合并基地
      </label>
      <label :class="$style.checkboxLabel">
        <input v-model="fillLeftoverWithSto" type="checkbox" />
        边角空地零成本补 STO
      </label>
      <label :class="$style.checkboxLabel">
        <input v-model="autoRecommendPlanets" type="checkbox" />
        自动推荐星球
      </label>
      <template v-if="autoRecommendPlanets">
        <label :class="[$style.field, $style.compactNumber]">
          <span :class="$style.fieldLabel">最大距CX跳数</span>
          <NumberInput v-model="maxCxJumps" integer optional :min="0" placeholder="不限" />
        </label>
        <label :class="$style.checkboxLabel">
          <input v-model="normalEnvOnly" type="checkbox" />
          仅三正常星
        </label>
        <label :class="$style.checkboxLabel">
          <input v-model="allowGasPlanets" type="checkbox" />
          允许气态星
        </label>
        <label :class="$style.checkboxLabel">
          <input v-model="requireUnemployedWorkforce" type="checkbox" />
          要求失业人口充足
        </label>
        <label :class="$style.checkboxLabel">
          <input v-model="includeRealFertility" type="checkbox" />
          农业肥力按推荐星球计算
        </label>
      </template>
    </div>

    <!-- 数据加载状态 -->
    <div v-if="fioBuildingsStore.loading || workforceNeedsStore.loading || !cxStore.fetched">
      <LoadingSpinner />
      <span :class="$style.muted">正在加载建筑、人口消耗与行情数据…</span>
    </div>
    <div v-else-if="fioBuildingsStore.error" :class="$style.bannerDanger">
      FIO 建筑数据加载失败。
      <PrunButton dark @click="loadFioBuildings">重试</PrunButton>
    </div>
    <div v-else-if="targetTicker === ''" :class="$style.emptyState">
      请输入最终目标产物代码（例如 <code>HCB</code>、<code>RAT</code>、<code>FE</code>、
      <code>SF</code>），系统将自动遍历全配方并生成单许可满编产业链与推荐星球。
    </div>
    <div v-else-if="!chainPlan || chainPlan.bases.length === 0" :class="$style.bannerWarn">
      未找到 <strong>{{ targetTicker }}</strong> 的可生产配方（可能是无配方物料或代码有误）。
    </div>

    <!-- 规划结果主体 -->
    <template v-else>
      <!-- 告警与保存提示 -->
      <div v-if="!chainPlan.meetsProfitThreshold" :class="$style.bannerDanger">
        警告：当前行情下，所有可行组合的全局平均单基地日利润（{{
          formatProfit(chainPlan.avgBaseProfit)
        }}）均低于门槛
        {{ fixed0(chainConfig.minAvgBaseProfit) }}，不建议直接投产（以下展示最高均利参考方案）。
      </div>
      <div v-if="chainPlan.unpricedTickers.length > 0" :class="$style.bannerWarn">
        注意：以下物料在 {{ exchange }} 缺少行情报价，相关估值可能偏低：{{
          chainPlan.unpricedTickers.join('、')
        }}
      </div>
      <div v-if="saveNotice" :class="$style.bannerSuccess">{{ saveNotice }}</div>

      <!-- KPI 总览 -->
      <div :class="$style.kpiGrid">
        <div :class="$style.kpiCard">
          <span :class="$style.kpiTitle">总基地 / 许可数</span>
          <span :class="$style.kpiValue">{{ chainPlan.bases.length }} 座</span>
          <span :class="$style.kpiSub">全部 ≤ 1 许可 (≤ 500 面积)</span>
        </div>

        <div :class="$style.kpiCard">
          <span :class="$style.kpiTitle">{{ chainPlan.targetTicker }} 日产量</span>
          <span :class="$style.kpiValue">{{ fixed1(chainPlan.targetDailyOutput) }} / 天</span>
          <span :class="$style.kpiSub">
            {{
              targetDailyOutput !== undefined && targetDailyOutput > 0
                ? `目标 ≥ ${fixed1(targetDailyOutput)}`
                : '按满编基地自动锚定'
            }}
          </span>
        </div>

        <div :class="$style.kpiCard">
          <span :class="$style.kpiTitle">全链日总净利润（理论）</span>
          <span
            :class="[
              $style.kpiValue,
              chainPlan.totalDailyProfit >= 0 ? C.ColoredValue.positive : C.ColoredValue.negative,
            ]">
            {{ formatProfit(chainPlan.totalDailyProfit) }} / 天
          </span>
          <span v-if="landedTotals" :class="$style.kpiSub">
            选星落地：{{ formatProfit(landedTotals.dailyProfit) }} / 天
          </span>
        </div>

        <div :class="$style.kpiCard">
          <span :class="$style.kpiTitle">全局平均单基地日利润</span>
          <span
            :class="[
              $style.kpiValue,
              chainPlan.meetsProfitThreshold ? C.ColoredValue.positive : C.ColoredValue.negative,
            ]">
            {{ formatProfit(chainPlan.avgBaseProfit) }} / 基
          </span>
          <span :class="$style.kpiSub">
            门槛 ≥ {{ fixed0(chainConfig.minAvgBaseProfit) }}
            <template v-if="landedTotals">
              · 落地 {{ formatProfit(landedTotals.avgBaseProfit) }}
            </template>
          </span>
        </div>

        <div :class="$style.kpiCard">
          <span :class="$style.kpiTitle">最短库存周期</span>
          <span
            :class="[
              $style.kpiValue,
              chainPlan.minStorageCycleDays >= chainConfig.minStorageDays
                ? C.ColoredValue.positive
                : C.ColoredValue.negative,
            ]">
            {{ formatDays(chainPlan.minStorageCycleDays) }}
          </span>
          <span :class="$style.kpiSub">
            目标 ≥ {{ chainConfig.minStorageDays }} 天 · 自带
            {{ chainConfig.baseStorageWeight }}t/m³
          </span>
        </div>

        <div :class="$style.kpiCard">
          <span :class="$style.kpiTitle">预估建造投入 / 回本</span>
          <span :class="$style.kpiValue">{{ fixed0(chainPlan.totalBuildCost) }}</span>
          <span :class="$style.kpiSub">
            回本 {{ formatDays(chainPlan.paybackDays) }}
            <template v-if="landedTotals">
              · 含环境 {{ fixed0(landedTotals.buildCost) }}（{{
                formatDays(landedTotals.paybackDays)
              }}）
            </template>
          </span>
        </div>

        <div v-if="autoRecommendPlanets && planetRecommendation" :class="$style.kpiCard">
          <span :class="$style.kpiTitle">推荐星域 / 距 CX</span>
          <span :class="$style.kpiValue">{{ planetRecommendation.anchorCx }} 星域</span>
          <span :class="$style.kpiSub">
            均距
            {{
              planetRecommendation.avgCxJumps !== undefined
                ? `${fixed1(planetRecommendation.avgCxJumps)} 跳`
                : '—'
            }}
            <template v-if="planetDetailsLoading">· 拉丰度中…</template>
          </span>
        </div>
      </div>

      <!-- Top 备选配方路线切换条 -->
      <div v-if="chainPlan.alternatives.length > 1" :class="$style.routeBar">
        <span :class="$style.fieldLabel">备选配方路线：</span>
        <button
          v-for="alt in chainPlan.alternatives"
          :key="alt.id"
          type="button"
          :class="[
            $style.routeChip,
            alt.id === chainPlan.selectedRouteId && $style.routeChipActive,
          ]"
          @click="selectedRouteId = alt.id">
          {{ alt.label }}（{{ alt.baseCount }}基 · 均利 {{ fixed0(alt.avgBaseProfit) }} · 产
          {{ fixed1(alt.targetDailyOutput) }}）
        </button>
      </div>

      <!-- 标签切换与全局操作 -->
      <div :class="$style.tabBar">
        <div :class="$style.tabButtons">
          <PrunButton
            :primary="activeTab === 'bases'"
            :dark="activeTab !== 'bases'"
            @click="activeTab = 'bases'">
            基地蓝图与选址 ({{ chainPlan.bases.length }})
          </PrunButton>
          <PrunButton
            :primary="activeTab === 'tree'"
            :dark="activeTab !== 'tree'"
            @click="activeTab = 'tree'">
            产业链结构 ({{ chainPlan.nodes.length }})
          </PrunButton>
          <PrunButton
            :primary="activeTab === 'flows'"
            :dark="activeTab !== 'flows'"
            @click="activeTab = 'flows'">
            全链净物流与采购
          </PrunButton>
        </div>

        <div :class="$style.tabActions">
          <PrunButton primary @click="saveAllToJh">全部保存至 XIT JH</PrunButton>
          <PrunButton
            v-if="autoRecommendPlanets"
            dark
            :disabled="planetIndexLoading"
            @click="ensurePlanetIndex(true)">
            {{ planetIndexLoading ? '更新星图…' : '刷新星球索引' }}
          </PrunButton>
          <PrunButton
            v-if="autoRecommendPlanets && planetRecommendation"
            dark
            :disabled="planetPoprLoading"
            @click="loadRecommendedPopr">
            {{ planetPoprLoading ? '查失业人口…' : '拉取候选星失业人口' }}
          </PrunButton>
        </div>
      </div>

      <!-- TAB 1：基地蓝图与自动推荐星球 -->
      <div v-if="activeTab === 'bases'" :class="$style.baseList">
        <div v-if="planetIndexError" :class="$style.bannerWarn">
          星球索引获取失败（{{ planetIndexError }}），暂无法自动推荐星球。
        </div>

        <div v-for="base in chainPlan.bases" :key="base.key" :class="$style.baseCard">
          <div :class="$style.baseHeader">
            <div :class="$style.baseTitleGroup">
              <span :class="$style.baseTitle">{{ base.label }}</span>
              <span :class="[$style.tag, base.isHybridMining ? $style.tagGood : '']">
                CoGC：{{ expertiseName(base.cogcIndustry) }} (+25%)
              </span>
              <span :class="$style.tag">{{ formatExpertsText(base.experts) }}</span>
              <span v-if="base.hasFarming" :class="[$style.tag, $style.tagGood]">
                农业肥力
                {{
                  percent0(
                    base.production.find(
                      g => g.building.Ticker === 'FRM' || g.building.Ticker === 'ORC',
                    )?.fertilityFactor ?? 1,
                  )
                }}
              </span>
              <span :class="$style.tag">面积 {{ base.area }} / {{ base.maxArea }}</span>
              <span
                :class="[
                  $style.tag,
                  base.storage.meetsTargetCycle ? $style.tagGood : $style.tagWarn,
                ]">
                库存周期 {{ formatDays(base.storage.cycleDays) }}（瓶颈
                {{ base.storage.cycleLimiting }}）
              </span>
              <span
                :class="[
                  $style.tag,
                  base.dailyProfit >= chainConfig.minAvgBaseProfit
                    ? $style.tagGood
                    : base.dailyProfit >= 0
                      ? $style.tagWarn
                      : $style.tagDanger,
                ]">
                日净利 {{ formatProfit(base.dailyProfit) }}
              </span>
            </div>

            <div :class="$style.tabActions">
              <PrunButton dark @click="openInBplan(base)">打开 BPLAN</PrunButton>
              <PrunButton dark @click="saveSingleToJh(base)">存至 JH</PrunButton>
            </div>
          </div>

          <div :class="$style.baseBodyGrid">
            <!-- 左：建筑产线、住房与仓储明细 -->
            <div :class="$style.subBox">
              <table :class="$style.dataTable">
                <thead>
                  <tr>
                    <th>建筑</th>
                    <th :class="$style.numCell">数量</th>
                    <th>配方 / 目标产出</th>
                    <th :class="$style.numCell">日净产</th>
                    <th :class="$style.numCell">需求</th>
                  </tr>
                </thead>
                <tbody>
                  <template v-for="group in base.production" :key="group.building.Ticker">
                    <tr v-for="(line, lIdx) in group.lines" :key="line.option.id">
                      <td>
                        <template v-if="lIdx === 0">
                          <strong>{{ buildingLabel(group.building.Ticker) }}</strong>
                        </template>
                      </td>
                      <td :class="$style.numCell">
                        <template v-if="lIdx === 0">{{ group.count }}</template>
                      </td>
                      <td>
                        <span :class="$style.inlineMat">
                          <MaterialIcon :ticker="line.option.outputTicker" size="inline" />
                          <span>{{ line.option.recipe.RecipeName }}</span>
                        </span>
                      </td>
                      <td :class="$style.numCell">{{ fixed1(line.dailyNetOutput) }}</td>
                      <td :class="$style.numCell">{{ fixed1(line.requiredDailyOutput) }}</td>
                    </tr>
                  </template>
                </tbody>
              </table>

              <div :class="$style.metricRow">
                <span>
                  <strong>住房：</strong>
                  <template v-if="base.housing.length === 0">无</template>
                  <template v-else>
                    {{ base.housing.map(h => `${h.ticker}×${h.count}`).join('、') }}
                  </template>
                </span>
                <span :class="$style.stoControls">
                  <strong>STO 仓库：</strong>{{ base.stoCount }} 座（总仓
                  {{ fixed0(base.storage.capacityWeight) }}t /
                  {{ fixed0(base.storage.capacityVolume) }}m³）
                  <PrunButton dark @click="adjustSto(base, -1)">-</PrunButton>
                  <PrunButton dark @click="adjustSto(base, 1)">+</PrunButton>
                  <PrunButton
                    v-if="stoOverrides[base.key] !== undefined"
                    dark
                    @click="resetSto(base.key)">
                    自动
                  </PrunButton>
                </span>
              </div>

              <div :class="$style.metricRow">
                <span>
                  日净运入：{{ fixed1(base.storage.importWeight) }}t /
                  {{ fixed1(base.storage.importVolume) }}m³
                </span>
                <span>
                  日净运出：{{ fixed1(base.storage.exportWeight) }}t /
                  {{ fixed1(base.storage.exportVolume) }}m³
                </span>
                <span>纯产出满仓：{{ formatDays(base.storage.fillDays) }}</span>
              </div>

              <div :class="[$style.metricRow, $style.muted]">
                <span>收入 {{ fixed0(base.revenue) }}</span>
                <span>原料 {{ fixed0(base.materialCost) }}</span>
                <span>人口 {{ fixed0(base.workforceCost) }}</span>
                <span>日折旧 {{ fixed0(base.dailyRepairs) }}</span>
                <span
                  >建造 {{ fixed0(base.buildCost) }}（回本
                  {{ formatDays(base.paybackDays) }}）</span
                >
              </div>
            </div>

            <!-- 右：自动推荐星球与落地真实评估 -->
            <div v-if="autoRecommendPlanets" :class="$style.planetBox">
              <div :class="$style.planetRow">
                <strong>推荐星球：</strong>
                <template
                  v-if="(planetRecommendation?.candidatesByBase.get(base.key)?.length ?? 0) > 0">
                  <select
                    :class="$style.nativeSelect"
                    :value="planetRecommendation?.selectedByBase.get(base.key)?.planet.id ?? ''"
                    @change="manualPlanets[base.key] = ($event.target as HTMLSelectElement).value">
                    <option
                      v-for="cand in planetRecommendation?.candidatesByBase.get(base.key) ?? []"
                      :key="cand.planet.id"
                      :value="cand.planet.id">
                      {{ cand.planet.id }}
                      {{ cand.planet.name !== cand.planet.id ? cand.planet.name : '' }} ·
                      {{ cand.cxCode }} {{ cand.cxJumps ?? '?' }}跳
                      {{
                        cand.chainAvgJumps !== undefined
                          ? `· 链均${fixed1(cand.chainAvgJumps)}跳`
                          : ''
                      }}
                      · {{ cand.envTags.join('/') }}
                    </option>
                  </select>
                  <PrunLink
                    v-if="planetRecommendation?.selectedByBase.get(base.key)"
                    inline
                    :command="`PLI ${planetRecommendation.selectedByBase.get(base.key)!.planet.id}`" />
                </template>
                <span v-else :class="$style.muted">
                  {{ planetIndexLoading ? '加载星图中…' : '当前筛选条件下无匹配星球' }}
                </span>
              </div>

              <template v-if="planetRecommendation?.selectedByBase.get(base.key)">
                <div :class="$style.planetRow">
                  <span
                    :class="[
                      $style.tag,
                      planetRecommendation.selectedByBase.get(base.key)!.isNormalEnv
                        ? $style.tagGood
                        : $style.tagWarn,
                    ]">
                    环境：{{
                      planetRecommendation.selectedByBase.get(base.key)!.envTags.join(' / ')
                    }}
                  </span>
                  <span :class="$style.tag">
                    空闲地块 {{ planetRecommendation.selectedByBase.get(base.key)!.freePlots }}
                  </span>
                  <span :class="$style.tag">
                    距 {{ planetRecommendation.selectedByBase.get(base.key)!.cxCode }}
                    {{ planetRecommendation.selectedByBase.get(base.key)!.cxJumps ?? '?' }} 跳
                  </span>
                  <span
                    v-if="
                      planetRecommendation.selectedByBase.get(base.key)!.chainAvgJumps !== undefined
                    "
                    :class="$style.tag">
                    邻链均距
                    {{ fixed1(planetRecommendation.selectedByBase.get(base.key)!.chainAvgJumps!) }}
                    跳
                  </span>
                  <span
                    v-if="
                      base.hasFarming &&
                      planetRecommendation.selectedByBase.get(base.key)!.fertilityPercent !==
                        undefined
                    "
                    :class="$style.tag">
                    星肥力
                    {{ planetRecommendation.selectedByBase.get(base.key)!.fertilityPercent }}%
                  </span>
                </div>

                <!-- 矿藏真实丰度 -->
                <div v-if="base.extractsResources.length > 0" :class="$style.planetRow">
                  <span :class="$style.muted">矿藏丰度：</span>
                  <span v-for="res in base.extractsResources" :key="res" :class="$style.tag">
                    {{ res }}
                    {{
                      planetRecommendation.selectedByBase.get(base.key)!.resourceFactors[res] !==
                      undefined
                        ? percent0(
                            planetRecommendation.selectedByBase.get(base.key)!.resourceFactors[res],
                          )
                        : '缺矿'
                    }}
                  </span>
                </div>

                <!-- 警告标签 -->
                <div
                  v-if="planetRecommendation.selectedByBase.get(base.key)!.warnings.length > 0"
                  :class="$style.planetRow">
                  <span
                    v-for="w in planetRecommendation.selectedByBase.get(base.key)!.warnings"
                    :key="w"
                    :class="[$style.tag, $style.tagWarn]">
                    {{ w }}
                  </span>
                </div>

                <!-- 阶段 2 落地真实利润与建造成本对比 -->
                <div v-if="realEvalByBase.get(base.key)" :class="$style.metricRow">
                  <span>
                    <strong>落地日净利：</strong>
                    <span
                      :class="
                        realEvalByBase.get(base.key)!.dailyProfit >= 0
                          ? C.ColoredValue.positive
                          : C.ColoredValue.negative
                      ">
                      {{ formatProfit(realEvalByBase.get(base.key)!.dailyProfit) }}
                    </span>
                    <span :class="$style.muted">
                      ({{ formatProfit(realEvalByBase.get(base.key)!.profitDelta) }})
                    </span>
                  </span>
                  <span>
                    <strong>含环境建造：</strong>
                    {{ fixed0(realEvalByBase.get(base.key)!.buildCost) }}
                    <span :class="$style.muted">
                      (回本 {{ formatDays(realEvalByBase.get(base.key)!.paybackDays) }})
                    </span>
                  </span>
                  <span v-if="realEvalByBase.get(base.key)!.dailyProductionFee > 0">
                    <strong>生产税：</strong>
                    -{{ fixed0(realEvalByBase.get(base.key)!.dailyProductionFee) }}/天
                  </span>
                  <span>
                    <strong>落地周期：</strong>
                    {{ formatDays(realEvalByBase.get(base.key)!.storage.cycleDays) }}
                  </span>
                </div>
              </template>
            </div>
          </div>
        </div>
      </div>

      <!-- TAB 2：产业链结构（物料树 + 手动覆盖） -->
      <div v-else-if="activeTab === 'tree'">
        <table :class="$style.dataTable">
          <thead>
            <tr>
              <th>层级</th>
              <th>物料</th>
              <th>状态</th>
              <th>当前配方 / 手动微调</th>
              <th :class="$style.numCell">日需求</th>
              <th :class="$style.numCell">日产出</th>
              <th :class="$style.numCell">余量外销</th>
              <th :class="$style.numCell">外购量</th>
              <th>归属基地</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="node in chainPlan.nodes" :key="node.ticker">
              <td>L{{ node.depth }}</td>
              <td>
                <span :class="$style.inlineMat">
                  <MaterialIcon :ticker="node.ticker" size="inline" />
                  <PrunLink inline :command="`MAT ${node.ticker}`" />
                </span>
              </td>
              <td>
                <span :class="[$style.tag, statusMeta(node.status).cls]">
                  {{ statusMeta(node.status).text }}
                </span>
              </td>
              <td>
                <select
                  :class="$style.nativeSelect"
                  :value="selectValueForNode(node.ticker)"
                  @change="
                    setNodeOverride(node.ticker, ($event.target as HTMLSelectElement).value)
                  ">
                  <option value="auto">
                    自动{{
                      node.selectedBuilding !== undefined
                        ? `（${node.selectedBuilding} · ${node.selectedRecipeName}）`
                        : '（外购）'
                    }}
                  </option>
                  <option v-if="node.ticker !== chainPlan.targetTicker" value="buy">
                    强制外购
                  </option>
                  <option
                    v-for="cand in node.candidates"
                    :key="cand.option.id"
                    :value="cand.option.id">
                    {{ cand.option.building.Ticker }} · {{ cand.option.recipe.RecipeName }}（单基利
                    {{ fixed0(cand.fullBaseDailyProfit) }}）
                  </option>
                </select>
              </td>
              <td :class="$style.numCell">{{ fixed1(node.dailyDemand) }}</td>
              <td :class="$style.numCell">{{ fixed1(node.dailyProduced) }}</td>
              <td :class="$style.numCell">
                {{ node.dailySurplus > 0.01 ? fixed1(node.dailySurplus) : '—' }}
              </td>
              <td :class="$style.numCell">
                {{ node.dailyBought > 0.01 ? fixed1(node.dailyBought) : '—' }}
              </td>
              <td>
                <template v-if="node.baseKeys.length === 0">—</template>
                <template v-else>
                  {{
                    node.baseKeys
                      .map(k => chainPlan!.bases.find(b => b.key === k)?.label ?? k)
                      .join('、')
                  }}
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- TAB 3：全链净物流与采购表 -->
      <div v-else>
        <div :class="$style.tabActions" style="margin-bottom: 8px">
          <PrunButton primary @click="sendPurchasesToCbuy(7)">按 7 天净采购打开 CBUY</PrunButton>
          <PrunButton dark @click="sendPurchasesToCbuy(14)">按 14 天净采购打开 CBUY</PrunButton>
          <span :class="$style.muted">
            日销售 +{{ fixed0(chainPlan.netSales.reduce((s, x) => s + x.dailyValue, 0)) }} −
            外购原料 {{ fixed0(chainPlan.netPurchases.reduce((s, x) => s + x.dailyValue, 0)) }}
            − 人口消耗
            {{ fixed0(chainPlan.workforcePurchases.reduce((s, x) => s + x.dailyValue, 0)) }}
            − 日折旧 {{ fixed0(chainPlan.bases.reduce((s, b) => s + b.dailyRepairs, 0)) }} = 日净利
            {{ formatProfit(chainPlan.totalDailyProfit) }}
          </span>
        </div>

        <SectionHeader>对外销售（终产物 + 填满余量 + 副产品）</SectionHeader>
        <table :class="$style.dataTable">
          <thead>
            <tr>
              <th>物料</th>
              <th :class="$style.numCell">日产出</th>
              <th :class="$style.numCell">重量(t/天)</th>
              <th :class="$style.numCell">体积(m³/天)</th>
              <th :class="$style.numCell">单价</th>
              <th :class="$style.numCell">日销售额</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in chainPlan.netSales" :key="`sell-${item.ticker}`">
              <td>
                <span :class="$style.inlineMat">
                  <MaterialIcon :ticker="item.ticker" size="inline" />
                  <PrunLink inline :command="`MAT ${item.ticker}`" />
                </span>
              </td>
              <td :class="$style.numCell">{{ fixed1(item.dailyAmount) }}</td>
              <td :class="$style.numCell">{{ fixed1(item.dailyWeight) }}</td>
              <td :class="$style.numCell">{{ fixed1(item.dailyVolume) }}</td>
              <td :class="$style.numCell">{{ fixed2(item.unitPrice) }}</td>
              <td :class="[$style.numCell, C.ColoredValue.positive]">
                +{{ fixed0(item.dailyValue) }}
              </td>
            </tr>
          </tbody>
        </table>

        <SectionHeader>外部采购 — 生产原料</SectionHeader>
        <p v-if="chainPlan.netPurchases.length === 0" :class="$style.muted">
          所有生产原料已由链内自给。
        </p>
        <table v-else :class="$style.dataTable">
          <thead>
            <tr>
              <th>物料</th>
              <th :class="$style.numCell">日采购</th>
              <th :class="$style.numCell">重量(t/天)</th>
              <th :class="$style.numCell">体积(m³/天)</th>
              <th :class="$style.numCell">单价</th>
              <th :class="$style.numCell">日支出</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in chainPlan.netPurchases" :key="`buy-${item.ticker}`">
              <td>
                <span :class="$style.inlineMat">
                  <MaterialIcon :ticker="item.ticker" size="inline" />
                  <PrunLink inline :command="`MAT ${item.ticker}`" />
                </span>
              </td>
              <td :class="$style.numCell">{{ fixed1(item.dailyAmount) }}</td>
              <td :class="$style.numCell">{{ fixed1(item.dailyWeight) }}</td>
              <td :class="$style.numCell">{{ fixed1(item.dailyVolume) }}</td>
              <td :class="$style.numCell">{{ fixed2(item.unitPrice) }}</td>
              <td :class="[$style.numCell, C.ColoredValue.negative]">
                -{{ fixed0(item.dailyValue) }}
              </td>
            </tr>
          </tbody>
        </table>

        <SectionHeader>外部采购 — 全链人口消耗品</SectionHeader>
        <table :class="$style.dataTable">
          <thead>
            <tr>
              <th>物料</th>
              <th :class="$style.numCell">日消耗</th>
              <th :class="$style.numCell">重量(t/天)</th>
              <th :class="$style.numCell">体积(m³/天)</th>
              <th :class="$style.numCell">单价</th>
              <th :class="$style.numCell">日支出</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in chainPlan.workforcePurchases" :key="`wf-${item.ticker}`">
              <td>
                <span :class="$style.inlineMat">
                  <MaterialIcon :ticker="item.ticker" size="inline" />
                  <PrunLink inline :command="`MAT ${item.ticker}`" />
                </span>
              </td>
              <td :class="$style.numCell">{{ fixed1(item.dailyAmount) }}</td>
              <td :class="$style.numCell">{{ fixed1(item.dailyWeight) }}</td>
              <td :class="$style.numCell">{{ fixed1(item.dailyVolume) }}</td>
              <td :class="$style.numCell">{{ fixed2(item.unitPrice) }}</td>
              <td :class="[$style.numCell, C.ColoredValue.negative]">
                -{{ fixed0(item.dailyValue) }}
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>
