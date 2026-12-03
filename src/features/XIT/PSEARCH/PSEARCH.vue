<script setup lang="ts">
// XIT PSEARCH：按条件搜索星球，挑一颗用来开新基地。
//
// 数据是 PRUNplanner 的公开搜索索引（见 psearch-index.ts 里的说明），不是游戏实时
// 数据，所以界面顶端一直显示「数据时间 + 星球总数」，并且提供「更新数据」。
// 点星球时先看有没有自己的基地（有 → 原生 BS），再看 XIT JH 有没有该星球的方案
// （有 → 直接打开那份方案），都没有才带编码开一张空白方案。建材 / 产业 / 方案列表
// 也从这里一键进入，省掉「记住编码再敲命令」这一步。
import PrunButton from '@src/components/PrunButton.vue';
import ColoredIcon from '@src/components/ColoredIcon.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import SuggestInput from '@src/components/forms/SuggestInput.vue';
import TextInput from '@src/components/forms/TextInput.vue';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { getStarName, getStarNaturalId, starsStore } from '@src/infrastructure/prun-api/data/stars';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { getMaterialName } from '@src/infrastructure/prun-ui/i18n';
import { ensureSitesLoaded, hasBase, openPlanet } from '@src/features/XIT/PLAN/open-plan';
import {
  COGC_PROGRAM_CODES,
  type PlanetDetail,
  type PlanetTrait,
  type SearchPlanet,
  freePlots,
  isFresh,
  programLabel,
  readCache,
  readDetails,
  readPopr,
  refreshDetails,
  refreshIndex,
  refreshPopr,
  type Workforce,
} from './psearch-index';
import {
  CX_SYSTEMS,
  jumpsFor,
  jumpsToSystem,
  resolveJumpOrigin,
  systemOfPlanet,
  type ExchangeCode,
} from './psearch-jumps';

const cache = ref(readCache());
const loading = ref(false);
const error = ref<string | undefined>();

// ── 筛选条件 ──
const keyword = ref('');
const surfaceMode = ref<'any' | 'rock' | 'gas'>('any');
const fertilityMin = ref<number | undefined>();
const freePlotsMin = ref<number | undefined>();
// v-model.number 在输入框被清空时给出 ''（不是 undefined），直接当条件用会把
// 「清空了」当成「填了 0」——统一规范化成 number | undefined。
const fertilityMinValue = computed(() => asNumber(fertilityMin.value));
const freePlotsMinValue = computed(() => asNumber(freePlotsMin.value));
const gravityFilter = ref(new Set<PlanetTrait>());
const pressureFilter = ref(new Set<PlanetTrait>());
const temperatureFilter = ref(new Set<PlanetTrait>());
const programFilter = ref(new Set<string>());
const needLocalMarket = ref(false);
const needCogc = ref(false);
const needWarehouse = ref(false);
const needAdm = ref(false);
const needShipyard = ref(false);
const resourceTicker = ref('');
// 跃迁跳数上限（输入框用字符串，空 = 不限）；起点默认「最近交易所」，也可输入自选星球/星系。
const jumpLimitText = ref('');
const jumpLimit = computed<number | undefined>(() => {
  const raw = jumpLimitText.value.trim();
  const n = Number(raw);
  return raw !== '' && Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined;
});
const jumpTarget = ref<'nearest' | ExchangeCode>('nearest');
const jumpOriginText = ref('');
const JUMP_TARGETS = Object.keys(CX_SYSTEMS) as ExchangeCode[];

const starRefs = computed(() =>
  (starsStore.all.value ?? []).map(x => ({
    id: getStarNaturalId(x),
    name: getStarName(x),
  })),
);

const starNameById = computed(() => {
  const map = new Map<string, string>();
  for (const star of starRefs.value) {
    map.set(star.id.toUpperCase(), star.name);
  }
  return map;
});

const systemList = computed(() => {
  const seen = new Set<string>();
  const list: { id: string; name: string }[] = [];
  for (const planet of cache.value?.planets ?? []) {
    const id = systemOfPlanet(planet.id);
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    list.push({ id, name: starNameById.value.get(id) ?? '' });
  }
  return list;
});

const resolvedJumpOrigin = computed(() =>
  resolveJumpOrigin(jumpOriginText.value, cache.value?.planets ?? [], starRefs.value),
);

const jumpOriginInvalid = computed(
  () => jumpOriginText.value.trim() !== '' && resolvedJumpOrigin.value === undefined,
);

function selectJumpPreset(target: 'nearest' | ExchangeCode) {
  jumpTarget.value = target;
  jumpOriginText.value = '';
}

const jumpOriginSuggestions = computed(() => {
  const query = jumpOriginText.value.trim().toLowerCase();
  if (query === '') {
    const bases: { value: string; label: string }[] = [];
    const seen = new Set<string>();
    for (const site of sitesStore.all.value ?? []) {
      const id = getEntityNaturalIdFromAddress(site.address);
      if (id === undefined || seen.has(id)) {
        continue;
      }
      seen.add(id);
      const name = getEntityNameFromAddress(site.address);
      bases.push({
        value: id,
        label: name !== undefined && name !== id ? `${name}（自有基地）` : '自有基地',
      });
    }
    return bases;
  }
  const results: { value: string; label: string }[] = [];
  const seen = new Set<string>();
  let systemCount = 0;
  for (const sys of systemList.value) {
    if (systemCount >= 8) {
      break;
    }
    if (sys.id.toLowerCase().includes(query) || sys.name.toLowerCase().includes(query)) {
      seen.add(sys.id);
      results.push({
        value: sys.id,
        label: sys.name !== '' && sys.name !== sys.id ? `${sys.name}（星系）` : '星系',
      });
      systemCount++;
    }
  }
  for (const planet of cache.value?.planets ?? []) {
    if (results.length >= 20) {
      break;
    }
    if (
      !seen.has(planet.id) &&
      (planet.id.toLowerCase().includes(query) || planet.name.toLowerCase().includes(query))
    ) {
      seen.add(planet.id);
      results.push({
        value: planet.id,
        label: planet.name !== planet.id ? planet.name : '',
      });
    }
  }
  return results;
});

// ── 失业人口（人口报告）──
// 索引里没有人口字段，单独走 `POST /data/planets/popr/`（一次最多 200 颗），
// 结果缓存 7 天。只在用户点「读取失业数据」时拉，平时不占带宽。
const WF_KEYS = ['pioneer', 'settler', 'technician', 'engineer', 'scientist'] as const;
type WorkforceKey = (typeof WF_KEYS)[number];

const WF_LABELS: Record<WorkforceKey, string> = {
  pioneer: '先驱者',
  settler: '定居者',
  technician: '技工',
  engineer: '工程师',
  scientist: '科学家',
};

