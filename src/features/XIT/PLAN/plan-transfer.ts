import { ref, computed, watch, type Ref } from 'vue';
import { configurableValue } from '@src/features/XIT/ACT/shared-types';
import { serializeStorage } from '@src/features/XIT/ACT/actions/utils';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';

export type TransferMode = 'ship' | 'base' | 'none';

export const EXCHANGE_STATION_MAP: Record<string, string> = {
  AI1: 'Antares Station',
  CI1: 'Benten Station',
  IC1: 'Hortus Station',
  NC1: 'Moria Station',
  CI2: 'Arclight Station',
  NC2: 'Hubur Station',
};

export function getExchangeWarehouseName(exchange: string): string {
  const station = EXCHANGE_STATION_MAP[exchange];
  return station ? `${station} Warehouse` : '';
}

export const transferModeOptions = [
  { label: '装船到飞船', value: 'ship' },
  { label: '转运到基地（执行时选择目标）', value: 'base' },
  { label: '不转运（只采购）', value: 'none' },
];

export interface EligibleShip {
  id: string;
  label: string;
  destination: string;
}

export function useShipTransfer(exchange: Ref<string>) {
  const transferMode = ref<TransferMode>('ship');
  const selectedShipId = ref('');
  const exchangeStationNaturalId = computed(() =>
    exchangesStore.getNaturalIdFromCode(exchange.value),
  );
  const eligibleShips = computed<EligibleShip[]>(() => {
    const stationId = exchangeStationNaturalId.value;
    const ships = shipsStore.all.value;
    if (!stationId || !ships) {
      return [];
    }
    return ships
      .filter(
        ship =>
          !ship.flightId &&
          ship.address &&
          getEntityNaturalIdFromAddress(ship.address) === stationId,
      )
      .flatMap(ship => {
        const cargoStore = storagesStore.getById(ship.idShipStore);
        if (cargoStore?.type !== 'SHIP_STORE') {
          return [];
        }
        return [
          {
            id: ship.id,
            label: `${ship.registration} ${ship.name} (${cargoStore.weightCapacity}t/${cargoStore.volumeCapacity}m³)`,
            destination: serializeStorage(cargoStore),
          },
        ];
      })
      .sort((a, b) => a.label.localeCompare(b.label));
  });
  const shipsReady = computed(() => shipsStore.fetched.value);
  const selectedShip = computed(() =>
    eligibleShips.value.find(ship => ship.id === selectedShipId.value),
  );
  const shipOptions = computed(() => [
    {
      label: eligibleShips.value.length > 0 ? '请选择飞船' : '没有可用飞船',
      value: '',
    },
    ...eligibleShips.value.map(ship => ({ label: ship.label, value: ship.id })),
  ]);
  watch(eligibleShips, ships => {
    if (selectedShipId.value && !ships.some(ship => ship.id === selectedShipId.value)) {
      selectedShipId.value = '';
    }
  });
  const shipMissing = computed(() => transferMode.value === 'ship' && !selectedShip.value);
  return {
    transferMode,
    selectedShipId,
    eligibleShips,
    shipOptions,
    shipsReady,
    selectedShip,
    shipMissing,
  };
}

export const SHIP_TRANSFER_ACTION_NAME = '装船到飞船';

export interface ShippingActionOptions {
  group: string;
  originWarehouse: string;
  transferMode: TransferMode;
  shipDestination?: string;
  includeFlightControl: boolean;
  flightDestination?: string;
}

export function buildShippingActions({
  group,
  originWarehouse,
  transferMode,
  shipDestination,
  includeFlightControl,
  flightDestination,
}: ShippingActionOptions): UserData.ActionData[] {
  if (!originWarehouse) {
    return [];
  }
  if (transferMode === 'ship' && shipDestination) {
    const actions: UserData.ActionData[] = [
      {
        type: 'MTRA',
        name: SHIP_TRANSFER_ACTION_NAME,
        group,
        origin: originWarehouse,
        dest: shipDestination,
      },
    ];
    if (includeFlightControl && flightDestination) {
      actions.push({
        type: 'OPEN SFC',
        name: '打开航行控制',
        destination: flightDestination,
        shipSourceAction: SHIP_TRANSFER_ACTION_NAME,
      });
    }
    return actions;
  }
  if (transferMode === 'base') {
    return [
      {
        type: 'MTRA',
        name: '转运到基地',
        group,
        origin: originWarehouse,
        dest: configurableValue,
      },
    ];
  }
  return [];
}
