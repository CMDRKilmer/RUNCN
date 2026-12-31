<script setup lang="ts">
import MaterialIcon from '@src/components/MaterialIcon.vue';
import SearchInput from '@src/components/forms/SearchInput.vue';
import PrunLink from '@src/components/PrunLink.vue';
import PrunButton from '@src/components/PrunButton.vue';
import { cxStore } from '@src/infrastructure/fio/cx';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { getMaterialName } from '@src/infrastructure/prun-ui/i18n';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { fixed0, fixed2 } from '@src/utils/format';
import { userData } from '@src/store/user-data';
import { getTileState } from '@src/store/user-data-tiles';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { getWarehouseName } from '@src/features/XIT/CART/cart-utils';
import { configurableValue } from '@src/features/XIT/ACT/shared-types';
import { loadFioBuildings, fioBuildingsStore } from '@src/features/XIT/PLAN/fio-buildings';
import {
  collectPlanMaterials,
  fetchPlanetEnv,
  buildingCount,
  type PlanetEnv,
} from '@src/features/XIT/PLAN/plan-materials';
import {
  calculatePlanSupply,
  type SupplyMode,
  type SupplyScope,
} from '@src/features/XIT/PLAN/plan-supply';
import {
  calculatePlanSupplyData,
  type PlanSupplyData,
} from '@src/features/XIT/PLAN/plan-supply-data';
import { workforceNeedsStore } from '@src/features/XIT/PLAN/workforce-needs';
import type { PlannedBuilding } from '@src/features/XIT/PLAN/tile-state';
import { computeComponents, computeTotals, type BpcExchange } from '../BPC/bp-utils';
import {
  applyCxDeduction,
  collectCxInventories,
  collectCxTransfers,
  deductCxInventory,
  isCxInventoryReady,
  type CxTransferRequest,
} from '../BPC/bp-inventory';
import { vFloatingTip } from '@src/utils/floating-tooltip';

type ComparisonMode = 'build' | 'supply';

interface BmatPrefs {
  mode?: ComparisonMode;
  supplyCalcMode?: SupplyMode;
  supplyDays?: number;
  supplyScope?: SupplyScope;
}

const BMAT_PREFS_KEY = 'rp-bmat-prefs-v1';

function readBmatPrefs(): BmatPrefs {
  try {
    const raw = window.localStorage.getItem(BMAT_PREFS_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') {
      return {};
    }
    return parsed as BmatPrefs;
  } catch {
    return {};
  }
}

const bmatPrefs = readBmatPrefs();

// 建材需求依赖 FIO 建筑数据（一次会话只请求一次）。
loadFioBuildings();

// JH 已保存计划列表，按保存时间倒序（最近保存靠前）。
const plans = computed(() =>
  (userData.basePlans ?? []).slice().sort((a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0)),
);
const planOptions = computed(() =>
  plans.value.map(p => ({
    label: p.planet ? `${p.name} (${p.planet})` : p.name,
    value: p.id,
  })),
);

const selectedPlanId = ref('');
// 命令参数：XIT BMAT <星球编码>。与 XIT BURN → XIT CBUY 一样走命令行传参，
// 窗口复用时换参数也能重新选中对应星球的计划。
const parameters = useXitParameters();
// 匹配计划时用大写，展示时保留用户输入的大小写（JS-570d 比 JS-570D 自然）。
const planetDisplay = computed(() => (parameters[0] ?? '').trim());
const planetParam = computed(() => planetDisplay.value.toUpperCase());

// 从 JH「建材/补给」按钮跳转时带过来的计划 id。
const bmatRequest = getTileState<{ planId?: string }>('bmat-plan-id');
const pendingPlanId = (() => {
  const id = bmatRequest.planId;
  if (id) {
    delete bmatRequest.planId;
  }
  return id ?? '';
})();
const comparisonMode = ref<ComparisonMode>(
  planetParam.value !== '' ? 'build' : bmatPrefs.mode === 'supply' ? 'supply' : 'build',
);

/** 该星球最近保存的计划（plans 已按 savedAt 倒序）。 */
function latestPlanForPlanet(planet: string): string {
  if (planet === '') {
    return '';
  }
  return plans.value.find(p => (p.planet ?? '').trim().toUpperCase() === planet)?.id ?? '';
}

const selectedTickers = ref<Set<string>>(new Set());
// `pendingPlanId`（JH 传进来要打开的那份）只在第一次生效：之后用户保存了新计划，
// 它仍然存在，不能一直把选择按回旧方案。
let pendingUsed = false;
watch(
  plans,
  list => {
    if (list.length === 0) {
      return;
    }
    const pending = !pendingUsed && list.some(p => p.id === pendingPlanId) ? pendingPlanId : '';
    if (pending !== '') {
      pendingUsed = true;
    }
    if (planetParam.value !== '') {
      // 带星球参数时下拉是隐藏的，只能跟随该星球最新保存的计划：
      // 否则同星球新存一份 P2，窗口还停在 P1，需求与 ACT 都来自旧方案。
      // 找不到该星球的计划就清空，不能退回 list[0]（那是别的星球的数据）。
      selectedPlanId.value = pending !== '' ? pending : latestPlanForPlanet(planetParam.value);
      return;
    }
    if (!list.some(p => p.id === selectedPlanId.value)) {
      selectedPlanId.value = pending !== '' ? pending : list[0].id;
    }
  },
  { immediate: true },
);

// 窗口复用、命令行参数换成另一颗星球时，跟着切到那颗星球的计划。
watch(planetParam, planet => {
  if (planet === '') {
    return;
  }
  // 换星球时同样不允许沿用旧星球的计划：没有就清空，走「该星球还没有计划」提示。
  // 带星球参数的是 XIT PSEARCH 的「建材」入口，固定从建材模式开始。
  comparisonMode.value = 'build';
  selectedPlanId.value = latestPlanForPlanet(planet);
});

