<script setup lang="ts">
import { isEmpty } from 'ts-extras';
import StatusFilter from '@src/components/StatusFilter.vue';
import LoanRow from '@src/features/XIT/LOAN/LoanRow.vue';
import { formatAmount, isLoanContract } from '@src/features/XIT/CONTS/utils';
import { contractsStore } from '@src/infrastructure/prun-api/data/contracts';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';

const activeFilters = ref(
  new Set<string>(['OPEN', 'CLOSED', 'PARTIALLY_FULFILLED', 'DEADLINE_EXCEEDED']),
);
const showFilters = ref(false);

function isBorrowing(contract: PrunApi.Contract) {
  const payout = contract.conditions.find(x => x.type === 'LOAN_PAYOUT');
  if (!payout) {
    return false;
  }
  return payout.party !== contract.party;
}

const loanContracts = computed(() =>
  (contractsStore.all.value ?? []).filter(
    x => isLoanContract(x) && activeFilters.value.has(x.status),
  ),
);

const borrowed = computed(() =>
  loanContracts.value
    .filter(isBorrowing)
    .sort((a, b) => (b.date?.timestamp ?? 0) - (a.date?.timestamp ?? 0)),
);

const lent = computed(() =>
  loanContracts.value
    .filter(x => !isBorrowing(x))
    .sort((a, b) => (b.date?.timestamp ?? 0) - (a.date?.timestamp ?? 0)),
);

function getLoanSummary(contracts: PrunApi.Contract[]) {
  let totalPrincipal = 0;
  let totalPaid = 0;
  let remainingInterest = 0;
  let totalInstallments = 0;
  let fulfilledInstallments = 0;
  let currency = '';
  let hasMixedCurrency = false;

  function trackCurrency(next: string) {
    if (!currency) {
      currency = next;
    } else if (currency !== next) {
      hasMixedCurrency = true;
    }
  }

  for (const contract of contracts) {
    for (const cond of contract.conditions) {
      if (cond.type === 'LOAN_PAYOUT' && cond.amount) {
        totalPrincipal += cond.amount.amount;
        trackCurrency(cond.amount.currency);
      }
      if (cond.type === 'LOAN_INSTALLMENT') {
        totalInstallments++;
        if (cond.status === 'FULFILLED') {
          fulfilledInstallments++;
          if (cond.repayment) {
            totalPaid += cond.repayment.amount;
            trackCurrency(cond.repayment.currency);
          }
        } else if (cond.interest) {
          remainingInterest += cond.interest.amount;
          trackCurrency(cond.interest.currency);
        }
      }
    }
  }

  return {
    totalPrincipal: totalPrincipal - totalPaid,
    totalInterest: remainingInterest,
    remainingInstallments: totalInstallments - fulfilledInstallments,
    fulfilledInstallments,
    currency,
    hasMixedCurrency,
  };
}

const borrowedSummary = computed(() => getLoanSummary(borrowed.value));
const lentSummary = computed(() => getLoanSummary(lent.value));
</script>

<template>
  <div :class="hub.page">
    <div :class="hub.toolbarCard">
      <div :class="hub.toolbarRow">
        <div :class="hub.cardMeta">
          <span>借入 {{ borrowed.length }} 单</span>
          <span>放出 {{ lent.length }} 单</span>
        </div>
        <button
          type="button"
          :class="[hub.pill, showFilters && hub.pillActive]"
          @click="showFilters = !showFilters">
          状态筛选 ({{ activeFilters.size }}) {{ showFilters ? '▲' : '▼' }}
        </button>
      </div>
      <div v-if="showFilters" :class="hub.filterCollapse">
        <StatusFilter
          v-model="activeFilters"
          :show-filters="true"
          @update:show-filters="x => (showFilters = x)" />
      </div>
    </div>

    <div :class="hub.card">
      <div :class="hub.cardHeader">
        <div :class="hub.cardTitleGroup">
          <span>借入贷款</span>
          <span :class="hub.countBadge">{{ borrowed.length }}</span>
        </div>
        <div v-if="!isEmpty(borrowed)" :class="[hub.cardMeta, hub.muted]">
          <span v-if="borrowedSummary.hasMixedCurrency" :class="hub.warn">多币种未换汇</span>
          <span v-else :class="hub.warn">
            未还本金 {{ formatAmount(borrowedSummary.totalPrincipal, borrowedSummary.currency) }}
          </span>
          <span v-if="!borrowedSummary.hasMixedCurrency">
            未还利息 {{ formatAmount(borrowedSummary.totalInterest, borrowedSummary.currency) }}
          </span>
          <span>
            已还 {{ borrowedSummary.fulfilledInstallments }} / 剩余
            {{ borrowedSummary.remainingInstallments }} 期
          </span>
        </div>
      </div>
      <div :class="hub.tableWrap">
        <table>
          <thead>
            <tr>
              <th>合同</th>
              <th>对方</th>
              <th>本金</th>
              <th>利息</th>
              <th>下次还款</th>
              <th>还款进度</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isEmpty(borrowed)">
              <td colspan="7" :class="hub.emptyCell">暂无借入贷款</td>
            </tr>
            <template v-else>
              <LoanRow
                v-for="contract in borrowed"
                :key="contract.id"
                :contract="contract"
                type="borrow" />
            </template>
          </tbody>
        </table>
      </div>
    </div>

    <div :class="hub.card">
      <div :class="hub.cardHeader">
        <div :class="hub.cardTitleGroup">
          <span>放出贷款</span>
          <span :class="hub.countBadge">{{ lent.length }}</span>
        </div>
        <div v-if="!isEmpty(lent)" :class="[hub.cardMeta, hub.muted]">
          <span v-if="lentSummary.hasMixedCurrency" :class="hub.warn">多币种未换汇</span>
          <span v-else :class="hub.good">
            未收本金 {{ formatAmount(lentSummary.totalPrincipal, lentSummary.currency) }}
          </span>
          <span v-if="!lentSummary.hasMixedCurrency">
            未收利息 {{ formatAmount(lentSummary.totalInterest, lentSummary.currency) }}
          </span>
          <span>
            已收 {{ lentSummary.fulfilledInstallments }} / 剩余
            {{ lentSummary.remainingInstallments }} 期
          </span>
        </div>
      </div>
      <div :class="hub.tableWrap">
        <table>
          <thead>
            <tr>
              <th>合同</th>
              <th>对方</th>
              <th>本金</th>
              <th>利息</th>
              <th>下次收款</th>
              <th>回收进度</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isEmpty(lent)">
              <td colspan="7" :class="hub.emptyCell">暂无放出贷款</td>
            </tr>
            <template v-else>
              <LoanRow
                v-for="contract in lent"
                :key="contract.id"
                :contract="contract"
                type="lend" />
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
