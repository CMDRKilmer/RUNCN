<script setup lang="ts">
// 基地别名管理面板：列出玩家所有基地，
// 已设置别名的可在此修改或清除，未设置的可直接填写新别名。
// 同步支持为每基地配置产物 ticker 列表与供应链分组，供 XIT FLEET 产业链环线读取。
import { computed, reactive, ref } from 'vue';
import { userData } from '@src/store/user-data';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { getEntityNameFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { setBaseAlias, clearBaseAlias } from '@src/core/base-aliases';
import { setBaseProducts, clearBaseProducts, formatBaseProducts } from '@src/core/base-products';
import { setBaseGroups, clearBaseGroups, formatBaseGroups } from '@src/core/base-groups';
import { getPlanetBurn } from '@src/core/burn';
import PrunLink from '@src/components/PrunLink.vue';
import Tooltip from '@src/components/Tooltip.vue';
import SectionHeader from '@src/components/SectionHeader.vue';

interface BaseRow {
  siteId: string;
  naturalId: string;
  planetName: string;
  alias: string;
  products: string[];
  groups: string[];
}

const baseRows = computed<BaseRow[]>(() => {
  const allSites = sitesStore.all.value ?? [];
  const out: BaseRow[] = [];
  for (const site of allSites) {
    // AddressLine 的兜底变体（UnknownAddressLine）上 entity 是可选的，而内联箭头
    // 谓词没有类型守卫，收窄不掉这个变体，故逐级判空；取不到时由下方跳过该基地。
    const naturalId = site.address.lines.find(x => x.type === 'PLANET')?.entity?.naturalId;
    if (!naturalId) {
      continue;
    }
    out.push({
      siteId: site.siteId,
      naturalId,
      planetName: getEntityNameFromAddress(site.address) ?? naturalId,
      alias: userData.baseAliases[site.siteId] ?? '',
      products: userData.baseProducts[site.siteId] ?? [],
      groups: userData.baseGroups[site.siteId] ?? [],
    });
  }
  // 有别名的基地按别名排序；其余按 naturalId 排在末尾。
  out.sort((a, b) => {
    if (a.alias && b.alias) {
      return a.alias.toLowerCase().localeCompare(b.alias.toLowerCase());
    }
    if (a.alias) {
      return -1;
    }
    if (b.alias) {
      return 1;
    }
    return a.naturalId.localeCompare(b.naturalId);
  });
  return out;
});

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

// 有内容才渲染「清除」：原来每行一个红色按钮，30 行就是 30 个红块。
function hasContent(row: BaseRow): boolean {
  return row.alias.length > 0 || row.products.length > 0 || row.groups.length > 0;
}

// 两列的表头提示。产物列很容易被误解为「已填好」——占位来自 BURN 净产出，其中
// 还混着中间产品；分组列则是 XIT FLEET 环线的入口，光看列名看不出来。
const productsHint =
  '占位值是 XIT BURN 的净产出推测，没写进你的配置——中间产品的净产出也会列进来，' +
  '所以不一定都是这个基地真正的产物。点进来输入你认可的 ticker（逗号或空格分隔）：' +
  'XIT FLEET 环线只把这里写下的、且 BURN 里确有净产出的物料当作组内自产，自动装船也按这份清单装。';
const groupsHint =
  'XIT FLEET 的产业链环线按这个分组挑基地：在 FLEET 顶部选中某个分组，同分组的基地会一起进这条环线的' +
  '补给计算，组内自产的物料优先内部供给、不再外购，航线名也取这个分组名。' +
  '填分组名（如 CCD），不是产物 ticker；留空就不参与任何环线。';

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
  <SectionHeader>基地别名</SectionHeader>
  <div :class="$style.toolbar">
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
    <span :class="$style.search">
      <input
        v-model="query"
        type="text"
        autocomplete="off"
        spellcheck="false"
        placeholder="搜索基地 / 别名 / 产物"
        aria-label="搜索基地" />
    </span>
  </div>
  <table v-if="rows.length > 0" :class="$style.table">
    <!-- 列宽按比例：窄窗先压输入列，标签列与自然ID 不参与收缩。 -->
    <colgroup>
      <col style="width: 19%" />
      <col style="width: 27%" />
      <col style="width: 14%" />
      <col style="width: 30%" />
      <col style="width: 10%" />
    </colgroup>
    <thead>
      <tr>
        <th>别名</th>
        <th>
          产物
          <Tooltip position="bottom" :max-width="280" :tooltip="productsHint" />
        </th>
        <th>
          分组
          <Tooltip position="bottom" :max-width="280" :tooltip="groupsHint" />
        </th>
        <th>基地</th>
        <th />
      </tr>
    </thead>
    <tbody>
      <tr v-for="row in rows" :key="row.siteId">
        <td :class="$style.nameCell">
          <input
            :value="draftFor(row.siteId)"
            :class="$style.ghost"
            type="text"
            autocomplete="off"
            spellcheck="false"
            placeholder="+ 设别名"
            :aria-label="`${row.planetName} 的别名`"
            @input="onAliasInput(row.siteId, ($event.target as HTMLInputElement).value)"
            @blur="onAliasBlur(row.siteId)"
            @keydown.enter.prevent="onAliasEnter(row.siteId, $event)"
            @keydown.esc="onAliasEscape(row.siteId, $event)" />
        </td>
        <td>
          <input
            :value="productDraftFor(row.siteId)"
            :class="$style.ghost"
            type="text"
            autocomplete="off"
            spellcheck="false"
            :placeholder="productsPlaceholder(row.siteId)"
            :aria-label="`${row.planetName} 的产物 ticker`"
            title="逗号或空格分隔的 ticker 列表；环线提取最终产物时优先读取此处"
            @input="onProductsInput(row.siteId, ($event.target as HTMLInputElement).value)"
            @blur="onProductsBlur(row.siteId)"
            @keydown.enter.prevent="onProductsEnter(row.siteId, $event)"
            @keydown.esc="onProductsEscape(row.siteId, $event)" />
        </td>
        <td>
          <input
            :value="groupDraftFor(row.siteId)"
            :class="$style.ghost"
            type="text"
            autocomplete="off"
            spellcheck="false"
            placeholder="+ 分组"
            :aria-label="`${row.planetName} 的供应链分组`"
            title="逗号或空格分隔的分组名；产业链环线按分组载入基地"
            @input="onGroupsInput(row.siteId, ($event.target as HTMLInputElement).value)"
            @blur="onGroupsBlur(row.siteId)"
            @keydown.enter.prevent="onGroupsEnter(row.siteId, $event)"
            @keydown.esc="onGroupsEscape(row.siteId, $event)" />
        </td>
        <!-- 「基地」与「星球标识符」并成一列：主行星球名，次行自然ID（BS 入口）。
             自然ID 不参与收缩，窄窗先截星球名。 -->
        <td :class="$style.placeCell">
          <span :class="$style.planetName" :title="row.planetName">{{ row.planetName }}</span>
          <span :class="$style.naturalId"
            ><PrunLink :command="`BS ${row.naturalId}`">{{ row.naturalId }}</PrunLink></span
          >
        </td>
        <td :class="$style.actionCell">
          <button
            v-if="hasContent(row)"
            type="button"
            :class="$style.clear"
            :title="`清除 ${row.alias || row.planetName} 的别名 / 产物 / 分组`"
            :aria-label="`清除 ${row.planetName} 的别名、产物与分组`"
            @mousedown.prevent
            @click="onClear(row.siteId)">
            清除
          </button>
        </td>
      </tr>
    </tbody>
  </table>
  <div v-else-if="baseRows.length === 0" :class="$style.empty">
    还没有任何基地。先建一个基地再来设置别名。
  </div>
  <div v-else :class="$style.empty"
    >没有匹配的基地（<button :class="$style.linkBtn" @click="resetFilters">清除筛选</button>）</div
  >
</template>

<style module>
.empty {
  padding: 10px;
  color: #888;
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

/* ── 头部：三段计数 + 「只看未设」+ 搜索 ── */
.toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 2px 0 6px;
}

/* 中性灰底/灰边：主题引擎不会把中性色当「彩色背景」重写，深/浅主题都稳。 */
.badge {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  font-size: 11.5px;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 8px;
  border: 1px solid rgba(128, 128, 128, 0.3);
  background: rgba(128, 128, 128, 0.1);
  color: inherit;
  opacity: 0.9;
  white-space: nowrap;
}

.chip {
  display: inline-flex;
  align-items: baseline;
  gap: 3px;
  font: inherit;
  font-size: 11.5px;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 8px;
  border: 1px solid rgba(128, 128, 128, 0.3);
  background: transparent;
  color: inherit;
  opacity: 0.7;
  cursor: pointer;
  white-space: nowrap;
}

.chip:hover {
  opacity: 1;
  background: rgba(128, 128, 128, 0.12);
}

.chipOn {
  opacity: 1;
  background: rgba(128, 128, 128, 0.22);
  border-color: rgba(128, 128, 128, 0.55);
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
  display: flex;
  align-items: center;
  min-width: 132px;
  flex: 1 1 132px;
  max-width: 260px;
  border: 1px solid rgba(128, 128, 128, 0.3);
  border-radius: 2px;
  background: rgba(128, 128, 128, 0.06);
  padding: 0 6px;
}

/* 键盘 Tab 到搜索框时要有可见焦点：input 自己的 outline / 边框都被清掉了，
   焦点样式只能由外层容器给（与 .ghost:focus 同一套颜色）。 */
.search:focus-within {
  --rp-cc-control-bg: rgba(128, 128, 128, 0.14);
  --rp-cc-border-default: rgba(112, 160, 214, 0.9);
  border-color: rgba(112, 160, 214, 0.9);
  outline: 1px solid rgba(112, 160, 214, 0.55);
  outline-offset: 1px;
}

.search input {
  width: 100%;
  min-width: 0;
  border: 0;
  outline: none;
  background: transparent;
  color: inherit;
  padding: 2px 0;
  font: inherit;
  font-size: 12px;
}

/* ── 表格：列宽按比例，窄窗先压输入列 ── */
.table {
  width: 100%;
  table-layout: fixed;
}

.table th {
  white-space: nowrap;
  font-weight: 400;
  padding: 2px 4px;
  font-size: 12px;
}

.table td {
  padding: 1px 4px;
  vertical-align: middle;
}

.table tbody tr:hover td {
  background: rgba(128, 128, 128, 0.07);
}

/* 幽灵输入框：平时就是文字，hover / 聚焦才出现细框和淡底。
   主题皮肤会给所有 input 上白底＋边框（`… :is(input…) { background-color:
   var(--rp-cc-control-bg) !important }`），权重压不过。这里不去比权重，直接在元素上
   把这两个变量指向透明——皮肤规则照旧命中，只是解析出来是透明的。 */
.ghost {
  width: 100%;
  box-sizing: border-box;
  padding: 1px 5px;
  font: inherit;
  font-size: 12.5px;
  line-height: 1.35;
  color: inherit;
  --rp-cc-control-bg: transparent;
  --rp-cc-border-default: transparent;
  border: 1px solid transparent;
  border-radius: 2px;
  text-overflow: ellipsis;
}

.ghost:hover {
  --rp-cc-control-bg: rgba(128, 128, 128, 0.1);
  --rp-cc-border-default: rgba(128, 128, 128, 0.4);
  border-color: rgba(128, 128, 128, 0.4);
}

.ghost:focus {
  --rp-cc-control-bg: rgba(128, 128, 128, 0.14);
  --rp-cc-border-default: rgba(112, 160, 214, 0.9);
  border-color: rgba(112, 160, 214, 0.9);
  outline: none;
}

/* 搜索框的边框由外层容器负责，里面的 input 不要再叠一层。 */
.search input {
  --rp-cc-control-bg: transparent;
  --rp-cc-border-default: transparent;
  border: 0;
}

.nameCell .ghost {
  font-weight: 600;
}

/* ── 基地 + 自然ID（原来分两列） ── */
.placeCell {
  padding: 1px 4px 1px 6px;
}

.planetName {
  display: block;
  font-size: 12.5px;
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
  opacity: 0.62;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ── 清除：写成「清除」两个字，而不是 ✕ ──
   ✕ 读起来像「删掉这一行」，实际只清空这一行的别名 / 产物 / 分组；
   颜色沿用游戏危险色（与原「清除」按钮一致），平时淡显、hover 才提亮。 */
.actionCell {
  text-align: right;
  padding-right: 2px;
}

.clear {
  border: 0;
  background: transparent;
  cursor: pointer;
  font: inherit;
  font-size: 11px;
  line-height: 1.2;
  padding: 1px 3px;
  border-radius: 2px;
  white-space: nowrap;
  color: var(--rp-skin-danger, #b03a3a);
  opacity: 0.55;
}

.table tr:hover .clear,
.clear:focus-visible {
  opacity: 1;
}

.clear:hover {
  background: rgba(192, 57, 43, 0.14);
}
</style>