// 结果表里的简称：每类一个带色小徽章，数字紧跟在简称后面，省掉「这是哪一类」的猜测。
// 颜色用 inline style + WebkitTextFillColor 锁住：主题引擎会改写 stylesheet 里的
// 带色背景规则，唯独不接管 -webkit-text-fill-color。
const WF_SHORT: Record<WorkforceKey, string> = {
  pioneer: '先',
  settler: '定',
  technician: '技',
  engineer: '工',
  scientist: '科',
};
const WF_COLORS: Record<WorkforceKey, string> = {
  pioneer: '#185FA5',
  settler: '#378ADD',
  technician: '#BA7517',
  engineer: '#1D9E75',
  scientist: '#7F77DD',
};

const popr = ref<Record<string, Workforce>>(readPopr()?.byPlanet ?? {});
const poprLoading = ref(false);
const poprProgress = ref({ done: 0, total: 0 });
const wfFilter = ref<Partial<Record<WorkforceKey, number>>>({});

// 星球详情（丰度 + 行星项目）走批量接口，缓存 30 天；只对当前结果页里没读过的星球发请求。
const details = ref<Record<string, PlanetDetail>>(readDetails()?.byPlanet ?? {});
const detailsLoading = ref(false);
const detailRequested = new Set<string>();

const hasPopr = computed(() => Object.keys(popr.value).length > 0);
const wfActive = computed(() => WF_KEYS.some(key => asNumber(wfFilter.value[key]) !== undefined));

const sortKey = ref<'fertility' | 'plots' | 'jumps'>('jumps');
const limit = ref(120);

const SURFACE_OPTIONS = [
  { value: 'any', label: '任意' },
  { value: 'rock', label: '岩质（可建基地）' },
  { value: 'gas', label: '气态' },
];
const SORT_OPTIONS = [
  { value: 'jumps', label: '跃迁距离' },
  { value: 'fertility', label: '肥沃度' },
  { value: 'plots', label: '空闲地块' },
];

const TRAIT_LABELS: Record<PlanetTrait, string> = { LOW: '低', NORMAL: '中', HIGH: '高' };
const TRAITS: PlanetTrait[] = ['LOW', 'NORMAL', 'HIGH'];

const traitFilters = {
  gravity: gravityFilter,
  pressure: pressureFilter,
  temperature: temperatureFilter,
} as const;

type TraitFilterKey = keyof typeof traitFilters;

/** 模板里 ref 会被自动解包（拿到的是 Set 本身），所以按名字取 ref 再改。 */
function toggleTrait(kind: TraitFilterKey, trait: PlanetTrait) {
  const target = traitFilters[kind];
  const next = new Set(target.value);
  if (next.has(trait)) {
    next.delete(trait);
  } else {
    next.add(trait);
  }
  target.value = next;
}

/** 「任意」= 三档全选；再按一次清空。全选与空集在过滤上等价，只是视觉状态不同。 */
function isAllTraits(kind: TraitFilterKey): boolean {
  return traitFilters[kind].value.size === TRAITS.length;
}

function toggleAllTraits(kind: TraitFilterKey) {
  const target = traitFilters[kind];
  target.value = isAllTraits(kind) ? new Set() : new Set(TRAITS);
}

function toggleProgram(code: string) {
  const next = new Set(programFilter.value);
  if (next.has(code)) {
    next.delete(code);
  } else {
    next.add(code);
  }
  programFilter.value = next;
}

function resetFilters() {
  keyword.value = '';
  surfaceMode.value = 'any';
  fertilityMin.value = undefined;
  freePlotsMin.value = undefined;
  gravityFilter.value = new Set();
  pressureFilter.value = new Set();
  temperatureFilter.value = new Set();
  programFilter.value = new Set();
  needLocalMarket.value = false;
  needCogc.value = false;
  needWarehouse.value = false;
  needAdm.value = false;
  needShipyard.value = false;
  resourceTicker.value = '';
  jumpLimitText.value = '';
  jumpTarget.value = 'nearest';
  jumpOriginText.value = '';
  wfFilter.value = {};
  sortKey.value = 'jumps';
  limit.value = 120;
}

// 筛选条件跨窗口保留：关掉 XIT PSEARCH 再打开（或刷新页面）时沿用上次的条件，
// 省掉每次重新勾十几个选项。只存条件，不存结果——结果仍按打开时的索引缓存重算。
const FILTERS_STORAGE_KEY = 'rp-psearch-filters-v1';
interface StoredFilters {
  keyword: string;
  surfaceMode: 'any' | 'rock' | 'gas';
  fertilityMin: number | undefined;
  freePlotsMin: number | undefined;
  gravity: PlanetTrait[];
  pressure: PlanetTrait[];
  temperature: PlanetTrait[];
  programs: string[];
  needLocalMarket: boolean;
  needCogc: boolean;
  needWarehouse: boolean;
  needAdm: boolean;
  needShipyard: boolean;
  resourceTicker: string;
  jumpLimitText: string;
  jumpTarget: 'nearest' | ExchangeCode;
  jumpOriginText: string;
  workforce: Partial<Record<WorkforceKey, number>>;
  sortKey: 'fertility' | 'plots' | 'jumps';
  limit: number;
}

