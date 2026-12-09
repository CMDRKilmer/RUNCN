<script setup lang="ts">
import Active from '@src/components/forms/Active.vue';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { getEntityNameFromAddress } from '@src/infrastructure/prun-api/data/addresses';
import SelectInput from '@src/components/forms/SelectInput.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import { comparePlanets } from '@src/core/game-lookups';
import TextInput from '@src/components/forms/TextInput.vue';
import RadioItem from '@src/components/forms/RadioItem.vue';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { configurableValue } from '@src/features/XIT/ACT/shared-types';

const { group } = defineProps<{ group: UserData.MaterialGroupData }>();

const planets = computed(() => {
  const planets = (sitesStore.all.value ?? [])
    .map(x => getEntityNameFromAddress(x.address))
    .filter(x => x !== undefined)
    .sort(comparePlanets);
  planets.unshift(configurableValue);
  return planets;
});

const planet = ref(group.planet ?? planets.value[0]);
const planetError = ref(false);

const days = ref(
  typeof group.days === 'string' ? parseInt(group.days || '10') : (group.days ?? 10),
);
const daysError = ref(false);

const exclusions = ref(group.exclusions?.join(', ') ?? '');

const useBaseInventory = ref(group.useBaseInv ?? true);
const limitToStorage = ref(group.limitToStorage ?? false);
const limitToCargo = ref(group.cargoWeight !== undefined && group.cargoVolume !== undefined);
const cargoWeight = ref(group.cargoWeight ?? 0);
const cargoVolume = ref(group.cargoVolume ?? 0);
const cargoWeightError = ref(false);
const cargoVolumeError = ref(false);

const workforceOnly = ref(group.consumablesOnly ?? false);

function validate() {
  let isValid = true;
  planetError.value = !planet.value;
  isValid &&= !planetError.value;
  daysError.value = days.value <= 0;
  isValid &&= !daysError.value;
  cargoWeightError.value = limitToCargo.value && cargoWeight.value <= 0;
  isValid &&= !cargoWeightError.value;
  cargoVolumeError.value = limitToCargo.value && cargoVolume.value <= 0;
  isValid &&= !cargoVolumeError.value;
  return isValid;
}

function save() {
  group.planet = planet.value;
  group.days = days.value;
  group.exclusions = exclusions.value
    .split(',')
    .map(x => materialsStore.getByTicker(x.trim())?.ticker)
    .filter(x => x !== undefined);
  group.useBaseInv = useBaseInventory.value;
  group.limitToStorage = limitToStorage.value;
  if (limitToCargo.value) {
    group.cargoWeight = cargoWeight.value;
    group.cargoVolume = cargoVolume.value;
  } else {
    delete group.cargoWeight;
    delete group.cargoVolume;
  }
  group.consumablesOnly = workforceOnly.value;
}

defineExpose({ validate, save });
</script>

<template>
  <Active label="星球" :error="planetError">
    <SelectInput v-model="planet" :options="planets" />
  </Active>
  <Active label="天数" tooltip="补充该星球所需的供应天数。" :error="daysError">
    <NumberInput v-model="days" />
  </Active>
  <Active label="按限仓购买" tooltip="开启时，按执行时的基地仓储上限计算补给量。">
    <RadioItem v-model="limitToStorage">按限仓购买</RadioItem>
  </Active>
  <Active label="按舱容填满" tooltip="开启时，在需求范围内按指定舱容上限贪心填满。">
    <RadioItem v-model="limitToCargo">按舱容填满</RadioItem>
  </Active>
  <Active
    v-if="limitToCargo"
    label="舱容重量 (t)"
    tooltip="装船可用重量上限（吨）。"
    tooltip-position="top"
    :error="cargoWeightError">
    <NumberInput v-model="cargoWeight" />
  </Active>
  <Active
    v-if="limitToCargo"
    label="舱容体积 (m³)"
    tooltip="装船可用体积上限（立方米）。"
    tooltip-position="top"
    :error="cargoVolumeError">
    <NumberInput v-model="cargoVolume" />
  </Active>
  <Active label="材料排除" tooltip="要从组中排除的材料。用逗号分隔材料代码。">
    <TextInput v-model="exclusions" />
  </Active>
  <Active label="使用基地库存" tooltip="计算总量时是否将基地中现有材料计入。">
    <RadioItem v-model="useBaseInventory">使用基地库存</RadioItem>
  </Active>
  <Active label="仅劳动力" tooltip="是否将材料组限制为仅包含劳动力消耗品。">
    <RadioItem v-model="workforceOnly">仅劳动力</RadioItem>
  </Active>
</template>
