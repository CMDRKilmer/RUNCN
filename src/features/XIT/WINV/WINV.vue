<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunLink from '@src/components/PrunLink.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import {
  getEntityNameFromAddress,
  getLocationLineFromAddress,
  isPlanetLine,
} from '@src/infrastructure/prun-api/data/addresses';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';

const query = useXitParameters().join(' ').trim();
const rows = computed(() =>
  (warehousesStore.all.value ?? [])
    .flatMap(warehouse => {
      const location = getLocationLineFromAddress(warehouse.address);
      if (!isPlanetLine(location)) {
        return [];
      }
      const id = location.entity.naturalId;
      const label = getEntityNameFromAddress(warehouse.address) ?? id;
      if (
        query &&
        query.toUpperCase() !== id.toUpperCase() &&
        query.toUpperCase() !== label.toUpperCase()
      ) {
        return [];
      }
      return [
        { warehouseId: warehouse.warehouseId, id, label, command: `INV ${warehouse.storeId}` },
      ];
    })
    .sort((a, b) => a.id.localeCompare(b.id)),
);
</script>

<template>
  <LoadingSpinner v-if="!warehousesStore.fetched.value" />
  <p v-else-if="rows.length === 0">未找到匹配的星球租用仓库。</p>
  <table v-else>
    <thead
      ><tr><th>星球</th><th>租用仓库</th></tr></thead
    >
    <tbody>
      <tr v-for="row in rows" :key="row.warehouseId">
        <td>{{ row.id }}</td>
        <td
          ><PrunLink inline :command="row.command">{{ row.label }}</PrunLink></td
        >
      </tr>
    </tbody>
  </table>
</template>
