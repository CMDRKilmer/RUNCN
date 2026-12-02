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
import { flightsStore } from '@src/infrastructure/prun-api/data/flights';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { timestampEachMinute } from '@src/utils/dayjs';
import { displaytimeBetween, formatEta } from '@src/utils/format';

const query = useXitParameters().join(' ').trim();
const items = computed<NativeInventoryEntry[]>(() => {
  const now = timestampEachMinute.value;
  const queryUpper = query.toUpperCase();
  const requested = query ? resolvePlanetNaturalId(query) : undefined;
  const result: {
    locationId: string;
    inbound: boolean;
    arrival: number;
    registration: string;
    entry: NativeInventoryEntry;
  }[] = [];

  for (const ship of shipsStore.all.value ?? []) {
    if (!ship.registration) {
      continue;
    }

    let address: PrunApi.Address | undefined;
    let inbound = false;
    let arrival = Number.POSITIVE_INFINITY;
    let eta: string | undefined;
    let etaTooltip: string | undefined;

    if (ship.flightId) {
      const flight = flightsStore.getById(ship.flightId);
      if (!flight || flight.aborted) {
        continue;
      }
      address = flight.destination;
      inbound = true;
      const arrivalTimestamp = flight.arrival.timestamp;
      if (!Number.isNaN(arrivalTimestamp)) {
        arrival = arrivalTimestamp;
        eta = displaytimeBetween(now, arrivalTimestamp);
        etaTooltip = `预计到达 ${formatEta(now, arrivalTimestamp)}`;
      }
    } else {
      address = ship.address ?? undefined;
    }

    const locationId = getEntityNaturalIdFromAddress(address);
    if (!locationId) {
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
      inbound,
      arrival,
      registration: ship.registration,
      entry: {
        key: ship.id,
        command: `SHPI ${ship.registration}`,
        label: `${ship.name} ${ship.registration}`,
        inlineTitle: ship.name || ship.registration,
        shipRegistration: ship.registration,
        badge: query ? undefined : location,
        statusTag: inbound ? '在途' : undefined,
        eta,
        etaTooltip,
        canUnload: !inbound,
      },
    });
  }

  return result
    .sort((a, b) => {
      const byLocation = a.locationId.localeCompare(b.locationId);
      if (byLocation !== 0) {
        return byLocation;
      }
      if (a.inbound !== b.inbound) {
        return a.inbound ? 1 : -1;
      }
      if (a.inbound && a.arrival !== b.arrival) {
        return a.arrival - b.arrival;
      }
      return a.registration.localeCompare(b.registration);
    })
    .map(x => x.entry);
});
</script>

<template>
  <LoadingSpinner v-if="!shipsStore.fetched.value" />
  <NativeInventoryGrid
    v-else
    :items="items"
    empty-text="没有符合条件的靠港或在途飞船。"
    unavailable-text="货舱暂未打开。" />
</template>
