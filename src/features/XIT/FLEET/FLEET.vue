<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunButton from '@src/components/PrunButton.vue';
import Tooltip from '@src/components/Tooltip.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import SearchInput from '@src/components/forms/SearchInput.vue';
import PlanetRow from '@src/features/XIT/FLEET/PlanetRow.vue';
import InventoryView from '@src/features/XIT/FLEET/InventoryView.vue';
import ChainView from '@src/features/XIT/FLEET/ChainView.vue';
import type { ChainPlannerBase } from '@src/features/XIT/FLEET/chain-types';
import { useNativeRouteGeneration } from '@src/features/XIT/FLEET/use-native-route-generation';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { getBaseStorageAnalysis } from '@src/core/storage-analysis';
import type { BaseStorageAnalysis } from '@src/core/storage-analysis';
import { comparePlanets } from '@src/core/game-lookups';
import { useTileState } from '@src/store/user-data-tiles';
import { getPlanetBurn, getResupplyDays } from '@src/core/burn';
import { countDays } from '@src/features/XIT/BURN/utils';
import { setBufferSize } from '@src/infrastructure/prun-ui/buffers';
import { vDraggable } from 'vue-draggable-plus';
import { grip } from '@src/components/grip';
import GripHeaderCell from '@src/components/grip/GripHeaderCell.vue';
import { useTile } from '@src/hooks/use-tile';
import fa from '@src/utils/font-awesome.module.css';
import { DispatchBaseConfig, combinedBaseBill, getShipsAtCX } from '@src/features/XIT/FLEET/utils';
import { fillInventoryDays, getSuppliesCap } from '@src/features/XIT/FLEET/supplies-cap';

interface BaseEntry {
  siteId: string;
  naturalId: string;
  planetName: string;
  site: PrunApi.Site;
  storeId: string;
}

// 加油不在 FLEET 处理：XIT TRIGGER 面板已提供独立的自动加油触发器，
// 重复加油会让仓库循环抽料。故 FLEET 不再保留 refuel 配置与包动作。

const tile = useTile();
const panesEl = ref<HTMLElement | null>(null);

// Mode
type ViewMode = 'plan' | 'inventory' | 'chain';
const viewMode = useTileState<ViewMode>('viewMode', 'plan');
const routeGeneration = useNativeRouteGeneration();

// Plan mode state
const baseConfigs = useTileState<Record<string, DispatchBaseConfig>>('baseConfigs', {});
const savedPlanCxBuy = useTileState<boolean | undefined>('planCxBuy', undefined);
const planCxBuy = computed({
  get: () =>
    savedPlanCxBuy.value ??
    Object.values(baseConfigs.value).every(config => config.cxBuy !== false),
  set: enabled => {
    savedPlanCxBuy.value = enabled;
  },
});
const baseOrder = useTileState<string[]>('baseOrder', []);
// 默认按列头排序；用户拖过行之后只认手动顺序，再点列头又回到自动排序。
// 没有这个开关时 baseOrder（拖拽 / 飞船分组写入）会永久覆盖列排序。
const manualOrder = useTileState<boolean>('manualOrder', false);
const orderedIds = ref<string[]>([]);
// 全局「填满库存」：按仓储安全上限补满。
const fillInventory = useTileState<boolean>('fillInventory', false);

// Column visibility。「消耗」列常驻且可排序，因此不提供开关；
// 「维修」开关同时控制 维修 / 维护 / 提前 三列。
const showProd = useTileState('showProd', true);
const showRepair = useTileState('showRepair', true);
const showInv = useTileState('showInv', true);
const showFill = useTileState('showFill', true);

// Sort：只有「消耗」列可排序（按剩余天数），点表头切换升/降序。
// 「维护」列是普通表头，不再有排序按钮，也不参与排序。
type SortDirection = 'asc' | 'desc';
const sortDirection = useTileState<SortDirection>('sortDirection', 'asc');
const planetFilter = ref('');

