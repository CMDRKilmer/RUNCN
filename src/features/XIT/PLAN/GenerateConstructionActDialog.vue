<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import Active from '@src/components/forms/Active.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import Commands from '@src/components/forms/Commands.vue';
import { userData } from '@src/store/user-data';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { fioBuildingsStore, loadFioBuildings } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlannedBuilding } from '@src/features/XIT/PLAN/tile-state';
import { withOptionalRareExchanges } from '@src/core/exchange-options';
import { buildShippingActions, transferModeOptions, useShipTransfer } from './plan-transfer';
import { loadPlanetEnvironment, type PlanetEnvironment } from './plan-planet';
import { planetNaturalId, planetToken } from './plan-naming';

const { plan } = defineProps<{ plan: UserData.BasePlan }>();

const exchangeStationMap: Record<string, string> = {
  AI1: 'Antares Station',
  CI1: 'Benten Station',
  IC1: 'Hortus Station',
  NC1: 'Moria Station',
  CI2: 'Arclight Station',
  NC2: 'Hubur Station',
};
const exchanges = computed(() => withOptionalRareExchanges(Object.keys(exchangeStationMap)));

// IC1 永不被过滤，因此这里的结果一定在列表内。
const initialExchange =
  plan.exchange && exchanges.value.includes(plan.exchange) ? plan.exchange : 'IC1';
const exchange = ref(initialExchange);
const useCXInv = ref(true);
const includeFlightControl = ref(true);
const {
  transferMode,
  selectedShipId,
  eligibleShips,
  shipOptions,
  shipsReady,
  selectedShip,
  shipMissing,
} = useShipTransfer(exchange);

const planetEnv = ref<PlanetEnvironment | undefined>();
const planetEnvLoading = ref(false);
const planetEnvFailed = ref(false);
let planetEnvRequest = 0;

void loadFioBuildings();

// 星球环境建材与 PLAN 面板同一套规则（MCG/AEF、重力、气压、温度）。
function envMaterials(areaCost: number, env: PlanetEnvironment): Record<string, number> {
  const mats: Record<string, number> = {};
  if (env.surface) {
    mats['MCG'] = areaCost * 4;
  } else {
    mats['AEF'] = Math.ceil(areaCost / 3);
  }
  if (env.gravity < 0.25) {
    mats['MGC'] = 1;
  } else if (env.gravity > 2.5) {
    mats['BL'] = 1;
  }
  if (env.pressure < 0.25) {
    mats['SEA'] = areaCost;
  } else if (env.pressure > 2.0) {
    mats['HSE'] = 1;
  }
  if (env.temperature < -25) {
    mats['INS'] = areaCost * 10;
  } else if (env.temperature > 75) {
    mats['TSH'] = 1;
  }
  return mats;
}

async function fetchPlanetEnv() {
  const id = planetNaturalId(plan.planet);
  const request = ++planetEnvRequest;
  planetEnvFailed.value = false;
  if (!id) {
    planetEnv.value = undefined;
    planetEnvLoading.value = false;
    return;
  }
  planetEnvLoading.value = true;
  try {
    const env = await loadPlanetEnvironment(id);
    if (request !== planetEnvRequest) {
      return;
    }
    planetEnv.value = env;
    planetEnvFailed.value = env === undefined;
  } catch {
    if (request === planetEnvRequest) {
      planetEnv.value = undefined;
      planetEnvFailed.value = true;
    }
  } finally {
    if (request === planetEnvRequest) {
      planetEnvLoading.value = false;
    }
  }
}
void fetchPlanetEnv();

const buildingCount = (pb: PlannedBuilding) =>
  pb.count !== 0 ? pb.count : pb.recipes.reduce((sum, r) => sum + r.count, 0);

// 汇总计划建筑所需建材（基础 + 环境）。
const materials = computed<Record<string, number>>(() => {
  const result: Record<string, number> = {};
  const buildings = fioBuildingsStore.buildings;
  if (!buildings) {
    return result;
  }
  for (const pb of plan.buildings as PlannedBuilding[]) {
    const fb = buildings.find(x => x.Ticker === pb.ticker);
    if (!fb) {
      continue;
    }
    const count = buildingCount(pb);
    for (const cost of fb.BuildingCosts) {
      if (!cost.CommodityTicker) {
        continue;
      }
      result[cost.CommodityTicker] = (result[cost.CommodityTicker] ?? 0) + cost.Amount * count;
    }
    if (planetEnv.value) {
      for (const [ticker, amount] of Object.entries(envMaterials(fb.AreaCost, planetEnv.value))) {
        result[ticker] = (result[ticker] ?? 0) + amount * count;
      }
    }
  }
  return result;
});

const sortedMaterials = computed(() =>
  Object.entries(materials.value).sort((a, b) => a[0].localeCompare(b[0])),
);

