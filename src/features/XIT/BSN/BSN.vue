<script lang="ts">
// 模块级会话缓存：切换 FLEET 页签卸载/重建组件或多磁贴同时打开时，同一分组保持同色。
const GOLDEN_ANGLE = 137.508;
const groupHueBase = Math.random() * 360;
const groupHueCache = new Map<string, number>();

function groupHueFor(groupName: string): number {
  const key = groupName.trim().toLowerCase();
  const cached = groupHueCache.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const hue = (groupHueBase + groupHueCache.size * GOLDEN_ANGLE) % 360;
  groupHueCache.set(key, hue);
  return hue;
}
</script>

<script setup lang="ts">
// 基地管理面板：一张表把所有基地摊开，按分组分节。
//
// 每行可直接改别名 / 产物 / 分组，右侧四列是到四个交易所的跳数；
// 节头行给出「N 个基地 · 最远 X 跳」，已有分组可在这里重命名，
// 尚未分组的基地按 ≤ N 跳聚成「建议组合」，命名写入即成正式分组。
//
// 聚类、距离换算与分组读写在 ./jump-cluster，这里只管草稿、过滤与渲染。
import { computed, reactive, ref, watch } from 'vue';
import { userData } from '@src/store/user-data';
import { themeById } from '@src/features/basic/theme-registry';
import { setBaseAlias, clearBaseAlias } from '@src/core/base-aliases';
import { setBaseProducts, clearBaseProducts, formatBaseProducts } from '@src/core/base-products';
import { setBaseGroups, clearBaseGroups, formatBaseGroups } from '@src/core/base-groups';
import { getPlanetBurn } from '@src/core/burn';
import PrunLink from '@src/components/PrunLink.vue';
import SearchInput from '@src/components/forms/SearchInput.vue';
import Tooltip from '@src/components/Tooltip.vue';
import { vFloatingTip } from '@src/utils/floating-tooltip';
import {
  CX_CODES,
  bestCxJump,
  clusterByJumps,
  collectBases,
  cxJumpOf,
  describeNamedGroups,
  isValidGroupName,
  renameGroupTag,
  suggestDefaultName,
  writeClusterTag,
  type BaseEntry,
} from './jump-cluster';

const props = defineProps<{
  toolbarTarget?: HTMLElement | null;
}>();

const emit = defineEmits<{
  openChain: [groupName: string];
}>();

type BaseRow = BaseEntry;

/** 同一条航线允许的最大跳数：组内任意两座基地都不超过它。 */
const DEFAULT_LIMIT = 3;
// 沿用原 BSR 的 key，升级后用户已经调过的阈值不会丢。
const LIMIT_KEY = 'rp-bsr-jump-limit';

function loadLimit(): number {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(LIMIT_KEY);
  } catch {
    // 站点禁止持久化时 localStorage 会抛 SecurityError，回退到默认阈值。
    return DEFAULT_LIMIT;
  }
  const raw = Number(stored);
  return Number.isFinite(raw) && raw >= 1 && raw <= 8 ? raw : DEFAULT_LIMIT;
}

const limit = ref(loadLimit());
watch(limit, value => {
  const rounded = Math.round(value);
  const next = Math.min(8, Math.max(1, Number.isFinite(rounded) ? rounded : DEFAULT_LIMIT));
  if (next !== value) {
    limit.value = next;
    return;
  }
  try {
    localStorage.setItem(LIMIT_KEY, String(next));
  } catch {
    // 写不进去就保留内存中的阈值，不让异常中断组件。
  }
});

// collectBases 已按「有别名优先、其余按自然 ID」排好序；聚类按这个顺序贪心，结果才稳定。
const baseRows = computed<BaseRow[]>(() => collectBases());

const aliasedCount = computed(() => baseRows.value.filter(x => x.alias.length > 0).length);
const productsCount = computed(() => baseRows.value.filter(x => x.products.length > 0).length);
const groupsCount = computed(() => baseRows.value.filter(x => x.groups.length > 0).length);
// 「未设」只算别名：产物有 BURN 预读值当占位，分组本来就只给环线用。
const unsetCount = computed(() => baseRows.value.filter(x => x.alias.length === 0).length);

// 基地一多（实测 30 个）就得靠搜索定位；「只看未设」直接把还没起别名的几座捞出来。
// 两者都只是视图过滤，不改任何 userData 写入。
const query = ref('');
const onlyUnset = ref(false);
const rows = computed(() => {
  const keyword = query.value.trim().toLowerCase();
  return baseRows.value.filter(row => {
    if (onlyUnset.value && row.alias.length > 0) {
      return false;
    }
    if (keyword === '') {
      return true;
    }
    return [row.alias, row.products.join(' '), row.groups.join(' '), row.planetName, row.naturalId]
      .join(' ')
      .toLowerCase()
      .includes(keyword);
  });
});

