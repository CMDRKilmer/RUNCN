<script setup lang="ts">
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
  isStationLine,
  getLocationLineFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import SearchInput from '@src/components/forms/SearchInput.vue';
import InvBar from '@src/features/XIT/FLEET/InvBar.vue';
import PrunButton from '@src/components/PrunButton.vue';
import BaseAlias from '@src/components/BaseAlias.vue';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { useTileState } from '@src/store/user-data-tiles';
import { fixed0 } from '@src/utils/format';
import fa from '@src/utils/font-awesome.module.css';

const props = defineProps<{
  toolbarTarget?: HTMLElement | null;
}>();

type InvType = 'BASE' | 'SHIP' | 'WAREHOUSE' | 'CX';

const TYPE_ORDER: Record<InvType, number> = { CX: 0, BASE: 1, SHIP: 2, WAREHOUSE: 3 };
const TYPE_LABELS: Record<InvType, string> = {
  BASE: 'BS',
  SHIP: 'SHP',
  WAREHOUSE: 'WAR',
  CX: 'CX',
};

interface InvRow {
  storeId: string;
  type: InvType;
  label: string;
  naturalId?: string;
  warehousePlanetId?: string;
  shipLocation?: string;
  onClickCmd: string;
}

const showBase = useTileState('invShowBase', true);
const showShip = useTileState('invShowShip', true);
const showWarehouse = useTileState('invShowWarehouse', true);
const showCx = useTileState('invShowCx', true);
const showBaseWar = useTileState('invShowBaseWar', true);
const locationFilter = ref('');
const materialFilter = ref('');
const ticker = computed(() => materialFilter.value.trim().toUpperCase());

const stock = computed(() => {
  const quantities = new Map<string, number>();
  if (!ticker.value) {
    return quantities;
  }
  for (const store of storagesStore.nonFuelStores.value ?? []) {
    let amount = 0;
    for (const item of store.items) {
      if (item.type === 'INVENTORY' && item.quantity?.material.ticker === ticker.value) {
        amount += item.quantity.amount;
      }
    }
    if (amount > 0) {
      quantities.set(store.id, amount);
    }
  }
  return quantities;
});

const basePlanetIds = computed(() => {
  const sites = sitesStore.all.value;
  if (!sites) {
    return new Set<string>();
  }
  return new Set(
    sites
      .map(site => getEntityNaturalIdFromAddress(site.address))
      .filter((id): id is string => !!id),
  );
});

const allRows = computed<InvRow[] | undefined>(() => {
  const stores = storagesStore.nonFuelStores.value;
  const sites = sitesStore.all.value;
  const ships = shipsStore.all.value;
  const warehouses = warehousesStore.all.value;

  if (!stores || !sites || !ships || !warehouses) {
    return undefined;
  }

  const rows: InvRow[] = [];

  for (const store of stores) {
    if (store.type === 'STORE') {
      const site = sitesStore.getById(store.addressableId);
      if (!site) {
        continue;
      }
      const naturalId = getEntityNaturalIdFromAddress(site.address);
      if (!naturalId) {
        continue;
      }
      rows.push({
        storeId: store.id,
        type: 'BASE',
        label: getEntityNameFromAddress(site.address) ?? naturalId,
        naturalId,
        onClickCmd: `INV ${store.id.substring(0, 8)}`,
      });
    } else if (store.type === 'SHIP_STORE') {
      const ship = ships.find(s => s.idShipStore === store.id);
      if (!ship) {
        continue;
      }
      rows.push({
        storeId: store.id,
        type: 'SHIP',
        label: ship.name || ship.registration,
        shipLocation: ship.flightId ? '在途' : getEntityNameFromAddress(ship.address ?? undefined),
        onClickCmd: `SHPI ${ship.registration}`,
      });
    } else if (store.type === 'WAREHOUSE_STORE') {
      const warehouse = warehouses.find(w => w.storeId === store.id);
      if (!warehouse) {
        continue;
      }
      const locationLine = getLocationLineFromAddress(warehouse.address);
      const isCx = isStationLine(locationLine);
      const naturalId = getEntityNaturalIdFromAddress(warehouse.address);
      const label = getEntityNameFromAddress(warehouse.address) ?? naturalId ?? 'Unknown';
      rows.push({
        storeId: store.id,
        type: isCx ? 'CX' : 'WAREHOUSE',
        label,
        warehousePlanetId: isCx ? undefined : naturalId,
        onClickCmd: `INV ${store.id.substring(0, 8)}`,
      });
    }
  }

  rows.sort((a, b) => {
    const typeOrder = TYPE_ORDER[a.type] - TYPE_ORDER[b.type];
    if (typeOrder !== 0) {
      return typeOrder;
    }
    // 星球行显示代码，按代码排序；其余按名称。
    const key = (row: InvRow) => (row.type === 'BASE' && row.naturalId ? row.naturalId : row.label);
    return key(a).localeCompare(key(b));
  });

  return rows;
});