const envNotReady = computed(
  () =>
    planetNaturalId(plan.planet) !== '' &&
    (planetEnvLoading.value || planetEnv.value === undefined),
);

const packageName = computed(() => {
  const token = planetToken(plan.planet);
  return `GOUCAI${token ? ` ${token}` : ''}`;
});
const warehouseName = computed(() => `${exchangeStationMap[exchange.value]} Warehouse`);

function onGenerateClick() {
  if (shipMissing.value || envNotReady.value) {
    return;
  }
  const groupName = 'Construction';
  const actions: UserData.ActionData[] = [
    {
      type: 'CX Buy',
      name: 'CX Buy',
      group: groupName,
      exchange: exchange.value,
      buyPartial: false,
      allowUnfilled: false,
      useCXInv: useCXInv.value,
    },
  ];
  actions.push(
    ...buildShippingActions({
      group: groupName,
      originWarehouse: warehouseName.value,
      transferMode: transferMode.value,
      shipDestination: selectedShip.value?.destination,
      includeFlightControl: includeFlightControl.value,
      flightDestination: plan.planet,
    }),
  );
  const pkg: UserData.ActionPackageData = {
    global: { name: packageName.value },
    groups: [
      {
        type: 'Manual',
        name: groupName,
        materials: { ...materials.value },
      },
    ],
    actions,
  };

  const existing = userData.actionPackages.find(x => x.global.name === packageName.value);
  if (existing) {
    const index = userData.actionPackages.indexOf(existing);
    userData.actionPackages[index] = pkg;
  } else {
    userData.actionPackages.push(pkg);
  }
  showBuffer(`XIT ACT_${packageName.value.replace(/\s+/g, '_')}`);
}
</script>

<template>
  <div :class="C.DraftConditionEditor.form">
    <SectionHeader>生成建造购材 ACT 包</SectionHeader>
    <div v-if="fioBuildingsStore.loading" :class="$style.notice">正在载入建筑数据...</div>
    <div v-else-if="fioBuildingsStore.error" :class="$style.notice">
      建筑数据加载失败，无法连接 FIO。
    </div>
    <div v-else-if="sortedMaterials.length === 0" :class="$style.notice">
      计划中没有可识别的建筑。
    </div>
    <form v-else>
      <div v-if="planetEnvLoading" :class="$style.notice">正在读取星球环境数据...</div>
      <div v-else-if="planetEnvFailed" :class="$style.warning">
        星球环境数据加载失败，暂不能生成包含环境建材的采购包。
        <PrunButton dark inline @click="fetchPlanetEnv">重试</PrunButton>
      </div>
      <Active label="计划">
        <span>{{ plan.name }}（{{ plan.planet || '未指定星球' }}）</span>
      </Active>
      <Active label="交易所">
        <SelectInput v-model="exchange" :options="exchanges" />
      </Active>
      <Active label="转运方式">
        <SelectInput v-model="transferMode" :options="transferModeOptions" />
      </Active>
      <Active v-if="transferMode === 'ship'" label="装船飞船">
        <SelectInput v-model="selectedShipId" :options="shipOptions" />
      </Active>
      <div v-if="transferMode === 'ship' && !shipsReady" :class="$style.warning">
        飞船数据尚未载入，请先打开 FLT 或 SHP 窗口。
      </div>
      <div
        v-else-if="transferMode === 'ship' && eligibleShips.length === 0"
        :class="$style.warning">
        当前交易所空间站没有可用飞船。
      </div>
      <Active v-if="transferMode === 'ship' && plan.planet" label="航行控制">
        <div :class="$style.options">
          <RadioItem v-model="includeFlightControl"
            >装船后打开航行控制，目的地：{{ plan.planet }}</RadioItem
          >
        </div>
      </Active>
      <Active label="扣除 CX 库存" tooltip="购买时扣除交易所仓库中已有的材料数量。">
        <RadioItem v-model="useCXInv">扣除 CX 仓库已有库存</RadioItem>
      </Active>
      <Active v-if="transferMode !== 'none'" label="转运起点">
        <span>{{ warehouseName }}</span>
      </Active>
      <div :class="$style.materials">
        <SectionHeader>建材清单</SectionHeader>
        <table>
          <thead>
            <tr>
              <th>材料</th>
              <th>数量</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[ticker, amount] in sortedMaterials" :key="ticker">
              <td>{{ ticker }}</td>
              <td>{{ amount }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <Commands>
        <PrunButton primary :disabled="shipMissing || envNotReady" @click="onGenerateClick">
          生成
        </PrunButton>
      </Commands>
    </form>
  </div>
</template>

<style module>
.notice {
  margin: 8px;
}

.warning {
  margin: 8px;
  color: var(--rp-skin-warning, #e8a33d);
}

.options {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.materials {
  max-height: 220px;
  overflow-y: auto;
  margin-top: 8px;
}
</style>
