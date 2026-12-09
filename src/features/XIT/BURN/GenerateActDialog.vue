<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import Active from '@src/components/forms/Active.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import ExchangeSelector from '@src/components/forms/ExchangeSelector.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import ToggleButton from '@src/components/forms/ToggleButton.vue';
import Commands from '@src/components/forms/Commands.vue';
import { userData } from '@src/store/user-data';
import { calculatePlanetBurn, computeNeed } from '@src/core/burn';
import { configurableValue } from '@src/features/XIT/ACT/shared-types';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { workforcesStore } from '@src/infrastructure/prun-api/data/workforces';
import { productionStore } from '@src/infrastructure/prun-api/data/production';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { shipsStore } from '@src/infrastructure/prun-api/data/ships';
import {
  getEntityNameFromAddress,
  getEntityNaturalIdFromAddress,
} from '@src/infrastructure/prun-api/data/addresses';
import { fixed01, fixed02, fixed2 } from '@src/utils/format';
import { persistedRef } from '@src/utils/persisted-ref';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { serializeStorage } from '@src/features/XIT/ACT/actions/utils';
import { withOptionalRareExchanges } from '@src/core/exchange-options';
import { fitResupplyDays } from '@src/features/XIT/FLEET/supplies-cap';
import { GreedyResupplyItem, packResupplyGreedy } from '@src/features/XIT/BURN/cargo-greedy';

const parameters = useXitParameters();
const planetName = computed(() => parameters.join(' '));

const site = computed(() => sitesStore.getByPlanetNaturalIdOrName(planetName.value));

const days = persistedRef('genact-burn-days', 7);
const daysError = ref(false);
const includeConsumables = persistedRef('genact-burn-consumables', true);
const includeInputs = persistedRef('genact-burn-inputs', true);
const useBaseInv = persistedRef('genact-burn-base-inv', true);
const limitToStorage = persistedRef('genact-burn-limit-to-storage', true);
const effectiveDays = computed(() =>
  limitToStorage.value
    ? fitResupplyDays(site.value, days.value, x => calcLoadAmounts(x).loadAmounts)
    : days.value,
);

const burn = computed(() => {
  if (!site.value) {
    return undefined;
  }
  const id = site.value.siteId;
  const workforce = workforcesStore.getById(id)?.workforces;
  const production = productionStore.getBySiteId(id);
  const storage = useBaseInv.value ? storagesStore.getByAddressableId(id) : undefined;
  if (!workforce || !production) {
    return undefined;
  }
  return {
    planetName: getEntityNameFromAddress(site.value.address) ?? planetName.value,
    burn: calculatePlanetBurn(includeInputs.value ? production : undefined, workforce, storage),
  };
});

// Exchange code to station name mapping. CI2（Arclight）与 NC2（Hubur）属于冷门站点，
// 默认不在列表里显示；需要时在 XIT SET → 游戏设置 → 交易所 打开开关。
const exchangeStationMap: Record<string, string> = {
  AI1: 'Antares Station',
  CI1: 'Benten Station',
  IC1: 'Hortus Station',
  NC1: 'Moria Station',
  CI2: 'Arclight Station',
  NC2: 'Hubur Station',
};

const exchanges = computed(() => withOptionalRareExchanges(Object.keys(exchangeStationMap)));
const exchange = persistedRef('genact-burn-exchange', exchanges.value[0]);
// 老版本可能持久化过 CI2 / NC2：隐藏后回退到第一个有效交易所。
if (!exchanges.value.includes(exchange.value)) {
  exchange.value = exchanges.value[0];
}

// Auto-derive warehouse name from selected exchange.
const warehouseName = computed(() => `${exchangeStationMap[exchange.value]} Warehouse`);

// ── 标准货箱 ────────────────────────────────────────────────
// 标准货箱容量（重量t / 体积m³），从大到小：
// LCB → WCB → HCB → VCB → MCB → SCB → VSC → TCB
const boxSizes: Record<string, { weight: number; volume: number }> = {
  LCB: { weight: 2000, volume: 2000 },
  WCB: { weight: 3000, volume: 1000 },
  HCB: { weight: 5000, volume: 5000 },
  VCB: { weight: 1000, volume: 3000 },
  MCB: { weight: 1000, volume: 1000 },
  SCB: { weight: 500, volume: 500 },
  VSC: { weight: 250, volume: 250 },
  TCB: { weight: 100, volume: 100 },
};
const boxSizeOptions = Object.keys(boxSizes);
const boxSize = persistedRef<string | undefined>('genact-burn-box', undefined);
const openSfc = persistedRef('genact-burn-sfc', false);
const genUnload = persistedRef('genact-burn-unload', true);

