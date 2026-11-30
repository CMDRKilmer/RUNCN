<script setup lang="ts">
import PrunLink from '@src/components/PrunLink.vue';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import { shipyardProjectsStore } from '@src/infrastructure/prun-api/data/shipyard-projects';
import { shipyardsStore } from '@src/infrastructure/prun-api/data/shipyards';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import { fixed0 } from '@src/utils/format';

const selected = ref('');
const projects = computed(() =>
  (shipyardProjectsStore.all.value ?? [])
    .filter(x => x.status === 'CREATED')
    .sort((a, b) => b.creation.timestamp - a.creation.timestamp),
);
const project = computed(() => projects.value.find(x => x.id === selected.value));
const location = computed(() =>
  getEntityNaturalIdFromAddress(
    project.value ? shipyardsStore.getById(project.value.shipyardId)?.address : undefined,
  ),
);

const inventory = computed(() => {
  const place = location.value;
  const stores = storagesStore.nonFuelStores.value;
  const sites = sitesStore.all.value;
  const ships = shipsStore.all.value;
  const warehouses = warehousesStore.all.value;
  if (!place || !stores || !sites || !ships || !warehouses) {
    return undefined;
  }

  const ids = new Set<string>();
  for (const warehouse of warehouses) {
    if (getEntityNaturalIdFromAddress(warehouse.address) === place) {
      ids.add(warehouse.storeId);
    }
  }
  for (const ship of ships) {
    if (!ship.flightId && getEntityNaturalIdFromAddress(ship.address ?? undefined) === place) {
      ids.add(ship.idShipStore);
    }
  }

  const amounts = new Map<string, number>();
  for (const store of stores) {
    const localBase =
      store.type === 'STORE' &&
      getEntityNaturalIdFromAddress(sitesStore.getById(store.addressableId)?.address) === place;
    if (store.locked || (!ids.has(store.id) && !localBase)) {
      continue;
    }
    for (const { quantity } of store.items) {
      if (quantity) {
        const ticker = quantity.material.ticker;
        amounts.set(ticker, (amounts.get(ticker) ?? 0) + quantity.amount);
      }
    }
  }
  return amounts;
});

const rows = computed(() =>
  (project.value?.inventory.items ?? []).flatMap(item => {
    const missing = Math.max(0, item.limit - item.amount);
    if (missing === 0) {
      return [];
    }
    const { ticker } = item.material;
    const local =
      inventory.value === undefined
        ? undefined
        : Math.min(missing, inventory.value.get(ticker) ?? 0);
    return [
      { ticker, missing, local, purchase: local === undefined ? undefined : missing - local },
    ];
  }),
);
</script>

<template>
  <p v-if="!shipyardProjectsStore.fetched.value">正在读取造船项目。</p>
  <p v-else-if="projects.length === 0">没有待开工的造船项目。</p>
  <template v-else>
    <label>
      造船项目
      <select v-model="selected">
        <option value="">请选择项目</option>
        <option v-for="item in projects" :key="item.id" :value="item.id">
          {{ item.originBlueprintNaturalId || item.blueprintNaturalId }} · {{ item.id.slice(0, 8) }}
        </option>
      </select>
    </label>
    <template v-if="project">
      <p>
        <PrunLink inline :command="`SHYP ${project.id.slice(0, 8)}`">打开原生项目</PrunLink>
        <span v-if="location"> · 船厂 {{ location }}</span>
      </p>
      <p v-if="inventory === undefined && rows.length > 0">等待船厂地址及当地库存。</p>
      <table>
        <thead
          ><tr><th>配件</th><th>船厂未收</th><th>本地待交</th><th>仍需采购</th></tr></thead
        >
        <tbody>
          <tr v-if="rows.length === 0"><td colspan="4">项目已备齐材料。</td></tr>
          <tr v-for="row in rows" :key="row.ticker">
            <td><PrunLink inline :command="`MAT ${row.ticker}`" /></td>
            <td>{{ fixed0(row.missing) }}</td>
            <td>{{ row.local === undefined ? '—' : fixed0(row.local) }}</td>
            <td>{{ row.purchase === undefined ? '—' : fixed0(row.purchase) }}</td>
          </tr>
        </tbody>
      </table>
    </template>
  </template>
</template>
