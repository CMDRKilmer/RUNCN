<script setup lang="ts">
import MaterialIcon from '@src/components/MaterialIcon.vue';
import PrunButton from '@src/components/PrunButton.vue';
import PrunLink from '@src/components/PrunLink.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import { fixed0, fixed1, fixed2 } from '@src/utils/format';
import type { FlowTableView, Tone } from '../state/selectors';
import { fmtMktBadge, mktTone } from './formatters';
import s from './CHAIN.module.css';

defineProps<{
  flowTables: readonly FlowTableView[];
  flowSummary: string;
}>();

const emit = defineEmits<{
  openCbuy: [days: number];
}>();

const toneClass = (t?: Tone) =>
  t === 'good'
    ? s.tGood
    : t === 'warn'
      ? s.tWarn
      : t === 'danger'
        ? s.tDanger
        : t === 'accent'
          ? s.tAccent
          : '';
</script>

<template>
  <div :class="s.col">
    <div :class="[s.strip, s.row, s.between]">
      <span :class="s.row">
        <PrunButton primary @click="emit('openCbuy', 7)">按 7 天净采购打开 CBUY</PrunButton>
        <PrunButton dark @click="emit('openCbuy', 14)">按 14 天净采购打开 CBUY</PrunButton>
      </span>
      <span :class="s.muted">{{ flowSummary }}</span>
    </div>

    <template v-for="sec in flowTables" :key="sec.title">
      <SectionHeader>{{ sec.title }}</SectionHeader>
      <p v-if="sec.rows.length === 0 && sec.empty" :class="s.muted">{{ sec.empty }}</p>
      <div v-else :class="s.tableWrap">
        <table :class="s.tbl">
          <thead>
            <tr>
              <th>物料</th>
              <th :class="s.num">{{ sec.amtCol }}</th>
              <template v-if="sec.depth">
                <th :class="s.num">市场日均成交</th>
                <th :class="s.num">{{ sec.depthCol }}</th>
              </template>
              <th v-if="sec.isSell">市场消化</th>
              <th :class="s.num">重量(t/天)</th>
              <th :class="s.num">体积(m³/天)</th>
              <th :class="s.num">单价</th>
              <th :class="s.num">{{ sec.valCol }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="x in sec.rows" :key="`${sec.title}-${x.ticker}`">
              <td>
                <span :class="s.row">
                  <MaterialIcon :ticker="x.ticker" size="inline" />
                  <PrunLink inline :command="`MAT ${x.ticker}`" />
                  <span v-if="sec.isSell && x.isTerminalSale" :class="[s.pill, s.tAccent]">
                    终端
                  </span>
                </span>
              </td>
              <td :class="s.num">{{ fixed1(x.dailyAmount) }}</td>
              <template v-if="sec.depth">
                <td :class="s.num">
                  {{
                    sec.isSell && x.hasMmBuy
                      ? 'MM 无限'
                      : x.dailyMarketVolume !== undefined
                        ? fixed1(x.dailyMarketVolume)
                        : '—'
                  }}
                </td>
                <td :class="s.num">
                  {{ x.orderBookDepth !== undefined ? fixed0(x.orderBookDepth) : '—' }}
                </td>
              </template>
              <td v-if="sec.isSell">
                <span :class="[s.pill, toneClass(mktTone(x.marketStatus))]">
                  {{ fmtMktBadge(x) }}
                </span>
              </td>
              <td :class="s.num">{{ fixed1(x.dailyWeight) }}</td>
              <td :class="s.num">{{ fixed1(x.dailyVolume) }}</td>
              <td :class="s.num">{{ fixed2(x.unitPrice) }}</td>
              <td :class="[s.num, sec.isSell ? C.ColoredValue.positive : C.ColoredValue.negative]">
                {{ sec.isSell ? '+' : '-' }}{{ fixed0(x.dailyValue) }}
                <span
                  v-if="sec.isSell && x.grossDailyValue !== undefined"
                  :class="s.muted"
                  :title="`全额估值 +${fixed0(x.grossDailyValue)}，超出吃货上限的 ${fixed1(x.unabsorbableAmount ?? 0)}/天 未计入利润`">
                  (全额 +{{ fixed0(x.grossDailyValue) }})
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>