interface LoadResult {
  loadAmounts: Record<string, number>;
  items: GreedyResupplyItem[];
  missingMaterials: string[];
  weight: number;
  volume: number;
}

function calcLoadAmounts(targetDays: number): LoadResult {
  const burnData = burn.value?.burn ?? {};
  const loadAmounts: Record<string, number> = {};
  const items: GreedyResupplyItem[] = [];
  const missingMaterials: string[] = [];
  let totalWeight = 0;
  let totalVolume = 0;

  for (const ticker of Object.keys(burnData)) {
    const matBurn = burnData[ticker];
    if (matBurn.dailyAmount >= 0) {
      continue;
    }

    const consumablesOnly = includeConsumables.value && !includeInputs.value;
    if (consumablesOnly && matBurn.type !== 'workforce') {
      continue;
    }
    if (!consumablesOnly && !includeConsumables.value && matBurn.type === 'workforce') {
      continue;
    }

    const loadAmount = computeNeed(matBurn, targetDays, useBaseInv.value);
    if (loadAmount <= 0) {
      continue;
    }
    loadAmounts[ticker] = loadAmount;

    const mat = materialsStore.getByTicker(ticker);
    if (mat === undefined) {
      missingMaterials.push(ticker);
      continue;
    }
    totalWeight += mat.weight * loadAmount;
    totalVolume += mat.volume * loadAmount;
    items.push({
      ticker,
      demand: loadAmount,
      dailyConsume: -matBurn.dailyAmount,
      inventory: useBaseInv.value ? matBurn.inventory : 0,
      unitWeight: mat.weight,
      unitVolume: mat.volume,
    });
  }

  return { loadAmounts, items, missingMaterials, weight: totalWeight, volume: totalVolume };
}

// 卸货目标：星球基地仓库，锁定为 <星球名> Base（执行时不再配置）。
const unloadDest = computed(() => `${burn.value?.planetName ?? planetName.value} Base`);

// ── 飞船筛选 ──────────────────────────────────────────────
// 筛选条件：
//   1. 当前交易所对应的空间站 naturalId == 飞船 address naturalId
//   2. 飞船 SHIP_STORE 的总容量严格 == 所选标准货箱容量
interface ShipOption {
  id: string;
  registration: string;
  name: string;
  storeId: string;
  weightCapacity: number;
  volumeCapacity: number;
}

function findShipCargoStore(ship: PrunApi.Ship): PrunApi.Store | undefined {
  const store = storagesStore.getById(ship.idShipStore);
  return store?.type === 'SHIP_STORE' ? store : undefined;
}

// 当前交易所对应的空间站 naturalId。
const exchangeStationNaturalId = computed(() =>
  exchangesStore.getNaturalIdFromCode(exchange.value),
);

// 根据交易所 + 标准货箱筛选飞船。任一前置条件缺失返回空。
const eligibleShips = computed<ShipOption[]>(() => {
  const box = boxSize.value ? boxSizes[boxSize.value] : undefined;
  if (!box) {
    return [];
  }
  const stationId = exchangeStationNaturalId.value;
  if (!stationId) {
    return [];
  }

  const ships = shipsStore.all.value ?? [];
  const result: ShipOption[] = [];
  for (const ship of ships) {
    if (!ship.address) {
      continue;
    }
    const shipStationId = getEntityNaturalIdFromAddress(ship.address);
    if (shipStationId !== stationId) {
      continue;
    }

    const cargoStore = findShipCargoStore(ship);
    if (!cargoStore) {
      continue;
    }

    if (cargoStore.weightCapacity !== box.weight) {
      continue;
    }
    if (cargoStore.volumeCapacity !== box.volume) {
      continue;
    }

    result.push({
      id: ship.id,
      registration: ship.registration,
      name: ship.name,
      storeId: ship.idShipStore,
      weightCapacity: cargoStore.weightCapacity,
      volumeCapacity: cargoStore.volumeCapacity,
    });
  }
  return result;
});

