<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import { resolvePlanetNaturalId } from '@src/core/base-store-map';
import NativeInventoryGrid, {
  type NativeInventoryEntry,
} from '@src/features/XIT/shared/NativeInventoryGrid.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';

const query = useXitParameters().join(' ').trim();
const items = computed<NativeInventoryEntry[]>(() => {
  const queryUpper = query.toUpperCase();
  const requested = query ? resolvePlanetNaturalId(query) : undefined;
  const result: { locationId: string; registration: string; entry: NativeInventoryEntry }[] = [];
  for (const ship of shipsStore.all.value ?? []) {
    const address = ship.address ?? undefined;
    const locationId = getEntityNaturalIdFromAddress(address);
    if (ship.flightId || !locationId || !ship.registration) {
      continue;
    }
    const location = getEntityNameFromAddress(address) ?? locationId;
    if (
      query &&
      locationId.toUpperCase() !== queryUpper &&
      location.toUpperCase() !== queryUpper &&
      locationId.toLowerCase() !== requested
    ) {
      continue;
    }
    result.push({
      locationId,
      registration: ship.registration,
      entry: {
        key: ship.id,
        command: `SHPI ${ship.registration}`,
        label: `${ship.name} ${ship.registration}`,
        inlineTitle: ship.name || ship.registration,
        shipRegistration: ship.registration,
        badge: query ? undefined : location,
      },
    });
  }
  return result
    .sort((a, b) => {
      const byLocation = a.locationId.localeCompare(b.locationId);
      return byLocation === 0 ? a.registration.localeCompare(b.registration) : byLocation;
    })
    .map(x => x.entry);
});
</script>

<template>
  <LoadingSpinner v-if="!shipsStore.fetched.value" />
  <NativeInventoryGrid
    v-else
    :items="items"
    empty-text="没有符合条件的靠港飞船。"
    unavailable-text="货舱暂未打开。" />
</template>
