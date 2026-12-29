<script setup lang="ts">
import MaterialIcon from '@src/components/MaterialIcon.vue';
import PrunLink from '@src/components/PrunLink.vue';
import { fixed1, percent0 } from '@src/utils/format';
import type { ChainNodeOverride, ChainNodeResult, ChainPlannedBase } from '../domain/types';
import { fmtCandLabel, mktTone, NODE_STATUS_META, type Tone } from './formatters';
import s from './CHAIN.module.css';

const props = defineProps<{
  nodes: readonly ChainNodeResult[];
  targetTickers: readonly string[];
  bases: readonly ChainPlannedBase[];
  nodeOverrides: Readonly<Record<string, ChainNodeOverride>>;
  activeExchange: string;
}>();

const emit = defineEmits<{
  override: [ticker: string, value: string];
}>();

const targetSet = computed(() => new Set(props.targetTickers));
const baseLabelByKey = computed(() => new Map(props.bases.map(b => [b.key, b.label])));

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

const nodeOverrideValue = (ticker: string) => {
  const ov = props.nodeOverrides[ticker];
  return ov === undefined || ov.mode === 'auto'
    ? 'auto'
    : ov.mode === 'buy'
      ? 'buy'
      : (ov.recipeId ?? 'auto');
};

const formatBaseKeys = (keys: readonly string[]) =>
  keys.length === 0 ? '—' : keys.map(k => baseLabelByKey.value.get(k) ?? k).join('、');
</script>

<template>
  <div :class="s.tableWrap">
    <table :class="s.tbl">
      <thead>
        <tr>
          <th>层级</th>
          <th>物料</th>
          <th>状态</th>
          <th>当前配方 / 手动微调</th>
          <th :class="s.num">日需求</th>
          <th :class="s.num">日产出</th>
          <th :class="s.num">余量外销</th>
          <th :class="s.num">外购量</th>
          <th>归属基地</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="n in nodes" :key="n.ticker">
          <td :class="s.num">L{{ n.depth }}</td>
          <td>
            <span :class="s.row">
              <MaterialIcon :ticker="n.ticker" size="inline" />
              <PrunLink inline :command="`MAT ${n.ticker}`" />
            </span>
          </td>
          <td>
            <span :class="[s.pill, toneClass(NODE_STATUS_META[n.status].tone)]">
              {{ NODE_STATUS_META[n.status].text }}
            </span>
          </td>
          <td>
            <select
              :class="s.sel"
              :value="nodeOverrideValue(n.ticker)"
              @change="emit('override', n.ticker, ($event.target as HTMLSelectElement).value)">
              <option value="auto">
                自动{{
                  n.selectedBuilding
                    ? `（${n.selectedBuilding} · ${n.selectedRecipeName}）`
                    : '（外购）'
                }}
              </option>
              <option v-if="!targetSet.has(n.ticker)" value="buy">强制外购</option>
              <option v-for="cand in n.candidates" :key="cand.option.id" :value="cand.option.id">
                {{ fmtCandLabel(cand) }}
              </option>
            </select>
          </td>
          <td :class="s.num">{{ fixed1(n.dailyDemand) }}</td>
          <td :class="s.num">{{ fixed1(n.dailyProduced) }}</td>
          <td :class="s.num">
            <template v-if="n.dailySurplus > 0.01">
              {{ fixed1(n.dailySurplus) }}
              <span
                v-if="n.surplusMarketStatus && n.surplusMarketStatus !== 'unknown'"
                :class="[s.pill, toneClass(mktTone(n.surplusMarketStatus))]"
                :title="
                  n.dailyMarketVolume !== undefined
                    ? `${activeExchange} 日均成交 ${fixed1(n.dailyMarketVolume)}`
                    : ''
                ">
                {{
                  n.surplusMarketShare !== undefined && Number.isFinite(n.surplusMarketShare)
                    ? `占日成交 ${percent0(n.surplusMarketShare)}`
                    : '0 成交'
                }}
              </span>
            </template>
            <template v-else>—</template>
          </td>
          <td :class="s.num">{{ n.dailyBought > 0.01 ? fixed1(n.dailyBought) : '—' }}</td>
          <td>{{ formatBaseKeys(n.baseKeys) }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
