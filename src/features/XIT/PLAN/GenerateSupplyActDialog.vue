<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import Active from '@src/components/forms/Active.vue';
import Commands from '@src/components/forms/Commands.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import { userData } from '@src/store/user-data';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { isUserDataReadOnly } from '@src/infrastructure/storage/user-data-serializer';
import { withOptionalRareExchanges } from '@src/core/exchange-options';
import { fixed2 } from '@src/utils/format';
import {
  buildPlanSupplyActionPackage,
  calculatePlanSupply,
  combineSupplyDailyInputs,
  type SupplyMode,
  type SupplyScope,
} from './plan-supply';
import {
  EXCHANGE_STATION_MAP,
  getExchangeWarehouseName,
  transferModeOptions,
  useShipTransfer,
} from './plan-transfer';
import { planetNaturalId, planetToken } from './plan-naming';
import { loadWorkforceNeeds, workforceNeedsStore } from './workforce-needs';

const {
  productionInputs,
  workforceInputs,
  productionOutputs,
  defaultExchange,
  planet,
  hasWorkforceNeed,
  workforceReady,
  planetEnvMissing = false,
  retryingPlanetEnv = false,
} = defineProps<{
  productionInputs: Record<string, number>;
  workforceInputs: Record<string, number>;
  productionOutputs: Record<string, number>;
  defaultExchange: string;
  planet?: string;
  hasWorkforceNeed: boolean;
  workforceReady: boolean;
  planetEnvMissing?: boolean;
  retryingPlanetEnv?: boolean;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'retryPlanetEnv'): void;
}>();

const exchanges = computed(() => withOptionalRareExchanges(Object.keys(EXCHANGE_STATION_MAP)));
const initialExchange =
  defaultExchange && exchanges.value.includes(defaultExchange) ? defaultExchange : 'IC1';

const exchange = ref(initialExchange);
const {
  transferMode,
  selectedShipId,
  eligibleShips,
  shipOptions,
  shipsReady,
  selectedShip,
  shipMissing,
} = useShipTransfer(exchange);
const days = ref<number | undefined>(5);
const scope = ref<SupplyScope>('all');
const mode = ref<SupplyMode>('initial');
const useCXInv = ref(true);
const includeFlightControl = ref(true);

const modeOptions = [
  { label: '初始补给（不扣基地自产）', value: 'initial' },
  { label: '净补给（扣除基地自产）', value: 'net' },
];
const scopeOptions = [
  { label: '整个基地（生产 + 劳动力）', value: 'all' },
  { label: '仅生产投入', value: 'production' },
  { label: '仅劳动力消耗品', value: 'workforce' },
];

const readOnly = computed(() => isUserDataReadOnly());
const resolvedPlanet = computed(() => planetNaturalId(planet));
const warehouseName = computed(() => getExchangeWarehouseName(exchange.value));
const includesWorkforce = computed(() => scope.value !== 'production');
const workforceMissing = computed(
  () => includesWorkforce.value && hasWorkforceNeed && !workforceReady,
);
const affectsProduction = computed(() => scope.value !== 'workforce' || mode.value === 'net');
const planetEnvBlocked = computed(() => affectsProduction.value && planetEnvMissing);

const dailyMaterials = computed(() =>
  combineSupplyDailyInputs(
    productionInputs,
    workforceInputs,
    productionOutputs,
    scope.value,
    mode.value,
  ),
);
const supplyMaterials = computed(() =>
  calculatePlanSupply(
    productionInputs,
    workforceInputs,
    productionOutputs,
    days.value ?? 0,
    scope.value,
    mode.value,
  ),
);
const materialRows = computed(() =>
  Object.entries(supplyMaterials.value).map(([ticker, amount]) => ({
    ticker,
    amount,
    daily: dailyMaterials.value[ticker] ?? 0,
  })),
);
const canGenerate = computed(
  () =>
    !readOnly.value &&
    !workforceMissing.value &&
    !planetEnvBlocked.value &&
    !shipMissing.value &&
    materialRows.value.length > 0,
);
const packageName = computed(() => {
  const prefix = mode.value === 'initial' ? 'JIHUACHUSHI' : 'JIHUJING';
  const token = planetToken(planet);
  return `${prefix}${token ? ` ${token}` : ''}`;
});

