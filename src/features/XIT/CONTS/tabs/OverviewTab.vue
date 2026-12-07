<script setup lang="ts">
import { isEmpty } from 'ts-extras';
import SearchInput from '@src/components/forms/SearchInput.vue';
import StatusFilter from '@src/components/StatusFilter.vue';
import ContractOverviewRow from '@src/features/XIT/CONTS/ContractOverviewRow.vue';
import ContractRow from '@src/features/XIT/CONTS/ContractRow.vue';
import {
  calculateContractTotals,
  canAcceptContract,
  compareContracts,
  formatAmount,
  getContractIcons,
  isLoanContract,
  isTransportContract,
} from '@src/features/XIT/CONTS/utils';
import { contractsStore, isFactionContract } from '@src/infrastructure/prun-api/data/contracts';
import { buildShipmentIndex } from '@src/core/contract-shipment';
import { calculateDeadline } from '@src/core/balance/contract-conditions';
import { timestampEachSecond } from '@src/utils/dayjs';
import { formatCountdown } from '@src/utils/format';
import { useTileState } from '@src/store/user-data-tiles';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';

type CategoryFilter = 'all' | 'accept' | 'haul' | 'loan' | 'faction';
type ViewMode = 'enhanced' | 'conditions';

const CATEGORIES: { id: CategoryFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'accept', label: '待接受' },
  { id: 'haul', label: '货运' },
  { id: 'loan', label: '贷款' },
  { id: 'faction', label: '派系' },
];

const search = ref('');
const category = useTileState<CategoryFilter>('overview-category', 'all');
const viewMode = useTileState<ViewMode>('overview-mode', 'enhanced');
const showStatusFilter = ref(false);
const activeFilters = ref(
  new Set<string>(['OPEN', 'CLOSED', 'PARTIALLY_FULFILLED', 'DEADLINE_EXCEEDED']),
);

function matchesCategory(contract: PrunApi.Contract) {
  switch (category.value) {
    case 'accept':
      return canAcceptContract(contract);
    case 'haul':
      return isTransportContract(contract);
    case 'loan':
      return isLoanContract(contract);
    case 'faction':
      return isFactionContract(contract);
    default:
      return true;
  }
}

function matchesSearch(contract: PrunApi.Contract, query: string) {
  if (query === '') {
    return true;
  }
  const fields: string[] = [
    contract.name ?? '',
    contract.localId,
    contract.partner.name ?? '',
    contract.partner.code ?? '',
  ];
  for (const icon of getContractIcons(contract)) {
    if (icon.type === 'MATERIAL') {
      fields.push(icon.ticker);
    } else if (icon.shipmentId !== undefined) {
      fields.push(icon.shipmentId);
    }
  }
  return fields.some(x => x.toLowerCase().includes(query));
}

const filtered = computed(() => {
  const query = search.value.trim().toLowerCase();
  return (contractsStore.all.value ?? [])
    .filter(x => activeFilters.value.has(x.status))
    .filter(matchesCategory)
    .filter(x => matchesSearch(x, query))
    .sort(compareContracts);
});

const totals = computed(() => calculateContractTotals(filtered.value));
const netCashflow = computed(() => totals.value.receivable - totals.value.payable);
const pendingAcceptCount = computed(() => filtered.value.filter(canAcceptContract).length);

// 列表级共享飞船索引，避免每行重复扫描全部仓库。
const shipIndex = computed(() => buildShipmentIndex());

const contractDeadlines = computed(() => {
  const map = new Map<string, number | undefined>();
  for (const contract of filtered.value) {
    let nearest = Infinity;
    for (const condition of contract.conditions) {
      if (condition.status === 'FULFILLED') {
        continue;
      }
      const deadline = calculateDeadline(contract, condition);
      if (Number.isFinite(deadline) && deadline < nearest) {
        nearest = deadline;
      }
    }
    map.set(contract.id, nearest === Infinity ? undefined : nearest);
  }
  return map;
});

const overdueCount = computed(() => {
  let count = 0;
  for (const ms of contractDeadlines.value.values()) {
    if (ms !== undefined && ms <= timestampEachSecond.value) {
      count++;
    }
  }
  return count;
});

const dayMs = 24 * 60 * 60 * 1000;

function deadlineStyle(ms?: number) {
  if (ms === undefined) {
    return '';
  }
  const remaining = ms - timestampEachSecond.value;
  if (remaining <= 0) {
    return 'color: #d9534f';
  }
  if (remaining <= dayMs * 3) {
    return 'color: #f0ad4e';
  }
  return '';
}

function deadlineText(ms?: number) {
  if (ms === undefined) {
    return '--';
  }
  const remaining = ms - timestampEachSecond.value;
  if (remaining <= 0) {
    return '已过期';
  }
  return formatCountdown(remaining);
}

function formatNetAmount(amount: number, currency: string) {
  if (!currency) {
    return '-';
  }
  if (amount === 0) {
    return `0 ${currency}`;
  }
  const sign = amount > 0 ? '+' : '-';
  return `${sign}${Math.abs(amount).toLocaleString()} ${currency}`;
}
</script>

