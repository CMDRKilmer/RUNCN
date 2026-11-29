<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunLink from '@src/components/PrunLink.vue';
import { getBaseStoreCommand, resolvePlanetNaturalId } from '@src/core/base-store-map';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';

const query = useXitParameters().join(' ').trim();
const ready = computed(() => sitesStore.fetched.value && storagesStore.fetched.value);
const rows = computed(() => {
  const requested = query ? resolvePlanetNaturalId(query) : undefined;
  const result: { id: string; label: string; command: string }[] = [];
  for (const site of sitesStore.all.value ?? []) {
    const id = getEntityNaturalIdFromAddress(site.address);
    if (!id || (query && id.toLowerCase() !== requested)) {
      continue;
    }
    const command = getBaseStoreCommand(id);
    if (command) {
      result.push({ id, label: getEntityNameFromAddress(site.address) ?? id, command });
    }
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
});
</script>

<template>
  <LoadingSpinner v-if="!ready" />
  <p v-else-if="rows.length === 0">未找到匹配的自有基地库存。</p>
  <table v-else>
    <thead
      ><tr><th>星球</th><th>基地库存</th></tr></thead
    >
    <tbody>
      <tr v-for="row in rows" :key="row.id">
        <td>{{ row.id }}</td>
        <td
          ><PrunLink inline :command="row.command">{{ row.label }}</PrunLink></td
        >
      </tr>
    </tbody>
  </table>
</template>