function isShipAtExchangeStation(ship: PrunApi.Ship): boolean {
  const stationId = exchangeStationNaturalId.value;
  if (!stationId || !ship.address) {
    return false;
  }
  return getEntityNaturalIdFromAddress(ship.address) === stationId;
}

// 用户选中的飞船 id。值变更不持久化（每次重新打开面板临时选择）。
const selectedShipId = ref('');
const selectedShip = computed(() =>
  selectedShipId.value !== '' ? shipsStore.getById(selectedShipId.value) : undefined,
);
const selectedShipValid = computed(
  () => selectedShip.value !== undefined && isShipAtExchangeStation(selectedShip.value),
);
const selectedShipStore = computed(() =>
  selectedShipValid.value && selectedShip.value !== undefined
    ? findShipCargoStore(selectedShip.value)
    : undefined,
);

// 切换交易所、标准货箱，或已选飞船位置/容量不再满足条件时清空选择；
// 仅当飞船位置仍有效但仓储数据暂时缺失时保留选择并等待。
watch(
  [
    exchange,
    boxSize,
    selectedShip,
    selectedShipStore,
    exchangeStationNaturalId,
    shipsStore.fetched,
  ],
  ([, newBoxSize], [, oldBoxSize]) => {
    if (selectedShipId.value === '') {
      return;
    }
    const box = newBoxSize ? boxSizes[newBoxSize] : undefined;
    if (!box || (oldBoxSize !== undefined && newBoxSize !== oldBoxSize)) {
      selectedShipId.value = '';
      return;
    }
    if (!shipsStore.fetched.value || !exchangeStationNaturalId.value) {
      return;
    }
    const ship = selectedShip.value;
    if (!ship || !isShipAtExchangeStation(ship)) {
      selectedShipId.value = '';
      return;
    }
    const cargoStore = selectedShipStore.value;
    if (
      cargoStore !== undefined &&
      (cargoStore.weightCapacity !== box.weight || cargoStore.volumeCapacity !== box.volume)
    ) {
      selectedShipId.value = '';
    }
  },
);

const packageName = computed(() => {
  const name = burn.value?.planetName ?? planetName.value;
  return `${name} Resupply ${days.value}d`;
});

// 选了具体飞船时按飞船剩余舱容计算（数据缺失时不回退整箱容量）；未选船时按货箱容量计算。
const cargoCapacity = computed(() => {
  if (selectedShipId.value !== '') {
    const shipStore = selectedShipStore.value;
    if (shipStore === undefined) {
      return undefined;
    }
    return {
      weight: Math.max(0, shipStore.weightCapacity - shipStore.weightLoad),
      volume: Math.max(0, shipStore.volumeCapacity - shipStore.volumeLoad),
      isPartial: shipStore.weightLoad > 0 || shipStore.volumeLoad > 0,
    };
  }
  const box = boxSize.value ? boxSizes[boxSize.value] : undefined;
  if (box) {
    return { weight: box.weight, volume: box.volume, isPartial: false };
  }
  return undefined;
});

const shipStoreMissing = computed(
  () => selectedShipId.value !== '' && selectedShipStore.value === undefined,
);
const cargoCapacityEmpty = computed(
  () =>
    cargoCapacity.value !== undefined &&
    (cargoCapacity.value.weight <= 0 || cargoCapacity.value.volume <= 0),
);
const materialsMissing = computed(() => !materialsStore.fetched.value);
const missingMaterialTickers = computed(() => {
  if (materialsMissing.value || !burn.value || days.value <= 0) {
    return [];
  }
  return calcLoadAmounts(days.value).missingMaterials;
});
const hasMissingMaterial = computed(
  () =>
    (cargoCapacity.value !== undefined || limitToStorage.value) &&
    missingMaterialTickers.value.length > 0,
);

