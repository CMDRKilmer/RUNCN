<script setup lang="ts">
import { userData } from '@src/store/user-data';
import PrunLink from '@src/components/PrunLink.vue';
import PrunButton from '@src/components/PrunButton.vue';
import { getExchangeOptions } from '@src/features/XIT/CART/cart-utils';
import { planetsStore } from '@src/infrastructure/prun-api/data/planets';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { fixed02 } from '@src/utils/format';
import { comparePlanAtMarket } from './plan-comparison';
import { loadPlanetEnvironment, type PlanetEnvironment } from './plan-planet';
import { fioBuildingsStore, loadFioBuildings } from './fio-buildings';
import { loadWorkforceNeeds, workforceNeedsStore } from './workforce-needs';

const plans = computed(() => userData.basePlans);
const firstId = ref(plans.value[0]?.id ?? '');
const secondId = ref(plans.value[1]?.id ?? '');
const first = computed(() => plans.value.find(x => x.id === firstId.value));
const second = computed(() => plans.value.find(x => x.id === secondId.value));
const markets = computed(() => getExchangeOptions());
const market = ref(markets.value[0]?.value ?? 'IC1');
const environments = shallowRef(new Map<string, PlanetEnvironment>());
const loadingEnvironment = ref(false);
const refresh = ref(0);

function loadData() {
  void loadFioBuildings();
  void loadWorkforceNeeds();
  refresh.value += 1;
}
loadData();

watch(
  [first, second, () => materialsStore.fetched.value, refresh],
  async ([a, b], _, onCleanup) => {
    let active = true;
    onCleanup(() => {
      active = false;
    });
    environments.value = new Map();
    loadingEnvironment.value = true;
    const ids = new Set([a?.planet, b?.planet].filter((x): x is string => !!x));
    const values = await Promise.all(
      [...ids].map(async input => {
        const id = planetsStore.find(input.trim())?.naturalId ?? input.trim();
        return [input, await loadPlanetEnvironment(id)] as const;
      }),
    );
    if (active) {
      environments.value = new Map(
        values.filter(
          (entry): entry is readonly [string, PlanetEnvironment] => entry[1] !== undefined,
        ),
      );
      loadingEnvironment.value = false;
    }
  },
  { immediate: true },
);

const left = computed(
  () =>
    first.value &&
    comparePlanAtMarket(first.value, environments.value.get(first.value.planet), market.value),
);
const right = computed(
  () =>
    second.value &&
    comparePlanAtMarket(second.value, environments.value.get(second.value.planet), market.value),
);
const purchases = computed(() => {
  const a = left.value?.purchases;
  const b = right.value?.purchases;
  return a && b
    ? [...new Set([...a.keys(), ...b.keys()])].sort().map(ticker => ({
        ticker,
        a: a.get(ticker) ?? 0,
        b: b.get(ticker) ?? 0,
      }))
    : undefined;
});

function display(value?: number) {
  return value === undefined ? '—' : fixed02(value);
}

function delta(a?: number, b?: number) {
  return a === undefined || b === undefined ? '—' : `${b > a ? '+' : ''}${fixed02(b - a)}`;
}
</script>

<template>
  <div :class="$style.controls">
    <label
      >方案 A
      <select v-model="firstId"
        ><option v-for="plan in plans" :key="plan.id" :value="plan.id">{{
          plan.name
        }}</option></select
      ></label
    >
    <label
      >方案 B
      <select v-model="secondId"
        ><option v-for="plan in plans" :key="plan.id" :value="plan.id">{{
          plan.name
        }}</option></select
      ></label
    >
    <label
      >交易所
      <select v-model="market"
        ><option v-for="option in markets" :key="option.value" :value="option.value">{{
          option.label
        }}</option></select
      ></label
    >
    <PrunButton dark inline @click="loadData">刷新基础数据</PrunButton>
  </div>
  <p v-if="plans.length < 2">保存两个基地方案后即可比较。</p>
  <p v-else-if="firstId === secondId">请选择两个不同的方案。</p>
  <template v-else-if="left && right">
    <p>统一按 {{ market }} 近 30 日加权均价估值，经营估算含生产和劳动力消耗品。</p>
    <p v-if="loadingEnvironment">正在读取星球环境。</p>
    <p
      v-else-if="
        (first?.planet && !environments.has(first.planet)) ||
        (second?.planet && !environments.has(second.planet))
      "
      >部分星球环境数据缺失。</p
    >
    <p v-if="left.incomplete || right.incomplete">部分建筑或配方无法识别。</p>
    <p v-if="!first?.planet || !second?.planet">未指定星球的方案按基础建材核算。</p>
    <table>
      <thead
        ><tr
          ><th>指标</th><th>{{ first?.name }}</th
          ><th>{{ second?.name }}</th
          ><th>B − A</th></tr
        ></thead
      >
      <tbody>
        <tr
          ><td>占用面积</td><td>{{ display(left.area) }}</td
          ><td>{{ display(right.area) }}</td
          ><td>{{ delta(left.area, right.area) }}</td></tr
        >
        <tr
          ><td>建材投入</td><td>{{ display(left.cost) }}</td
          ><td>{{ display(right.cost) }}</td
          ><td>{{ delta(left.cost, right.cost) }}</td></tr
        >
        <tr
          ><td>日利润估算</td><td>{{ display(left.profit) }}</td
          ><td>{{ display(right.profit) }}</td
          ><td>{{ delta(left.profit, right.profit) }}</td></tr
        >
      </tbody>
    </table>
    <p
      v-if="
        left.cost === undefined ||
        right.cost === undefined ||
        left.profit === undefined ||
        right.profit === undefined
      "
      >「—」表示所需数据或报价未齐。</p
    >
    <h4>每日外购物料</h4>
    <table v-if="purchases">
      <thead
        ><tr><th>物料</th><th>方案 A</th><th>方案 B</th><th>B − A</th></tr></thead
      >
      <tbody>
        <tr v-if="purchases.length === 0"><td colspan="4">两个方案都无净外购物料。</td></tr>
        <tr v-for="row in purchases" :key="row.ticker">
          <td><PrunLink inline :command="`MAT ${row.ticker}`" /></td>
          <td>{{ display(row.a) }}</td
          ><td>{{ display(row.b) }}</td
          ><td>{{ delta(row.a, row.b) }}</td>
        </tr>
      </tbody>
    </table>
    <p v-else>等待配方、星球和劳动力数据。</p>
  </template>
  <p
    v-else-if="
      fioBuildingsStore.error || (!workforceNeedsStore.loading && !workforceNeedsStore.fetched)
    "
    >基础数据未齐，可刷新后重试。</p
  >
  <p v-else>正在读取方案数据。</p>
</template>

<style module>
.controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
</style>
