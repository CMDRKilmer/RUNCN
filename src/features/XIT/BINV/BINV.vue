<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import { getBaseStoreCommand, resolvePlanetNaturalId } from '@src/core/base-store-map';
import { getShortStoreId } from '@src/core/store-id';
import NativeInventoryGrid, {
  type NativeInventoryEntry,
} from '@src/features/XIT/shared/NativeInventoryGrid.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
  getLocationLineFromAddress,
  isPlanetLine,
} from '@src/infrastructure/prun-api/data/addresses';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';

const query = useXitParameters().join(' ').trim();
const ready = computed(
  () => sitesStore.fetched.value && warehousesStore.fetched.value && storagesStore.fetched.value,
);

const items = computed<NativeInventoryEntry[]>(() => {
  if (!query) {
    return [];
  }
  const queryLower = query.toLowerCase();
  const requested = resolvePlanetNaturalId(query);
  const stores = storagesStore.all.value ?? [];
  const result: NativeInventoryEntry[] = [];
  let matchedPlanetId = requested;

  for (const site of sitesStore.all.value ?? []) {
    const id = getEntityNaturalIdFromAddress(site.address);
    if (!id || id.toLowerCase() !== requested) {
      continue;
    }
    matchedPlanetId = id.toLowerCase();
    const store = stores.find(x => x.type === 'STORE' && x.addressableId === site.siteId);
    const command =
      getBaseStoreCommand(id) ?? (store ? `INV ${getShortStoreId(store.id)}` : `INV ${id}`);
    const label = getEntityNameFromAddress(site.address) ?? id;
    result.push({
      key: `base:${site.siteId}`,
      command,
      label,
      badge: '基地',
    });
  }

  for (const warehouse of warehousesStore.all.value ?? []) {
    const location = getLocationLineFromAddress(warehouse.address);
    if (!isPlanetLine(location)) {
      continue;
    }
    const id = location.entity.naturalId;
    const label = getEntityNameFromAddress(warehouse.address) ?? id;
    const matchesPlanet =
      matchedPlanetId !== undefined
        ? id.toLowerCase() === matchedPlanetId
        : id.toLowerCase() === queryLower || label.toLowerCase() === queryLower;
    if (!matchesPlanet) {
      continue;
    }
    result.push({
      key: `warehouse:${warehouse.warehouseId}`,
      command: `INV ${getShortStoreId(warehouse.storeId)}`,
      label: `${label} 租用仓库`,
      badge: '租仓',
    });
  }

  return result;
});
</script>

<template>
  <NativeInventoryGrid
    v-if="!query"
    :items="[]"
    empty-text="请输入星球代码，例如 XIT BINV VH-331b。" />
  <LoadingSpinner v-else-if="!ready" />
  <NativeInventoryGrid
    v-else
    :items="items"
    empty-text="未找到该星球的基地库存或租用仓库。"
    unavailable-text="库存暂未打开。" />
</template>
