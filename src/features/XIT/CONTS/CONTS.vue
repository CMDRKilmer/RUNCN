<script setup lang="ts">
import { useId, watch } from 'vue';
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import ContsTabs, { type ContsTabItem } from '@src/features/XIT/CONTS/ContsTabs.vue';
import OverviewTab from '@src/features/XIT/CONTS/tabs/OverviewTab.vue';
import ConditionsTab from '@src/features/XIT/CONTS/tabs/ConditionsTab.vue';
import HaulTab from '@src/features/XIT/CONTS/tabs/HaulTab.vue';
import LoanTab from '@src/features/XIT/CONTS/tabs/LoanTab.vue';
import FactionTab from '@src/features/XIT/CONTS/tabs/FactionTab.vue';
import LedgerTab from '@src/features/XIT/CONTS/tabs/LedgerTab.vue';
import DraftTab from '@src/features/XIT/CONTS/tabs/DraftTab.vue';
import {
  CONTS_TAB_ALIASES,
  contsPanelId,
  contsTabId,
  type ContsTabId,
} from '@src/features/XIT/CONTS/conts-tabs';
import { isLoanContract, isTransportContract } from '@src/features/XIT/CONTS/utils';
import { selfCurrentConditions } from '@src/core/balance/contract-conditions';
import { contractsStore, isFactionContract } from '@src/infrastructure/prun-api/data/contracts';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { useTileState } from '@src/store/user-data-tiles';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';

interface DraftItem {
  ticker: string;
  amount: number;
  price?: number;
}

const props = defineProps<{
  initialTab?: ContsTabId;
}>();

const VALID_TABS = new Set<ContsTabId>([
  'overview',
  'conditions',
  'haul',
  'loan',
  'faction',
  'ledger',
  'draft',
]);

const parameters = useXitParameters();
const storedTab = useTileState<ContsTabId>('tab', props.initialTab ?? 'overview');
// 同一屏幕可同时打开多个合同中心，标签与内容面板的 DOM id 需要各自独立。
const domIdPrefix = useId();

const paramTab = CONTS_TAB_ALIASES[(parameters.at(0) ?? '').toUpperCase()];
if (paramTab !== undefined) {
  storedTab.value = paramTab;
} else if (props.initialTab !== undefined) {
  storedTab.value = props.initialTab;
}

const activeTab = computed<ContsTabId>({
  get: () => (VALID_TABS.has(storedTab.value) ? storedTab.value : 'overview'),
  set: value => {
    storedTab.value = value;
  },
});

// 起草标签在切换时会被卸载。物品清单和导入文本与头部字段一样写入 tile state，
// 切换游戏顶部标签或刷新浏览器后仍能恢复；提交状态只用于当前表单提示，不持久化。
const draftItems = useTileState<DraftItem[]>('draftItems', []);
const draftImportText = useTileState<string>('draftImportText', '');
const newDraftStatus = ref<string | null>(null);
const newDraftError = ref<string | null>(null);

watch(
  activeTab,
  tab => {
    if (tab === 'draft' && draftItems.value.length === 0) {
      draftItems.value = [{ ticker: '', amount: 0, price: 0 }];
    }
  },
  { immediate: true, flush: 'sync' },
);

const ACTIVE_STATUSES = new Set(['OPEN', 'CLOSED', 'PARTIALLY_FULFILLED', 'DEADLINE_EXCEEDED']);

const activeContracts = computed(() =>
  (contractsStore.all.value ?? []).filter(x => ACTIVE_STATUSES.has(x.status)),
);

const pendingConditionsCount = computed(
  () =>
    (selfCurrentConditions.value ?? []).filter(x =>
      x.dependencies.every(dep => dep.status === 'FULFILLED'),
    ).length,
);

const tabs = computed<ContsTabItem[]>(() => [
  { id: 'overview', label: '总览', badge: activeContracts.value.length },
  { id: 'conditions', label: '待办条件', badge: pendingConditionsCount.value, warn: true },
  {
    id: 'haul',
    label: '运输',
    badge: activeContracts.value.filter(isTransportContract).length,
  },
  {
    id: 'loan',
    label: '贷款',
    badge: activeContracts.value.filter(isLoanContract).length,
  },
  {
    id: 'faction',
    label: '派系',
    badge: activeContracts.value.filter(isFactionContract).length,
  },
  { id: 'ledger', label: '合作方往来' },
  { id: 'draft', label: '起草合同', separated: true },
]);
</script>

<template>
  <div :class="[hub.root, C.type.typeRegular, C.fonts.fontRegular]">
    <ContsTabs v-model="activeTab" :tabs="tabs" :dom-id-prefix="domIdPrefix" />
    <div
      :id="contsPanelId(domIdPrefix, activeTab)"
      :class="hub.content"
      role="tabpanel"
      :aria-labelledby="contsTabId(domIdPrefix, activeTab)">
      <DraftTab
        v-if="activeTab === 'draft'"
        v-model:items="draftItems"
        v-model:import-text="draftImportText"
        v-model:new-draft-status="newDraftStatus"
        v-model:new-draft-error="newDraftError" />
      <LoadingSpinner v-else-if="!contractsStore.fetched" />
      <template v-else>
        <OverviewTab v-if="activeTab === 'overview'" />
        <ConditionsTab v-else-if="activeTab === 'conditions'" />
        <HaulTab v-else-if="activeTab === 'haul'" />
        <LoanTab v-else-if="activeTab === 'loan'" />
        <FactionTab v-else-if="activeTab === 'faction'" />
        <LedgerTab v-else-if="activeTab === 'ledger'" />
      </template>
    </div>
  </div>
</template>