const loadResult = computed(() => {
  if (materialsMissing.value || hasMissingMaterial.value) {
    return {
      loadAmounts: {},
      weight: 0,
      volume: 0,
      hasDemand: false,
      clipped: false,
      minDays: undefined as number | undefined,
    };
  }
  const raw = calcLoadAmounts(effectiveDays.value ?? 0);
  const hasDemand = raw.items.length > 0;
  const cap = cargoCapacity.value;
  if (!cap) {
    return {
      loadAmounts: raw.loadAmounts,
      weight: raw.weight,
      volume: raw.volume,
      hasDemand,
      clipped: false,
      minDays: undefined as number | undefined,
    };
  }
  const packed = packResupplyGreedy(raw.items, cap);
  return {
    loadAmounts: packed.amounts,
    weight: packed.weight,
    volume: packed.volume,
    hasDemand,
    clipped: packed.clipped,
    minDays: packed.minDays,
  };
});
const materialBill = computed(() => {
  if (!burn.value || days.value <= 0) {
    return undefined;
  }
  const { loadAmounts } = loadResult.value;
  return Object.keys(loadAmounts).length > 0 ? loadAmounts : undefined;
});
const cargoInsufficient = computed(
  () =>
    !materialsMissing.value &&
    !hasMissingMaterial.value &&
    cargoCapacity.value !== undefined &&
    days.value > 0 &&
    loadResult.value.hasDemand &&
    materialBill.value === undefined,
);

const boxLoad = computed(() => {
  const cap = cargoCapacity.value;
  if (
    !cap ||
    !burn.value ||
    days.value <= 0 ||
    materialsMissing.value ||
    hasMissingMaterial.value
  ) {
    return undefined;
  }
  const { weight, volume, clipped, minDays } = loadResult.value;
  const label = cap.isPartial ? '剩余舱容占用：' : '货箱占用：';
  const base = `${label}${fixed01(weight)}/${fixed01(cap.weight)} t · ${fixed01(volume)}/${fixed01(cap.volume)} m³`;
  if (clipped && minDays !== undefined && materialBill.value !== undefined) {
    return `${base}（可补充约 ${fixed02(minDays)} 天）`;
  }
  return base;
});

// Preview: total volume and weight.
const showPreview = ref(false);

const previewTotalWeight = computed(() => {
  if (!materialBill.value || days.value <= 0) {
    return 0;
  }
  return loadResult.value.weight;
});

const previewTotalVolume = computed(() => {
  if (!materialBill.value || days.value <= 0) {
    return 0;
  }
  return loadResult.value.volume;
});

function onPreviewClick() {
  if (days.value <= 0) {
    daysError.value = true;
    return;
  }
  daysError.value = false;
  showPreview.value = !showPreview.value;
}