function toggleBurnSort() {
  sortDirection.value = sortDirection.value === 'asc' ? 'desc' : 'asc';
  // 点列头即要求按这一列重排，放弃手动拖拽 / 飞船分组固化的顺序。
  manualOrder.value = false;
  baseOrder.value = [];
}

function createBaseConfig(naturalId: string): DispatchBaseConfig {
  return {
    resupply: true,
    repair: false,
    days: getResupplyDays(naturalId) ?? 10,
    repAdvance: 'now',
    consumablesOnly: true,
    includeConsumables: true,
    cxBuy: true,
  };
}

// 计划口径：忽略已下线的每基地物资开关（材料全量参与），采购跟随顶部「CX 购买」。
function basePlanConfig(config: DispatchBaseConfig): DispatchBaseConfig {
  return {
    ...config,
    consumablesOnly: true,
    includeConsumables: true,
    cxBuy: planCxBuy.value,
  };
}

// 「填满库存」开启时按本基地仓储上限补满，关闭时保留每基地手填天数。
function planConfig(config: DispatchBaseConfig, site: PrunApi.Site): DispatchBaseConfig {
  const base = basePlanConfig(config);
  if (!fillInventory.value) {
    return base;
  }
  return { ...base, days: fillInventoryDays(getSuppliesCap(site), config.days) };
}

function burnDaysRemaining(siteId: string) {
  const burn = getPlanetBurn(siteId);
  return burn ? countDays(burn.burn) : Infinity;
}

const bases = computed<BaseEntry[] | undefined>(() => {
  const sites = sitesStore.all.value;
  if (!sites) {
    return undefined;
  }

  return sites
    .map(site => {
      const naturalId = getEntityNaturalIdFromAddress(site.address) ?? '';
      const baseStore = storagesStore.getByAddressableId(site.siteId)?.[0];
      return {
        siteId: site.siteId,
        naturalId,
        planetName: getEntityNameFromAddress(site.address) ?? '',
        site,
        storeId: baseStore?.id ?? '',
      };
    })
    .filter(x => x.naturalId);
});

// Storage analyses for expandable detail
const baseAnalyses = computed<Map<string, BaseStorageAnalysis> | undefined>(() => {
  const sites = sitesStore.all.value;
  if (!sites) {
    return undefined;
  }
  const map = new Map<string, BaseStorageAnalysis>();
  for (const site of sites) {
    const analysis = getBaseStorageAnalysis(site);
    if (analysis) {
      map.set(analysis.naturalId, analysis);
    }
  }
  return map;
});

// Fill in configs for bases that do not have one yet.
// User data migrations normalize legacy configs.
watchEffect(() => {
  const list = bases.value;
  if (!list) {
    return;
  }
  let next = baseConfigs.value;
  let changed = false;
  for (const base of list) {
    if (next[base.naturalId] === undefined) {
      if (!changed) {
        next = { ...next };
        changed = true;
      }
      next[base.naturalId] = createBaseConfig(base.naturalId);
    }
  }
  if (changed) {
    baseConfigs.value = next;
  }
});

// Bases paired with their configs; configs are filled by the watcher above.
const rows = computed(() =>
  (bases.value ?? [])
    .map(base => ({ base, config: baseConfigs.value[base.naturalId] }))
    .filter(x => x.config !== undefined),
);

// 产业链环线模式的基地输入（天数等配置沿用规划模式的 baseConfigs）。
const chainBases = computed<ChainPlannerBase[]>(() =>
  rows.value.map(({ base, config }) => ({
    siteId: base.siteId,
    naturalId: base.naturalId,
    planetName: base.planetName,
    site: base.site,
    config: planConfig(config, base.site),
  })),
);

