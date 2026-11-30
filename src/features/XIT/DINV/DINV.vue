<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import NativeShipCargo from './NativeShipCargo.vue';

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
  <div v-else :class="$style.panel">
    <div :class="$style.layout">
      <section v-for="{ ship, locationId, location } in rows" :key="ship.id" :class="$style.ship">
        <div :class="$style.location" :data-tooltip="locationId">{{ location }}</div>
        <NativeShipCargo
          :key="ship.registration"
          :name="ship.name"
          :registration="ship.registration" />
      </section>
    </div>
  </div>
</template>

<style module>
.panel {
  container-type: size;
  height: 100%;
  min-height: 0;
}

.layout {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr));
  grid-auto-rows: minmax(min(100%, 8rem), 1fr);
  gap: 4px;
  height: 100%;
  overflow: auto;
}

@container (orientation: portrait) {
  .layout {
    grid-template-columns: minmax(0, 1fr);
  }
}

.ship {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  border: 1px solid var(--rp-skin-border-strong, #555);
}

.location {
  padding: 2px 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