const filteredRows = computed(() => {
  const rows = allRows.value;
  if (!rows) {
    return undefined;
  }

  const query = locationFilter.value.trim().toUpperCase();

  return rows.filter(row => {
    if (ticker.value && !stock.value.has(row.storeId)) {
      return false;
    }
    if (row.type === 'BASE' && !showBase.value) {
      return false;
    }
    if (row.type === 'SHIP' && !showShip.value) {
      return false;
    }
    if (row.type === 'WAREHOUSE' && !showWarehouse.value) {
      return false;
    }
    if (row.type === 'CX' && !showCx.value) {
      return false;
    }
    if (!showBaseWar.value && row.type === 'WAREHOUSE' && row.warehousePlanetId) {
      if (basePlanetIds.value.has(row.warehousePlanetId)) {
        return false;
      }
    }
    if (
      query &&
      !row.label.toUpperCase().includes(query) &&
      !(row.shipLocation ?? '').toUpperCase().includes(query) &&
      !(row.naturalId ?? '').toUpperCase().includes(query)
    ) {
      return false;
    }
    return true;
  });
});
const matchingTotal = computed(
  () =>
    filteredRows.value?.reduce((total, row) => total + (stock.value.get(row.storeId) ?? 0), 0) ?? 0,
);
</script>

<template>
  <div :class="$style.layout">
    <Teleport v-if="props.toolbarTarget" :to="props.toolbarTarget">
      <div :class="$style.fusedControls">
        <button
          type="button"
          :class="[$style.chip, showCx && $style.chipOn]"
          :aria-pressed="showCx"
          @click="showCx = !showCx">
          CX
        </button>
        <button
          type="button"
          :class="[$style.chip, showBase && $style.chipOn]"
          :aria-pressed="showBase"
          @click="showBase = !showBase">
          BS
        </button>
        <button
          type="button"
          :class="[$style.chip, showShip && $style.chipOn]"
          :aria-pressed="showShip"
          @click="showShip = !showShip">
          SHP
        </button>
        <button
          type="button"
          :class="[$style.chip, showWarehouse && $style.chipOn]"
          :aria-pressed="showWarehouse"
          @click="showWarehouse = !showWarehouse">
          WAR
        </button>
        <div :class="$style.separator" />
        <button
          type="button"
          :class="[$style.chip, showBaseWar && $style.chipOn]"
          :aria-pressed="showBaseWar"
          @click="showBaseWar = !showBaseWar">
          基地仓储
        </button>
        <div :class="$style.spacer" />
        <div :class="$style.searchContainer">
          <SearchInput
            v-model="materialFilter"
            placeholder="物料代码"
            :class="$style.searchInput" />
        </div>
        <div :class="$style.searchContainer">
          <SearchInput
            v-model="locationFilter"
            placeholder="输入位置"
            :class="$style.searchInput" />
          <PrunButton
            v-if="locationFilter"
            dark
            :class="[fa.solid, $style.clearButton]"
            @click="locationFilter = ''">
            {{ '\uf00d' }}
          </PrunButton>
        </div>
      </div>
    </Teleport>

    <LoadingSpinner v-if="!filteredRows" />
    <div v-else :class="$style.scroll">
      <div :class="$style.card">
        <table :class="$style.table">
          <thead>
            <tr>
              <th :class="$style.nameCol">名称</th>
              <th :class="$style.typeCol">类型</th>
              <th v-if="ticker">{{ ticker }} 数量 · 合计 {{ fixed0(matchingTotal) }}</th>
              <th :class="$style.barCol">库存</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="ticker && filteredRows.length === 0">
              <td colspan="4" :class="$style.empty">当前筛选范围内没有该物料。</td>
            </tr>
            <tr v-for="row in filteredRows" :key="row.storeId" :class="$style.row">
              <td :class="$style.nameCell">
                <span :class="$style.nameText" @click="showBuffer(row.onClickCmd)">
                  <template v-if="row.naturalId">
                    {{ row.naturalId }}<BaseAlias :natural-id="row.naturalId" />
                  </template>
                  <template v-else>{{ row.label }}</template>
                </span>
              </td>
              <td :class="$style.typeCell">
                <span :class="$style.typeBadge">{{ TYPE_LABELS[row.type] }}</span>
              </td>
              <td v-if="ticker" :class="$style.qtyCell">
                {{ fixed0(stock.get(row.storeId) ?? 0) }}
                <span v-if="row.shipLocation" :class="$style.shipLoc">
                  · {{ row.shipLocation }}</span
                >
              </td>
              <td :class="$style.barCell">
                <InvBar
                  :store-id="row.storeId"
                  :natural-id="row.naturalId"
                  :on-click-cmd="row.onClickCmd" />
              </td>
            </tr>
          </tbody>
        </table>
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
  flex: 1 1 auto;
  min-height: 0;
}