function onGenerateClick() {
  if (isUserDataReadOnly() || !canGenerate.value) {
    return;
  }
  const pkg = buildPlanSupplyActionPackage({
    packageName: packageName.value,
    amounts: supplyMaterials.value,
    exchange: exchange.value,
    originWarehouse: warehouseName.value,
    useCXInv: useCXInv.value,
    transferMode: transferMode.value,
    shipDestination: selectedShip.value?.destination,
    includeFlightControl: includeFlightControl.value,
    flightDestination: resolvedPlanet.value || undefined,
    mode: mode.value,
  });
  const existingIdx = userData.actionPackages.findIndex(x => x.global.name === packageName.value);
  if (existingIdx >= 0) {
    userData.actionPackages[existingIdx] = pkg;
  } else {
    userData.actionPackages.push(pkg);
  }
  void showBuffer(`XIT ACT_${packageName.value.replace(/\s+/g, '_')}`).catch(() => undefined);
  emit('close');
}
</script>

<template>
  <div :class="C.DraftConditionEditor.form">
    <SectionHeader>{{ mode === 'initial' ? '生成初始补给 ACT' : '生成净补给 ACT' }}</SectionHeader>
    <div v-if="mode === 'initial'" :class="$style.notice">
      按 XIT 初始口径：每日完整投入 × 天数，向上取整；不扣基地自产。新建基地没有现有库存。
    </div>
    <div v-else :class="$style.notice">
      按净补给口径：生产投入 + 劳动力消耗 − 计划自产，按天数向上取整；不扣实际库存。
    </div>
    <form>
      <Active label="新基地星球">
        <span>{{ resolvedPlanet || '未指定星球' }}</span>
      </Active>
      <Active label="补给口径" tooltip="初始补给不扣自产；净补给按计划的日净需求计算。">
        <SelectInput v-model="mode" :options="modeOptions" />
      </Active>
      <Active label="补给天数" tooltip="每种投入按该天数准备，数量逐项向上取整。">
        <NumberInput v-model="days" :min="1" :integer="true" />
      </Active>
      <Active label="补给范围">
        <SelectInput v-model="scope" :options="scopeOptions" />
      </Active>
      <Active label="采购交易所">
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
      <Active v-if="transferMode === 'ship' && resolvedPlanet" label="航行控制">
        <div :class="$style.options">
          <RadioItem v-model="includeFlightControl">
            装船后打开航行控制，目的地：{{ resolvedPlanet }}
          </RadioItem>
        </div>
      </Active>
      <Active label="采购选项">
        <div :class="$style.options">
          <RadioItem v-model="useCXInv">扣除 CX 仓库已有库存</RadioItem>
        </div>
      </Active>
      <Active v-if="transferMode !== 'none'" label="转运起点">
        <span>{{ warehouseName }}</span>
      </Active>
    </form>

    <div v-if="readOnly" :class="$style.warning">
      当前用户数据处于只读保护模式，暂不能保存或生成 ACT 操作包。
    </div>
    <div v-if="planetEnvBlocked" :class="$style.warning">
      星球环境数据加载失败，暂不能生成受开采/农业影响的补给；请重试或选择劳动力初始补给。
      <PrunButton dark inline :disabled="retryingPlanetEnv" @click="emit('retryPlanetEnv')">
        {{ retryingPlanetEnv ? '重试中...' : '重试' }}
      </PrunButton>
    </div>
    <div v-if="workforceMissing" :class="$style.warning">
      劳动力消耗品数据尚未载入，暂不能生成含劳动力的补给；请稍候或选择“仅生产投入”。
      <PrunButton
        v-if="!workforceNeedsStore.loading"
        dark
        inline
        @click="void loadWorkforceNeeds()">
        重试
      </PrunButton>
    </div>
    <div
      v-if="!workforceMissing && !planetEnvBlocked && materialRows.length === 0"
      :class="$style.notice">
      没有需要补给的投入。
    </div>

    <div v-else-if="!workforceMissing && !planetEnvBlocked" :class="$style.materials">
      <SectionHeader>补给清单</SectionHeader>
      <table>
        <thead>
          <tr>
            <th>材料</th>
            <th>{{ mode === 'net' ? '每日净需求' : '每日投入' }}</th>
            <th>{{ days ?? 0 }} 天数量</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in materialRows" :key="row.ticker">
            <td>
              <MaterialIcon :ticker="row.ticker" size="inline-table" />
            </td>
            <td>{{ fixed2(row.daily) }}</td>
            <td>{{ row.amount }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <Commands>
      <PrunButton primary :disabled="!canGenerate" @click="onGenerateClick">生成</PrunButton>
      <PrunButton dark @click="emit('close')">取消</PrunButton>
    </Commands>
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
  max-height: 240px;
  overflow-y: auto;
  margin-top: 8px;
}
</style>