// 已打开的 BMAT 窗口继续响应 JH 的选计划请求。
watch(
  () => bmatRequest.planId,
  planId => {
    if (planId === undefined) {
      return;
    }
    if (plans.value.some(p => p.id === planId)) {
      selectedPlanId.value = planId;
    }
    delete bmatRequest.planId;
  },
);

const selectedPlan = computed(() => plans.value.find(p => p.id === selectedPlanId.value));

/** 带了星球参数，但该星球还没有保存过计划。 */
const planetPlanMissing = computed(
  () => planetParam.value !== '' && plans.value.length > 0 && selectedPlan.value === undefined,
);

// 星球环境参数异步拉取（与 JH「购材」对话框同源）。切换计划时丢弃过期结果。
const planetEnv = ref<PlanetEnv | undefined>(undefined);
let envRequestPlan = '';
watch(
  selectedPlan,
  plan => {
    selectedTickers.value = new Set();
    planetEnv.value = undefined;
    const planet = plan?.planet ?? '';
    envRequestPlan = planet;
    if (!planet) {
      return;
    }
    void fetchPlanetEnv(planet).then(env => {
      if (envRequestPlan === planet) {
        planetEnv.value = env;
      }
    });
  },
  { immediate: true },
);

const comparisonLabel = computed(() => (comparisonMode.value === 'supply' ? '补给' : '建材'));

const supplyScope = ref<SupplyScope>(
  bmatPrefs.supplyScope === 'production' || bmatPrefs.supplyScope === 'workforce'
    ? bmatPrefs.supplyScope
    : 'all',
);
const supplyCalcMode = ref<SupplyMode>(bmatPrefs.supplyCalcMode === 'net' ? 'net' : 'initial');
const supplyDays = ref(
  typeof bmatPrefs.supplyDays === 'number' &&
    Number.isFinite(bmatPrefs.supplyDays) &&
    bmatPrefs.supplyDays >= 1
    ? Math.floor(bmatPrefs.supplyDays)
    : 5,
);

function saveBmatPrefs() {
  try {
    window.localStorage.setItem(
      BMAT_PREFS_KEY,
      JSON.stringify({
        mode: comparisonMode.value,
        supplyCalcMode: supplyCalcMode.value,
        supplyDays: supplyDays.value,
        supplyScope: supplyScope.value,
      }),
    );
  } catch {
    // localStorage 不可用时仅保留当前会话内的状态。
  }
}

function onComparisonModeChange(event: Event) {
  comparisonMode.value =
    (event.target as HTMLSelectElement).value === 'supply' ? 'supply' : 'build';
  saveBmatPrefs();
}

watch([supplyCalcMode, supplyScope, supplyDays], saveBmatPrefs);

const supplyData = ref<PlanSupplyData>();
const supplyLoading = ref(false);
const supplyFailed = ref(false);
let supplyRequest = 0;

async function loadSupplyData(plan: UserData.BasePlan) {
  const request = ++supplyRequest;
  supplyData.value = undefined;
  supplyLoading.value = true;
  supplyFailed.value = false;
  try {
    const result = await calculatePlanSupplyData(plan);
    if (request !== supplyRequest) {
      return;
    }
    supplyData.value = result;
    supplyFailed.value = result === undefined;
  } catch {
    if (request === supplyRequest) {
      supplyData.value = undefined;
      supplyFailed.value = true;
    }
  } finally {
    if (request === supplyRequest) {
      supplyLoading.value = false;
    }
  }
}

watch(
  [
    selectedPlan,
    comparisonMode,
    () => fioBuildingsStore.buildings,
    () => workforceNeedsStore.fetched,
  ],
  ([plan, mode]) => {
    if (mode !== 'supply' || !plan) {
      supplyRequest++;
      supplyData.value = undefined;
      supplyLoading.value = false;
      supplyFailed.value = false;
      return;
    }
    void loadSupplyData(plan);
  },
  { immediate: true },
);

// 需求：购材取建筑建材，补给取与补给 ACT 相同的投入计算。
const needs = computed(() => {
  const plan = selectedPlan.value;
  if (!plan) {
    return [];
  }
  if (comparisonMode.value === 'supply') {
    const data = supplyData.value;
    if (!data) {
      return [];
    }
    const materials = calculatePlanSupply(
      data.productionInputs,
      data.workforceInputs,
      data.productionOutputs,
      supplyDays.value,
      supplyScope.value,
      supplyCalcMode.value,
    );
    return Object.entries(materials).map(([ticker, amount]) => ({
      ticker,
      name: ticker,
      amount,
    }));
  }
  const materials = collectPlanMaterials(plan, planetEnv.value);
  return Array.from(materials.entries(), ([ticker, amount]) => ({
    ticker,
    name: ticker,
    amount,
  }));
});

// 计划内建筑总数（用于信息展示）。
const totalBuildingCount = computed(() => {
  const plan = selectedPlan.value;
  if (!plan) {
    return 0;
  }
  const buildings = (plan.buildings ?? []) as PlannedBuilding[];
  return buildings.reduce((sum, pb) => sum + buildingCount(pb), 0);
});

// 硬编码 4 个玩家 CX 交易所（与 BPC/ARB 一致），避免运行时依赖 exchangesStore。
const exchanges: BpcExchange[] = [
  { code: 'AI1', currency: 'AIC' },
  { code: 'CI1', currency: 'CIS' },
  { code: 'IC1', currency: 'ICA' },
  { code: 'NC1', currency: 'NCC' },
];