// Filtered and sorted rows
const filteredRows = computed(() => {
  let result = rows.value;

  const filter = planetFilter.value.trim().toUpperCase();
  if (filter) {
    result = result.filter(
      x =>
        x.base.naturalId.toUpperCase().includes(filter) ||
        x.base.planetName.toUpperCase().includes(filter),
    );
  }

  const dir = sortDirection.value === 'asc' ? 1 : -1;
  return [...result].sort((a, b) => {
    const daysA = burnDaysRemaining(a.base.siteId);
    const daysB = burnDaysRemaining(b.base.siteId);
    if (daysA !== daysB) {
      // 两边都是 Infinity 时做减法会得到 NaN，比较器失效等于没排序。
      return (daysA < daysB ? -1 : 1) * dir;
    }
    return comparePlanets(a.base.naturalId, b.base.naturalId) * dir;
  });
});

const filteredNaturalIds = computed(() => new Set(filteredRows.value.map(x => x.base.naturalId)));

// Size the window body to content width after the first data render.
const stopWidthWatch = watch(
  [() => filteredRows.value.length, panesEl],
  async ([length, panes]) => {
    if (length === 0 || !panes) {
      return;
    }
    stopWidthWatch();
    await nextTick();
    const windowEl = tile.frame.closest(`.${C.Window.window}`) as HTMLElement | null;
    const bodyEl = windowEl ? (_$(windowEl, C.Window.body) as HTMLElement | null) : null;
    if (!bodyEl) {
      return;
    }
    let contentWidth = 0;
    for (const child of Array.from(panes.children)) {
      contentWidth += (child as HTMLElement).offsetWidth;
    }
    if (panes.scrollWidth > panes.clientWidth) {
      contentWidth = panes.scrollWidth;
    }
    const chrome = bodyEl.offsetWidth - panes.clientWidth;
    const width = Math.min(contentWidth + chrome, window.innerWidth - 60);
    const parsedHeight = parseInt(bodyEl.style.height, 10);
    const height = isNaN(parsedHeight) ? 500 : parsedHeight;
    setBufferSize(tile.id, width, height);
  },
);

const rowById = computed(() => {
  const map = new Map<string, { base: BaseEntry; config: DispatchBaseConfig }>();
  for (const row of rows.value) {
    map.set(row.base.naturalId, { base: row.base, config: row.config! });
  }
  return map;
});

// Per-base resupply+repair bill.
const billByBase = computed(() => {
  const map = new Map<string, Record<string, number>>();
  for (const { base, config } of rows.value) {
    if (!config.resupply && !config.repair) {
      continue;
    }
    const bill = combinedBaseBill(base.naturalId, planConfig(config, base.site), base.site);
    if (bill) {
      map.set(base.naturalId, bill);
    }
  }
  return map;
});

// Keep orderedIds in sync with the active ordering mode.
// 自动模式：行序就是 filteredRows 的列排序结果，点列头 / 天数变化都会即时反映。
// 手动模式：baseOrder 里的排前面，其余缺失基地沿用 filteredRows 的顺序补在后面。
watchEffect(() => {
  const list = filteredRows.value;
  const ids = list.map(x => x.base.naturalId);
  let next: string[];
  if (!manualOrder.value) {
    next = ids;
  } else {
    const present = new Set(ids);
    const ordered = baseOrder.value.filter(id => present.has(id));
    const orderedSet = new Set(ordered);
    const remaining = ids.filter(id => !orderedSet.has(id));
    next = [...ordered, ...remaining];
  }
  if (next.length !== orderedIds.value.length || next.some((id, i) => id !== orderedIds.value[i])) {
    orderedIds.value = next;
  }
});

const dragOptions = {
  ...grip.draggable,
  onEnd: (evt: unknown) => {
    grip.draggable.onEnd?.(evt as never);
    manualOrder.value = true;
    baseOrder.value = [...orderedIds.value];
  },
};

const dragBinding = [orderedIds, dragOptions];

const cxShips = computed(() => getShipsAtCX() ?? []);

// 每行实际使用的计划天数。
const rowPlannedDays = computed(() => {
  const map = new Map<string, number>();
  for (const { base, config } of rows.value) {
    map.set(base.naturalId, planConfig(config, base.site).days);
  }
  return map;
});

