<script setup lang="ts">
// 阶段 4：TradeOverlay 改打 /listings/:id/claim 端点。
//   接取挂单：扣 listing.remaining_amount + 创建一个独立 task（AWAITING_CONTRACT）。
//   amount 是接取量（≤ remainingAmount）；部分接取也走同一端点。

import { computed, ref, watch } from 'vue';
import type { OrgTask } from '@src/infrastructure/org-api/types';
import * as listingsApi from '@src/infrastructure/org-api/listings';
import { HttpError } from '@src/infrastructure/org-api/client';
import { getMaterialName } from '@src/infrastructure/prun-ui/i18n';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import Header from '@src/components/Header.vue';
import SectionHeader from '@src/components/SectionHeader.vue';
import ActionBar from '@src/components/ActionBar.vue';
import PrunButton from '@src/components/PrunButton.vue';
import NumberInput from '@src/components/forms/NumberInput.vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import { sendTaskToContd } from './utils';
import { fixed2 } from '@src/utils/format';

type Side = 'BUY' | 'SELL';

const props = defineProps<{
  // 目标挂单 ID
  listingId: string;
  ticker: string;
  // 挂单剩余可接取量（接取量必须 ≤ 此值）
  maxAmount: number;
  // 挂单单价 / 货币 / 交货地点（仅展示）
  price: number;
  currency: string;
  location?: string;
  // 挂单类型：B 接取表示我要卖给发布者；S 接取表示我要从发布者处买
  side: Side;
  // 发布者用户名（展示）
  publisher: string;
}>();

const emit = defineEmits<{
  (e: 'close'): void;
  // 接取成功后让 MarketView 刷新（挂单从 OPEN → 扣 remaining / CLOSED）
  (e: 'claimed'): void;
}>();

const material = computed(() => materialsStore.getByTicker(props.ticker));
const materialName = computed(() => getMaterialName(material.value) ?? props.ticker);

// 接取数量：默认 = 挂单 remainingAmount
const amount = ref<number>(props.maxAmount);
const error = ref('');
const contractWarning = ref('');
const loading = ref(false);
// 接取成功后保存完整 task 对象，供"创建合同"按钮调 sendTaskToContd。
// 任务一定有 listingId（来自 listing 接取路径），无需反转模板。
const claimedTask = ref<OrgTask | null>(null);
const claimedTaskId = computed(() => claimedTask.value?.id ?? null);
const creatingContract = ref(false);

const canSubmit = computed(() => {
  if (loading.value) {
    return false;
  }
  if (!Number.isFinite(amount.value) || (amount.value ?? 0) <= 0) {
    return false;
  }
  if ((amount.value ?? 0) > props.maxAmount) {
    return false;
  }
  return true;
});

watch(
  () => props.maxAmount,
  v => {
    amount.value = v;
  },
);

const totalCost = computed(() => {
  const amt = amount.value ?? 0;
  const pr = props.price;
  if (!Number.isFinite(amt) || !Number.isFinite(pr)) {
    return 0;
  }
  return amt * pr;
});

function inc(delta: number) {
  const current = Number.isFinite(amount.value) ? (amount.value ?? 0) : 0;
  const next = current + delta;
  if (next < 1) {
    amount.value = 1;
    return;
  }
  if (next > props.maxAmount) {
    amount.value = props.maxAmount;
    return;
  }
  amount.value = next;
}

async function onClaim() {
  if (!canSubmit.value) {
    return;
  }
  loading.value = true;
  error.value = '';
  try {
    // claimListing 返回 { task, listing }：
    //   task 是新建的反向合同载体（AWAITING_CONTRACT）
    //   listing 扣 remaining 后的最新快照
    const result = await listingsApi.claimListing(props.listingId, amount.value);
    claimedTask.value = result.task;
    emit('claimed');
  } catch (err) {
    error.value = err instanceof HttpError ? err.message : String(err);
  } finally {
    loading.value = false;
  }
}

