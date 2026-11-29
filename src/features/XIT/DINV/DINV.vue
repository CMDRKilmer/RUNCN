<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunLink from '@src/components/PrunLink.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';

const query = useXitParameters().join(' ').trim().toUpperCase();
const rows = computed(() =>
  (shipsStore.all.value ?? [])
    .flatMap(ship => {
      const address = ship.address ?? undefined;
      const locationId = getEntityNaturalIdFromAddress(address);
      if (ship.flightId || !locationId || !ship.registration) {
        return [];
      }
      const location = getEntityNameFromAddress(address) ?? locationId;
      if (query && locationId.toUpperCase() !== query && location.toUpperCase() !== query) {
        return [];
      }
      return [{ ship, locationId, location }];
    })
    .sort((a, b) => {
      const byLocation = a.locationId.localeCompare(b.locationId);
      return byLocation === 0 ? a.ship.registration.localeCompare(b.ship.registration) : byLocation;
    }),
);
</script>

<template>
  <LoadingSpinner v-if="!shipsStore.fetched.value" />
  <p v-else-if="rows.length === 0">没有符合条件的靠港飞船。</p>
  <table v-else>
    <thead
      ><tr><th>靠港位置</th><th>飞船货舱</th></tr></thead
    >
    <tbody>
      <tr v-for="{ ship, locationId, location } in rows" :key="ship.id">
        <td :data-tooltip="locationId">{{ location }}</td>
        <td>
          <PrunLink inline :command="`SHPI ${ship.registration}`">
            {{ ship.name }} {{ ship.registration }}
          </PrunLink>
        </td>
      </tr>
    </tbody>
  </table>
</template>