function onGenerateClick() {
  if (
    effectiveDays.value === undefined ||
    shipStoreMissing.value ||
    cargoCapacityEmpty.value ||
    cargoInsufficient.value ||
    materialsMissing.value ||
    hasMissingMaterial.value
  ) {
    return;
  }
  if (days.value <= 0) {
    daysError.value = true;
    return;
  }

  const name = burn.value?.planetName ?? planetName.value;
  const groupName = 'Resupply';
  const consumablesOnly = includeConsumables.value && !includeInputs.value;

  // 选中飞船时把 MTRA 终点预填为该飞船货仓；否则保留 configurableValue 由执行时配置。
  let transferDest: string = configurableValue;
  if (selectedShipStore.value !== undefined) {
    transferDest = serializeStorage(selectedShipStore.value);
  }

  const pkg: UserData.ActionPackageData = {
    global: { name: packageName.value },
    autoDelete: true,
    groups: [
      {
        type: 'Resupply',
        name: groupName,
        planet: name,
        days: days.value,
        limitToStorage: limitToStorage.value,
        ...(cargoCapacity.value !== undefined
          ? {
              cargoWeight: cargoCapacity.value.weight,
              cargoVolume: cargoCapacity.value.volume,
            }
          : {}),
        useBaseInv: useBaseInv.value,
        consumablesOnly,
        includeConsumables: includeConsumables.value,
        includeInputs: includeInputs.value,
        exclusions: [],
      },
    ],
    actions: [
      {
        type: 'CX Buy',
        name: 'CX Buy',
        group: groupName,
        exchange: exchange.value,
        buyPartial: false,
        allowUnfilled: false,
        useCXInv: true,
      },
      {
        type: 'MTRA',
        name: 'Transfer to Ship',
        group: groupName,
        origin: warehouseName.value,
        dest: transferDest,
      },
      ...(openSfc.value
        ? [
            {
              type: 'OPEN SFC' as const,
              name: 'Open Flight Controls',
              destination: burn.value?.planetName ?? planetName.value,
              shipSourceAction: 'Transfer to Ship',
            },
          ]
        : []),
    ],
  };

  // Overwrite existing package with same name, or push new one.
  const existing = userData.actionPackages.find(x => x.global.name === packageName.value);
  if (existing) {
    const index = userData.actionPackages.indexOf(existing);
    userData.actionPackages[index] = pkg;
  } else {
    userData.actionPackages.push(pkg);
  }

  // Auto-open the generated ACT execution window.
  showBuffer(`XIT ACT_${packageName.value.split(' ').join('_')}`);

  // 同时生成同名 Unload 卸货包：飞船到达星球后，把本次登船的物品
  // 从船上转移到星球仓库。物品清单用 Manual 组冻结生成时的账单，
  // 执行时 MTRA 会按船上实际载货量钳制。
  if (genUnload.value) {
    const unloadName = `${name} Unload`;
    // 卸货目标锁定为星球基地仓库 <星球名> Base（STORE 类型）；
    // 「从」执行时配置，且只列出飞船货舱（originType: SHIP_STORE）。
    const unloadPkg: UserData.ActionPackageData = {
      global: { name: unloadName },
      autoDelete: true,
      groups: [
        {
          type: 'Manual',
          name: 'Unload',
          materials: loadResult.value.loadAmounts,
        },
      ],
      actions: [
        {
          type: 'MTRA',
          name: 'Unload',
          group: 'Unload',
          origin: configurableValue,
          dest: `${name} Base`,
          originType: 'SHIP_STORE',
        },
      ],
    };
    // 卸货包不自动打开执行窗口，只在 ACT 列表中等待执行。
    const existingUnload = userData.actionPackages.find(x => x.global.name === unloadName);
    if (existingUnload) {
      const index = userData.actionPackages.indexOf(existingUnload);
      userData.actionPackages[index] = unloadPkg;
    } else {
      userData.actionPackages.push(unloadPkg);
    }
  }
}
</script>

