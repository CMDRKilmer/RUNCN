<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import Active from '@src/components/forms/Active.vue';
import Commands from '@src/components/forms/Commands.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import TextInput from '@src/components/forms/TextInput.vue';
import { withOptionalRareExchanges } from '@src/core/exchange-options';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { isUserDataReadOnly } from '@src/infrastructure/storage/user-data-serializer';
import { userData } from '@src/store/user-data';
import { fixed0 } from '@src/utils/format';
import {
  aggregateChainNetConstructionMaterials,
  buildConstructionActPackage,
  EXCHANGE_STATION_MAP,
  formatActBufferCommand,
  sanitizeActPackageName,
  type ChainBaseConstructionMaterialEntry,
  type ChainMaterialsActScope,
} from '../state/export';

const props = defineProps<{
  title: string;
  summaryLabel: string;
  defaultPackageName: string;
  defaultExchange?: string;
  entries: readonly ChainBaseConstructionMaterialEntry[];
  initialScope?: ChainMaterialsActScope;
  isGlobal?: boolean;
}>();

const emit = defineEmits<{ (e: 'close'): void }>();

const exchanges = computed(() => withOptionalRareExchanges(Object.keys(EXCHANGE_STATION_MAP)));
const initialExchange =
  props.defaultExchange && exchanges.value.includes(props.defaultExchange)
    ? props.defaultExchange
    : 'IC1';

const exchange = ref(initialExchange);
const packageName = ref(sanitizeActPackageName(props.defaultPackageName));
const packageNameError = ref(false);
const useCXInv = ref(true);
const includeTransfer = ref(true);
const scope = ref<ChainMaterialsActScope>(props.initialScope ?? 'all');
const offsetAcrossBases = ref(false);
const submitError = ref<string | undefined>();

watch(packageName, val => {
  packageNameError.value = val.trim().length === 0;
  submitError.value = undefined;
});

const hasBothRetrofitAndNew = computed(() => {
  if (!props.isGlobal) {
    return false;
  }
  let hasRetrofit = false;
  let hasNew = false;
  for (const entry of props.entries) {
    if (entry.isRetrofit) {
      hasRetrofit = true;
    } else {
      hasNew = true;
    }
  }
  return hasRetrofit && hasNew;
});

const scopeOptions = [
  { label: '全部基地（改造净需求 + 新建基地建材）', value: 'all' },
  { label: '仅改造现有基地净需求', value: 'retrofit_only' },
];

const aggregated = computed(() =>
  aggregateChainNetConstructionMaterials(props.entries, {
    scope: hasBothRetrofitAndNew.value ? scope.value : 'all',
    offsetAcrossBases: props.isGlobal ? offsetAcrossBases.value : false,
  }),
);

const sortedMaterials = computed(() =>
  Object.entries(aggregated.value.materials).sort(([a], [b]) => a.localeCompare(b)),
);

const totalUnits = computed(() =>
  sortedMaterials.value.reduce((sum, [, amount]) => sum + amount, 0),
);

const readOnly = computed(() => isUserDataReadOnly());

function onGenerateClick() {
  submitError.value = undefined;
  const trimmed = packageName.value.trim();
  if (!trimmed) {
    packageNameError.value = true;
    return;
  }
  if (isUserDataReadOnly()) {
    submitError.value = '当前存储处于只读保护模式，无法写入 ACT 包，请先解除只读保护。';
    return;
  }
  if (sortedMaterials.value.length === 0) {
    submitError.value = '当前范围内没有需要采购的正净需求建材。';
    return;
  }

  const finalName = sanitizeActPackageName(trimmed, props.defaultPackageName);
  const pkg = buildConstructionActPackage({
    packageName: finalName,
    exchange: exchange.value,
    useCXInv: useCXInv.value,
    includeTransfer: includeTransfer.value,
    materials: aggregated.value.materials,
  });

  const existingIndex = userData.actionPackages.findIndex(x => x.global.name === pkg.global.name);
  if (existingIndex >= 0) {
    userData.actionPackages[existingIndex] = pkg;
  } else {
    userData.actionPackages.push(pkg);
  }
  void showBuffer(formatActBufferCommand(pkg.global.name));
  emit('close');
}
</script>

<template>
  <div :class="C.DraftConditionEditor.form">
    <SectionHeader>{{ title }}</SectionHeader>
    <form>
      <Active label="范围对象">
        <span>{{ summaryLabel }}</span>
      </Active>
      <Active v-if="hasBothRetrofitAndNew" label="统计范围">
        <SelectInput v-model="scope" :options="scopeOptions" />
      </Active>
      <Active
        v-if="isGlobal && aggregated.hasCrossBaseSurplus"
        label="拆旧余料处理"
        tooltip="默认按单基地分别取正净需求汇总（更符合游戏内拆旧余料留在本地仓库的实际情况）；勾选后允许用一座基地的拆旧余料抵扣另一座基地的建造需求。">
        <RadioItem v-model="offsetAcrossBases">允许跨基地抵扣拆旧余料</RadioItem>
      </Active>
      <Active label="ACT 包名称" :error="packageNameError">
        <TextInput v-model="packageName" />
      </Active>
      <Active label="交易所">
        <SelectInput v-model="exchange" :options="exchanges" />
      </Active>
      <Active label="扣除 CX 库存" tooltip="购买时扣除交易所仓库中已有的材料数量。">
        <RadioItem v-model="useCXInv">扣除 CX 仓库已有库存</RadioItem>
      </Active>
      <Active
        label="包含转运步骤"
        tooltip="在 CX Buy 后自动附带 MTRA（从交易所仓库转运至可配置目标飞船/仓库）。">
        <RadioItem v-model="includeTransfer">包含转运至飞船/仓库 (MTRA)</RadioItem>
      </Active>

      <div v-if="aggregated.missingEnvLabels.length > 0" :class="$style.warn">
        注意：以下基地暂缺星球环境参数，清单暂未计入其环境建材：{{
          aggregated.missingEnvLabels.join('、')
        }}
      </div>
      <div v-if="readOnly" :class="$style.warn">
        当前存储处于只读保护模式，无法保存 ACT 包；请先解除只读保护。
      </div>
      <div v-if="submitError" :class="$style.err">{{ submitError }}</div>

      <div v-if="sortedMaterials.length === 0" :class="$style.notice">
        当前范围内没有需要采购的正净需求建材（可能无需改造，或拆旧回收已覆盖新建需求）。
      </div>
      <div v-else :class="$style.materials">
        <SectionHeader>
          建材净需求清单（{{ sortedMaterials.length }} 种 · 共 {{ fixed0(totalUnits) }} 件）
        </SectionHeader>
        <table>
          <thead>
            <tr>
              <th>材料</th>
              <th>净采购量</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="[ticker, amount] in sortedMaterials" :key="ticker">
              <td>{{ ticker }}</td>
              <td>{{ fixed0(amount) }}</td>
            </tr>
          </tbody>
        </table>
      </div>

      <Commands>
        <PrunButton
          primary
          :disabled="readOnly || sortedMaterials.length === 0"
          @click="onGenerateClick">
          生成并打开 ACT
        </PrunButton>
      </Commands>
    </form>
  </div>
</template>

<style module>
.notice {
  margin: 8px;
}

.warn {
  margin: 6px 8px;
  color: #f0b429;
}

.err {
  margin: 6px 8px;
  color: #ff6b6b;
}

.materials {
  max-height: 220px;
  overflow-y: auto;
  margin-top: 8px;
}
</style>
