<script setup lang="ts">
import LoadingSpinner from '@src/components/LoadingSpinner.vue';
import ContsTabs, { type ContsTabItem } from '@src/features/XIT/CONTS/ContsTabs.vue';
import OverviewTab from '@src/features/XIT/CONTS/tabs/OverviewTab.vue';
import ConditionsTab from '@src/features/XIT/CONTS/tabs/ConditionsTab.vue';
import HaulTab from '@src/features/XIT/CONTS/tabs/HaulTab.vue';
import LoanTab from '@src/features/XIT/CONTS/tabs/LoanTab.vue';
import FactionTab from '@src/features/XIT/CONTS/tabs/FactionTab.vue';
import LedgerTab from '@src/features/XIT/CONTS/tabs/LedgerTab.vue';
import DraftTab from '@src/features/XIT/CONTS/tabs/DraftTab.vue';
import { CONTS_TAB_ALIASES, type ContsTabId } from '@src/features/XIT/CONTS/conts-tabs';
import { isLoanContract, isTransportContract } from '@src/features/XIT/CONTS/utils';
import { selfCurrentConditions } from '@src/core/balance/contract-conditions';
import { contractsStore, isFactionContract } from '@src/infrastructure/prun-api/data/contracts';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import { useTileState } from '@src/store/user-data-tiles';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';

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
    <ContsTabs v-model="activeTab" :tabs="tabs" />
    <div :class="hub.content">
      <DraftTab v-if="activeTab === 'draft'" />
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