function reset() {
  baseConfigs.value = {};
  planCxBuy.value = true;
  fillInventory.value = false;
  baseOrder.value = [];
  manualOrder.value = false;
}
</script>

<template>
  <div :class="$style.layout">
    <!-- 顶部工具栏分两行：第一行是视图模式、列开关与操作按钮（右上按钮位置不变）；
         第二行放采购与填满库存开关。 -->
    <div :class="[C.ComExOrdersPanel.filter, $style.filterBar]">
      <div :class="$style.filterRow">
        <RadioItem
          :model-value="viewMode === 'plan'"
          horizontal
          @update:model-value="viewMode = 'plan'">
          基地规划
        </RadioItem>
        <RadioItem
          :model-value="viewMode === 'inventory'"
          horizontal
          @update:model-value="viewMode = 'inventory'">
          库存总览
        </RadioItem>
        <RadioItem
          :model-value="viewMode === 'chain'"
          horizontal
          @update:model-value="viewMode = 'chain'">
          产业链环线
        </RadioItem>
        <template v-if="viewMode === 'plan'">
          <div :class="$style.separator" />
          <RadioItem v-model="showProd" horizontal>生产</RadioItem>
          <RadioItem v-model="showRepair" horizontal>维修</RadioItem>
          <RadioItem v-model="showInv" horizontal>库存</RadioItem>
          <RadioItem v-model="showFill" horizontal>填满</RadioItem>
          <div :class="$style.searchContainer">
            <SearchInput v-model="planetFilter" placeholder="搜索基地" />
            <PrunButton
              v-if="planetFilter"
              dark
              :class="[fa.solid, $style.clearButton]"
              @click="planetFilter = ''">
              {{ '' }}
            </PrunButton>
          </div>
          <div :class="$style.spacer" />
          <PrunButton dark @click="reset">重置</PrunButton>
        </template>
      </div>
      <div v-if="viewMode === 'plan'" :class="$style.filterRow">
        <RadioItem v-model="planCxBuy" horizontal>CX 购买</RadioItem>
        <Tooltip
          no-icon
          position="top"
          tooltip="开启后各基地按仓储安全上限补满库存；关闭时沿用每基地手填天数。">
          <RadioItem v-model="fillInventory" horizontal>填满库存</RadioItem>
        </Tooltip>
      </div>
    </div>

    <!-- Inventory mode -->
    <InventoryView v-if="viewMode === 'inventory'" />

    <!-- Chain loop mode -->
    <ChainView
      v-else-if="viewMode === 'chain'"
      :ships="cxShips"
      :bases="chainBases"
      :route-generation="routeGeneration" />

    <!-- Plan mode -->
    <template v-else>
      <LoadingSpinner v-if="bases === undefined" />
      <div v-else ref="panesEl" :class="$style.panes">
        <div :class="$style.left">
          <table :class="$style.table">
            <thead>
              <tr>
                <GripHeaderCell />
                <th :class="[$style.narrowCol, $style.centered]">星球</th>
                <th :class="[$style.narrowCol, $style.centered]">补给</th>
                <th :class="[$style.narrowCol, $style.centered]">天数</th>
                <th
                  :class="[$style.narrowCol, $style.centered, $style.sortable]"
                  @click="toggleBurnSort()">
                  消耗
                  <span :class="$style.sortActive">{{ sortDirection === 'asc' ? '▲' : '▼' }}</span>
                </th>
                <th v-if="showProd" :class="[$style.narrowCol, $style.centered]">生产</th>
                <th v-if="showRepair" :class="[$style.narrowCol, $style.centered]">维修</th>
                <th v-if="showRepair" :class="[$style.narrowCol, $style.centered]">维护</th>
                <th v-if="showRepair" :class="[$style.narrowCol, $style.centered]">提前</th>
                <th :class="[$style.narrowCol, $style.centered]">装载</th>
                <th v-if="showFill" :class="[$style.narrowCol, $style.centered]">填满</th>
                <th v-if="showInv" :class="$style.invHeaderCol">库存</th>
              </tr>
            </thead>
            <tbody v-draggable="dragBinding">
              <template v-for="id in orderedIds" :key="id">
                <PlanetRow
                  v-if="filteredNaturalIds.has(id) && rowById.get(id)"
                  :site-id="rowById.get(id)!.base.siteId"
                  :natural-id="rowById.get(id)!.base.naturalId"
                  :config="rowById.get(id)!.config"
                  :bill="billByBase.get(id)"
                  :store-id="rowById.get(id)!.base.storeId"
                  :analysis="baseAnalyses?.get(rowById.get(id)!.base.naturalId)"
                  :show-prod="showProd"
                  :show-repair="showRepair"
                  :show-inv="showInv"
                  :show-fill="showFill"
                  :fill-inventory="fillInventory"
                  :effective-days="rowPlannedDays.get(id)" />
              </template>
            </tbody>
          </table>
        </div>
      </div>
    </template>
  </div>