// CX 仓库库存抵扣：默认开启。汇总四家 CX 仓库后隐藏已完全满足的建材，
// 部分满足的建材按剩余量参与比价 / ACT / CONTGEN。
const deductInventory = ref(true);
const inventoryReady = computed(() => isCxInventoryReady());
const exchangeInventories = computed(() => collectCxInventories(exchanges.map(x => x.code)));
const deductionActive = computed(() => deductInventory.value && inventoryReady.value);
const deductions = computed(() => deductCxInventory(needs.value, exchangeInventories.value));
const effectiveNeeds = computed(() =>
  deductionActive.value ? applyCxDeduction(needs.value, deductions.value) : needs.value,
);
const satisfiedCount = computed(() => {
  if (!deductionActive.value) {
    return 0;
  }
  return needs.value.filter(need => {
    const deduction = deductions.value.get(need.ticker);
    return deduction !== undefined && deduction.gross > 0 && deduction.remaining === 0;
  }).length;
});
const allCoveredByInventory = computed(
  () => deductionActive.value && needs.value.length > 0 && components.value.length === 0,
);

const components = computed(() => computeComponents(effectiveNeeds.value, exchanges));
const totals = computed(() => computeTotals(components.value, exchanges, selectedTickers.value));

// 库存变化可能让已选建材完全满足并消失；清掉这些勾选，避免导出引用了不存在的行。
watch(components, list => {
  const visible = new Set(list.map(c => c.ticker));
  if ([...selectedTickers.value].some(ticker => !visible.has(ticker))) {
    selectedTickers.value = new Set([...selectedTickers.value].filter(t => visible.has(t)));
  }
});

const noPlans = computed(() => plans.value.length === 0);
const noFioBuildings = computed(() => !fioBuildingsStore.buildings);
const fioError = computed(() => fioBuildingsStore.error);
const noData = computed(() => !cxStore.fetched);

function openJH() {
  showBuffer('XIT JH');
}

function toggleTicker(ticker: string) {
  const next = new Set(selectedTickers.value);
  if (next.has(ticker)) {
    next.delete(ticker);
  } else {
    next.add(ticker);
  }
  selectedTickers.value = next;
}

function toggleAll() {
  if (allSelected.value) {
    selectedTickers.value = new Set();
  } else {
    selectedTickers.value = new Set(components.value.map(c => c.ticker));
  }
}

const allSelected = computed(
  () =>
    components.value.length > 0 && components.value.every(c => selectedTickers.value.has(c.ticker)),
);
const partialSelected = computed(
  () => !allSelected.value && components.value.some(c => selectedTickers.value.has(c.ticker)),
);

// 已选建材（按 ticker 去重），按全市场最优交易所分组。
// 返回值：exchangeCode -> { ticker: amount }。
const selectedByExchange = computed(() => {
  const groups = new Map<string, Record<string, number>>();
  for (const c of components.value) {
    if (!selectedTickers.value.has(c.ticker) || c.bestExchange === undefined) {
      continue;
    }
    const bucket = groups.get(c.bestExchange) ?? {};
    bucket[c.ticker] = (bucket[c.ticker] ?? 0) + c.amount;
    groups.set(c.bestExchange, bucket);
  }
  return groups;
});

// ACT 生成选项。
const singleMarketMode = ref(false);
const transferToShip = ref(false);

const cheapestSingleExchange = computed(() => totals.value.cheapestSingle?.code);

// 按"单市场"或"混合最优"分组的 selectedByExchange。
// 强制指定交易所：点总额卡片选一个市场，所有建材都从该市场买（即使它不是最优）。
// 和 XIT CBUY 的卡片交互一致，再点一次取消，回到「单市场 / 按最优价分组」。
const forcedExchange = ref('');

// 与「单市场购买」联动（同 XIT CBUY）：点卡片 = 开启单市场并指定该市场，
// 再点同一张卡片 = 取消单市场；手动取消勾选时也清掉指定市场。
const chosenSingleExchange = computed(() =>
  forcedExchange.value !== '' ? forcedExchange.value : cheapestSingleExchange.value,
);

function pickExchange(code: string) {
  if (singleMarketMode.value && chosenSingleExchange.value === code) {
    singleMarketMode.value = false;
    forcedExchange.value = '';
    return;
  }
  singleMarketMode.value = true;
  forcedExchange.value = code;
}

watch(singleMarketMode, enabled => {
  if (!enabled) {
    forcedExchange.value = '';
  }
});

/** 已勾选建材的合计用量。一个都没勾时是空对象。 */
function collectSelected(): Record<string, number> {
  const bucket: Record<string, number> = {};
  for (const c of components.value) {
    if (selectedTickers.value.has(c.ticker)) {
      bucket[c.ticker] = (bucket[c.ticker] ?? 0) + c.amount;
    }
  }
  return bucket;
}

const actGroups = computed(() => {
  const forced = forcedExchange.value;
  if (forced !== '') {
    // 一个建材都没勾时不能返回「指定市场 + 空清单」：Map.size 会是 1，
    // 「生成 ACT」照常可点，生成出 materials 为空的包，还可能覆盖同名包。
    const bucket = collectSelected();
    return Object.keys(bucket).length === 0
      ? new Map<string, Record<string, number>>()
      : new Map([[forced, bucket]]);
  }
  if (singleMarketMode.value) {
    const code = cheapestSingleExchange.value;
    if (!code) {
      return new Map<string, Record<string, number>>();
    }
    const bucket = collectSelected();
    return Object.keys(bucket).length === 0
      ? new Map<string, Record<string, number>>()
      : new Map([[code, bucket]]);
  }
  return selectedByExchange.value;
});

// 抵扣把整张表都满足时没有可采购的行；此时仍按库存生成只含 MTRA 的搬运包。
const transferRequests = computed<CxTransferRequest[]>(() => {
  if (!deductionActive.value) {
    return [];
  }
  const requests: CxTransferRequest[] = [];
  for (const [code, materials] of actGroups.value) {
    for (const [ticker, amount] of Object.entries(materials)) {
      requests.push({ ticker, remaining: amount, buyExchange: code });
    }
  }
  // 完全由库存满足的建材没有表格行、无法勾选，但它们的库存同样要搬到飞船 / 基地。
  for (const need of needs.value) {
    if (deductions.value.get(need.ticker)?.remaining === 0) {
      requests.push({ ticker: need.ticker, remaining: 0 });
    }
  }
  return requests;
});

