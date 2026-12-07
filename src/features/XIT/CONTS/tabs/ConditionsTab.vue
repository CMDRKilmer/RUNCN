<script setup lang="ts">
import { isEmpty } from 'ts-extras';
import {
  selfCurrentConditions,
  selfNonCurrentConditions,
} from '@src/core/balance/contract-conditions';
import ConditionRow from '@src/features/XIT/CONTC/ConditionRow.vue';
import { timestampEachSecond } from '@src/utils/dayjs';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';

const current = computed(() =>
  (selfCurrentConditions.value ?? []).filter(x =>
    x.dependencies.every(dep => dep.status === 'FULFILLED'),
  ),
);

const nonCurrent = computed(() =>
  (selfNonCurrentConditions.value ?? []).filter(x =>
    x.dependencies.every(dep => dep.status === 'FULFILLED'),
  ),
);

const overdueCount = computed(
  () =>
    current.value.filter(
      x => Number.isFinite(x.deadline) && x.deadline <= timestampEachSecond.value,
    ).length,
);
</script>

<template>
  <div :class="hub.page">
    <div :class="hub.kpiGrid">
      <div :class="hub.kpiCard">
        <div :class="hub.kpiLabel">当前可执行条件</div>
        <div :class="hub.kpiValueRow">
          <span :class="[hub.kpiValue, current.length > 0 && hub.warn]">
            {{ current.length }} 项
          </span>
        </div>
      </div>

      <div :class="hub.kpiCard">
        <div :class="hub.kpiLabel">非当前 / 未来条件</div>
        <div :class="hub.kpiValueRow">
          <span :class="hub.kpiValue">{{ nonCurrent.length }} 项</span>
        </div>
      </div>

      <div :class="hub.kpiCard">
        <div :class="hub.kpiLabel">已逾期预警</div>
        <div :class="hub.kpiValueRow">
          <span :class="[hub.kpiValue, overdueCount > 0 && hub.bad]">{{ overdueCount }} 项</span>
        </div>
      </div>
    </div>

    <div :class="hub.card">
      <div :class="hub.cardHeader">
        <div :class="hub.cardTitleGroup">
          <span>当前条件</span>
          <span :class="hub.countBadge">{{ current.length }}</span>
        </div>
        <span :class="hub.muted">前置依赖已满足，需优先处理</span>
      </div>
      <div :class="hub.tableWrap">
        <table>
          <thead>
            <tr>
              <th>合同</th>
              <th>截止时间</th>
              <th>条件</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isEmpty(current)">
              <td colspan="3" :class="hub.emptyCell">没有待处理条件</td>
            </tr>
            <template v-else>
              <ConditionRow
                v-for="x in current"
                :key="x.condition.id"
                :contract="x.contract"
                :condition="x.condition"
                :deadline="x.deadline" />
            </template>
          </tbody>
        </table>
      </div>
    </div>

    <div :class="hub.card">
      <div :class="hub.cardHeader">
        <div :class="hub.cardTitleGroup">
          <span>非当前条件</span>
          <span :class="hub.countBadge">{{ nonCurrent.length }}</span>
        </div>
        <span :class="hub.muted">后续排期或等待触发的条件</span>
      </div>
      <div :class="hub.tableWrap">
        <table>
          <thead>
            <tr>
              <th>合同</th>
              <th>截止时间</th>
              <th>条件</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isEmpty(nonCurrent)">
              <td colspan="3" :class="hub.emptyCell">没有待处理条件</td>
            </tr>
            <template v-else>
              <ConditionRow
                v-for="x in nonCurrent"
                :key="x.condition.id"
                :contract="x.contract"
                :condition="x.condition"
                :deadline="x.deadline" />
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
