<script setup lang="ts">
import MaterialIcon from '@src/components/MaterialIcon.vue';
import PrunButton from '@src/components/PrunButton.vue';
import { fixed1, fixed2, percent0 } from '@src/utils/format';
import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import type { PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import type { SearchPlanet } from '@src/features/XIT/PSEARCH/psearch-index';
import { HAB_TICKERS } from '../domain/housing';
import {
  DEFAULT_CHAIN_QUEUE_SLOTS,
  type ChainBaseManualEdit,
  type ChainPlannedBase,
} from '../domain/types';
import {
  clampInt,
  cogcOptionsFor,
  expertIndsFor,
  expName,
  isDualInd,
  type ProdRowView,
} from './formatters';
import s from './CHAIN.module.css';

const props = defineProps<{
  base: ChainPlannedBase;
  draft: ChainBaseManualEdit | undefined;
  rows: readonly ProdRowView[];
  pickedPlanet: SearchPlanet | undefined;
  planetEnv: PlanetEnvironment | undefined;
  liveCogcPrograms: readonly string[] | undefined;
  isExistingSite: boolean;
  planetShift: boolean;
  isPureRetrofit: boolean;
  bldMap: ReadonlyMap<string, FioBuilding>;
  bldgOpts: readonly { ticker: string; label: string }[];
  recFor: (ticker: string) => { optionId: string; label: string }[];
  addPick: string;
}>();

const emit = defineEmits<{
  updateCogc: [value: string];
  setExpert: [industry: string, count: number];
  toggleHousing: [manual: boolean];
  setHousing: [habTicker: string, count: number];
  changeBuilding: [gi: number, ticker: string];
  addRecipe: [gi: number];
  removeGroup: [gi: number];
  setCount: [gi: number, count: number];
  setLine: [gi: number, li: number, patch: { optionId?: string; ratio?: number }];
  removeRecipe: [gi: number, li: number];
  updateAddPick: [ticker: string];
  addBuilding: [];
}>();

const cogcLabelSuffix = computed(() => {
  if (props.isExistingSite && props.pickedPlanet) {
    return '（现有基地固定）';
  }
  if (isDualInd(props.base, props.bldMap, props.draft) && props.pickedPlanet) {
    return '（本星现有）';
  }
  return '';
});

const cogcValue = computed(() => {
  const raw = props.draft?.cogcIndustry ?? props.base.cogcIndustry;
  return raw === 'GENERAL' ? '' : raw;
});

const cogcOpts = computed(() =>
  cogcOptionsFor(
    props.base,
    props.bldMap,
    props.pickedPlanet,
    props.planetEnv,
    props.draft,
    props.liveCogcPrograms,
    props.isExistingSite,
  ),
);

const expertInds = computed(() => expertIndsFor(props.base, props.bldMap, props.draft));

function readInt(e: Event, min: number, max: number, prev: number): number {
  const el = e.target as HTMLInputElement;
  const v = clampInt(el.value, min, max, prev);
  el.value = String(v);
  return v;
}

const evVal = (e: Event) => (e.target as HTMLSelectElement).value;
</script>

<template>
  <div :class="s.col">
    <div :class="[s.strip, s.editDrawer, s.row]">
      <span :class="s.muted">编辑中（实时预览单基，完成编辑后点击「规划」同步全链）</span>
      <span v-if="planetShift" :class="[s.pill, s.tWarn]">
        {{ isPureRetrofit ? '完成编辑后将重新匹配现有基地' : '完成编辑后将重选星球' }}
      </span>
      <label :class="s.field">
        <span :class="s.lbl">CoGC{{ cogcLabelSuffix }}</span>
        <select :class="s.sel" :value="cogcValue" @change="emit('updateCogc', evVal($event))">
          <option v-for="o in cogcOpts" :key="o.value" :value="o.value">
            {{ o.label }}
          </option>
        </select>
      </label>
      <span v-for="ind in expertInds" :key="ind" :class="s.row">
        <span :class="s.lbl">{{ expName(ind) }}专家</span>
        <PrunButton
          dark
          @click="
            emit(
              'setExpert',
              ind,
              clampInt(((draft?.experts ?? base.experts)[ind] ?? 0) - 1, 0, 5, 0),
            )
          ">
          -
        </PrunButton>
        <strong>{{ (draft?.experts ?? base.experts)[ind] ?? 0 }}</strong>
        <PrunButton
          dark
          @click="
            emit(
              'setExpert',
              ind,
              clampInt(((draft?.experts ?? base.experts)[ind] ?? 0) + 1, 0, 5, 0),
            )
          ">
          +
        </PrunButton>
      </span>
      <span :class="s.row">
        <PrunButton
          v-if="draft?.housingCounts === undefined"
          dark
          @click="emit('toggleHousing', true)">
          手动调住房
        </PrunButton>
        <template v-else>
          <PrunButton dark @click="emit('toggleHousing', false)">恢复自动住房</PrunButton>
          <span v-for="hab in HAB_TICKERS" :key="hab" :class="s.row">
            <span>{{ hab }}</span>
            <input
              :class="s.miniInput"
              type="number"
              min="0"
              max="40"
              :value="draft.housingCounts[hab] ?? 0"
              @change="
                emit('setHousing', hab, readInt($event, 0, 40, draft.housingCounts[hab] ?? 0))
              " />
          </span>
        </template>
      </span>
    </div>

    <div :class="s.tableWrap">
      <table :class="s.tbl">
        <thead>
          <tr>
            <th>建筑</th>
            <th :class="s.num">数量</th>
            <th>配方 / 目标产出</th>
            <th :class="s.num">配方比例</th>
            <th :class="s.num">日净产</th>
            <th :class="s.num">需求</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.key">
            <td>
              <span v-if="row.li === 0" :class="s.row">
                <select
                  :class="[s.sel, s.selBldg]"
                  :value="row.bldg"
                  @change="emit('changeBuilding', row.gi, evVal($event))">
                  <option v-for="bo in bldgOpts" :key="bo.ticker" :value="bo.ticker">
                    {{ bo.label }}
                  </option>
                </select>
                <PrunButton dark @click="emit('addRecipe', row.gi)">+配方</PrunButton>
                <PrunButton dark @click="emit('removeGroup', row.gi)">×</PrunButton>
              </span>
            </td>
            <td :class="s.num">
              <span v-if="row.li === 0" :class="s.row">
                <PrunButton dark @click="emit('setCount', row.gi, row.count - 1)">-</PrunButton>
                <input
                  :class="s.miniInput"
                  type="number"
                  min="0"
                  max="60"
                  :value="row.count"
                  @change="emit('setCount', row.gi, readInt($event, 0, 60, row.count))" />
                <PrunButton dark @click="emit('setCount', row.gi, row.count + 1)">+</PrunButton>
              </span>
            </td>
            <td>
              <span :class="s.row">
                <MaterialIcon v-if="row.outputTicker" :ticker="row.outputTicker" size="inline" />
                <select
                  :class="[s.sel, s.selRecipe]"
                  :value="row.optionId"
                  @change="emit('setLine', row.gi, row.li, { optionId: evVal($event) })">
                  <option
                    v-for="ro in recFor(row.bldg)"
                    :key="ro.optionId"
                    :value="ro.optionId"
                    :disabled="
                      ro.optionId !== row.optionId &&
                      rows.some(
                        other =>
                          other.gi === row.gi &&
                          other.li !== row.li &&
                          other.optionId === ro.optionId,
                      )
                    ">
                    {{ ro.label }}
                  </option>
                </select>
                <PrunButton
                  v-if="row.lineCount > 1"
                  dark
                  @click="emit('removeRecipe', row.gi, row.li)">
                  ×
                </PrunButton>
              </span>
            </td>
            <td :class="s.num" :title="row.ratioTitle">
              <span v-if="row.lineCount > 1" :class="s.row">
                <input
                  :class="s.miniInput"
                  type="number"
                  min="0"
                  :max="DEFAULT_CHAIN_QUEUE_SLOTS"
                  :value="row.ratioPart"
                  @change="
                    emit('setLine', row.gi, row.li, {
                      ratio: readInt($event, 0, DEFAULT_CHAIN_QUEUE_SLOTS, row.ratioPart),
                    })
                  " />
                <span :class="s.muted">
                  ({{ row.orderShare !== undefined ? percent0(row.orderShare) : row.ratioText }})
                </span>
              </span>
              <template v-else>{{ row.ratioText }}</template>
            </td>
            <td
              :class="s.num"
              :title="row.dailyNetOutput !== undefined ? fixed2(row.dailyNetOutput) : undefined">
              {{ row.dailyNetOutput !== undefined ? fixed1(row.dailyNetOutput) : '—' }}
            </td>
            <td
              :class="s.num"
              :title="
                row.requiredDailyOutput !== undefined ? fixed2(row.requiredDailyOutput) : undefined
              ">
              {{ row.requiredDailyOutput !== undefined ? fixed1(row.requiredDailyOutput) : '—' }}
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div :class="s.row">
      <span :class="s.lbl">新增生产建筑：</span>
      <select :class="s.sel" :value="addPick" @change="emit('updateAddPick', evVal($event))">
        <option v-for="bo in bldgOpts" :key="bo.ticker" :value="bo.ticker">
          {{ bo.label }}
        </option>
      </select>
      <PrunButton dark @click="emit('addBuilding')">+ 添加建筑</PrunButton>
    </div>
  </div>
</template>