// 在 PrUn CONTD 里创建新合同并自动填入 task 的合同条件。
// 新架构：task 一定有 listingId（来自 listing 接取），template 不需要反转。
async function onCreateContract() {
  if (!claimedTask.value) {
    return;
  }
  creatingContract.value = true;
  error.value = '';
  contractWarning.value = '';
  try {
    const result = await sendTaskToContd(
      claimedTask.value.contractJson,
      claimedTask.value.type,
      false, // creatorIsPublisher（新架构：合同由 claimer 创建）
      true, // taskHasListing：标记走"不反转"分支
    );
    if (!result.bufferOpened) {
      contractWarning.value = `草案 ${result.newNaturalId} 已保存，但详情窗口未确认打开，请手动打开 CONTD ${result.newNaturalId}${result.bufferError ? `（${result.bufferError}）` : ''}`;
    }
  } catch (err) {
    error.value = err instanceof HttpError ? err.message : String(err);
  } finally {
    creatingContract.value = false;
  }
}

function onClose() {
  emit('close');
}
</script>

<template>
  <div :class="$style.overlay" @click.self="onClose">
    <div :class="[C.DraftConditionEditor.form, C.fonts.fontRegular, $style.card]">
      <Header>{{ side === 'SELL' ? '市场接取 · 买' : '市场接取 · 卖' }}</Header>

      <!-- 上下文：商品 + 原任务 -->
      <div :class="$style.context">
        <MaterialIcon :ticker="ticker" size="medium" />
        <div :class="$style.contextText">
          <div :class="$style.materialName">{{ materialName }}（{{ ticker }}）</div>
          <div :class="$style.taskMeta">
            发布者：<strong>{{ publisher }}</strong> · 单价 <strong>{{ fixed2(price) }}</strong>
            {{ currency }}
          </div>
          <div v-if="location" :class="$style.taskLocation">交货地点：{{ location }}</div>
        </div>
      </div>

      <SectionHeader>接取数量</SectionHeader>
      <div :class="$style.form">
        <!--
          数量自定义控件：NumberInput + ± 按钮组。
          布局：上下两行
            1) NumberInput（占满宽度，行高清晰）
            2) 6 个 ± 按钮 + MAX 按钮（按比例分摊宽度）
          上限 = maxAmount；默认填满（接取全部）。
        -->
        <div :class="$style.qtyBlock">
          <div :class="$style.qtyInputRow">
            <span :class="$style.qtyLabel">接取数量</span>
            <NumberInput v-model="amount" :min="1" :max="maxAmount" :class="$style.qtyInput" />
          </div>
          <div :class="$style.qtyButtons">
            <button :class="$style.qtyBtn" type="button" @click="inc(-100)">−100</button>
            <button :class="$style.qtyBtn" type="button" @click="inc(-10)">−10</button>
            <button :class="$style.qtyBtn" type="button" @click="inc(-1)">−1</button>
            <button :class="$style.qtyBtn" type="button" @click="inc(1)">+1</button>
            <button :class="$style.qtyBtn" type="button" @click="inc(10)">+10</button>
            <button :class="$style.qtyBtn" type="button" @click="inc(100)">+100</button>
            <button
              :class="[$style.qtyBtn, $style.qtyBtnMax]"
              type="button"
              @click="amount = maxAmount">
              MAX
            </button>
          </div>
          <div :class="$style.qtyHint">
            挂单剩余可接取量：<strong>{{ maxAmount }}</strong>
          </div>
        </div>

        <div :class="$style.total">
          预估总价：<strong>{{ fixed2(totalCost) }}</strong> {{ currency }}
        </div>

        <div v-if="error" :class="$style.error">{{ error }}</div>
        <div v-if="contractWarning" :class="$style.warning">{{ contractWarning }}</div>

        <div v-if="claimedTask" :class="$style.success">
          <div :class="$style.successMsg">
            接取成功，任务 #{{ claimedTaskId }} 已进入「待关联合同」状态。
            <span v-if="amount < maxAmount">挂单剩余 {{ maxAmount - amount }} 仍在市场上。</span>
          </div>
          <div :class="$style.successActions">
            <PrunButton primary inline :disabled="creatingContract" @click="onCreateContract">
              {{ creatingContract ? '创建中…' : '创建合同' }}
            </PrunButton>
            <PrunButton dark inline @click="onClose">关闭</PrunButton>
          </div>
        </div>

        <ActionBar v-if="!claimedTask">
          <PrunButton dark inline type="button" @click="onClose">关闭</PrunButton>
          <PrunButton primary type="button" :disabled="!canSubmit" @click="onClaim">
            {{ loading ? '接取中…' : '接取此任务' }}
          </PrunButton>
        </ActionBar>
      </div>
    </div>
  </div>
