<script setup lang="ts">
import { useId } from 'vue';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunButton from '@src/components/PrunButton.vue';
import SearchInput from '@src/components/forms/SearchInput.vue';
import BSN from '@src/features/XIT/BSN/BSN.vue';
import PlanetRow from '@src/features/XIT/FLEET/PlanetRow.vue';
import InventoryView from '@src/features/XIT/FLEET/InventoryView.vue';
import ChainView from '@src/features/XIT/FLEET/ChainView.vue';
import type { ChainPlannerBase } from '@src/features/XIT/FLEET/chain-types';
import { liveNativeRoutes } from '@src/features/XIT/FLEET/native-route-live';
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
import { useXitCommand } from '@src/hooks/use-xit-command';
import fa from '@src/utils/font-awesome.module.css';
import { DispatchBaseConfig, combinedBaseBill, getShipsAtCX } from '@src/features/XIT/FLEET/utils';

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
const xitCommand = useXitCommand().toUpperCase();
const tabIdPrefix = useId();
const panesEl = ref<HTMLElement | null>(null);
const toolbarEl = ref<HTMLElement | null>(null);

// Mode：XIT BSN / BASEALIAS 打开时默认落在「基地配置」页签；
// 同一磁贴切换命令（如从 XIT BSN 改为 XIT FLEET）时重置为新命令的默认页签。
type ViewMode = 'plan' | 'chain' | 'inventory' | 'bsn';
const defaultViewMode: ViewMode =
  xitCommand === 'BSN' || xitCommand === 'BASEALIAS' ? 'bsn' : 'plan';
const viewMode = useTileState<ViewMode>('viewMode', defaultViewMode);
const lastXitCommand = useTileState<string | undefined>('lastXitCommand', undefined);
if (lastXitCommand.value !== xitCommand) {
  lastXitCommand.value = xitCommand;
  viewMode.value = defaultViewMode;
}
const routeGeneration = useNativeRouteGeneration();
const requestedChainGroup = ref<string | undefined>(undefined);

const runningRouteCount = computed(
  () => liveNativeRoutes.value.length + (routeGeneration.active.value !== undefined ? 1 : 0),
);

function openChainForGroup(groupName: string) {
  requestedChainGroup.value = groupName;
  viewMode.value = 'chain';
}

// Plan mode state
const baseConfigs = useTileState<Record<string, DispatchBaseConfig>>('baseConfigs', {});
const baseOrder = useTileState<string[]>('baseOrder', []);
// 默认按列头排序；用户拖过行之后只认手动顺序，再点列头又回到自动排序。
// 没有这个开关时 baseOrder（拖拽写入）会永久覆盖列排序。
const manualOrder = useTileState<boolean>('manualOrder', false);
const orderedIds = ref<string[]>([]);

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
  // 点列头即要求按这一列重排，放弃手动拖拽固化的顺序。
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