function readStoredFilters(): Partial<StoredFilters> | undefined {
  try {
    const raw = localStorage.getItem(FILTERS_STORAGE_KEY);
    if (!raw) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null
      ? (parsed as Partial<StoredFilters>)
      : undefined;
  } catch {
    return undefined;
  }
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asTraitSet(value: unknown): Set<PlanetTrait> {
  return new Set(
    Array.isArray(value)
      ? value.filter((item): item is PlanetTrait => TRAITS.includes(item as PlanetTrait))
      : [],
  );
}

function asStringSet(value: unknown): Set<string> {
  return new Set(
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [],
  );
}

function asWorkforce(value: unknown): Partial<Record<WorkforceKey, number>> {
  if (typeof value !== 'object' || value === null) {
    return {};
  }
  const raw = value as Record<string, unknown>;
  return Object.fromEntries(
    WF_KEYS.flatMap(key => {
      const n = asNumber(raw[key]);
      return n === undefined ? [] : [[key, n]];
    }),
  ) as Partial<Record<WorkforceKey, number>>;
}

function restoreFilters() {
  const saved = readStoredFilters();
  if (!saved) {
    return;
  }
  if (typeof saved.keyword === 'string') {
    keyword.value = saved.keyword;
  }
  if (saved.surfaceMode === 'any' || saved.surfaceMode === 'rock' || saved.surfaceMode === 'gas') {
    surfaceMode.value = saved.surfaceMode;
  }
  fertilityMin.value = asNumber(saved.fertilityMin);
  freePlotsMin.value = asNumber(saved.freePlotsMin);
  gravityFilter.value = asTraitSet(saved.gravity);
  pressureFilter.value = asTraitSet(saved.pressure);
  temperatureFilter.value = asTraitSet(saved.temperature);
  programFilter.value = asStringSet(saved.programs);
  needLocalMarket.value = saved.needLocalMarket === true;
  needCogc.value = saved.needCogc === true;
  needWarehouse.value = saved.needWarehouse === true;
  needAdm.value = saved.needAdm === true;
  needShipyard.value = saved.needShipyard === true;
  resourceTicker.value = typeof saved.resourceTicker === 'string' ? saved.resourceTicker : '';
  jumpLimitText.value = typeof saved.jumpLimitText === 'string' ? saved.jumpLimitText : '';
  const target = saved.jumpTarget;
  jumpTarget.value =
    target === 'nearest' || (typeof target === 'string' && target in CX_SYSTEMS)
      ? (target as 'nearest' | ExchangeCode)
      : 'nearest';
  jumpOriginText.value = typeof saved.jumpOriginText === 'string' ? saved.jumpOriginText : '';
  wfFilter.value = asWorkforce(saved.workforce);
  if (saved.sortKey === 'fertility' || saved.sortKey === 'plots' || saved.sortKey === 'jumps') {
    sortKey.value = saved.sortKey;
  }
  const limitValue = asNumber(saved.limit);
  if (limitValue !== undefined && limitValue >= 120) {
    limit.value = Math.min(10000, Math.round(limitValue));
  }
}

function saveFilters() {
  const data: StoredFilters = {
    keyword: keyword.value,
    surfaceMode: surfaceMode.value,
    fertilityMin: fertilityMin.value,
    freePlotsMin: freePlotsMin.value,
    gravity: [...gravityFilter.value],
    pressure: [...pressureFilter.value],
    temperature: [...temperatureFilter.value],
    programs: [...programFilter.value],
    needLocalMarket: needLocalMarket.value,
    needCogc: needCogc.value,
    needWarehouse: needWarehouse.value,
    needAdm: needAdm.value,
    needShipyard: needShipyard.value,
    resourceTicker: resourceTicker.value,
    jumpLimitText: jumpLimitText.value,
    jumpTarget: jumpTarget.value,
    jumpOriginText: jumpOriginText.value,
    workforce: wfFilter.value,
    sortKey: sortKey.value,
    limit: limit.value,
  };
  try {
    localStorage.setItem(FILTERS_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // 隐私模式 / 配额满时静默跳过，筛选仍能在当前窗口正常用。
  }
}

watch(
  [
    keyword,
    surfaceMode,
    fertilityMin,
    freePlotsMin,
    gravityFilter,
    pressureFilter,
    temperatureFilter,
    programFilter,
    needLocalMarket,
    needCogc,
    needWarehouse,
    needAdm,
    needShipyard,
    resourceTicker,
    jumpLimitText,
    jumpTarget,
    jumpOriginText,
    wfFilter,
    sortKey,
    limit,
  ],
  saveFilters,
  { deep: true },
);

const activeFilterCount = computed(() => {
  let n = 0;
  if (keyword.value.trim() !== '') {
    n++;
  }
  if (surfaceMode.value !== 'any') {
    n++;
  }
  if (fertilityMinValue.value !== undefined) {
    n++;
  }
  if (freePlotsMinValue.value !== undefined) {
    n++;
  }
  // 三档全选等于不过滤，和「任意」一样不计入条件数。
  n += gravityFilter.value.size > 0 && !isAllTraits('gravity') ? 1 : 0;
  n += pressureFilter.value.size > 0 && !isAllTraits('pressure') ? 1 : 0;
  n += temperatureFilter.value.size > 0 && !isAllTraits('temperature') ? 1 : 0;
  n += programFilter.value.size > 0 ? 1 : 0;
  if (needLocalMarket.value) {
    n++;
  }
  if (needCogc.value) {
    n++;
  }
  if (needWarehouse.value) {
    n++;
  }
  if (needAdm.value) {
    n++;
  }
  if (needShipyard.value) {
    n++;
  }
  if (resourceTicker.value !== '') {
    n++;
  }
  if (jumpLimit.value !== undefined) {
    n++;
  }
  if (jumpOriginText.value.trim() !== '') {
    n++;
  }
  if (wfActive.value) {
    n++;
  }
  return n;
});

/**
 * 游戏里的「肥沃度」按农业效率显示：1 + fertility × 10/33，和 IND 的肥力加成同口径。
 * 索引里的原始系数是 0~1（PG-899b 为 0.4018），直接乘 100 会显示成 40%，对不上游戏里的 112%。
 */
function fertilityPercent(planet: SearchPlanet): number | undefined {
  if (planet.fertility < 0) {
    return undefined;
  }
  return (1 + (planet.fertility * 10) / 33) * 100;
}

function fertilityText(planet: SearchPlanet): string {
  const percent = fertilityPercent(planet);
  return percent === undefined ? '—' : `${Math.round(percent)}%`;
}

/**
 * 该星球到当前跃迁起点的跳数：填写了有效自选星球/星系时按自选起点算，
 * 否则按所选交易所或「最近交易所」算。星图未就绪时返回 undefined（表格显示「—」，排序排到最后）。
 */
function jumpOf(planet: SearchPlanet): { code?: ExchangeCode; value: number } | undefined {
  const origin = resolvedJumpOrigin.value;
  if (origin !== undefined) {
    const value = jumpsToSystem(planet.id, origin.system);
    return value === undefined ? undefined : { value };
  }
  const jumps = jumpsFor(planet.id);
  if (jumps === undefined) {
    return undefined;
  }
  if (jumpTarget.value !== 'nearest') {
    return { code: jumpTarget.value, value: jumps[jumpTarget.value] };
  }
  let best = JUMP_TARGETS[0];
  for (const code of JUMP_TARGETS) {
    if (jumps[code] < jumps[best]) {
      best = code;
    }
  }
  return { code: best, value: jumps[best] };
}

function jumpValue(planet: SearchPlanet): number | undefined {
  return jumpOf(planet)?.value;
}

const jumpColHeader = computed(() => {
  const origin = resolvedJumpOrigin.value;
  if (origin !== undefined) {
    return `跃迁·${origin.label}`;
  }
  return jumpTarget.value === 'nearest' ? '跃迁·最近' : `跃迁·${jumpTarget.value}`;
});

const jumpColTip = computed(() => {
  const origin = resolvedJumpOrigin.value;
  if (origin === undefined) {
    return undefined;
  }
  return origin.label === origin.system
    ? `起点星系：${origin.system}`
    : `起点：${origin.label}（${origin.system}）`;
});

/** 物料中文名，给小卡片做 title。 */
function materialName(ticker: string): string {
  const material = materialsStore.getByTicker(ticker);
  return material ? (getMaterialName(material) ?? ticker) : ticker;
}

/** 勾了「含自然资源」时判断星球上是否真有该资源（按满配日产 > 0 判定）。 */
function dailyOf(planet: SearchPlanet, ticker: string): number {
  const hit = planet.resources.find(r => r.ticker === ticker);
  return hit === undefined ? 0 : hit.maxDaily;
}

/** 命中里还没读失业数据的颗数：启用失业筛选时这些星球不参与（避免误判为「不满足」）。 */
const wfUnread = computed(() => {
  const data = popr.value;
  return matched.value.filter(planet => data[planet.id] === undefined).length;
});

const matched = computed<SearchPlanet[]>(() => {
  const all = cache.value?.planets ?? [];
  const word = keyword.value.trim().toLowerCase();
  const fert = fertilityMinValue.value;
  const plots = freePlotsMinValue.value;
  const ticker = resourceTicker.value;
  const rows = all.filter(p => {
    if (surfaceMode.value === 'rock' && !p.surface) {
      return false;
    }
    if (surfaceMode.value === 'gas' && p.surface) {
      return false;
    }
    if (fert !== undefined) {
      const percent = fertilityPercent(p);
      if (percent === undefined || percent < fert) {
        return false;
      }
    }
    if (plots !== undefined && freePlots(p) < plots) {
      return false;
    }
    if (gravityFilter.value.size > 0 && !gravityFilter.value.has(p.gravity)) {
      return false;
    }
    if (pressureFilter.value.size > 0 && !pressureFilter.value.has(p.pressure)) {
      return false;
    }
    if (temperatureFilter.value.size > 0 && !temperatureFilter.value.has(p.temperature)) {
      return false;
    }
    if (programFilter.value.size > 0) {
      // COGC 项目按「正在执行或已排期」匹配：只看 status 会把 PLANNED 的漏掉。
      const has = p.cogcPrograms.some(code => programFilter.value.has(code));
      if (!has) {
        return false;
      }
    }
    // 设施以 facilityOf 为准（有详情用详情，否则退索引）：索引里的 WAR/ADM
    // 会缺项，若筛选只看索引，会把实际有仓库/监管中心的星球漏掉。
    if (needLocalMarket.value && !facilityOf(p).hasLocalMarket) {
      return false;
    }
    if (needCogc.value && !facilityOf(p).hasCogc) {
      return false;
    }
    if (needWarehouse.value && !facilityOf(p).hasWarehouse) {
      return false;
    }
    if (needAdm.value && !facilityOf(p).hasAdm) {
      return false;
    }
    if (needShipyard.value && !facilityOf(p).hasShipyard) {
      return false;
    }
    if (ticker !== '' && dailyOf(p, ticker) <= 0) {
      return false;
    }
    if (jumpLimit.value !== undefined) {
      const value = jumpValue(p);
      if (value === undefined || value > jumpLimit.value) {
        return false;
      }
    }
    if (word !== '') {
      const hay = `${p.id} ${p.name}`.toLowerCase();
      if (!hay.includes(word)) {
        return false;
      }
    }
    return true;
  });
  rows.sort((a, b) => {
    if (sortKey.value === 'plots') {
      return freePlots(b) - freePlots(a);
    }
    if (sortKey.value === 'jumps') {
      // 升序：离目标交易所越近越靠前；星图未就绪的排最后。
      return (jumpValue(a) ?? 999) - (jumpValue(b) ?? 999);
    }
    return b.fertility - a.fertility;
  });
  return rows;
});

/** 在「已命中」之上套失业筛选：没读到人口数据的星球不参与。 */
const filtered = computed<SearchPlanet[]>(() => {
  if (!wfActive.value) {
    return matched.value;
  }
  const data = popr.value;
  return matched.value.filter(planet => {
    const wf = data[planet.id];
    if (wf === undefined) {
      return false;
    }
    return WF_KEYS.every(key => {
      const min = asNumber(wfFilter.value[key]);
      return min === undefined || wf[key] >= min;
    });
  });
});

const visible = computed(() => filtered.value.slice(0, limit.value));
const visibleRows = computed(() => visible.value.map(planet => ({ planet, jump: jumpOf(planet) })));

// 详情只对当前结果页按需拉取：没读过、这轮也没请求过的编码凑一批（上限 200），
// 结果落缓存 30 天；失败就撤销「已请求」标记，下次筛选变化时再试。
async function ensureDetails(planets: readonly SearchPlanet[]) {
  const missing = [
    ...new Set(
      planets
        .map(planet => planet.id)
        .filter(id => details.value[id] === undefined && !detailRequested.has(id)),
    ),
  ];
  if (missing.length === 0) {
    return;
  }
  for (const id of missing) {
    detailRequested.add(id);
  }
  detailsLoading.value = true;
  try {
    const result = await refreshDetails(missing);
    details.value = { ...details.value, ...result.byPlanet };
  } catch {
    for (const id of missing) {
      detailRequested.delete(id);
    }
  } finally {
    detailsLoading.value = false;
  }
}

watch(visible, planets => void ensureDetails(planets), { immediate: true });

/** 丰度按百分比展示；还没读到时用省略号表示在途，读完仍没有才显示破折号。 */
function factorText(planet: SearchPlanet, ticker: string): string {
  const factor = details.value[planet.id]?.factors[ticker];
  if (factor === undefined) {
    return detailsLoading.value ? '…' : '—';
  }
  return `${Math.round(factor * 100)}%`;
}

/** 行星项目以详情为准：索引里的设施标记会缺项（LS-014b 就没带 WAR/ADM）。 */
function facilityOf(planet: SearchPlanet) {
  return (
    details.value[planet.id]?.facilities ?? {
      hasLocalMarket: planet.hasLocalMarket,
      hasCogc: planet.hasCogc,
      hasWarehouse: planet.hasWarehouse,
      hasAdm: planet.hasAdm,
      hasShipyard: planet.hasShipyard,
    }
  );
}

/** 行星项目标签（COGC / LM / WAR / ADM / SHY），按这个顺序排，没有就是空数组。 */
function facilityTags(planet: SearchPlanet): string[] {
  const facilities = facilityOf(planet);
  const tags: string[] = [];
  if (facilities.hasCogc) {
    tags.push('COGC');
  }
  if (facilities.hasLocalMarket) {
    tags.push('LM');
  }
  if (facilities.hasWarehouse) {
    tags.push('WAR');
  }
  if (facilities.hasAdm) {
    tags.push('ADM');
  }
  if (facilities.hasShipyard) {
    tags.push('SHY');
  }
  return tags;
}

// 「含资源」列的是**星球上的自然资源**（采掘场能挖的那些），不是全部物料：
// 从索引里把出现过的 ticker 聚合出来，中文名只是借物料表查显示。
const resourceOptions = computed(() => {
  const seen = new Set<string>();
  for (const planet of cache.value?.planets ?? []) {
    for (const res of planet.resources) {
      if (res.maxDaily > 0) {
        seen.add(res.ticker);
      }
    }
  }
  return [...seen]
    .sort((a, b) => a.localeCompare(b))
    .map(ticker => {
      const material = materialsStore.getByTicker(ticker);
      const name = material ? (getMaterialName(material) ?? '') : '';
      return { value: ticker, label: name === '' ? ticker : `${ticker} · ${name}` };
    });
});

const resourceSelectOptions = computed(() => [
  { value: '', label: '不限' },
  ...resourceOptions.value,
]);

function dataAge(): string {
  const savedAt = cache.value?.savedAt;
  if (savedAt === undefined) {
    return '未读取';
  }
  const mins = Math.round((Date.now() - savedAt) / 60000);
  if (mins < 1) {
    return '刚刚';
  }
  if (mins < 60) {
    return `${mins} 分钟前`;
  }
  const hours = Math.round(mins / 60);
  return hours < 24 ? `${hours} 小时前` : `${Math.round(hours / 24)} 天前`;
}

/**
 * 拉取失业数据。人口报告没有全量接口，只能按星球批量问（一次上限 200 颗），
 * 所以这里对索引里的全部星球整批拉一次，结果缓存 7 天；只在用户点按钮时触发。
 */
async function loadPopr() {
  if (poprLoading.value || cache.value === undefined) {
    return;
  }
  poprLoading.value = true;
  poprProgress.value = { done: 0, total: cache.value.planets.length };
  error.value = undefined;
  try {
    const ids = cache.value.planets.map(planet => planet.id);
    const result = await refreshPopr(ids, (done, total) => {
      poprProgress.value = { done, total };
    });
    popr.value = result.byPlanet;
  } catch (e) {
    // 网络/接口失败要告诉用户：否则进度条走完但没有失业数据，也看不到原因。
    error.value = e instanceof Error ? e.message : '读取失业数据失败';
  } finally {
    poprLoading.value = false;
  }
}

async function reload(force: boolean) {
  if (loading.value) {
    return;
  }
  loading.value = true;
  error.value = undefined;
  try {
    cache.value = await refreshIndex();
  } catch (e) {
    error.value = `读取行星索引失败：${String((e as Error).message ?? e)}`;
  } finally {
    loading.value = false;
  }
  return force;
}

onMounted(() => {
  // 先恢复上次的筛选条件，再读缓存——结果表按恢复后的条件一次算好，不闪默认结果。
  restoreFilters();
  // 基地归属需要站点列表；提前静默拉取，点星球时不用等。
  void ensureSitesLoaded();
  const cached = cache.value;
  if (cached === undefined || !isFresh(cached)) {
    void reload(false);
  }
});

// ── 联动其它 XIT 命令 ──
// 星球名开原生 PLI（星球详情）；操作列的「基地 / 规划」才开规划，
// 避免点星球名和按钮做同一件事。
function openPlanetInfo(planet: SearchPlanet) {
  showBuffer(`PLI ${planet.id}`);
}

function openPopr(planet: SearchPlanet) {
  showBuffer(`POPR ${planet.id}`);
}

function openCogc(planet: SearchPlanet) {
  showBuffer(`COGC ${planet.id}`);
}

/** 星球 COGC 项目 → BPLAN 的行业值（ADVERTISING_AGRICULTURE → AGRICULTURE）。 */
function cogcIndustryFor(planet: SearchPlanet): string | undefined {
  const program = planet.cogcPrograms.find(code => code.startsWith('ADVERTISING_'));
  return program?.slice('ADVERTISING_'.length);
}

// 星球行其余位置：已有基地开原生 BS，有 XIT JH 方案直接开方案，否则开空白规划。
// 空白规划会把该星球的 COGC 行业带进去做默认值，省掉进页面再选一次。
function onPlanetClick(planet: SearchPlanet) {
  void openPlanet(planet.id, cogcIndustryFor(planet));
}

// 其余三个按自己的数据源工作，只是省掉用户手敲命令。

function openCommand(command: string) {
  showBuffer(`XIT ${command}`);
}

// 「建材」按钮：与 XIT BURN → XIT CBUY 一样用命令行传星球，BMAT 自己选中该星球的计划。
function openBmat(planet: SearchPlanet) {
  showBuffer(`XIT BMAT ${planet.id}`);
}

/** 五个劳动力类型的失业人数：没读到该星球时返回 undefined。 */
function workforceLine(planet: SearchPlanet): Workforce | undefined {
  return popr.value[planet.id];
}

/** 主要资源：按满配日产取前四，排成 2×2 网格，气态星水的日产也算在内。 */
function topResources(planet: SearchPlanet) {
  return [...(planet.resources ?? [])]
    .filter(r => r.maxDaily > 0)
    .sort((a, b) => b.maxDaily - a.maxDaily)
    .slice(0, 4);
}
</script>

<template>
  <div :class="$style.root">
    <div :class="$style.statusRow">
      <span :class="$style.statusText">
        {{
          cache
            ? `${cache.planets.length.toLocaleString()} 颗星球 · 数据 ${dataAge()}`
            : '尚未读取数据'
        }}
        <span :class="$style.statusHint">来自 PRUNplanner 公开索引，非游戏实时数据</span>
      </span>
      <PrunButton dark :disabled="loading" @click="reload(true)">
        {{ loading ? '读取中…' : '更新数据' }}
      </PrunButton>
    </div>

    <div v-if="error" :class="$style.error">{{ error }}</div>

    <div :class="$style.filters">
      <div :class="$style.filterRow">
        <label :class="$style.field">
          <span>星球 / 星系</span>
          <TextInput v-model="keyword" placeholder="名称或 ID" :class="$style.keywordInput" />
        </label>
        <div :class="$style.field">
          <span>地表</span>
          <SelectInput
            :model-value="surfaceMode"
            :options="SURFACE_OPTIONS"
            :width="124"
            aria-label="地表"
            :class="$style.selectInput"
            @update:model-value="surfaceMode = ($event ?? 'any') as 'any' | 'rock' | 'gas'" />
        </div>
        <label :class="$style.field">
          <span>肥沃度 ≥</span>
          <input
            v-model.number="fertilityMin"
            :class="$style.number"
            type="number"
            min="0"
            max="300"
            placeholder="%" />
        </label>
        <label :class="$style.field">
          <span>空闲地块 ≥</span>
          <input
            v-model.number="freePlotsMin"
            :class="$style.number"
            type="number"
            min="0"
            placeholder="块" />
        </label>
        <div :class="$style.field">
          <span>含自然资源</span>
          <SelectInput
            :model-value="resourceTicker"
            :options="resourceSelectOptions"
            :width="140"
            aria-label="含自然资源"
            :class="$style.selectInput"
            @update:model-value="resourceTicker = $event ?? ''" />
        </div>
        <div :class="$style.field">
          <span>排序</span>
          <SelectInput
            :model-value="sortKey"
            :options="SORT_OPTIONS"
            :width="96"
            aria-label="排序"
            :class="$style.selectInput"
            @update:model-value="
              sortKey = ($event ?? 'jumps') as 'fertility' | 'plots' | 'jumps'
            " />
        </div>
      </div>

      <div :class="$style.filterRow">
        <div :class="$style.field">
          <span>重力</span>
          <div :class="$style.chips">
            <button
              type="button"
              :class="[$style.chip, $style.chipAny, isAllTraits('gravity') && $style.chipOn]"
              @click="toggleAllTraits('gravity')">
              任意
            </button>
            <button
              v-for="trait in TRAITS"
              :key="`g-${trait}`"
              type="button"
              :class="[$style.chip, gravityFilter.has(trait) && $style.chipOn]"
              @click="toggleTrait('gravity', trait)">
              {{ TRAIT_LABELS[trait] }}
            </button>
          </div>
        </div>
        <div :class="$style.field">
          <span>气压</span>
          <div :class="$style.chips">
            <button
              type="button"
              :class="[$style.chip, $style.chipAny, isAllTraits('pressure') && $style.chipOn]"
              @click="toggleAllTraits('pressure')">
              任意
            </button>
            <button
              v-for="trait in TRAITS"
              :key="`p-${trait}`"
              type="button"
              :class="[$style.chip, pressureFilter.has(trait) && $style.chipOn]"
              @click="toggleTrait('pressure', trait)">
              {{ TRAIT_LABELS[trait] }}
            </button>
          </div>
        </div>
        <div :class="$style.field">
          <span>温度</span>
          <div :class="$style.chips">
            <button
              type="button"
              :class="[$style.chip, $style.chipAny, isAllTraits('temperature') && $style.chipOn]"
              @click="toggleAllTraits('temperature')">
              任意
            </button>
            <button
              v-for="trait in TRAITS"
              :key="`t-${trait}`"
              type="button"
              :class="[$style.chip, temperatureFilter.has(trait) && $style.chipOn]"
              @click="toggleTrait('temperature', trait)">
              {{ TRAIT_LABELS[trait] }}
            </button>
          </div>
        </div>
        <div :class="$style.field">
          <span
            v-floating-tip.bottom="
              '按索引里的设施标记筛选；索引缺项时（少数星球没有 WAR / ADM）可能漏掉，详情加载后以结果行标签为准'
            "
            >必须有</span
          >
          <div :class="$style.chips">
            <button
              type="button"
              :class="[$style.chip, needLocalMarket && $style.chipOn]"
              @click="needLocalMarket = !needLocalMarket"
              >LM</button
            >
            <button
              type="button"
              :class="[$style.chip, needCogc && $style.chipOn]"
              @click="needCogc = !needCogc"
              >COGC</button
            >
            <button
              type="button"
              :class="[$style.chip, needWarehouse && $style.chipOn]"
              @click="needWarehouse = !needWarehouse"
              >WAR</button
            >
            <button
              type="button"
              :class="[$style.chip, needAdm && $style.chipOn]"
              @click="needAdm = !needAdm"
              >ADM</button
            >
            <button
              type="button"
              :class="[$style.chip, needShipyard && $style.chipOn]"
              @click="needShipyard = !needShipyard"
              >SHY</button
            >
          </div>
        </div>
      </div>

      <div :class="$style.filterRow">
        <div :class="[$style.field, $style.fieldWide]">
          <span>COGC 项目</span>
          <div :class="$style.chips">
            <button
              v-for="code in COGC_PROGRAM_CODES"
              :key="code"
              type="button"
              :class="[$style.chip, programFilter.has(code) && $style.chipOn]"
              @click="toggleProgram(code)">
              {{ programLabel(code) }}
            </button>
          </div>
        </div>
      </div>

      <div :class="$style.filterRow">
        <div :class="[$style.field, $style.fieldWide]">
          <span>失业人数 ≥（人）</span>
          <div :class="$style.chips">
            <label v-for="key in WF_KEYS" :key="key" :class="$style.wfItem">
              <span :class="$style.wfLabel">{{ WF_LABELS[key] }}</span>
              <input
                v-model.number="wfFilter[key]"
                :class="$style.wfInput"
                type="number"
                min="0"
                step="50"
                placeholder="—" />
            </label>
            <PrunButton dark :disabled="poprLoading || !cache" @click="loadPopr">
              {{
                poprLoading
                  ? `读取中 ${poprProgress.done}/${poprProgress.total}`
                  : hasPopr
                    ? '重新读取失业数据'
                    : '读取失业数据'
              }}
            </PrunButton>
          </div>
        </div>
      </div>

      <div :class="$style.filterRow">
        <div :class="[$style.field, $style.fieldWide]">
          <span>跃迁起点 / 跳数 ≤</span>
          <div :class="$style.chips">
            <button
              type="button"
              :class="[
                $style.chip,
                $style.chipAny,
                resolvedJumpOrigin === undefined && jumpTarget === 'nearest' && $style.chipOn,
              ]"
              @click="selectJumpPreset('nearest')">
              最近交易所
            </button>
            <button
              v-for="code in JUMP_TARGETS"
              :key="`jump-${code}`"
              type="button"
              :class="[
                $style.chip,
                resolvedJumpOrigin === undefined && jumpTarget === code && $style.chipOn,
              ]"
              @click="selectJumpPreset(code)">
              {{ code }}
            </button>
            <SuggestInput
              v-model="jumpOriginText"
              tooltip="输入星球 ID、星球名或星系 ID 作跃迁起点；留空使用左侧交易所快捷按钮"
              :options="jumpOriginSuggestions"
              :class="[
                $style.jumpOriginInput,
                resolvedJumpOrigin !== undefined && $style.jumpOriginActive,
                jumpOriginInvalid && $style.jumpOriginInvalid,
              ]"
              placeholder="自选星球/星系" />
            <span v-if="jumpOriginInvalid" :class="$style.jumpWarn">未识别起点</span>
            <input
              :value="jumpLimitText"
              :class="$style.wfInput"
              type="number"
              min="0"
              max="60"
              placeholder="不限"
              data-tooltip="留空表示不限；填 3 就是只保留距离该起点 3 跳以内的星球"
              data-tooltip-position="top"
              @input="jumpLimitText = ($event.target as HTMLInputElement).value" />
            <span :class="$style.jumpUnit">跳</span>
          </div>
        </div>
      </div>

      <div :class="$style.filterFooter">
        <span :class="$style.count">
          命中 <b>{{ filtered.length.toLocaleString() }}</b> 颗
          <template v-if="wfActive && wfUnread > 0">
            （{{
              hasPopr
                ? `其中 ${wfUnread.toLocaleString()} 颗无人口报告（无人开发）`
                : `还有 ${wfUnread.toLocaleString()} 颗未读取失业数据`
            }}，已排除）
          </template>
          <template v-if="activeFilterCount > 0"> · 已启用 {{ activeFilterCount }} 项条件</template>
        </span>
        <PrunButton dark :disabled="activeFilterCount === 0" @click="resetFilters"
          >重置条件</PrunButton
        >
      </div>
    </div>

    <div :class="$style.tableWrap">
      <table :class="$style.table">
        <thead>
          <tr>
            <th :class="[$style.center, $style.planetCol]">星球</th>
            <th :class="$style.typeCol">类型</th>
            <th :class="[$style.center, $style.fertCol]">肥沃</th>
            <th :class="[$style.cogcCol, $style.center]">COGC</th>
            <th :class="[$style.center, $style.wfCol]">失业人数</th>
            <th :class="[$style.plotsCol, $style.center]">空地</th>
            <th :class="[$style.center, $style.jumpCol]">
              <span v-floating-tip.bottom="jumpColTip" :class="$style.jumpColLabel">{{
                jumpColHeader
              }}</span>
            </th>
            <th :class="[$style.center, $style.resCol]">
              资源开采效率<span v-if="detailsLoading" :class="$style.loadingHint">…</span>
            </th>
            <th :class="[$style.center, $style.actCol]">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="{ planet, jump } in visibleRows"
            :key="planet.id"
            :class="$style.row"
            @click="onPlanetClick(planet)">
            <td :class="$style.planetCell" @click.stop="openPlanetInfo(planet)">
              <span :class="$style.planetCodeRow">
                <strong>{{ planet.id }}</strong>
                <span v-if="hasBase(planet.id)" :class="$style.baseTag">已建</span>
              </span>
              <span :class="$style.planetName">{{ planet.name }}</span>
            </td>
            <td :class="$style.typeCell" @click.stop>
              <span :class="$style.surface">{{ planet.surface ? '岩质' : '气态' }}</span>
            </td>
            <td :class="[$style.center, $style.fertCol]" @click.stop>
              {{ fertilityText(planet) }}
            </td>
            <td :class="[$style.cogcCol, $style.cogcCell]" @click.stop="openCogc(planet)">
              <span
                :class="$style.cogcName"
                :title="planet.cogcPrograms.map(programLabel).join(' · ')">
                <template v-if="planet.cogcPrograms.length > 0">
                  {{ planet.cogcPrograms.map(programLabel).join('·') }}
                </template>
                <span v-else :class="$style.muted">—</span>
              </span>
              <span :class="$style.tagRow">
                <span v-for="tag in facilityTags(planet)" :key="tag" :class="$style.tag">{{
                  tag
                }}</span>
              </span>
            </td>
            <td :class="[$style.num, $style.wfCell]" @click.stop="openPopr(planet)">
              <div v-if="workforceLine(planet)" :class="$style.wfGrid">
                <span
                  v-for="key in WF_KEYS"
                  :key="key"
                  :class="$style.wfTag"
                  :style="{ WebkitTextFillColor: WF_COLORS[key] }">
                  <span :class="$style.wfName">{{ WF_SHORT[key] }}</span>
                  <span :class="$style.wfCount">{{ workforceLine(planet)?.[key] }}</span>
                </span>
              </div>
              <span v-else :class="$style.muted">—</span>
            </td>
            <td :class="[$style.num, $style.plotsCol, $style.plotsCell]" @click.stop>
              {{ freePlots(planet) }}
            </td>
            <td :class="[$style.center, $style.jumpCol]" @click.stop>
              <template v-if="jump">
                <span v-if="jump.code" :class="$style.jumpCode">{{ jump.code }}</span>
                <b :class="$style.jumpValue">{{ jump.value }}</b>
              </template>
              <span v-else :class="$style.muted">—</span>
            </td>
            <td :class="$style.resCell" @click.stop>
              <div :class="$style.resGrid">
                <span v-for="res in topResources(planet)" :key="res.ticker" :class="$style.resSlot">
                  <ColoredIcon
                    :label="res.ticker"
                    :title="materialName(res.ticker)"
                    size="inline" />
                  <b>{{ factorText(planet, res.ticker) }}</b>
                </span>
              </div>
            </td>
            <td :class="$style.actions" @click.stop>
              <div :class="$style.actionGrid">
                <button type="button" :class="$style.action" @click="onPlanetClick(planet)">
                  {{ hasBase(planet.id) ? '基地' : '规划' }}
                </button>
                <button type="button" :class="$style.action" @click="openBmat(planet)">建材</button>
                <button type="button" :class="$style.action" @click="openCommand('IND')"
                  >产业</button
                >
                <button type="button" :class="$style.action" @click="openCommand('JH')"
                  >方案</button
                >
              </div>
            </td>
          </tr>
          <tr v-if="visible.length === 0">
            <td colspan="9" :class="$style.empty">
              {{
                cache
                  ? `没有符合条件的星球（索引里共 ${cache.planets.length.toLocaleString()} 颗），放宽条件试试。`
                  : '点「更新数据」读取行星索引。'
              }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="filtered.length > visible.length" :class="$style.moreRow">
      <PrunButton dark @click="limit += 200">
        再显示 200 条（还有 {{ filtered.length - visible.length }} 条）
      </PrunButton>
    </div>
  </div>
</template>

<style module>
.root {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 10px 12px;
  min-width: 0;
}

.statusRow {
  display: flex;
  align-items: center;
  gap: 8px;
}

.statusText {
  flex: 1;
  min-width: 0;
  color: rgb(167, 176, 183);
  font-size: 11px;
}

.statusHint {
  margin-left: 6px;
  opacity: 0.75;
}

.error {
  padding: 4px 6px;
  border: 1px solid rgba(196, 92, 84, 0.45);
  border-left-width: 3px;
  border-radius: 2px;
  background: rgba(196, 92, 84, 0.08);
  color: rgb(160, 62, 56);
  font-size: 11px;
}

.filters {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 6px 8px;
  border: 1px solid rgba(128, 128, 128, 0.22);
  border-radius: 3px;
  background: rgba(128, 128, 128, 0.05);
}

.filterRow {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  align-items: center;
  min-height: 38px;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.field > span {
  color: rgb(167, 176, 183);
  font-size: 10.5px;
}

.fieldWide {
  flex: 1;
}

.number {
  box-sizing: border-box;
  width: 76px;
  min-width: 0;
  height: 22px;
  padding: 0 4px;
  border: 1px solid var(--rp-ctrl-border);
  border-radius: var(--rp-ctrl-radius);
  background: var(--rp-ctrl-bg);
  color: var(--rp-ctrl-text);
  font: inherit;
  font-size: 11.5px;
  text-align: right;
}

.selectInput {
  margin-left: 0;
}

.selectInput :global(.rp-select-trigger) {
  height: 22px;
  min-height: 22px;
  padding: 0 6px;
  font-size: 11.5px;
}

/* TextInput 组件自带一套更大的输入样式，和旁边的 select / number 不齐。
   只改这一处的内层 input，让首行控件同高同字号并随主题配色。 */
.keywordInput input {
  box-sizing: border-box;
  height: 22px;
  min-width: 96px;
  padding: 0 5px;
  border: 1px solid var(--rp-ctrl-border);
  border-radius: var(--rp-ctrl-radius);
  background: var(--rp-ctrl-bg);
  color: var(--rp-ctrl-text);
  font: inherit;
  font-size: 11.5px;
}

.chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.chip {
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 2px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11px;
  padding: 1px 7px;
  cursor: pointer;
}

.chip:hover {
  background: rgba(128, 128, 128, 0.14);
}

.chipAny {
  color: rgb(112, 160, 214);
  border-style: dashed;
}

.chipOn {
  border-color: rgb(112, 160, 214);
  border-style: solid;
  border-width: 1px;
  background: rgba(112, 160, 214, 0.32);
  font-weight: 600;
}

.wfItem {
  display: inline-flex;
  align-items: center;
  gap: 3px;
}

.wfLabel {
  color: rgb(167, 176, 183);
  font-size: 10.5px;
}

.table .jumpCol {
  width: 8%;
  min-width: 66px;
}

.jumpColLabel {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
}

.jumpOriginInput {
  width: 124px;
  height: 20px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 2px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11px;
  padding: 0 5px;
}

.jumpOriginActive {
  border-color: rgb(112, 160, 214);
  background: rgba(112, 160, 214, 0.2);
}

.jumpOriginInvalid {
  border-color: rgb(229, 115, 115);
}

.jumpCode {
  color: rgb(148, 158, 166);
  font-size: 10px;
  margin-right: 2px;
}

.jumpValue {
  color: rgb(226, 230, 233);
  font-variant-numeric: tabular-nums;
}

.jumpUnit {
  color: rgb(148, 158, 166);
  font-size: 11px;
}

.jumpWarn {
  color: rgb(229, 115, 115);
  font-size: 11px;
  white-space: nowrap;
}

.wfInput {
  width: 46px;
  height: 20px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 2px;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 11px;
  text-align: right;
  padding: 0 3px;
}

/* 五类失业人数：固定 172px，五组各占 1fr（组内约 30px，够放五位数），
   组内上名称 / 下人数。覆盖通用 td 的 nowrap + ellipsis，否则网格会被压成一行。 */
.table td.wfCell {
  width: 172px;
  min-width: 172px;
  max-width: 172px;
  text-align: center;
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  color: rgb(150, 170, 190);
  font-size: 10.5px;
}

.wfGrid {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 2px;
  align-items: start;
}

/* 中性浅底的小徽章：字色由内联 WebkitTextFillColor 按类别锁定，主题引擎不接管它。 */
.wfTag {
  display: flex;
  flex-direction: column;
  align-items: center;
  min-width: 0;
  padding: 0 1px;
  border-radius: 2px;
  background: rgba(128, 128, 128, 0.13);
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
}

.wfName {
  opacity: 0.75;
  font-size: 9.5px;
}

.wfCount {
  font-size: 10.5px;
}

.filterFooter {
  display: flex;
  align-items: center;
  gap: 8px;
}

.count {
  flex: 1;
  color: rgb(167, 176, 183);
  font-size: 11px;
}

.count b {
  color: inherit;
}

.tableWrap {
  overflow: auto;
  max-height: 460px;
}

/* 固定布局 + 百分比列宽（总和 100%）：表格始终铺满窗口，也不会在表尾留空列；
   星球列占比最大，用来消化宽窗口的空间。 */
.table {
  width: 100%;
  table-layout: fixed;
  border-collapse: collapse;
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}

.table th {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--rp-pop-header-bg);
  text-align: left;
  font-weight: 600;
  color: var(--rp-pop-text-secondary);
  padding: 3px 6px;
  border-bottom: 1px solid rgba(128, 128, 128, 0.3);
  white-space: nowrap;
}

.table td {
  padding: 2px 6px;
  border-bottom: 1px solid rgba(128, 128, 128, 0.16);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row {
  cursor: pointer;
}

.row:hover td {
  background: rgba(90, 110, 128, 0.1);
}

/* 星球列两行：上编码、下名称；这一列吸收窗口多出来的宽度，避免表尾出现空白列。 */
.table .planetCol {
  width: 11%;
  min-width: 96px;
}

.table td.planetCell {
  width: auto;
  min-width: 88px;
  max-width: none;
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  line-height: 1.2;
  text-align: center;
}

/* 第一行：编码 + 基地标记并排，第二行才是星球名。 */
.planetCodeRow {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
}

.planetCell strong {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
}

.planetCell .planetName {
  display: block;
  overflow: hidden;
  color: rgb(167, 176, 183);
  font-size: 10px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.planetCell .baseTag {
  padding: 0 2px;
  border: 1px solid rgba(112, 160, 214, 0.45);
  border-radius: 2px;
  color: rgb(112, 160, 214);
  font-size: 9px;
}

/* 类型列只放地表性质，窄列居中；行星项目挪到 COGC 列第二行。 */
.table td.typeCell,
.table th.typeCol {
  width: 5%;
  min-width: 42px;
  text-align: center;
}

.typeCell .surface {
  display: block;
}

.table .fertCol {
  width: 6%;
  min-width: 48px;
  text-align: center;
}

/* 失业列占 19%，五组网格平分后每组数字不贴边。 */
.table .wfCol {
  width: 19%;
}

/* 资源列 15%：940px 窗口下约 141px，和原来的 140px 基本一致。 */
.table .resCol {
  width: 15%;
}

/* COGC 列两行：上行项目名，下行行星项目标签（COGC / LM / WAR / ADM / SHY）。 */
.cogcName {
  display: block;
}

/* 行星项目一行排开：COGC / LM / WAR / ADM / SHY 最多五个，140px 列宽刚好放下。 */
.tagRow {
  display: flex;
  flex-wrap: nowrap;
  gap: 1px;
  justify-content: center;
}

.tag {
  padding: 0 2px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  border-radius: 2px;
  font-size: 9px;
  color: rgb(140, 152, 162);
}

.num {
  text-align: right;
}

/* .table th 的单类权重更高，居中类要带 .table 才压得住。 */
.table th.center,
.table td.center {
  text-align: center;
}

.table .plotsCol {
  width: 5%;
  min-width: 42px;
}

.table td.plotsCell {
  font-size: 10.5px;
}

.loadingHint {
  margin-left: 2px;
  color: rgb(112, 160, 214);
}

/* 保留完整项目名（农业 / 化工 / 土木…），靠窄列 + 自动换行压缩宽度。
   中间的点不加空格；列固定 48px（内容区≈36px，够放两/三个汉字），多项在单元格内折行。 */
.table .cogcCol {
  width: 16%;
  min-width: 120px;
  white-space: normal;
  overflow-wrap: anywhere;
  word-break: break-all;
  line-height: 1.2;
  font-size: 10.5px;
  text-align: center;
}

.table td.cogcCell {
  color: rgb(150, 170, 190);
  overflow: visible;
  text-overflow: clip;
}

.muted {
  color: rgb(120, 128, 134);
}

/* 主要资源 2×2：列宽由 th 的百分比决定，这里只负责让网格正常折行。 */
.table td.resCell {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  color: rgb(167, 176, 183);
}

.resGrid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  /* 上下两行留 3px，物料卡片不再贴在一起；列间距保持 4px。 */
  gap: 3px 4px;
}

.resSlot {
  display: flex;
  align-items: center;
  gap: 2px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.resSlot b {
  color: inherit;
  font-weight: 600;
}

/* 操作列固定 96px，不再吸收剩余宽度（否则右侧会多出一块空白）。 */
.table .actCol {
  width: 15%;
  min-width: 96px;
}

/* 操作按钮 2×2：两行、每行两个，整列宽度固定。 */
.table td.actions {
  width: 96px;
  min-width: 96px;
  max-width: 96px;
  padding: 1px 3px;
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
}

.actionGrid {
  display: grid;
  width: 96px;
  margin: 0 auto;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1px 2px;
}

.action {
  display: block;
  width: 100%;
  border: 1px solid transparent;
  border-radius: 2px;
  background: transparent;
  color: rgb(112, 160, 214);
  font: inherit;
  font-size: 10.5px;
  padding: 0 2px;
  margin: 0;
  cursor: pointer;
}

.row:hover .action {
  border-color: currentColor;
}

.action:hover {
  background: rgba(112, 160, 214, 0.16);
}

.empty {
  padding: 14px 8px;
  text-align: center;
  color: rgb(167, 176, 183);
}

.moreRow {
  display: flex;
  justify-content: center;
}
</style>