.fusedControls {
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

.scroll {
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding: 8px;
  box-sizing: border-box;
  scrollbar-width: thin;
  scrollbar-color: rgba(148, 163, 184, 0.32) transparent;
}

.card {
  border: 1px solid rgba(148, 163, 184, 0.22);
  border-radius: 7px;
  background: rgba(128, 128, 128, 0.04);
}

.separator {
  width: 1px;
  height: 16px;
  background: rgba(148, 163, 184, 0.26);
  margin: 0 2px;
}

.spacer {
  flex: 1;
}

.searchContainer {
  display: flex;
  align-items: center;
  min-width: 0;
}

.searchInput {
  font: inherit;
  font-size: 11.5px;
  min-width: 0;
  width: 96px;
  background: rgba(128, 128, 128, 0.08);
  border: 1px solid rgba(148, 163, 184, 0.26);
  border-radius: 5px;
  color: inherit;
  padding: 2px 6px;
}

.searchInput:focus {
  outline: none;
  border-color: rgba(56, 189, 248, 0.8);
}

.clearButton {
  display: flex;
  flex: 0 0 auto;
  justify-content: center;
  align-items: center;
  margin-left: 3px;
  width: 18px;
  height: 18px;
  font-size: 11px;
}

.table {
  width: 100%;
  border-collapse: collapse;
}

.table thead tr {
  border-bottom: 1px solid rgba(148, 163, 184, 0.24);
  background: rgba(148, 163, 184, 0.08);
}

.table th {
  padding: 6px 8px;
  font-size: 11px;
  font-weight: 600;
}

.nameCol {
  text-align: left;
}

.typeCol {
  width: 0;
  white-space: nowrap;
  text-align: center;
}

.barCol {
  min-width: 80px;
}

.row {
  border-bottom: 1px solid rgba(148, 163, 184, 0.14);
}

.row:last-child {
  border-bottom: 0;
}

.row:hover td {
  background: rgba(148, 163, 184, 0.06);
}

.nameCell {
  width: 1px;
  padding: 5px 8px;
}

.nameText {
  display: block;
  max-width: 210px;
  font-weight: 600;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.typeCell {
  padding: 5px 8px;
  text-align: center;
}

.typeBadge {
  display: inline-block;
  padding: 0 6px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 600;
  line-height: 16px;
  background: rgba(148, 163, 184, 0.14);
  border: 1px solid rgba(148, 163, 184, 0.22);
}

.qtyCell {
  padding: 5px 8px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.shipLoc {
  opacity: 0.72;
}

.barCell {
  padding: 5px 8px;
  width: 100%;
}

.empty {
  padding: 14px;
  text-align: center;
  opacity: 0.72;
}
</style>