<template>
  <div :class="hub.page">
    <!-- KPI 概览卡片 -->
    <div :class="hub.kpiGrid">
      <div :class="hub.kpiCard">
        <div :class="hub.kpiLabel">当前列表合同</div>
        <div :class="hub.kpiValueRow">
          <span :class="hub.kpiValue">{{ filtered.length }} 单</span>
          <span v-if="pendingAcceptCount > 0" :class="[hub.kpiMeta, hub.warn]">
            {{ pendingAcceptCount }} 待接受
          </span>
          <span v-if="overdueCount > 0" :class="[hub.kpiMeta, hub.bad]">
            {{ overdueCount }} 逾期
          </span>
        </div>
      </div>

      <div :class="hub.kpiCard">
        <div :class="hub.kpiLabel">待收款合计</div>
        <div :class="hub.kpiValueRow">
          <span
            :class="[hub.kpiValue, totals.receivable > 0 && !totals.hasMixedCurrency && hub.good]">
            {{ totals.hasMixedCurrency ? '-' : formatAmount(totals.receivable, totals.currency) }}
          </span>
        </div>
      </div>

      <div :class="hub.kpiCard">
        <div :class="hub.kpiLabel">应付款合计</div>
        <div :class="hub.kpiValueRow">
          <span :class="[hub.kpiValue, totals.payable > 0 && !totals.hasMixedCurrency && hub.warn]">
            {{ totals.hasMixedCurrency ? '-' : formatAmount(totals.payable, totals.currency) }}
          </span>
        </div>
      </div>

      <div :class="hub.kpiCard">
        <div :class="hub.kpiLabel">
          <span>净现金流</span>
          <span v-if="totals.hasMixedCurrency" :class="hub.warn">多币种未换汇</span>
        </div>
        <div :class="hub.kpiValueRow">
          <span
            :class="[
              hub.kpiValue,
              !totals.hasMixedCurrency && netCashflow > 0 && hub.good,
              !totals.hasMixedCurrency && netCashflow < 0 && hub.bad,
            ]">
            {{ totals.hasMixedCurrency ? '-' : formatNetAmount(netCashflow, totals.currency) }}
          </span>
        </div>
      </div>
    </div>

    <!-- 搜索与筛选工具栏 -->
    <div :class="hub.toolbarCard">
      <div :class="hub.toolbarRow">
        <div :class="hub.toolbarLeft">
          <SearchInput
            v-model="search"
            :container-class="hub.searchWrap"
            :class="hub.searchInput"
            placeholder="搜索合同名、编号、合作方或物料..." />
          <div :class="hub.pillGroup">
            <button
              v-for="cat in CATEGORIES"
              :key="cat.id"
              type="button"
              :class="[hub.pill, category === cat.id && hub.pillActive]"
              @click="category = cat.id">
              {{ cat.label }}
            </button>
          </div>
        </div>
        <div :class="hub.toolbarRight">
          <div :class="hub.segmentGroup">
            <button
              type="button"
              :class="[hub.segmentBtn, viewMode === 'enhanced' && hub.segmentBtnActive]"
              @click="viewMode = 'enhanced'">
              财务进度
            </button>
            <button
              type="button"
              :class="[hub.segmentBtn, viewMode === 'conditions' && hub.segmentBtnActive]"
              @click="viewMode = 'conditions'">
              条件明细
            </button>
          </div>
          <button
            type="button"
            :class="[hub.pill, showStatusFilter && hub.pillActive]"
            @click="showStatusFilter = !showStatusFilter">
            状态筛选 ({{ activeFilters.size }}) {{ showStatusFilter ? '▲' : '▼' }}
          </button>
        </div>
      </div>
      <div v-if="showStatusFilter" :class="hub.filterCollapse">
        <StatusFilter
          v-model="activeFilters"
          :show-filters="true"
          @update:show-filters="x => (showStatusFilter = x)" />
      </div>
    </div>

    <!-- 合同列表 -->
    <div :class="hub.card">
      <div :class="hub.tableWrap">
        <table v-if="viewMode === 'enhanced'">
          <thead>
            <tr>
              <th>合同</th>
              <th>物品</th>
              <th>对方</th>
              <th>待收款</th>
              <th>应付款</th>
              <th>进度</th>
              <th>状态</th>
              <th>截止</th>
              <th>指令</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isEmpty(filtered)">
              <td colspan="9" :class="hub.emptyCell">没有符合条件的合同</td>
            </tr>
            <template v-else>
              <ContractOverviewRow
                v-for="contract in filtered"
                :key="contract.id"
                :contract="contract"
                :deadline="deadlineText(contractDeadlines.get(contract.id))"
                :deadline-style="deadlineStyle(contractDeadlines.get(contract.id))"
                :ship-index="shipIndex" />
            </template>
          </tbody>
        </table>
        <table v-else>
          <thead>
            <tr>
              <th>合同</th>
              <th>物品</th>
              <th>对方</th>
              <th>自己</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isEmpty(filtered)">
              <td colspan="4" :class="hub.emptyCell">没有符合条件的合同</td>
            </tr>
            <template v-else>
              <ContractRow v-for="contract in filtered" :key="contract.id" :contract="contract" />
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