/**
 * 节头行。三种节共用一套字段，模板只按 sectionKind 分支，
 * 免得在模板里对联合类型做嵌套收窄（vue-tsc 对嵌套判别不太稳）。
 */
interface SectionRow {
  kind: 'section';
  key: string;
  sectionKind: 'group' | 'suggest' | 'single';
  /** 已拼好的标题文案。 */
  title: string;
  /** 已有分组的名字，用于重命名；建议与落单节为空串。 */
  groupName: string;
  /** 组内最远跳数超过阈值。 */
  over: boolean;
  /** 完整成员（算最远跳数用），members 是过完搜索过滤后的可见成员。 */
  bases: BaseEntry[];
  members: BaseEntry[];
  /** 建议节在全部建议里的序号，用于默认名 R1/R2…；非建议节为 -1。 */
  suggestIndex: number;
}

// base 行带上所属节的 key：基地可同时属于多个分组，会出现在多节里，
// 行 key 必须用「节 key + siteId」才唯一（草稿仍按 siteId 共享）。
type TableRow =
  { kind: 'section'; section: SectionRow } | { kind: 'base'; base: BaseEntry; sectionKey: string };

/**
 * 行 key：把行类型和各部分分别编码，避免节头与基地行的 key 撞车。
 * 组名允许含冒号，基地 siteId 也可能和组名重合，简单拼字符串无法保证唯一。
 */
function rowKey(row: TableRow): string {
  return row.kind === 'section'
    ? JSON.stringify(['section', row.section.key])
    : JSON.stringify(['base', row.sectionKey, row.base.siteId]);
}

const namedGroups = computed(() => describeNamedGroups(baseRows.value, limit.value));

// 跟随当前主题明暗实时调整饱和度与明度：深色主题提亮、浅色主题降明降饱和，
// 并只用半透明 background-image 叠色与 inset box-shadow 竖条，不改文字色，
// 避免被自定义主题的 background-color/border-color !important 覆盖或与底色冲突。
const isDarkTheme = computed(() => {
  const def = themeById(userData.settings.theme);
  return def === undefined || def.mode === 'native' || def.dark === true;
});

function groupColorFor(groupName: string, alpha = 1): string {
  const h = groupHueFor(groupName);
  const s = isDarkTheme.value ? 62 : 48;
  const l = isDarkTheme.value ? 62 : 42;
  return alpha < 1 ? `hsl(${h} ${s}% ${l}% / ${alpha})` : `hsl(${h} ${s}% ${l}%)`;
}

function groupDotStyle(groupName: string) {
  const color = groupColorFor(groupName);
  return {
    backgroundImage: `linear-gradient(${color}, ${color})`,
  };
}

function sectionCellStyle(section: SectionRow) {
  if (section.sectionKind === 'group') {
    const accent = groupColorFor(section.groupName);
    const tint = groupColorFor(section.groupName, isDarkTheme.value ? 0.13 : 0.1);
    return {
      boxShadow: `inset 3px 0 0 ${accent}`,
      backgroundImage: `linear-gradient(${tint}, ${tint})`,
    };
  }
  if (section.sectionKind === 'suggest') {
    return {
      boxShadow: 'inset 3px 0 0 rgba(148, 163, 184, 0.5)',
    };
  }
  return undefined;
}

function memberAccentStyle(sectionKey: string) {
  if (sectionKey.startsWith('g:')) {
    const bar = groupColorFor(sectionKey.slice(2), isDarkTheme.value ? 0.62 : 0.58);
    return {
      boxShadow: `inset 3px 0 0 ${bar}`,
    };
  }
  return undefined;
}

/**
 * 拼表格行：已有分组 → 建议组合 → 未分组的落单基地，每节后面跟它的成员行。
 * 节的结构（成员、最远跳数）一律用全量算，只对「显示哪些成员」过一遍搜索过滤，
 * 否则搜一个关键词就会把「最远 N 跳」算成剩下一两座基地的距离。
 */