const canGenerateActOptions = computed(
  () => actGroups.value.size > 0 || (allCoveredByInventory.value && transferToShip.value),
);

// 与 BPC 一致的 ASCII 净化：XIT 参数仅吃 ASCII。
function asciiSafe(value: string): string {
  return value
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[^A-Za-z0-9-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function generateAct() {
  const transferOnly = actGroups.value.size === 0;
  if (transferOnly && !canGenerateActOptions.value) {
    return;
  }
  const groups: UserData.MaterialGroupData[] = [];
  const actions: UserData.ActionData[] = [];
  for (const [exchangeCode, materials] of actGroups.value) {
    const groupName = `BMAT_${exchangeCode}`;
    groups.push({ type: 'Manual', name: groupName, materials });
    actions.push({
      type: 'CX Buy',
      name: `Buy_${exchangeCode}`,
      group: groupName,
      exchange: exchangeCode,
      priceLimits: {},
      buyPartial: false,
      allowUnfilled: false,
      // 抵扣开启时组内已是扣掉四家 CX 仓库后的剩余量，再让 ACT 扣一次
      // useCXInv 会二次抵扣（与 cbuy-inventory.ts 的约定一致）。
      useCXInv: !deductionActive.value,
    });
  }
  // 抵扣只减少采购量，不会让料自己到基地：转移组仍按完整需求生成，
  // 抵扣掉的库存从它所在的仓库搬，剩余采购量从购买市场搬（同 CART 的 _TRANSFER 组）。
  if (transferToShip.value) {
    const transferGroups = deductionActive.value
      ? collectCxTransfers(transferRequests.value, deductions.value)
      : actGroups.value;
    for (const [exchangeCode, materials] of transferGroups) {
      let groupName = `BMAT_${exchangeCode}`;
      if (deductionActive.value) {
        groupName = `BMAT_${exchangeCode}_TRANSFER`;
        groups.push({ type: 'Manual', name: groupName, materials });
      }
      actions.push({
        type: 'MTRA',
        name: `Transfer_${exchangeCode}`,
        group: groupName,
        origin: getWarehouseName(exchangeCode),
        dest: configurableValue,
      });
    }
  }
  const plan = selectedPlan.value;
  const asciiName = asciiSafe(plan?.name ?? '');
  const asciiPlanet = asciiSafe(plan?.planet ?? '');
  // 用星球 + 计划名做可读包名（如 "Mars Alpha Plan Buy"），避免与
  // GenerateConstructionActDialog 的 GOUCAI_<planet> 冲突。
  // 只有搬运（全部由库存满足）时用 Move 后缀，避免覆盖同计划的购买包。
  const suffix =
    comparisonMode.value === 'supply'
      ? transferOnly
        ? 'SupplyMove'
        : 'SupplyBuy'
      : transferOnly
        ? 'Move'
        : 'Buy';
  const name = [asciiPlanet, asciiName, suffix].filter(Boolean).join(' ') || `BMAT ${suffix}`;
  const pkg: UserData.ActionPackageData = { global: { name }, groups, actions };
  const existing = userData.actionPackages.findIndex(p => p.global.name === name);
  if (existing >= 0) {
    userData.actionPackages[existing] = pkg;
  } else {
    userData.actionPackages.push(pkg);
  }
  const commandName = name.replace(/\s+/g, '_');
  showBuffer(`XIT ACT_${commandName}`);
}

// 把当前已选建材（未选则全部）以顶层 materials 形态发给 CONTGEN 起草合同。
function sendToContgen() {
  if (components.value.length === 0) {
    return;
  }
  const tickersToSend =
    selectedTickers.value.size > 0
      ? new Set(selectedTickers.value)
      : new Set(components.value.map(c => c.ticker));
  const materials: Record<string, number> = {};
  for (const c of components.value) {
    if (!tickersToSend.has(c.ticker)) {
      continue;
    }
    materials[c.ticker] = (materials[c.ticker] ?? 0) + c.amount;
  }
  if (Object.keys(materials).length === 0) {
    return;
  }
  const payload: { materials: Record<string, number>; name?: string } = { materials };
  const asciiName = asciiSafe(selectedPlan.value?.name ?? '');
  if (asciiName.length > 0) {
    payload.name = asciiName;
  }
  const ws = getTileState<{ json?: string }>('contgen-import');
  ws.json = JSON.stringify(payload);
  showBuffer('XIT CONTGEN');
}

const canSendToContgen = computed(() => components.value.length > 0);

// 与 BPC/ARB 一致：对当前所有 (ticker, 交易所) 打开 CXOB 缓冲窗拉取实时订单簿。
function refreshPrices() {
  const requested = new Set<string>();
  for (const component of components.value) {
    for (const exchange of exchanges) {
      const key = `${component.ticker}.${exchange.code}`;
      if (requested.has(key) || cxobStore.getByTicker(key) !== undefined) {
        continue;
      }
      requested.add(key);
      showBuffer(`CXOB ${key}`, {
        autoClose: true,
        closeWhen: computed(() => cxobStore.getByTicker(key) !== undefined),
      });
    }
  }
}

function localized(component: { ticker: string; name: string }): string {
  const material = materialsStore.getByTicker(component.ticker);
  return getMaterialName(material) ?? component.name ?? component.ticker;
}

// 需求列的悬停明细：原始需求 / 各 CX 仓库抵扣 / 剩余采购量。
function deductionTip(component: { ticker: string }) {
  if (!deductionActive.value) {
    return undefined;
  }
  const deduction = deductions.value.get(component.ticker);
  if (!deduction || deduction.deducted <= 0) {
    return undefined;
  }
  return [
    `需求 ${fixed0(deduction.gross)}`,
    ...deduction.byExchange.map(x => `${x.code} −${fixed0(x.amount)}`),
    `剩余 ${fixed0(deduction.remaining)}`,
  ].join(' · ');
}

const search = ref('');

const filtered = computed(() => {
  const query = search.value.trim().toLowerCase();
  const list =
    query === ''
      ? components.value
      : components.value.filter(c =>
          `${c.ticker} ${c.name} ${localized(c)}`.toLowerCase().includes(query),
        );
  // 指定交易所后「最优价 / 最优来源」改显示该市场；bestOf 读取 forcedExchange，会随点击重算。
  return list.map(c => ({ ...c, display: bestOf(c) }));
});

function priceOf(
  component: { prices: Map<string, { price: number; amount: number; live: boolean }> },
  code: string,
) {
  return component.prices.get(code);
}

function currencyOf(code: string): string {
  return exchanges.find(x => x.code === code)?.currency ?? '';
}

/** 明细表的「最优价 / 最优来源」：指定了交易所就改用该市场的报价。 */
function bestOf(c: (typeof components.value)[number]) {
  const forced = forcedExchange.value;
  if (forced !== '') {
    const hit = c.prices.get(forced);
    return hit === undefined
      ? undefined
      : { price: hit.price, exchange: forced, amount: hit.amount, live: hit.live };
  }
  if (c.bestPrice === undefined) {
    return undefined;
  }
  return { price: c.bestPrice, exchange: c.bestExchange, amount: c.bestAmount, live: c.bestLive };
}

// 卡片右上角角标：最优市场标「最优」，其余标相对最优的价差（1:1 口径，不换算汇率）；
// 没凑齐的市场总价不可比，改标缺报价数。与 XIT CBUY 的 exchangeBadge 一致。
function exchangeBadge(et: (typeof totals.value.exchanges)[number]) {
  const best = totals.value.cheapestSingle;
  if (best && et.code === best.code) {
    return { text: '最优', kind: 'best' as const };
  }
  if (!et.complete) {
    return { text: `缺 ${et.missing} 种`, kind: 'warn' as const };
  }
  if (best) {
    return { text: `+${fixed0(et.total - best.total)}`, kind: 'diff' as const };
  }
  return undefined;
}

function isBest(component: { bestExchange?: string }, code: string) {
  return component.bestExchange === code;
}
</script>

<template>
  <div :class="$style.page">
    <div :class="$style.controls">
      <label :class="$style.control">
        <span :class="$style.controlLabel">比价类型</span>
        <select v-model="comparisonMode" :class="$style.select" @change="onComparisonModeChange">
          <option value="build">建材</option>
          <option value="supply">补给</option>
        </select>
      </label>
      <!-- 带星球参数时按 XIT CBUY 的来源行展示，不再给下拉：星球已经决定了用哪份计划。 -->
      <template v-if="planetParam === ''">
        <label :class="$style.control">
          <span :class="$style.controlLabel">基地计划</span>
          <select
            id="bmat-plan"
            v-model="selectedPlanId"
            name="bmat-plan"
            :class="$style.select"
            style="width: 140px">
            <option v-for="opt in planOptions" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
        </label>
      </template>
      <template v-else>
        <span :class="$style.controlLabel">{{ comparisonLabel }}来源</span>
        <span :class="$style.sourceMeta">
          <strong>XIT BMAT {{ planetDisplay }}</strong>
          <template v-if="selectedPlan"> · {{ totalBuildingCount }} 座建筑</template>
        </span>
      </template>
      <span
        v-if="planetParam === '' && selectedPlan"
        :class="$style.planMeta"
        data-tooltip="该计划包含的建筑总数（用于估算需求）"
        data-tooltip-position="top"
        >{{ totalBuildingCount }} 座建筑</span
      >
      <template v-if="comparisonMode === 'supply'">
        <label :class="$style.control">
          <span :class="$style.controlLabel">补给口径</span>
          <select v-model="supplyCalcMode" :class="$style.select">
            <option value="initial">初始补给</option>
            <option value="net">净补给</option>
          </select>
        </label>
        <label :class="$style.control">
          <span :class="$style.controlLabel">天数</span>
          <input
            v-model.number="supplyDays"
            type="number"
            min="1"
            :class="$style.select"
            style="width: 64px" />
        </label>
        <label :class="$style.control">
          <span :class="$style.controlLabel">范围</span>
          <select v-model="supplyScope" :class="$style.select">
            <option value="all">整个基地</option>
            <option value="production">仅生产投入</option>
            <option value="workforce">仅劳动力消耗品</option>
          </select>
        </label>
      </template>
      <SearchInput
        id="bmat-search"
        v-model="search"
        name="bmat-search"
        :class="$style.input"
        placeholder="搜索物料" />
      <PrunButton primary :disabled="components.length === 0" @click="refreshPrices"
        >更新价格</PrunButton
      >
      <label
        v-floating-tip.bottom="'汇总 AI1/CI1/IC1/NC1 仓库已有的物料；满足的部分不再计入需求并隐藏'"
        :class="$style.control">
        <input
          id="bmat-deduct-inventory"
          v-model="deductInventory"
          name="bmat-deduct-inventory"
          type="checkbox" />
        <span :class="$style.controlLabel">扣除 CX 仓库库存</span>
      </label>
      <label :class="$style.control">
        <input
          id="bmat-single-market"
          v-model="singleMarketMode"
          name="bmat-single-market"
          type="checkbox"
          :disabled="!cheapestSingleExchange" />
        <span :class="$style.controlLabel">单市场购买</span>
      </label>
      <label :class="$style.control">
        <input
          id="bmat-transfer-ship"
          v-model="transferToShip"
          name="bmat-transfer-ship"
          type="checkbox" />
        <span :class="$style.controlLabel">转移到飞船</span>
      </label>
      <PrunButton primary :disabled="!canGenerateActOptions" @click="generateAct"
        >生成 ACT</PrunButton
      >
      <PrunButton
        primary
        :disabled="!canSendToContgen"
        data-tooltip="把当前已选物料清单发送到 CONTGEN 用于起草合同"
        data-tooltip-position="top"
        @click="sendToContgen"
        >导入到 CONTGEN</PrunButton
      >
    </div>

    <div v-if="noPlans" :class="$style.empty">
      还没有保存的基地计划。请先到
      <PrunButton dark inline @click="openJH">XIT JH</PrunButton>
      新建或保存一份基地规划。
    </div>
    <div v-else-if="planetPlanMissing" :class="$style.empty">
      星球 {{ planetDisplay }} 还没有保存的基地计划。请先到
      <PrunButton dark inline @click="openJH">XIT JH</PrunButton>
      规划并保存一份。
    </div>
    <div v-else-if="fioBuildingsStore.loading" :class="$style.empty">正在载入建筑数据，请稍候…</div>
    <div v-else-if="fioError" :class="$style.empty">建筑数据加载失败，无法连接 FIO。</div>
    <div v-else-if="noFioBuildings" :class="$style.empty">尚无建筑数据可计算需求。</div>
    <div v-else-if="comparisonMode === 'supply' && supplyFailed" :class="$style.empty">
      无法计算补给需求，请稍后再试。
    </div>
    <div
      v-else-if="comparisonMode === 'supply' && (supplyLoading || !supplyData)"
      :class="$style.empty">
      正在计算补给需求，请稍候…
    </div>
    <div v-else-if="needs.length === 0" :class="$style.empty">
      该计划中没有可识别的建筑，或需求为空。
    </div>
    <div v-else-if="noData" :class="$style.empty">正在加载 FIO 价格数据，请稍候…</div>
    <template v-else>
      <div :class="$style.summaryBar">
        <span :class="$style.summaryItem">
          {{ comparisonLabel }} · <strong>{{ components.length }}</strong> 种
          <span v-if="selectedTickers.size > 0" :class="$style.summaryProfit">
            · 已选 <strong>{{ selectedTickers.size }}</strong> 种</span
          >
          <span v-if="deductionActive && satisfiedCount > 0" :class="$style.summaryProfit">
            · CX 仓库已满足 <strong>{{ satisfiedCount }}</strong> 种</span
          >
          <span v-if="deductInventory && !inventoryReady" :class="$style.summaryWarn">
            · 仓库库存数据未就绪</span
          >
          <span v-if="totals.mixedMissing > 0" :class="$style.summaryWarn">
            · {{ totals.mixedMissing }} 种无报价</span
          >
          <span
            v-if="comparisonMode === 'supply' && supplyData?.planetEnvMissing"
            :class="$style.summaryWarn">
            · 星球环境数据缺失</span
          >
          <span
            v-if="
              comparisonMode === 'supply' &&
              supplyData &&
              supplyData.hasWorkforceNeed &&
              !supplyData.workforceReady
            "
            :class="$style.summaryWarn">
            · 劳动力消耗品数据未就绪</span
          >
        </span>
        <span :class="$style.summaryItem">
          最便宜单交易所 ·
          <strong v-if="totals.cheapestSingle">
            {{ totals.cheapestSingle.code }}
            {{ fixed0(totals.cheapestSingle.total) }}
            {{ totals.cheapestSingle.currency }}</strong
          >
          <span v-else :class="$style.summaryWarn">无交易所凑齐全部{{ comparisonLabel }}</span>
        </span>
        <span :class="[$style.summaryItem, $style.summaryProfit]">
          最优混合总价 ·
          <strong>{{ fixed0(totals.mixedTotal) }}</strong>
          <span :class="$style.summaryNote">（1:1 不含汇率）</span>
        </span>
      </div>

      <!-- 总额卡片紧跟汇总栏（与 XIT CBUY 一致）：点击卡片强制该市场采购，再点一次取消。 -->
      <div :class="$style.exchangeTotals">
        <button
          v-for="et in totals.exchanges"
          :key="et.code"
          type="button"
          :aria-pressed="singleMarketMode && chosenSingleExchange === et.code"
          :class="[
            $style.exchangeCard,
            totals.cheapestSingle && totals.cheapestSingle.code === et.code
              ? $style.exchangeCardBest
              : '',
            !et.complete ? $style.exchangeCardIncomplete : '',
            singleMarketMode && chosenSingleExchange === et.code ? $style.exchangeCardChosen : '',
            $style.exchangeCardClickable,
          ]"
          :title="
            singleMarketMode && chosenSingleExchange === et.code
              ? '当前已指定；再点一次或取消「单市场购买」可改为按最优价分组'
              : '点击指定该交易所采购全部物料'
          "
          @click="pickExchange(et.code)">
          <span
            v-if="exchangeBadge(et)"
            :class="[
              $style.exchangeBadge,
              exchangeBadge(et)?.kind === 'best' ? $style.exchangeBadgeBest : '',
              exchangeBadge(et)?.kind === 'warn' ? $style.exchangeBadgeWarn : '',
            ]">
            {{ exchangeBadge(et)?.text }}
          </span>
          <div :class="$style.exchangeCardHead">
            <strong>{{ et.code }}</strong>
            <span :class="$style.exchangeCurrency">{{ et.currency }}</span>
          </div>
          <div :class="$style.exchangeTotal">{{ fixed0(et.total) }}</div>
          <div :class="$style.exchangeMeta">
            <span v-if="et.complete" :class="$style.completeTag">凑齐</span>
            <span v-else :class="$style.incompleteTag">缺 {{ et.missing }} 种</span>
            <span
              v-if="singleMarketMode && chosenSingleExchange === et.code"
              :class="$style.chosenMark"
              :style="{
                backgroundColor: 'var(--rp-cc-chosen-bg, #33566f)',
                color: 'var(--rp-cc-chosen-fg, #ffffff)',
              }">
              ✓ 已指定
            </span>
          </div>
        </button>
      </div>

      <div :class="$style.tableWrap">
        <table :class="$style.table">
          <thead>
            <tr>
              <th :class="$style.checkCol">
                <input
                  type="checkbox"
                  :checked="allSelected"
                  :indeterminate.prop="partialSelected"
                  @change="toggleAll" />
              </th>
              <th :class="$style.materialCol">{{ comparisonLabel }}</th>
              <th :class="$style.numCol">需求</th>
              <th
                v-for="ex in exchanges"
                :key="ex.code"
                :class="$style.priceCol"
                :title="`${ex.code} · ${ex.currency}`">
                {{ ex.code }}
              </th>
              <th :class="$style.bestPriceCol">{{
                forcedExchange === '' ? '最优价' : '指定价'
              }}</th>
              <th :class="$style.sourceCol">{{
                forcedExchange === '' ? '最优来源' : '指定来源'
              }}</th>
            </tr>
          </thead>
          <tbody v-if="filtered.length === 0">
            <tr>
              <td colspan="100" :class="$style.empty">
                {{
                  allCoveredByInventory
                    ? transferToShip
                      ? '全部' + comparisonLabel + '已由 CX 仓库满足，可生成搬运包。'
                      : '全部' +
                        comparisonLabel +
                        '已由 CX 仓库满足，无需采购；勾选「转移到飞船」可生成搬运包。'
                    : components.length === 0
                      ? '该计划暂无可比价的' + comparisonLabel + '。'
                      : '没有匹配的' + comparisonLabel + '。'
                }}
              </td>
            </tr>
          </tbody>
          <tbody v-else>
            <tr v-for="c in filtered" :key="c.ticker">
              <td :class="$style.checkCell">
                <input
                  type="checkbox"
                  :checked="selectedTickers.has(c.ticker)"
                  @change="toggleTicker(c.ticker)" />
              </td>
              <td :class="$style.materialCell">
                <MaterialIcon :ticker="c.ticker" size="inline-table" />
                <span :class="$style.materialName" :title="`${c.ticker} · ${localized(c)}`">{{
                  localized(c)
                }}</span>
              </td>
              <td v-floating-tip="deductionTip(c)" :class="$style.numCell">{{
                fixed0(c.amount)
              }}</td>
              <td
                v-for="ex in exchanges"
                :key="ex.code"
                :class="[$style.priceCell, isBest(c, ex.code) ? $style.best : '']">
                <PrunLink
                  v-if="priceOf(c, ex.code)"
                  inline
                  :command="`CXPO ${c.ticker}.${ex.code}`">
                  {{ fixed2(priceOf(c, ex.code)!.price) }}
                  <span :class="$style.currencyTag">{{ ex.currency }}</span>
                </PrunLink>
                <span v-else :class="$style.muted">--</span>
              </td>
              <td :class="[$style.numCell, $style.bestPrice]">
                <span v-if="c.display">
                  {{ fixed2(c.display.price) }}
                  <span :class="$style.currencyTag">{{ currencyOf(c.display.exchange!) }}</span>
                </span>
                <span v-else :class="$style.muted">--</span>
              </td>
              <td :class="$style.sourceCell">
                <template v-if="c.display">
                  <PrunLink inline :command="`CXPO ${c.ticker}.${c.display.exchange}`">
                    <span :class="$style.sourceBadge">{{ c.display.exchange }}</span>
                  </PrunLink>
                  <span
                    v-if="c.display.amount !== undefined && c.display.amount > 0"
                    :class="$style.sourceQty"
                    data-tooltip="该价位挂单量"
                    data-tooltip-position="top"
                    >×{{ fixed0(c.display.amount) }}</span
                  >
                  <span
                    v-if="c.display.live"
                    :class="$style.liveDot"
                    data-tooltip="实时订单簿"
                    data-tooltip-position="top"></span>
                </template>
                <span v-else :class="$style.muted">--</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>

