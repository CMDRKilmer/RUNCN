<script setup lang="ts">
import dayjs from 'dayjs';
import ContractLink from '@src/features/XIT/CONTS/ContractLink.vue';
import FinHeader from './FinHeader.vue';
import { calculateDeadline } from '@src/core/balance/contract-conditions';
import { balancesStore } from '@src/infrastructure/prun-api/data/balances';
import { contractsStore } from '@src/infrastructure/prun-api/data/contracts';
import { timestampEachMinute } from '@src/utils/dayjs';
import { ddmmyyyy, fixed02 } from '@src/utils/format';

interface CashItem {
  id: string;
  contract: PrunApi.Contract;
  deadline: number;
  estimated: boolean;
  dependent: boolean;
  incoming: boolean;
  amount: number;
  currency: string;
}

const ready = computed(() => balancesStore.fetched.value && contractsStore.fetched.value);
const startDay = computed(() => dayjs(timestampEachMinute.value).startOf('day'));
const ending = computed(() => startDay.value.add(7, 'day').valueOf());

function paymentAmount(condition: PrunApi.ContractCondition) {
  if (
    condition.type === 'PAYMENT' ||
    condition.type === 'LOAN_PAYOUT' ||
    condition.type === 'WORKFORCE_PROGRAM_PAYMENT'
  ) {
    return condition.amount;
  }
  if (condition.type === 'LOAN_INSTALLMENT') {
    if (condition.total) {
      return condition.total;
    }
    if (condition.repayment) {
      return {
        ...condition.repayment,
        amount: condition.repayment.amount + (condition.interest?.amount ?? 0),
      };
    }
  }
  return undefined;
}

const items = computed<CashItem[]>(() =>
  (contractsStore.active.value ?? []).flatMap(contract =>
    contract.conditions.flatMap(condition => {
      const amount = paymentAmount(condition);
      if (
        !amount ||
        amount.amount <= 0 ||
        !['PENDING', 'IN_PROGRESS', 'FULFILLMENT_ATTEMPTED', 'VIOLATED'].includes(condition.status)
      ) {
        return [];
      }
      return [
        {
          id: condition.id,
          contract,
          deadline: calculateDeadline(contract, condition),
          estimated: !condition.deadline,
          dependent: condition.dependencies.some(
            id => contract.conditions.find(x => x.id === id)?.status !== 'FULFILLED',
          ),
          incoming: condition.party !== contract.party,
          amount: amount.amount,
          currency: amount.currency,
        },
      ];
    }),
  ),
);
const currencies = computed(() => {
  const codes = new Set((balancesStore.all.value ?? []).map(x => x.currency));
  if (balancesStore.ownCurrency.value) {
    codes.add(balancesStore.ownCurrency.value);
  }
  for (const item of items.value) {
    codes.add(item.currency);
  }
  return [...codes].sort();
});
const chosen = ref('');
const currency = computed(() =>
  currencies.value.includes(chosen.value)
    ? chosen.value
    : (balancesStore.ownCurrency.value ?? currencies.value[0] ?? ''),
);
const unscheduled = computed(() =>
  items.value.filter(x => x.currency === currency.value && !Number.isFinite(x.deadline)),
);
const selectedBalance = computed(
  () => balancesStore.all.value?.find(x => x.currency === currency.value)?.amount,
);
const days = computed(() => {
  const start = startDay.value;
  const selectedItems = items.value.filter(
    x => x.currency === currency.value && Number.isFinite(x.deadline) && x.deadline < ending.value,
  );
  let balance = selectedBalance.value;
  return Array.from({ length: 7 }, (_, i) => {
    const date = start.add(i, 'day');
    const dayStart = date.valueOf();
    const dayEnd = date.add(1, 'day').valueOf();
    const due = selectedItems.filter(
      x => (i === 0 || x.deadline >= dayStart) && x.deadline < dayEnd,
    );
    let incoming = 0;
    let outgoing = 0;
    let conditional = 0;
    for (const item of due) {
      if (!item.incoming) {
        outgoing += item.amount;
      } else if (item.dependent) {
        conditional += item.amount;
      } else {
        incoming += item.amount;
      }
    }
    if (balance !== undefined) {
      balance += incoming - outgoing;
    }
    return { date: dayStart, balance, incoming, outgoing, conditional, due };
  });
});
</script>

<template>
  <FinHeader>未来 7 天资金日历</FinHeader>
  <p v-if="!ready">等待余额和合同数据。</p>
  <template v-else-if="currency">
    <label>
      币种
      <select :value="currency" @change="chosen = ($event.target as HTMLSelectElement).value">
        <option v-for="code in currencies" :key="code" :value="code">{{ code }}</option>
      </select>
    </label>
    <span>
      · 当前余额 {{ selectedBalance === undefined ? '未加载' : fixed02(selectedBalance) }}</span
    >
    <p>按条款截止日估算日末余额。待履约收入另列，已逾期的条款列在今天。</p>
    <table>
      <thead
        ><tr
          ><th>日期</th><th>应收</th><th>待履约应收</th><th>应付</th><th>预计日末</th
          ><th>合同</th></tr
        ></thead
      >
      <tbody>
        <tr v-for="day in days" :key="day.date">
          <td>{{ ddmmyyyy(day.date) }}</td
          ><td>{{ fixed02(day.incoming) }}</td> <td>{{ fixed02(day.conditional) }}</td
          ><td>{{ fixed02(day.outgoing) }}</td>
          <td
            :class="
              day.balance !== undefined && day.balance < 0 ? C.ColoredValue.negative : undefined
            ">
            {{ day.balance === undefined ? '—' : fixed02(day.balance) }}
          </td>
          <td>
            <div v-for="item in day.due" :key="item.id">
              <ContractLink :contract="item.contract" />
              {{ item.incoming ? '+' : '−' }}{{ fixed02(item.amount) }}
              <span v-if="item.estimated"> · 截止日估算</span>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
    <details v-if="unscheduled.length > 0">
      <summary>无可用截止日（{{ unscheduled.length }} 笔）</summary>
      <div v-for="item in unscheduled" :key="item.id">
        <ContractLink :contract="item.contract" />
        {{ item.incoming ? '+' : '−' }}{{ fixed02(item.amount) }}
      </div>
    </details>
  </template>
</template>