const tableRows = computed<TableRow[]>(() => {
  const visible = new Set(rows.value.map(x => x.siteId));
  const out: TableRow[] = [];

  for (const group of namedGroups.value) {
    const members = group.bases.filter(x => visible.has(x.siteId));
    if (members.length === 0) {
      continue;
    }
    out.push({
      kind: 'section',
      section: {
        kind: 'section',
        key: `g:${group.name}`,
        sectionKind: 'group',
        title: `${group.name} · ${group.bases.length} 个基地 · 最远 ${group.maxJumps ?? '?'} 跳`,
        groupName: group.name,
        over: group.over,
        bases: group.bases,
        members,
        suggestIndex: -1,
      },
    });
    for (const base of members) {
      out.push({ kind: 'base', base, sectionKey: `g:${group.name}` });
    }
  }

  const ungrouped = baseRows.value.filter(x => x.groups.length === 0);
  // 落单的（自己一组）先收集，最后合并成一个「未分组」节，
  // 否则四座互不相邻的基地会各自占一个节头，白占四行。
  const singles: BaseEntry[] = [];
  let suggestIndex = 0;
  for (const cluster of clusterByJumps(ungrouped, limit.value)) {
    if (cluster.bases.length === 1) {
      singles.push(...cluster.bases);
      continue;
    }
    const members = cluster.bases.filter(x => visible.has(x.siteId));
    if (members.length === 0) {
      continue;
    }
    out.push({
      kind: 'section',
      section: {
        kind: 'section',
        key: `s:${cluster.bases[0].siteId}`,
        sectionKind: 'suggest',
        title: `建议 ${suggestIndex + 1} · ${cluster.bases.length} 个基地 · 最远 ${cluster.maxJumps} 跳`,
        groupName: '',
        over: false,
        bases: cluster.bases,
        members,
        suggestIndex,
      },
    });
    suggestIndex++;
    for (const base of members) {
      out.push({ kind: 'base', base, sectionKey: `s:${cluster.bases[0].siteId}` });
    }
  }

  const singleMembers = singles.filter(x => visible.has(x.siteId));
  if (singleMembers.length > 0) {
    out.push({
      kind: 'section',
      section: {
        kind: 'section',
        key: 'u:singles',
        sectionKind: 'single',
        title: `未分组 · ${singles.length} 个基地 · 未形成建议组合`,
        groupName: '',
        over: false,
        bases: singles,
        members: singleMembers,
        suggestIndex: -1,
      },
    });
    for (const base of singleMembers) {
      out.push({ kind: 'base', base, sectionKey: 'u:singles' });
    }
  }
  return out;
});

/** 建议组的默认名 + 用户改过的名字。 */
const suggestDrafts = ref<Record<string, string>>({});
/** 已有分组的重命名草稿，key 是组名。 */
const renameDrafts = ref<Record<string, string>>({});
// 分组名含空格/逗号/顿号会被行编辑拆成多个组，拒绝写入并提示用户。
const groupNameError = ref('');

function rejectInvalidName(name: string): boolean {
  if (isValidGroupName(name)) {
    groupNameError.value = '';
    return false;
  }
  groupNameError.value = '分组名不能含空格、逗号或顿号';
  return true;
}

function suggestNameFor(section: SectionRow): string {
  const draft = suggestDrafts.value[section.key];
  if (draft !== undefined) {
    return draft;
  }
  return suggestDefaultName(
    namedGroups.value.map(x => x.name),
    section.suggestIndex,
  );
}

function setSuggestDraft(section: SectionRow, value: string) {
  suggestDrafts.value = { ...suggestDrafts.value, [section.key]: value };
}

function onWriteSuggestion(section: SectionRow) {
  const name = suggestNameFor(section);
  if (rejectInvalidName(name)) {
    return;
  }
  writeClusterTag(section.bases, name);
  const copy = { ...suggestDrafts.value };
  delete copy[section.key];
  suggestDrafts.value = copy;
}

function renameDraftFor(name: string): string {
  return renameDrafts.value[name] ?? '';
}

function setRenameDraft(name: string, value: string) {
  renameDrafts.value = { ...renameDrafts.value, [name]: value };
}

function commitRename(name: string) {
  const next = (renameDrafts.value[name] ?? '').trim();
  if (next === '' || rejectInvalidName(next)) {
    return;
  }
  renameGroupTag(baseRows.value, name, next);
  const copy = { ...renameDrafts.value };
  delete copy[name];
  renameDrafts.value = copy;
}

// 有内容才渲染「清除」：原来每行一个红色按钮，30 行就是 30 个红块。
function hasContent(row: BaseRow): boolean {
  return row.alias.length > 0 || row.products.length > 0 || row.groups.length > 0;
}

// 两列的表头提示。产物列很容易被误解为「已填好」——占位来自 BURN 净产出，其中
// 还混着中间产品；分组列则是 XIT FLEET 环线的入口，光看列名看不出来。
const productsHint =
  '该基地自产的物料 ticker，逗号或空格分隔。' +
  '灰字占位来自 XIT BURN 的净产出推算（含中间产品），未写入配置前仅供参考；' +
  'XIT FLEET 环线只把此处填写的物料算作组内自产，并据此装船。';