// 计划口径：忽略已下线的每基地物资开关（材料全量参与），采购按 CX 购买。
function planConfig(config: DispatchBaseConfig): DispatchBaseConfig {
  return {
    ...config,
    consumablesOnly: true,
    includeConsumables: true,
    cxBuy: true,
  };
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
    config: planConfig(config),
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
    const bill = combinedBaseBill(base.naturalId, planConfig(config), base.site);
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
</script>

<template>
  <div :class="$style.layout">
    <!-- 顶部融合导航栏：左侧分段式页签，右侧融合当前页签的快捷筛选/操作。 -->
    <div :class="$style.topBar">
      <div :class="$style.segGroup" role="tablist" aria-label="基地管理视图">
        <button
          :id="`${tabIdPrefix}-tab-plan`"
          type="button"
          role="tab"
          :aria-selected="viewMode === 'plan'"
          :aria-controls="`${tabIdPrefix}-panel-plan`"
          :class="[$style.segBtn, viewMode === 'plan' && $style.segBtnActive]"
          @click="viewMode = 'plan'">
          基地规划
        </button>
        <button
          :id="`${tabIdPrefix}-tab-chain`"
          type="button"
          role="tab"
          :aria-selected="viewMode === 'chain'"
          :aria-controls="`${tabIdPrefix}-panel-chain`"
          :class="[$style.segBtn, viewMode === 'chain' && $style.segBtnActive]"
          @click="viewMode = 'chain'">
          产业链环线
          <span v-if="runningRouteCount > 0" :class="$style.tabBadge">{{ runningRouteCount }}</span>
        </button>
        <button
          :id="`${tabIdPrefix}-tab-inventory`"
          type="button"
          role="tab"
          :aria-selected="viewMode === 'inventory'"
          :aria-controls="`${tabIdPrefix}-panel-inventory`"
          :class="[$style.segBtn, viewMode === 'inventory' && $style.segBtnActive]"
          @click="viewMode = 'inventory'">
          库存总览
        </button>
        <button
          :id="`${tabIdPrefix}-tab-bsn`"
          type="button"
          role="tab"
          :aria-selected="viewMode === 'bsn'"
          :aria-controls="`${tabIdPrefix}-panel-bsn`"
          :class="[$style.segBtn, viewMode === 'bsn' && $style.segBtnActive]"
          @click="viewMode = 'bsn'">
          基地配置
        </button>
      </div>

      <div :class="$style.separator" />

      <div ref="toolbarEl" :class="$style.toolbarSlot">
        <template v-if="viewMode === 'plan'">
          <button
            type="button"
            :class="[$style.chip, showProd && $style.chipOn]"
            :aria-pressed="showProd"
            @click="showProd = !showProd">
            <span v-if="showProd" :class="$style.chipDot" aria-hidden="true" />
            生产
          </button>
          <button
            type="button"
            :class="[$style.chip, showRepair && $style.chipOn]"
            :aria-pressed="showRepair"
            @click="showRepair = !showRepair">
            <span v-if="showRepair" :class="$style.chipDot" aria-hidden="true" />
            维修
          </button>
          <button
            type="button"
            :class="[$style.chip, showFill && $style.chipOn]"
            :aria-pressed="showFill"
            @click="showFill = !showFill">
            <span v-if="showFill" :class="$style.chipDot" aria-hidden="true" />
            填满
          </button>
          <button
            type="button"
            :class="[$style.chip, showInv && $style.chipOn]"
            :aria-pressed="showInv"
            @click="showInv = !showInv">
            <span v-if="showInv" :class="$style.chipDot" aria-hidden="true" />
            库存
          </button>
          <div :class="$style.searchContainer">
            <SearchInput v-model="planetFilter" placeholder="搜索基地" />
            <PrunButton
              v-if="planetFilter"
              dark
              :class="[fa.solid, $style.clearButton]"
              @click="planetFilter = ''">
              {{ '\uf00d' }}
            </PrunButton>
          </div>
        </template>
      </div>
    </div>

    <!-- Inventory mode -->
    <div
      v-if="viewMode === 'inventory'"
      :id="`${tabIdPrefix}-panel-inventory`"
      role="tabpanel"
      :aria-labelledby="`${tabIdPrefix}-tab-inventory`"
      :class="$style.tabPanel">
      <InventoryView :toolbar-target="toolbarEl" />
    </div>

    <!-- Chain loop mode -->
    <div
      v-else-if="viewMode === 'chain'"
      :id="`${tabIdPrefix}-panel-chain`"
      role="tabpanel"
      :aria-labelledby="`${tabIdPrefix}-tab-chain`"
      :class="$style.tabPanel">
      <ChainView
        :ships="cxShips"
        :bases="chainBases"
        :route-generation="routeGeneration"
        :toolbar-target="toolbarEl"
        :requested-group="requestedChainGroup"
        @consume-requested-group="requestedChainGroup = undefined"
        @open-bsn="viewMode = 'bsn'" />
    </div>

    <!-- Base config (BSN) mode -->
    <div
      v-else-if="viewMode === 'bsn'"
      :id="`${tabIdPrefix}-panel-bsn`"
      role="tabpanel"
      :aria-labelledby="`${tabIdPrefix}-tab-bsn`"
      :class="$style.tabPanel">
      <BSN :toolbar-target="toolbarEl" @open-chain="openChainForGroup" />
    </div>

    <!-- Plan mode -->
    <div
      v-else
      :id="`${tabIdPrefix}-panel-plan`"
      role="tabpanel"
      :aria-labelledby="`${tabIdPrefix}-tab-plan`"
      :class="$style.tabPanel">
      <LoadingSpinner v-if="bases === undefined" />
      <div v-else ref="panesEl" :class="$style.panes">
        <div :class="$style.left">
          <div :class="$style.card">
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
                    <span :class="$style.sortActive">{{
                      sortDirection === 'asc' ? '▲' : '▼'
                    }}</span>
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
                    :show-fill="showFill" />
                </template>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </div>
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
     各模式（基地规划/环线/库存/配置）的列表区自行在剩余高度内滚动。 */
  overflow: hidden;
}