</template>

<style module>
.overlay {
  /* position: absolute so the popup is constrained to the closest
     positioned ancestor (ORG window tile frame body), not the viewport. */
  position: absolute;
  inset: 0;
  z-index: 1200;
  background: rgba(0, 0, 0, 0.55);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  /* Prevent the dim overlay from scrolling with the underlying list. */
  overflow: auto;
}
.card {
  width: 100%;
  max-width: 480px;
  padding: 16px 20px 20px;
  box-shadow: 0 6px 24px rgba(0, 0, 0, 0.6);
}
.context {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  background: var(--panel-background-alt);
  border: 1px solid var(--panel-border);
  margin: 8px 0 4px;
}
.contextText {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.materialName {
  color: rgb(226, 230, 233);
  font-weight: 600;
}
.taskMeta {
  color: rgb(167, 176, 183);
  font-size: 11px;
}
.taskMeta strong {
  color: rgb(255, 200, 64);
  font-variant-numeric: tabular-nums;
}
.taskLocation {
  color: rgb(167, 176, 183);
  font-size: 11px;
}
.form {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 6px;
}
.qtyBlock {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.qtyInputRow {
  display: flex;
  align-items: center;
  gap: 12px;
}
.qtyLabel {
  flex: 0 0 80px;
  font-size: 12px;
  color: rgb(200, 208, 214);
}
.qtyInput {
  flex: 1;
}
.qtyInput :global(input) {
  box-sizing: border-box;
  width: 100%;
  padding: 4px 6px;
  border: 1px solid rgb(61, 74, 84);
  background: rgb(26, 33, 38);
  color: rgb(226, 230, 233);
  font: inherit;
  outline: none;
}
.qtyInput :global(input:focus) {
  border-color: rgb(var(--rp-accent-rgb));
  box-shadow: inset 0 0 0 1px rgb(var(--rp-accent-rgb));
  background: rgb(30, 38, 44);
}
.qtyButtons {
  display: grid;
  grid-template-columns: repeat(7, 1fr);
  gap: 2px;
}
.qtyBtn {
  padding: 6px 0;
  border: 1px solid rgb(61, 74, 84);
  background: rgb(26, 33, 38);
  color: rgb(226, 230, 233);
  cursor: pointer;
  font: inherit;
  font-size: 11px;
  text-align: center;
  border-radius: 2px;
  transition: border-color 0.1s ease;
}
.qtyBtn:hover {
  border-color: rgb(var(--rp-accent-rgb));
}
.qtyBtnMax {
  background: rgb(48, 38, 16);
  border-color: rgb(var(--rp-accent-rgb));
  color: rgb(255, 200, 64);
  font-weight: 600;
}
.qtyHint {
  font-size: 11px;
  color: rgb(148, 158, 166);
}
.qtyHint strong {
  color: rgb(255, 200, 64);
  font-variant-numeric: tabular-nums;
}
.total {
  font-size: 12px;
  color: rgb(200, 208, 214);
  padding: 4px 0;
}
.total strong {
  color: rgb(255, 200, 64);
  font-variant-numeric: tabular-nums;
}
.error {
  color: var(--text-negative);
  font-size: 12px;
  padding: 4px 0;
}
.warning {
  color: var(--rp-cc-status-warning-text, var(--rp-color-orange, #f0ad4e));
  font-size: 12px;
  padding: 6px 8px;
  background: rgba(240, 173, 78, 0.12);
  border: 1px solid rgba(240, 173, 78, 0.45);
  border-radius: 2px;
}
.success {
  color: var(--text-positive, #5cb85c);
  font-size: 12px;
  padding: 8px 10px;
  background: rgba(92, 184, 92, 0.08);
  border: 1px solid rgba(92, 184, 92, 0.3);
  border-radius: 2px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.successMsg {
  line-height: 1.5;
}
.successActions {
  display: flex;
  gap: 8px;
}
</style>
