<script setup lang="ts">
import ActionBar from '@src/components/ActionBar.vue';
import PrunButton from '@src/components/PrunButton.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import { showConfirmationOverlay } from '@src/infrastructure/prun-ui/tile-overlay';
import { userData } from '@src/store/user-data';
import { getTileState } from '@src/store/user-data-tiles';
import { openBasePlan, openBlankPlan } from './open-plan';
import {
  formatChainPlanModeLabel,
  formatChainPlanTargets,
  openBlankChainPlan,
  openChainPlan,
} from '@src/features/XIT/CHAIN/open-chain';
import removeArrayElement from '@src/utils/remove-array-element';
import { ddmmyyyy, hhmm } from '@src/utils/format';
import { openPlanActWindow } from './plan-act-launch';

import PlanComparison from './PlanComparison.vue';

const plans = computed(() => userData.basePlans);
const chainPlans = computed(() => userData.chainPlans);
const comparison = ref(false);

function onNewClick() {
  openBlankPlan();
}

function onNewChainClick() {
  openBlankChainPlan();
}

function onOpenClick(plan: UserData.BasePlan) {
  openBasePlan(plan);
}

function onDeleteClick(ev: Event, plan: UserData.BasePlan) {
  showConfirmationOverlay(ev, () => removeArrayElement(userData.basePlans, plan), {
    message: `确定要删除计划 "${plan.name}" 吗？`,
    confirmLabel: '删除',
  });
}

function onOpenChainClick(plan: UserData.ChainPlan) {
  openChainPlan(plan);
}

function onDeleteChainClick(ev: Event, plan: UserData.ChainPlan) {
  showConfirmationOverlay(ev, () => removeArrayElement(userData.chainPlans, plan), {
    message: `确定要删除产业链规划 "${plan.name}" 吗？`,
    confirmLabel: '删除',
  });
}

function onGenerateActClick(plan: UserData.BasePlan) {
  openPlanActWindow('GOUCAI', plan);
}

function onGenerateSupplyActClick(plan: UserData.BasePlan) {
  openPlanActWindow('BUJI', plan);
}

// 打开 XIT BMAT 比价表，并预选该计划。
function onTableClick(plan: UserData.BasePlan) {
  const ws = getTileState<{ planId?: string }>('bmat-plan-id');
  ws.planId = plan.id;
  showBuffer('XIT BMAT');
}

function formatDate(ts: number) {
  return `${ddmmyyyy(ts)} ${hhmm(ts)}`;
}
</script>

<template>
  <ActionBar>
    <PrunButton primary @click="onNewClick">新建计划</PrunButton>
    <PrunButton neutral @click="onNewChainClick">新建产业链规划</PrunButton>
    <PrunButton :primary="comparison" :neutral="!comparison" @click="comparison = !comparison"
      >方案对比</PrunButton
    >
  </ActionBar>
  <PlanComparison v-if="comparison" />
  <template v-else>
    <SectionHeader>基地计划</SectionHeader>
    <table>
      <thead>
        <tr>
          <th>名称</th>
          <th>星球</th>
          <th>保存时间</th>
          <th>直接购买</th>
          <th>比价购买</th>
          <th :class="$style.operationCol">操作</th>
        </tr>
      </thead>
      <tbody v-if="plans.length === 0">
        <tr>
          <td colspan="6">暂无计划，点「新建计划」开始规划。</td>
        </tr>
      </tbody>
      <tbody v-else>
        <tr v-for="plan in plans" :key="plan.id">
          <td>
            <span :class="[C.Link.link, $style.nameLink]" @click="onOpenClick(plan)">
              {{ plan.name }}
            </span>
          </td>
          <td>{{ plan.planet || '—' }}</td>
          <td>{{ formatDate(plan.savedAt) }}</td>
          <td>
            <PrunButton dark inline @click="onGenerateActClick(plan)">建材</PrunButton>
            <PrunButton dark inline @click="onGenerateSupplyActClick(plan)">补给</PrunButton>
          </td>
          <td>
            <PrunButton dark inline @click="onTableClick(plan)">建材/补给</PrunButton>
          </td>
          <td :class="$style.operationCol">
            <PrunButton danger inline title="删除计划" @click="onDeleteClick($event, plan)"
              >✕</PrunButton
            >
          </td>
        </tr>
      </tbody>
    </table>

    <SectionHeader>产业链规划</SectionHeader>
    <table>
      <thead>
        <tr>
          <th>名称</th>
          <th>模式</th>
          <th>目标产物</th>
          <th>基地数</th>
          <th>保存时间</th>
          <th :class="$style.operationCol">操作</th>
        </tr>
      </thead>
      <tbody v-if="chainPlans.length === 0">
        <tr>
          <td colspan="6">暂无产业链规划，可在 XIT CHAIN 中点击「保存规划至 JH」。</td>
        </tr>
      </tbody>
      <tbody v-else>
        <tr v-for="plan in chainPlans" :key="plan.id">
          <td>
            <span :class="[C.Link.link, $style.nameLink]" @click="onOpenChainClick(plan)">
              {{ plan.name }}
            </span>
          </td>
          <td>{{ formatChainPlanModeLabel(plan) }}</td>
          <td>{{ formatChainPlanTargets(plan) }}</td>
          <td>{{ plan.baseCount ?? '—' }}</td>
          <td>{{ formatDate(plan.savedAt) }}</td>
          <td :class="$style.operationCol">
            <PrunButton
              danger
              inline
              title="删除产业链规划"
              @click="onDeleteChainClick($event, plan)"
              >✕</PrunButton
            >
          </td>
        </tr>
      </tbody>
    </table>
  </template>
</template>

<style module>
.nameLink {
  cursor: pointer;
}

/* 默认继承表格文字色；悬停沿用游戏链接的变色与下划线。 */
.nameLink:not(:hover) {
  color: inherit !important;
}

.nameLink:hover {
  text-decoration: underline;
  text-underline-offset: 2px;
}

.operationCol {
  text-align: center;
}
</style>
