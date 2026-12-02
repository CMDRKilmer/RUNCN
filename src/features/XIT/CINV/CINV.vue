<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import { getShortStoreId } from '@src/core/store-id';
import NativeInventoryGrid, {
  type NativeInventoryEntry,
} from '@src/features/XIT/shared/NativeInventoryGrid.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
  getLocationLineFromAddress,
  isStationLine,
} from '@src/infrastructure/prun-api/data/addresses';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { stationsStore } from '@src/infrastructure/prun-api/data/stations';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';

const query = useXitParameters().join(' ').trim();
const ready = computed(
  () =>
    exchangesStore.fetched.value &&
    stationsStore.fetched.value &&
    warehousesStore.fetched.value &&
    storagesStore.fetched.value,
);

const items = computed<NativeInventoryEntry[]>(() => {
  if (!query) {
    return [];
  }
  const queryLower = query.toLowerCase();
  const stationId =
    exchangesStore.getNaturalIdFromCode(query) ??
    getEntityNaturalIdFromAddress(exchangesStore.getByNaturalId(query)?.address) ??
    getEntityNaturalIdFromAddress(exchangesStore.getByName(query)?.address) ??
    getEntityNaturalIdFromAddress(stationsStore.getByNaturalId(query)?.address) ??
    stationsStore.getNaturalIdFromName(query);
  const stationIdLower = stationId?.toLowerCase();

  for (const warehouse of warehousesStore.all.value ?? []) {
    const location = getLocationLineFromAddress(warehouse.address);
    if (!isStationLine(location)) {
      continue;
    }
    const id = location.entity.naturalId;
    const label = getEntityNameFromAddress(warehouse.address) ?? id;
    const matchesStation =
      stationIdLower !== undefined
        ? id.toLowerCase() === stationIdLower
        : id.toLowerCase() === queryLower || label.toLowerCase() === queryLower;
    if (!matchesStation) {
      continue;
    }
    const exchangeCode = exchangesStore.getByNaturalId(id)?.code;
    return [
      {
        key: `cx:${warehouse.warehouseId}`,
        command: `INV ${getShortStoreId(warehouse.storeId)}`,
        label: exchangeCode !== undefined ? `${exchangeCode} ${label}` : label,
      },
    ];
  }

  return [];
});
</script>

<template>
  <NativeInventoryGrid
    v-if="!query"
    :items="[]"
    empty-text="请输入交易所或空间站代码，例如 XIT CINV IC1 或 XIT CINV HRT。" />
  <LoadingSpinner v-else-if="!ready" />
  <NativeInventoryGrid
    v-else
    :items="items"
    empty-text="未找到该市场的仓库库存。"
    unavailable-text="库存暂未打开。" />
</template>