const groupsHint =
  '供应链分组名（如 CCD），逗号或空格分隔，留空表示不参与环线。' +
  'XIT FLEET 顶部选中某分组后，同组基地一并纳入该环线的补给计算，航线名取分组名。';
const jumpHint =
  '到 AI1 / CI1 / IC1 / NC1 四个交易所的最短跳数，取自星图（天然连接 + 在线网关）。加粗者为最近交易所。';
const limitHint = '同一条航线允许的最大跳数：组内任意两座基地都不超过它。修改立即生效。';

// 产物占位文案：BURN 预读产出 (output > 0) 的 ticker。
// 仅在产品列表未设置时使用，让玩家看见本基地产什么。
const burnProductTickers = computed<Map<string, string>>(() => {
  const map = new Map<string, string>();
  for (const row of baseRows.value) {
    const burn = getPlanetBurn(row.siteId);
    if (!burn) {
      continue;
    }
    const tickers: string[] = [];
    for (const [ticker, mat] of Object.entries(burn.burn)) {
      if (mat.output > 0) {
        tickers.push(ticker);
      }
    }
    map.set(row.siteId, tickers.join(','));
  }
  return map;
});

// 「≈」标出这是推测值，不是已输入的配置；没有净产出时退回「+ 产物」提示可以手填。
function productsPlaceholder(siteId: string): string {
  const guess = burnProductTickers.value.get(siteId);
  return guess ? `≈ ${guess}` : '+ 产物';
}

// 输入草稿：编辑期间只写本地草稿，不立即写回 userData，
// 避免每次按键触发 baseRows 重排导致列表跳动、输入框失焦。
const drafts = reactive<Record<string, string>>({});
const productDrafts = reactive<Record<string, string>>({});
const groupDrafts = reactive<Record<string, string>>({});

function draftFor(siteId: string): string {
  return drafts[siteId] ?? userData.baseAliases[siteId] ?? '';
}

function productDraftFor(siteId: string): string {
  if (productDrafts[siteId] !== undefined) {
    return productDrafts[siteId];
  }
  return formatBaseProducts(userData.baseProducts[siteId]);
}

function groupDraftFor(siteId: string): string {
  if (groupDrafts[siteId] !== undefined) {
    return groupDrafts[siteId];
  }
  return formatBaseGroups(userData.baseGroups[siteId]);
}

function onAliasInput(siteId: string, value: string) {
  drafts[siteId] = value;
}

function onProductsInput(siteId: string, value: string) {
  productDrafts[siteId] = value;
}

function onGroupsInput(siteId: string, value: string) {
  groupDrafts[siteId] = value;
}

function commitAlias(siteId: string) {
  const draft = drafts[siteId];
  if (draft === undefined) {
    return;
  }
  setBaseAlias(siteId, draft);
  delete drafts[siteId];
}

function commitProducts(siteId: string) {
  const draft = productDrafts[siteId];
  if (draft === undefined) {
    return;
  }
  const tickers = draft
    .split(/[,\s，、]+/)
    .map(x => x.trim())
    .filter(x => x.length > 0);
  setBaseProducts(siteId, tickers);
  delete productDrafts[siteId];
}

function commitGroups(siteId: string) {
  const draft = groupDrafts[siteId];
  if (draft === undefined) {
    return;
  }
  const groups = draft
    .split(/[,\s，、]+/)
    .map(x => x.trim())
    .filter(x => x.length > 0);
  setBaseGroups(siteId, groups);
  delete groupDrafts[siteId];
}

function onAliasBlur(siteId: string) {
  commitAlias(siteId);
}

function onProductsBlur(siteId: string) {
  commitProducts(siteId);
}

function onGroupsBlur(siteId: string) {
  commitGroups(siteId);
}

function onAliasEnter(siteId: string, event: KeyboardEvent) {
  commitAlias(siteId);
  (event.target as HTMLInputElement).blur();
}

function onProductsEnter(siteId: string, event: KeyboardEvent) {
  commitProducts(siteId);
  (event.target as HTMLInputElement).blur();
}

function onGroupsEnter(siteId: string, event: KeyboardEvent) {
  commitGroups(siteId);
  (event.target as HTMLInputElement).blur();
}

function onAliasEscape(siteId: string, event: KeyboardEvent) {
  delete drafts[siteId];
  (event.target as HTMLInputElement).blur();
}