</template>

<style module>
.layout {
  display: flex;
  flex-direction: column;
  box-sizing: border-box;
  width: 100%;
  height: 100%;
  /* 窗口高度固定：不随内容变高，也不在根上产生内层滚动条；
     各模式（基地规划/库存/环线）的列表区自行在剩余高度内滚动。 */
  overflow: hidden;
}

.spacer {
  flex: 1;
}

/* 顶部工具栏固定两行；右上「重置」仍由 .spacer 推在第一行最右。 */
.filterBar {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  flex-wrap: nowrap;
  gap: 2px;
}

.filterRow {
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 3px;
  width: 100%;
  min-width: 0;
}

.separator {
  width: 1px;
  align-self: stretch;
  background-color: #2b485a;
  margin: 0 0.25rem;
}

.searchContainer {
  display: flex;
  align-items: center;
}

.searchContainer :global(input) {
  /* 原生 input 不继承父级字体，默认是 13.3px Arial；同排 RadioItem 是 11px，
     不写 font: inherit 会显得字偏大、字形也不一致。 */
  font: inherit;
  background-color: #42361d;
  border-width: 0 0 1px;
  border-bottom: 1px solid #8d6411;
  color: #cccccc;
  /* 左侧留白（放大镜位置）由 SearchInput 统一提供，这里只管右/上下。 */
  padding: 0 5px;
  width: 80px;
}

.searchContainer :global(input:focus) {
  outline: none;
}

.clearButton {
  display: flex;
  justify-content: center;
  align-items: center;
  margin-left: 2px;
  width: 18px;
  height: 18px;
  font-size: 11px;
}

.panes {
  display: flex;
  flex-direction: row;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  width: 100%;
  overflow: auto;
}

/* 细窄深色滚动条（游戏/项目风格） */
.panes {
  scrollbar-width: thin;
  scrollbar-color: rgb(61, 74, 84) rgb(26, 33, 38);
}

.panes::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.panes::-webkit-scrollbar-track {
  background: rgb(26, 33, 38);
}

.panes::-webkit-scrollbar-thumb {
  background: rgb(61, 74, 84);
  border-radius: 4px;
}

.panes::-webkit-scrollbar-thumb:hover {
  background: rgb(90, 105, 118);
}

.left {
  flex: 1 1 auto;
  min-width: 0;
}

.table {
  border-collapse: collapse;
}

.table thead tr {
  border-bottom: 1px solid #2b485a;
  box-sizing: border-box;
}

.narrowCol {
  width: 0;
  white-space: nowrap;
}

.centered {
  text-align: center;
}

.sortable {
  cursor: pointer;
  user-select: none;
}

.sortActive {
  color: rgb(171, 198, 128);
  font-weight: bold;
}

.invHeaderCol {
  width: 100%;
  white-space: nowrap;
}
</style>
