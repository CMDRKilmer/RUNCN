<script setup lang="ts">
import GridMaterialIcon from '@src/components/GridMaterialIcon.vue';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import PrunLink from '@src/components/PrunLink.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { fixed02 } from '@src/utils/format';

interface CargoItem {
  id: string;
  ticker: string;
  amount: number | undefined;
}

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
      const store = storagesStore.getById(ship.idShipStore);
      const cargo = store?.type === 'SHIP_STORE' ? store : undefined;
      const items =
        cargo?.items.flatMap<CargoItem>(({ id, type, quantity }) => {
          if (type === 'SHIPMENT') {
            return [{ id, ticker: 'SHPT', amount: undefined }];
          }
          return quantity
            ? [{ id, ticker: quantity.material.ticker, amount: quantity.amount }]
            : [];
        }) ?? [];
      return [{ ship, locationId, location, cargo, items }];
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
      <section
        v-for="{ ship, locationId, location, cargo, items } in rows"
        :key="ship.id"
        :class="$style.ship">
        <SectionHeader>
          <div :class="$style.heading">
            <PrunLink inline :command="`SHPI ${ship.registration}`">
              {{ ship.name }} {{ ship.registration }}
            </PrunLink>
            <span :data-tooltip="locationId">{{ location }}</span>
          </div>
        </SectionHeader>
        <div v-if="cargo" :class="$style.capacity">
          <span>{{ fixed02(cargo.weightLoad) }} / {{ fixed02(cargo.weightCapacity) }} t</span>
          <span>{{ fixed02(cargo.volumeLoad) }} / {{ fixed02(cargo.volumeCapacity) }} m³</span>
        </div>
        <div :class="$style.cargo">
          <LoadingSpinner v-if="!cargo && !storagesStore.fetched.value" />
          <p v-else-if="!cargo">货舱数据暂未载入。</p>
          <p v-else-if="cargo.items.length === 0">货舱为空。</p>
          <p v-else-if="items.length === 0">货物明细暂不可用。</p>
          <div v-else :class="C.InventoryView.grid">
            <GridMaterialIcon
              v-for="item in items"
              :key="item.id"
              :ticker="item.ticker"
              :amount="item.amount" />
          </div>
        </div>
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

.heading,
.capacity {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 2px 8px;
}

.capacity {
  padding: 2px 4px;
}

.cargo {
  flex: 1;
  min-height: 0;
  overflow: auto;
}
</style>