function onProductsEscape(siteId: string, event: KeyboardEvent) {
  delete productDrafts[siteId];
  (event.target as HTMLInputElement).blur();
}

function onGroupsEscape(siteId: string, event: KeyboardEvent) {
  delete groupDrafts[siteId];
  (event.target as HTMLInputElement).blur();
}

function onClear(siteId: string) {
  delete drafts[siteId];
  delete productDrafts[siteId];
  delete groupDrafts[siteId];
  clearBaseAlias(siteId);
  clearBaseProducts(siteId);
  clearBaseGroups(siteId);
}

// 「只看未设」按下态用内联样式：主题引擎会把带色背景/边框按角色降饱和（浅色主题下
// 开/关几乎同色），只靠 class 分不出来。这里用 currentColor 的描边环 + 加粗 + ✓，
// 颜色全部跟随当前字色，深浅主题都成立；!important 是为了压过皮肤对 button 的重写。
const onlyUnsetOnStyle =
  'box-shadow: inset 0 0 0 1.5px currentColor !important;' +
  'background-color: rgba(128, 128, 128, 0.22) !important;' +
  'opacity: 1 !important;font-weight: 600 !important;';

// 过滤后一行都不剩时给一键复位，免得以为基地丢了。
function resetFilters() {
  query.value = '';
  onlyUnset.value = false;
}
</script>