<style module>
.page {
  overflow-x: hidden;
}

.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding-bottom: 8px;
}

.input {
  box-sizing: border-box;
  width: 80px;
  padding: 4px 6px;
  border: 1px solid rgb(61, 74, 84);
  background: rgb(26, 33, 38);
  color: rgb(226, 230, 233);
  font: inherit;
  outline: none;
}

.input:focus {
  border-color: rgb(var(--rp-accent-rgb));
  box-shadow: inset 0 0 0 1px rgb(var(--rp-accent-rgb));
  background: rgb(30, 38, 44);
}

.input::placeholder {
  color: rgb(148, 158, 166);
}

.select {
  box-sizing: border-box;
  padding: 3px 6px;
  border: 1px solid rgb(61, 74, 84);
  background: rgb(26, 33, 38);
  color: rgb(226, 230, 233);
  font: inherit;
  outline: none;
}

.select:focus {
  border-color: rgb(var(--rp-accent-rgb));
  box-shadow: inset 0 0 0 1px rgb(var(--rp-accent-rgb));
  background: rgb(30, 38, 44);
}

.control {
  display: flex;
  align-items: center;
  gap: 4px;
}

.controlLabel {
  color: rgb(200, 208, 214);
  white-space: nowrap;
}

/* 与 XIT CBUY 的来源行一致：加粗命令 + 灰色说明。 */
.sourceMeta {
  color: rgb(148, 158, 166);
  font-size: 12px;
  white-space: nowrap;
}

