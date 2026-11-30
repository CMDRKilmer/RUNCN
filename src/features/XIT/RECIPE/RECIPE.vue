<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import PrunLink from '@src/components/PrunLink.vue';
import SearchInput from '@src/components/forms/SearchInput.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { fioBuildingsStore, loadFioBuildings } from '@src/features/XIT/PLAN/fio-buildings';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { fixed02 } from '@src/utils/format';
import { breakDownRecipe, indexRecipes } from './recipe-breakdown';
import { RECIPE_QUOTE_PARAM, recipeQuoteRef } from './recipe-quote';

const input = ref(useXitParameters()[0] ?? '');
const ticker = computed(() => input.value.trim().toUpperCase());
const quantity = ref<number | string>(1);
const choices = reactive<Record<string, string>>({});
void loadFioBuildings();

const recipes = computed(() => indexRecipes(fioBuildingsStore.buildings ?? []));
const known = computed(
  () => materialsStore.getByTicker(ticker.value) !== undefined || recipes.value.has(ticker.value),
);
const target = computed(() => Number(quantity.value));
const result = computed(() =>
  known.value && Number.isSafeInteger(target.value) && target.value > 0
    ? breakDownRecipe(ticker.value, target.value, recipes.value, choices)
    : undefined,
);
const canQuote = computed(
  () =>
    result.value !== undefined &&
    result.value.cycles.length === 0 &&
    result.value.purchases.length > 0 &&
    result.value.purchases.every(([, amount]) => Number.isSafeInteger(amount)),
);

function quote() {
  if (!canQuote.value || !result.value) {
    return;
  }
  recipeQuoteRef.value = {
    ticker: ticker.value,
    items: result.value.purchases.map(([material, amount]) => ({
      ticker: material,
      name: material,
      amount,
    })),
  };
  void showBuffer(`XIT CBUY ${RECIPE_QUOTE_PARAM}`);
}
</script>

<template>
  <div :class="$style.controls">
    <SearchInput v-model="input" placeholder="目标物料代码" />
    <label>目标数量 <input v-model.number="quantity" type="number" min="1" step="1" /></label>
    <PrunButton primary :disabled="!canQuote || !fioBuildingsStore.buildings" @click="quote"
      >CBUY 比价</PrunButton
    >
  </div>
  <p v-if="fioBuildingsStore.loading">读取配方数据中。</p>
  <PrunButton v-else-if="fioBuildingsStore.error" @click="loadFioBuildings"
    >重新读取配方</PrunButton
  >
  <template v-else-if="result">
    <p v-if="result.cycles.length > 0" :class="C.ColoredValue.negative">
      配方路径存在循环。请在 {{ result.cycles.join('、') }} 中选择外购或换配方。
    </p>
    <table>
      <thead
        ><tr><th>物料</th><th>需要</th><th>配方或外购</th><th>批数</th><th>合计投入</th></tr></thead
      >
      <tbody>
        <tr v-for="row in result.rows" :key="row.material">
          <td><PrunLink inline :command="`MAT ${row.material}`" /></td>
          <td>{{ fixed02(row.needed) }}</td>
          <td>
            <select
              :value="row.option?.id ?? 'buy'"
              @change="choices[row.material] = ($event.target as HTMLSelectElement).value">
              <option value="buy">外购</option>
              <option
                v-for="recipe in recipes.get(row.material)"
                :key="recipe.id"
                :value="recipe.id">
                {{ recipe.building }} · {{ recipe.recipe.RecipeName }}
              </option>
            </select>
          </td>
          <td>{{ row.option ? fixed02(row.batches) : '—' }}</td>
          <td>
            <span
              v-for="item in row.option?.recipe.Inputs"
              :key="item.CommodityTicker"
              :class="$style.material">
              {{ item.CommodityTicker }} ×
              {{
                fixed02(
                  item.CommodityTicker === row.material ? item.Amount : item.Amount * row.batches,
                )
              }}
              <template v-if="item.CommodityTicker === row.material">（起始）</template>
            </span>
          </td>
        </tr>
      </tbody>
    </table>
    <template v-if="result.cycles.length === 0">
      <h4>外购清单</h4>
      <p v-if="result.purchases.length === 0">所选配方无需外购原料。</p>
      <p v-else>
        <span
          v-for="[material, amount] in result.purchases"
          :key="material"
          :class="$style.material">
          {{ material }} × {{ fixed02(amount) }}
        </span>
      </p>
      <p>按标准整数批次估算。副产物未抵扣其他配方的用料。</p>
    </template>
  </template>
  <p v-else>请输入有效物料代码和正整数数量。</p>
</template>

<style module>
.controls {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}
.material {
  display: inline-block;
  margin-inline-end: 8px;
}
</style>