<template>
  <div :class="$style.layout">
    <Teleport v-if="props.toolbarTarget" :to="props.toolbarTarget">
      <div :class="$style.fusedControls">
        <span :class="$style.badge">别名 {{ aliasedCount }}/{{ baseRows.length }}</span>
        <span :class="$style.badge">产物 {{ productsCount }}</span>
        <span :class="$style.badge">分组 {{ groupsCount }}</span>
        <button
          type="button"
          :class="[$style.chip, onlyUnset && $style.chipOn]"
          :style="onlyUnset ? onlyUnsetOnStyle : undefined"
          :aria-pressed="onlyUnset"
          @click="onlyUnset = !onlyUnset">
          <span :class="$style.chipMark" aria-hidden="true">{{ onlyUnset ? '✓' : '' }}</span>
          只看未设 {{ unsetCount }}
        </button>
        <label :class="$style.limit">
          ≤
          <input
            v-model.number="limit"
            type="number"
            min="1"
            max="8"
            step="1"
            :class="$style.limitInput" />
          跳
          <Tooltip position="bottom" :max-width="300" :tooltip="limitHint" />
        </label>
        <SearchInput
          v-model="query"
          :container-class="$style.search"
          :class="$style.searchField"
          placeholder="搜索基地 / 别名 / 产物 / 分组"
          aria-label="搜索基地" />
      </div>
    </Teleport>

    <div v-if="groupNameError" :class="$style.errorBar" role="alert">
      {{ groupNameError }}
    </div>

    <div :class="$style.scroll">
      <div v-if="tableRows.length > 0" :class="$style.card">
        <table :class="$style.table">
          <!-- 九列：前四列逐基地编辑，中间四列是到各交易所的跳数，最后一列是操作。
               列宽写死百分比，节头行与数据行共用一个 colgroup，边界天生对齐。 -->
          <colgroup>
            <col style="width: 17.5%" />
            <col style="width: 20.8%" />
            <col style="width: 17.5%" />
            <col style="width: 20.8%" />
            <col style="width: 4.375%" />
            <col style="width: 4.375%" />
            <col style="width: 4.375%" />
            <col style="width: 4.375%" />
            <col style="width: 6%" />
          </colgroup>
          <thead>
            <tr>
              <th>别名</th>
              <th>
                <span>产物</span>
                <Tooltip position="bottom" :max-width="280" :tooltip="productsHint" />
              </th>
              <th>
                <span>分组</span>
                <Tooltip position="bottom" :max-width="280" :tooltip="groupsHint" />
              </th>
              <th>基地</th>
              <th v-for="code in CX_CODES" :key="code" :class="$style.jumpHead">
                <span v-if="code === CX_CODES[0]" :class="$style.hintLeft">
                  <Tooltip position="bottom" :max-width="300" :tooltip="jumpHint" />
                </span>
                <span>{{ code }}</span>
              </th>
              <th />
            </tr>
          </thead>
          <tbody>
            <template v-for="row in tableRows" :key="rowKey(row)">
              <tr v-if="row.kind === 'section'">
                <td colspan="9" :class="$style.sectionCell" :style="sectionCellStyle(row.section)">
                  <div :class="$style.sectionInner">
                    <span
                      v-if="row.section.sectionKind === 'group'"
                      :class="$style.groupDot"
                      :style="groupDotStyle(row.section.groupName)"
                      aria-hidden="true" />
                    <span :class="[$style.sectionTitle, row.section.over && $style.sectionOver]">
                      {{ row.section.title }}{{ row.section.over ? '（超出阈值）' : '' }}
                    </span>
                    <template v-if="row.section.sectionKind === 'group'">
                      <input
                        :value="renameDraftFor(row.section.groupName)"
                        :class="$style.sectionInput"
                        type="text"
                        autocomplete="off"
                        spellcheck="false"
                        :placeholder="row.section.groupName"
                        :aria-label="`把 ${row.section.groupName} 重命名为`"
                        @input="
                          setRenameDraft(
                            row.section.groupName,
                            ($event.target as HTMLInputElement).value,
                          )
                        "
                        @keyup.enter="commitRename(row.section.groupName)" />
                      <button
                        type="button"
                        :class="$style.sectionBtn"
                        @click="commitRename(row.section.groupName)">
                        重命名
                      </button>
                      <button
                        type="button"
                        :class="[$style.sectionBtn, $style.sectionBtnPrimary]"
                        @click="emit('openChain', row.section.groupName)">
                        前往环线 →
                      </button>
                    </template>
                    <template v-else-if="row.section.sectionKind === 'suggest'">
                      <input
                        :value="suggestNameFor(row.section)"
                        :class="$style.sectionInput"
                        type="text"
                        autocomplete="off"
                        spellcheck="false"
                        :aria-label="`建议分组的名字`"
                        @input="
                          setSuggestDraft(row.section, ($event.target as HTMLInputElement).value)
                        " />
                      <button
                        type="button"
                        :class="$style.sectionBtn"
                        @click="onWriteSuggestion(row.section)">
                        写入分组
                      </button>
                    </template>
                  </div>
                </td>
              </tr>
              <tr v-else>
                <td :class="$style.nameCell" :style="memberAccentStyle(row.sectionKey)">
                  <input
                    :value="draftFor(row.base.siteId)"
                    :class="$style.ghost"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="+ 设别名"
                    :aria-label="`${row.base.planetName} 的别名`"
                    @input="
                      onAliasInput(row.base.siteId, ($event.target as HTMLInputElement).value)
                    "
                    @blur="onAliasBlur(row.base.siteId)"
                    @keydown.enter.prevent="onAliasEnter(row.base.siteId, $event)"
                    @keydown.esc="onAliasEscape(row.base.siteId, $event)" />
                </td>
                <td>
                  <input
                    :value="productDraftFor(row.base.siteId)"
                    :class="$style.ghost"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    :placeholder="productsPlaceholder(row.base.siteId)"
                    :aria-label="`${row.base.planetName} 的产物 ticker`"
                    @input="
                      onProductsInput(row.base.siteId, ($event.target as HTMLInputElement).value)
                    "
                    @blur="onProductsBlur(row.base.siteId)"
                    @keydown.enter.prevent="onProductsEnter(row.base.siteId, $event)"
                    @keydown.esc="onProductsEscape(row.base.siteId, $event)" />
                </td>
                <td>
                  <input
                    :value="groupDraftFor(row.base.siteId)"
                    :class="$style.ghost"
                    type="text"
                    autocomplete="off"
                    spellcheck="false"
                    placeholder="+ 分组"
                    :aria-label="`${row.base.planetName} 的供应链分组`"
                    @input="
                      onGroupsInput(row.base.siteId, ($event.target as HTMLInputElement).value)
                    "
                    @blur="onGroupsBlur(row.base.siteId)"
                    @keydown.enter.prevent="onGroupsEnter(row.base.siteId, $event)"
                    @keydown.esc="onGroupsEscape(row.base.siteId, $event)" />
                </td>
                <!-- 「基地」与「星球标识符」并成一列：主行星球名，次行自然ID（BS 入口）。
                     自然ID 不参与收缩，窄窗先截星球名。 -->
                <td :class="$style.placeCell">
                  <span v-floating-tip="row.base.planetName" :class="$style.planetName">{{
                    row.base.planetName
                  }}</span>
                  <span :class="$style.naturalId"
                    ><PrunLink :command="`BS ${row.base.naturalId}`">{{
                      row.base.naturalId
                    }}</PrunLink></span
                  >
                </td>
                <td
                  v-for="code in CX_CODES"
                  :key="code"
                  :class="[
                    $style.jump,
                    cxJumpOf(row.base, code) !== undefined &&
                    cxJumpOf(row.base, code) === bestCxJump(row.base)
                      ? $style.jumpBest
                      : undefined,
                  ]">
                  <span
                    v-if="
                      cxJumpOf(row.base, code) !== undefined &&
                      cxJumpOf(row.base, code) === bestCxJump(row.base)
                    "
                    :class="$style.jumpBestPill">
                    {{ cxJumpOf(row.base, code) }}
                  </span>
                  <template v-else>{{ cxJumpOf(row.base, code) ?? '–' }}</template>
                </td>
                <td :class="$style.actionCell">
                  <button
                    v-if="hasContent(row.base)"
                    v-floating-tip="
                      `清除 ${row.base.alias || row.base.planetName} 的别名 / 产物 / 分组`
                    "
                    type="button"
                    :class="$style.clear"
                    :aria-label="`清除 ${row.base.planetName} 的别名、产物与分组`"
                    @mousedown.prevent
                    @click="onClear(row.base.siteId)">
                    清除
                  </button>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
      <div v-else-if="baseRows.length === 0" :class="$style.empty">
        还没有任何基地。先建一个基地再来设置别名。
      </div>
      <div v-else :class="$style.empty">
        没有匹配的基地（<button type="button" :class="$style.linkBtn" @click="resetFilters"
          >清除筛选</button
        >）
      </div>
    </div>
  </div>