<template>
  <div v-if="!burn" :class="C.DraftConditionEditor.form">
    <SectionHeader>生成 ACT 补充包</SectionHeader>
    <div :class="$style.notice">在 {{ planetName }} 上没有找到基地。</div>
  </div>
  <div v-else :class="C.DraftConditionEditor.form">
    <SectionHeader>生成 ACT 补充包</SectionHeader>
    <form>
      <Active label="星球">
        <span>{{ burn.planetName }}</span>
      </Active>
      <Active label="补充天数" :error="daysError">
        <NumberInput v-model="days" />
      </Active>
      <Active label="按限仓购买" tooltip="开启时，预览和生成的补给包都按基地仓储上限计算。">
        <RadioItem v-model="limitToStorage">按限仓购买</RadioItem>
        <span v-if="effectiveDays === undefined">等待基地仓储数据</span>
        <span v-else-if="effectiveDays < days">按约 {{ fixed02(effectiveDays) }} 天计算</span>
      </Active>
      <Active label="消耗品" tooltip="包含劳动力消耗品（食物、饮料等）。">
        <RadioItem v-model="includeConsumables">消耗品</RadioItem>
      </Active>
      <Active label="生产原料" tooltip="包含生产线所需的输入原料。">
        <RadioItem v-model="includeInputs">生产原料</RadioItem>
      </Active>
      <Active label="使用基地库存" tooltip="计算补充量时是否将基地中现有材料计入。">
        <RadioItem v-model="useBaseInv">使用基地库存</RadioItem>
      </Active>
      <Active label="交易所" tooltip="选择交易所，仓库自动绑定对应空间站。">
        <ExchangeSelector v-model="exchange" :options="exchanges" />
      </Active>
      <Active
        label="标准货箱"
        tooltip="按箱容量筛选飞船；超出舱容时按飞船剩余舱容（未选船按货箱容量）贪心填满，不超过设定天数需求。再次点击取消选择。">
        <ExchangeSelector v-model="boxSize" :options="boxSizeOptions" deselectable />
        <span v-if="boxLoad" :class="$style.shipHint">
          {{ boxLoad }}
        </span>
      </Active>
      <Active
        v-if="boxSize"
        label="飞船"
        tooltip="自动筛选：位于所选交易所空间站且总容量严格等于所选标准货箱容量的飞船。">
        <select
          id="genact-ship"
          v-model="selectedShipId"
          name="genact-ship"
          :class="$style.shipSelect">
          <option value="">不选飞船（执行时再选）</option>
          <option v-for="s in eligibleShips" :key="s.id" :value="s.id">
            {{ s.registration }} {{ s.name }} ({{ s.weightCapacity }}t/{{ s.volumeCapacity }}m³)
          </option>
        </select>
        <span v-if="shipStoreMissing" :class="$style.shipHint">等待飞船仓储数据</span>
        <span v-else-if="cargoCapacityEmpty" :class="$style.shipHintError">
          所选飞船已无剩余舱容，请换船或清理货舱
        </span>
        <span v-else-if="cargoInsufficient" :class="$style.shipHintError">
          当前舱容不足以装下任何所需物料，请换船或调整货箱
        </span>
        <span v-else-if="boxSize && eligibleShips.length === 0" :class="$style.shipHint">
          没有符合条件的飞船
        </span>
      </Active>
      <Active label="打开航行控制" tooltip="转移完成后自动打开 SFC 并输入目的地。">
        <ToggleButton v-model="openSfc">打开航行控制</ToggleButton>
      </Active>
      <Active
        label="卸货包"
        tooltip="同时生成同名 Unload 包：飞船到达后把本次登船物品从船上转移到星球仓库。">
        <RadioItem v-model="genUnload">同时生成卸货包</RadioItem>
      </Active>
      <Active label="卸货目的地" tooltip="锁定为星球基地仓库（星球名 + Base）。">
        <span>{{ unloadDest }}</span>
      </Active>
      <Active label="仓库">
        <span>{{ warehouseName }}</span>
      </Active>
      <Active label="包名称">
        <span>{{ packageName }}</span>
      </Active>
      <Commands>
        <PrunButton
          primary
          :disabled="
            effectiveDays === undefined ||
            shipStoreMissing ||
            cargoCapacityEmpty ||
            cargoInsufficient ||
            materialsMissing ||
            hasMissingMaterial
          "
          @click="onGenerateClick"
          >生成</PrunButton
        >
        <PrunButton primary @click="onPreviewClick">
          {{ showPreview ? '隐藏预览' : '预览' }}
        </PrunButton>
        <span v-if="materialsMissing" :class="$style.shipHint">等待材料目录数据</span>
        <span v-else-if="hasMissingMaterial" :class="$style.shipHintError">
          材料 {{ missingMaterialTickers.join(', ') }} 数据缺失，无法按舱容或限仓计算
        </span>
      </Commands>
    </form>
    <template v-if="showPreview && materialBill">
      <SectionHeader>预览</SectionHeader>
      <div :class="$style.preview">
        <Active label="总体积">
          <span>{{ fixed2(previewTotalVolume) }} m³</span>
        </Active>
        <Active label="总重量">
          <span>{{ fixed2(previewTotalWeight) }} t</span>
        </Active>
        <Active label="材料种类">
          <span>{{ Object.keys(materialBill).length }}</span>
        </Active>
      </div>
    </template>
  </div>
</template>

<style module>
.notice {
  padding: 8px 4px;
  color: rgb(217, 83, 79);
}

.preview {
  padding: 4px 0;
}

.shipSelect {
  box-sizing: border-box;
  padding: 3px 6px;
  border: 1px solid rgb(61, 74, 84);
  background: rgb(26, 33, 38);
  color: rgb(226, 230, 233);
  font: inherit;
  outline: none;
}

.shipSelect:focus {
  border-color: rgb(var(--rp-accent-rgb));
  box-shadow: inset 0 0 0 1px rgb(var(--rp-accent-rgb));
  background: rgb(30, 38, 44);
}

.shipHint {
  padding-left: 8px;
  color: rgb(167, 176, 183);
  font-size: 12px;
}

.shipHintError {
  padding-left: 8px;
  color: rgb(217, 83, 79);
  font-size: 12px;
}
</style>