.tabPanel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
}

.topBar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid rgba(148, 163, 184, 0.2);
  background: rgba(128, 128, 128, 0.06);
  flex: 0 0 auto;
}

.segGroup {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: 6px;
  border: 1px solid rgba(148, 163, 184, 0.22);
  background: rgba(128, 128, 128, 0.12);
  flex: 0 0 auto;
}

.segBtn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border: 1px solid transparent;
  border-radius: 4px;
  background: transparent;
  color: inherit;
  opacity: 0.72;
  font: inherit;
  font-size: 11.5px;
  font-weight: 500;
  line-height: 16px;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background 0.14s ease,
    border-color 0.14s ease,
    opacity 0.14s ease;
}

.segBtn:hover {
  opacity: 1;
}

.segBtnActive {
  opacity: 1;
  font-weight: 600;
  background: rgba(56, 189, 248, 0.16);
  border-color: rgba(56, 189, 248, 0.42);
  color: var(--rp-color-accent-primary, inherit);
}

.tabBadge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 5px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 600;
  line-height: 14px;
  background: rgba(52, 211, 153, 0.18);
  color: var(--rp-color-green, #34d399);
  font-variant-numeric: tabular-nums;
}

.separator {
  width: 1px;
  height: 18px;
  background: rgba(148, 163, 184, 0.26);
  flex: 0 0 auto;
}

.toolbarSlot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
  flex: 1 1 auto;
  min-width: 0;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid rgba(148, 163, 184, 0.24);
  background: transparent;
  color: inherit;
  opacity: 0.72;
  font: inherit;
  font-size: 11px;
  line-height: 16px;
  cursor: pointer;
  white-space: nowrap;
  transition:
    background 0.14s ease,
    border-color 0.14s ease,
    opacity 0.14s ease;
}

.chip:hover {
  opacity: 1;
  background: rgba(148, 163, 184, 0.1);
}

.chipOn {
  opacity: 1;
  font-weight: 600;
  background: rgba(56, 189, 248, 0.14);
  border-color: rgba(56, 189, 248, 0.42);
  color: var(--rp-color-accent-primary, inherit);
}

.chipDot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  flex: 0 0 auto;
}

.searchContainer {
  display: flex;
  align-items: center;
  margin-left: auto;
}

.searchContainer :global(input) {
  font: inherit;
  font-size: 11.5px;
  background: rgba(128, 128, 128, 0.08);
  border: 1px solid rgba(148, 163, 184, 0.26);
  border-radius: 5px;
  color: inherit;
  padding: 2px 6px;
  width: 116px;
}

.searchContainer :global(input:focus) {
  outline: none;
  border-color: rgba(56, 189, 248, 0.8);
}

.clearButton {
  display: flex;
  justify-content: center;
  align-items: center;
  margin-left: 3px;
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
  padding: 8px;
  box-sizing: border-box;
  scrollbar-width: thin;
  scrollbar-color: rgba(148, 163, 184, 0.32) transparent;
}

.left {
  flex: 1 1 auto;
  min-width: 0;
}

.card {
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 7px;
  background: rgba(128, 128, 128, 0.04);
}

.table {
  width: 100%;
  border-collapse: collapse;
}

.table thead tr {
  border-bottom: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(148, 163, 184, 0.08);
  box-sizing: border-box;
}

.table th {
  padding: 5px 5px;
  font-size: 11px;
  font-weight: 600;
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
  color: var(--rp-color-green, rgb(171, 198, 128));
  font-weight: bold;
}

.invHeaderCol {
  width: 100%;
  white-space: nowrap;
}
</style>