</template>

<style module>
.layout {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}

.scroll {
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  overflow: auto;
  padding: 8px;
  scrollbar-width: thin;
  scrollbar-color: rgba(148, 163, 184, 0.32) transparent;
}

.card {
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 7px;
  background: rgba(128, 128, 128, 0.04);
}

.errorBar {
  padding: 5px 10px;
  font-size: 11.5px;
  color: var(--rp-skin-warning, #e5a50a);
  background: rgba(240, 173, 78, 0.12);
  border-bottom: 1px solid rgba(240, 173, 78, 0.28);
}

.fusedControls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
}

.empty {
  padding: 16px;
  color: var(--rp-skin-muted, #8a9aa8);
  text-align: center;
}

.linkBtn {
  border: 0;
  background: transparent;
  color: inherit;
  text-decoration: underline;
  cursor: pointer;
  padding: 0;
  font: inherit;
}

/* 中性灰底/灰边：主题引擎不会把中性色当「彩色背景」重写，深/浅主题都稳。 */
.badge {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  font-size: 11px;
  line-height: 16px;
  padding: 1px 7px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(148, 163, 184, 0.1);
  color: inherit;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.26);
  background: transparent;
  color: inherit;
  opacity: 0.78;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background 0.14s ease,
    border-color 0.14s ease;
}

.chip:hover {
  opacity: 1;
  background: rgba(148, 163, 184, 0.12);
}

.chipOn {
  opacity: 1;
  background: rgba(148, 163, 184, 0.22);
  border-color: rgba(148, 163, 184, 0.55);
}

/* 固定宽度的勾选位：开/关切换时按钮宽度不跳。 */
.chipMark {
  display: inline-block;
  width: 11px;
  text-align: center;
  font-size: 10px;
  line-height: 1;
}

.search {
  margin-left: auto;
  min-width: 140px;
  flex: 1 1 160px;
  max-width: 240px;
}

.searchField {
  width: 100%;
  box-sizing: border-box;
  border: 1px solid rgba(148, 163, 184, 0.26);
  border-radius: 5px;
  background: rgba(128, 128, 128, 0.08);
  color: inherit;
  padding: 2px 7px;
  font: inherit;
  font-size: 11.5px;
  outline: none;
}

.searchField:focus {
  border-color: rgba(56, 189, 248, 0.8);
}

/* ── 表格：列宽按比例，窄窗先压输入列 ── */
.table {
  width: 100%;
  border-collapse: collapse;
  /* 跟着窗口伸缩：列宽全是百分比，窗口多宽表格就多宽。 */
  table-layout: fixed;
}

.table th {
  white-space: nowrap;
  font-weight: 600;
  padding: 6px 6px;
  font-size: 11px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(148, 163, 184, 0.08);
}

.table td {
  padding: 4px 6px;
  vertical-align: middle;
  border-bottom: 1px solid rgba(148, 163, 184, 0.12);
}

.table tbody tr:last-child td {
  border-bottom: 0;
}

.table tbody tr:hover td {
  background: rgba(148, 163, 184, 0.07);
}

/* 幽灵输入框：平时就是文字，hover / 聚焦才出现细框和淡底。
   主题皮肤会给所有 input 上白底＋边框（`… :is(input…) { background-color:
   var(--rp-cc-control-bg) !important }`），权重压不过。这里不去比权重，直接在元素上
   把这两个变量指向透明——皮肤规则照旧命中，只是解析出来是透明的。 */