.sourceMeta strong {
  color: rgb(var(--rp-accent-rgb));
}

.planMeta {
  color: rgb(148, 158, 166);
  font-size: 11px;
  white-space: nowrap;
}

.summaryBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  padding: 6px 8px;
  margin-bottom: 6px;
  border: 1px solid rgb(61, 74, 84);
  background: rgba(var(--rp-accent-rgb), 0.06);
  border-radius: 4px;
}

.summaryItem {
  color: rgb(200, 208, 214);
  font-size: 12px;
}

.summaryItem strong {
  color: rgb(var(--rp-accent-rgb));
  font-size: 13px;
  padding: 0 2px;
}

.summaryWarn {
  color: rgb(229, 115, 115);
}

.summaryProfit strong {
  color: rgb(126, 217, 87);
}

.summaryNote {
  color: rgb(148, 158, 166);
  font-size: 11px;
}

.tableWrap {
  min-width: 0;
  overflow-x: auto;
}

.table {
  width: 100%;
  border-collapse: collapse;
  table-layout: auto;
}

.table th,
.table td {
  padding: 4px 8px;
  vertical-align: middle;
}

.table td {
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.table th {
  color: rgb(200, 208, 214);
  font-weight: normal;
  border-bottom: 1px solid rgb(61, 74, 84);
  white-space: nowrap;
}

.table tbody tr:hover {
  background: rgb(40, 49, 56);
}

.checkCol {
  text-align: center;
  padding: 2px 4px;
}

.checkCol input {
  cursor: pointer;
  accent-color: rgb(var(--rp-accent-rgb));
}

.checkCell {
  text-align: center;
  padding: 2px 4px;
  border-bottom: 1px solid rgb(36, 44, 52);
}

.checkCell input {
  cursor: pointer;
  accent-color: rgb(var(--rp-accent-rgb));
}

.materialCol {
  text-align: left;
  min-width: 180px;
}

.materialCell {
  display: flex;
  align-items: center;
  gap: 6px;
  border-bottom: 1px solid rgb(36, 44, 52);
}

.materialName {
  display: inline-block;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  color: rgb(226, 230, 233);
}

.numCol {
  text-align: center;
  min-width: 60px;
}

.numCell {
  text-align: center;
  font-variant-numeric: tabular-nums;
  border-bottom: 1px solid rgb(36, 44, 52);
}

.priceCol {
  text-align: center;
  min-width: 100px;
}

.priceCell {
  text-align: center;
  font-variant-numeric: tabular-nums;
  border-bottom: 1px solid rgb(36, 44, 52);
}

.priceCell.best {
  background: rgba(129, 199, 132, 0.14);
  border-left: 2px solid rgb(129, 199, 132);
  color: rgb(129, 199, 132);
  font-weight: 600;
}

.bestPriceCol {
  text-align: center;
  min-width: 110px;
}

.bestPrice {
  color: rgb(126, 217, 87);
  font-weight: 600;
  text-align: center;
}

.sourceCol {
  text-align: center;
  min-width: 110px;
}

.sourceCell {
  white-space: nowrap;
  border-bottom: 1px solid rgb(36, 44, 52);
  text-align: center;
}

.sourceBadge {
  display: inline-block;
  min-width: 32px;
  padding: 0 6px;
  border-radius: 2px;
  background: rgba(126, 217, 87, 0.2);
  color: rgb(126, 217, 87);
  font-size: 11px;
  font-weight: 600;
  text-align: center;
}

.sourceQty {
  color: rgb(148, 158, 166);
  font-size: 11px;
  margin-left: 4px;
}

.liveDot {
  display: inline-block;
  width: 6px;
  height: 6px;
  margin-left: 3px;
  border-radius: 50%;
  background: rgb(129, 199, 132);
  vertical-align: middle;
}

.muted {
  color: rgb(120, 130, 138);
}

.currencyTag {
  color: rgb(148, 158, 166);
  font-size: calc(10px + 1px * var(--rp-font-enlargement));
  margin-left: 3px;
  font-weight: normal;
}

.empty {
  padding: 16px 8px;
  text-align: center;
  color: rgb(167, 176, 183);
}

.exchangeTotals {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(120px, 1fr));
  gap: 6px;
  margin: 2px 0 8px;
}

