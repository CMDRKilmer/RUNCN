<script setup lang="ts">
import PrunButton from '@src/components/PrunButton.vue';
import DaysCell from '@src/features/XIT/BURN/DaysCell.vue';
import { getBaseAlias } from '@src/core/base-aliases';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { useTileState } from '@src/features/XIT/BURN/tile-state';
import { countDays, type BurnReportSection } from '@src/features/XIT/BURN/utils';

const { burn, showAct } = defineProps<{
  burn: BurnReportSection;
  hasMinimize?: boolean;
  minimized?: boolean;
  showAct?: boolean;
  onClick: () => void;
}>();

const days = computed(() => {
  if (
    burn.exchangeCode !== undefined &&
    Object.values(burn.burn).some(x => x.daysLeft === undefined)
  ) {
    return undefined;
  }
  return countDays(burn.burn);
});

// 基地别名（总览行没有 siteId，不显示别名）。
const alias = computed(() => (burn.siteId ? getBaseAlias(burn.siteId) : undefined));

// 星球行：名称跨到天数列之前，随后只剩天数一格。名称跨列数随 I/O 模式变化：
//   I/O 关闭：图标 / 库存 / 消耗 / 需要 / 天数      → colspan=4
//   I/O 开启：图标 / 库存 / 输入 / 输出 / 净变化 / 需要 / 天数 → colspan=6
const io = useTileState('io');
const nameColSpan = computed(() => (io.value ? 6 : 4));

function onActClick() {
  showBuffer(`XIT BURNGEN ${burn.planetName}`);
}
</script>

<template>
  <tr :class="$style.row">
    <td :colspan="nameColSpan" :class="$style.cell" @click="onClick">
      <span v-if="hasMinimize" :class="$style.minimize">
        {{ minimized ? '+' : '-' }}
      </span>
      <span>{{ burn.planetName }}</span>
      <span v-if="alias" :class="$style.alias">（{{ alias }}）</span>
      <PrunButton
        v-if="showAct && burn.naturalId"
        dark
        inline
        :class="$style.actButton"
        @click.stop="onActClick"
        >ACT</PrunButton
      >
    </td>
    <DaysCell v-if="days !== undefined" :days="days" />
    <td v-else>—</td>
  </tr>
</template>

<style module>
.row {
  border-bottom: 1px solid #2b485a;
}

.cell {
  font-weight: bold;
  font-size: 12px;
  cursor: pointer;
}

.alias {
  color: #888;
  margin-left: 4px;
}

.minimize {
  display: inline-block;
  width: 26px;
  text-align: center;
}

.actButton {
  margin-left: 8px;
}
</style>