.ghost {
  width: 100%;
  box-sizing: border-box;
  padding: 2px 6px;
  font: inherit;
  font-size: 12px;
  line-height: 1.35;
  color: inherit;
  --rp-cc-control-bg: transparent;
  --rp-cc-border-default: transparent;
  border: 1px solid transparent;
  border-radius: 5px;
  text-overflow: ellipsis;
}

.ghost:hover {
  --rp-cc-control-bg: rgba(148, 163, 184, 0.1);
  --rp-cc-border-default: rgba(148, 163, 184, 0.38);
  border-color: rgba(148, 163, 184, 0.38);
}

.ghost:focus {
  --rp-cc-control-bg: rgba(148, 163, 184, 0.14);
  --rp-cc-border-default: rgba(56, 189, 248, 0.85);
  border-color: rgba(56, 189, 248, 0.85);
  outline: none;
}

.nameCell .ghost {
  font-weight: 600;
}

/* ── 基地 + 自然ID（原来分两列） ── */
.placeCell {
  padding: 3px 6px;
}

.planetName {
  display: block;
  font-size: 12px;
  line-height: 1.25;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 自然ID 是 BS 入口，不能被挤掉：不收缩、不换行。 */
.naturalId {
  display: block;
  font-size: 10.5px;
  line-height: 1.2;
  opacity: 0.72;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.actionCell {
  text-align: right;
  padding-right: 6px;
}

.clear {
  border: 0;
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: 11px;
  line-height: 1.2;
  padding: 2px 5px;
  border-radius: 4px;
  white-space: nowrap;
  color: var(--rp-skin-danger, #d9534f);
  opacity: 0.6;
}

.table tr:hover .clear,
.clear:focus-visible {
  opacity: 1;
}

.clear:hover {
  background: rgba(217, 83, 79, 0.14);
}

/* ── 挨着搜索框的「≤ N 跳」 ── */
.limit {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 11px;
  opacity: 0.88;
  flex: 0 0 auto;
}

.limitInput {
  width: 38px;
  font-size: 11px;
  text-align: center;
  border-radius: 4px;
}

/* ── 节头行（已有分组 / 建议组合 / 未分组） ──
   用中性灰底，主题引擎不会把它当「彩色背景」降饱和，深浅主题都稳。 */
.table .sectionCell {
  padding: 5px 8px;
  background: rgba(148, 163, 184, 0.12);
}

.sectionInner {
  display: flex;
  align-items: center;
  gap: 6px;
}

.groupDot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: 0 0 auto;
}

.sectionTitle {
  /* 吃满整行，把输入框和按钮推到右端。 */
  flex: 1 1 auto;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.sectionOver {
  color: var(--rp-skin-warning, #e5a50a);
}

.sectionInput {
  flex: 0 0 88px;
  min-width: 0;
  font-size: 11px;
  border-radius: 4px;
}

.sectionBtn {
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  padding: 2px 8px;
  border-radius: 5px;
  border: 1px solid rgba(148, 163, 184, 0.28);
  background: rgba(148, 163, 184, 0.1);
  color: inherit;
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
  white-space: nowrap;
}

.sectionBtn:hover {
  background: rgba(148, 163, 184, 0.2);
  border-color: rgba(148, 163, 184, 0.45);
}

.sectionBtnPrimary {
  background: rgba(56, 189, 248, 0.18);
  border-color: rgba(56, 189, 248, 0.5);
  color: var(--rp-color-accent-primary, #38bdf8);
  font-weight: 600;
}

.sectionBtnPrimary:hover {
  background: rgba(56, 189, 248, 0.28);
  border-color: rgba(56, 189, 248, 0.72);
}

/* ── 跳数列：右对齐 + 等宽数字，最近交易所胶囊高亮 ── */
.table .jumpHead {
  position: relative;
  text-align: right;
}

/* 跳数的说明图标挂在 AI1 列左边界外侧：放进列里会把 AI1 挤得和 CI1/IC1/NC1 不齐。 */
.hintLeft {
  position: absolute;
  right: 100%;
  top: 5px;
  line-height: 1;
}

.table .jump {
  text-align: right;
  font-variant-numeric: tabular-nums;
  opacity: 0.65;
}

.jumpBest {
  opacity: 1;
}

.jumpBestPill {
  display: inline-block;
  padding: 0 5px;
  border-radius: 999px;
  font-weight: 600;
  background: rgba(56, 189, 248, 0.16);
  color: var(--rp-color-accent-primary, #38bdf8);
}
</style>