.exchangeCard {
  position: relative;
  display: block;
  width: 100%;
  text-align: left;
  font: inherit;
  color: inherit;
  appearance: none;
  padding: 6px 8px;
  border: 1px solid rgb(61, 74, 84);
  border-radius: 4px;
  background: rgb(26, 33, 38);
}

.exchangeCardBest {
  border-color: rgb(126, 217, 87);
  background: rgba(126, 217, 87, 0.08);
}

.exchangeCardIncomplete {
  opacity: 0.7;
}

.exchangeCardClickable {
  cursor: pointer;
}

/* 右上角角标：最优 / 相对最优价差 / 缺报价数，与 XIT CBUY 同位置同字号。 */
.exchangeBadge {
  position: absolute;
  top: 4px;
  right: 6px;
  color: rgb(var(--rp-accent-rgb));
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.exchangeBadgeBest {
  color: rgb(126, 217, 87);
}

.exchangeBadgeWarn {
  color: rgb(229, 115, 115);
}

/* 选中态压过主题注入的单类 !important 规则：用 .exchangeTotals 前缀提高特异性，
   颜色走 var()，主题引擎解析不了颜色值，不会二次改写。 */
.exchangeTotals .exchangeCardChosen {
  border: 2px solid var(--rp-skin-selection, #33566f) !important;
  background-color: rgba(var(--rp-accent-rgb), 0.16) !important;
  box-shadow: inset 3px 0 0 var(--rp-skin-selection, #33566f) !important;
  opacity: 1 !important;
}

.exchangeTotals .chosenMark {
  margin-left: auto;
  padding: 2px 6px !important;
  border-radius: 3px;
  font-size: 11px !important;
  font-weight: 700 !important;
  letter-spacing: 0.3px;
  line-height: 1.35;
  white-space: nowrap;
}

.exchangeCardHead {
  display: flex;
  align-items: baseline;
  gap: 4px;
}

.exchangeCardHead strong {
  color: rgb(var(--rp-accent-rgb));
}

.exchangeCurrency {
  color: rgb(148, 158, 166);
  font-size: 11px;
}

.exchangeTotal {
  color: rgb(226, 230, 233);
  font-size: 15px;
  font-variant-numeric: tabular-nums;
  margin-top: 2px;
}

.exchangeMeta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  font-size: 11px;
}

.completeTag {
  color: rgb(126, 217, 87);
}

.incompleteTag {
  color: rgb(229, 115, 115);
}
</style>
