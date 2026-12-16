<script setup lang="ts">
import { calculateHQUpgradeMaterials } from '@src/core/hq';
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import MaterialPurchaseTable from '@src/components/MaterialPurchaseTable.vue';
import { useTileState } from '@src/store/user-data-tiles';
import PrunButton from '@src/components/PrunButton.vue';
import Active from '@src/components/forms/Active.vue';
import Commands from '@src/components/forms/Commands.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import GenerateHQUCActDialog from './GenerateHQUCActDialog.vue';
import { showTileOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { setHqucQuote } from './hquc-quote';
import { getEntityNaturalIdFromAddress } from '@src/infrastructure/prun-api/data/addresses';

const from = useTileState('from', companyStore.value?.headquarters.level ?? 1);
const to = useTileState('to', from.value + 1);

const materials = computed(() => calculateHQUpgradeMaterials(from.value, to.value));

function reset() {
  from.value = companyStore.value?.headquarters.level ?? 1;
  to.value = from.value + 1;
}

function onGenerateAct(ev: Event) {
  showTileOverlay(ev, GenerateHQUCActDialog, { from: from.value, to: to.value });
}

// 联动 XIT CBUY 比价：只把材料清单放进模块内存，不写购物车、不发任何请求。
// 数量一律传整段区间的完整需求，仓库抵扣交给 CBUY 自己算（与 REPD/GOVH 一致）。
function onQuoteBuy() {
  // 材料由 calculateHQUpgradeMaterials 从 materialsStore 组装，ticker 必然存在；
  // 只过滤数量——区间非法（to <= from）时列表为空，此时不打开 CBUY。
  const items = materials.value
    .filter(x => Number.isFinite(x.amount) && x.amount > 0)
    .map(x => ({ ticker: x.material.ticker, name: x.material.ticker, amount: x.amount }))
    .sort((a, b) => a.ticker.localeCompare(b.ticker));
  if (items.length === 0) {
    return;
  }
  setHqucQuote({
    from: from.value,
    to: to.value,
    hqPlanet: getEntityNaturalIdFromAddress(companyStore.value?.headquarters?.address) ?? '',
    items,
  });
  // 按 XIT CBUY 自己登记的默认尺寸开窗：代填命令时游戏会先按屏幕空位给一个大
  // 尺寸，不显式指定就跟玩家手敲 `XIT CBUY` 开出来的窗口大小不一致。
  showBuffer('XIT CBUY HQUC', { size: xit.get('CBUY')?.bufferSize });
}
</script>

<template>
  <form>
    <Active label="从">
      <NumberInput v-model="from" />
    </Active>
    <Active label="到">
      <NumberInput v-model="to" />
    </Active>
    <Commands>
      <PrunButton primary @click="reset">重置</PrunButton>
      <PrunButton dark @click="onQuoteBuy">比价购买</PrunButton>
      <PrunButton dark @click="onGenerateAct">生成ACT购买包</PrunButton>
    </Commands>
  </form>
  <MaterialPurchaseTable :materials="materials" />
</template>

<style module>
.container {
  padding-top: 4px;
}

.selectors {
  padding-left: 4px;
}
</style>
