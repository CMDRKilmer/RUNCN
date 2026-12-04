<script setup lang="ts">
import dayjs from 'dayjs';
import ContractLink from '@src/features/XIT/CONTS/ContractLink.vue';
import PrunButton from '@src/components/PrunButton.vue';
import SelectInput from '@src/components/forms/SelectInput.vue';
import { calculateDeadline } from '@src/core/balance/contract-conditions';
import { balancesStore } from '@src/infrastructure/prun-api/data/balances';
import { contractsStore } from '@src/infrastructure/prun-api/data/contracts';
import { timestampEachMinute } from '@src/utils/dayjs';
import { ddmmyyyy, fixed02 } from '@src/utils/format';
import EmptyState from './parts/EmptyState.vue';
import EstimateBanner from './parts/EstimateBanner.vue';
import StatCard from './parts/StatCard.vue';
import fin from './fin.module.css';
import { useTier } from './fin-context';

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

const tier = useTier();
const asTable = computed(() => tier.value === 'm' || tier.value === 'l');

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
// 余额为 0 的币种只在还有合同或本位币时才列出来，避免空币种占按钮。
const currencies = computed(() => {
  const codes = new Set(items.value.map(x => x.currency));
  for (const balance of balancesStore.all.value ?? []) {
    if (balance.amount !== 0) {
      codes.add(balance.currency);
    }
  }
  if (balancesStore.ownCurrency.value) {
    codes.add(balancesStore.ownCurrency.value);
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

// 7 日内最低预计余额：负数标红并写明哪一天，方便提前补资金。
const lowest = computed(() => {
  let result: { balance: number; date: number } | undefined;
  for (const day of days.value) {
    if (day.balance !== undefined && (result === undefined || day.balance < result.balance)) {
      result = { balance: day.balance, date: day.date };
    }
  }
  return result;
});

function negativeClass(value: number | undefined) {
  return value !== undefined && value < 0 ? C.ColoredValue.negative : undefined;
}
</script>

<template>
  <div :class="fin.page">
    <EstimateBanner
      >预测：按合同条款截止日估算日末余额，待履约收入另列，已逾期的条款列在今天。</EstimateBanner
    >
    <EmptyState v-if="!ready" loading />
    <template v-else-if="currency">
      <div :class="fin.estimate">
        <div :class="$style.currencies">
          <template v-if="currencies.length <= 4">
            <PrunButton
              v-for="code in currencies"
              :key="code"
              :dark="code !== currency"
              @click="chosen = code">
              {{ code }}
            </PrunButton>
          </template>
          <SelectInput
            v-else
            :model-value="currency"
            :options="currencies"
            width="100px"
            @update:model-value="chosen = $event ?? ''" />
        </div>

        <div :class="[fin.grid, $style.summary]">
          <StatCard
            label="当前余额"
            :value="selectedBalance === undefined ? '未加载' : fixed02(selectedBalance)" />
          <StatCard
            label="7 日内最低预计余额"
            :value="lowest === undefined ? '—' : fixed02(lowest.balance)"
            :value-class="negativeClass(lowest?.balance)"
            :sub="lowest === undefined ? undefined : ddmmyyyy(lowest.date)" />
        </div>

        <div v-if="asTable" :class="fin.tableWrap">
          <table :class="fin.table">
            <thead>
              <tr>
                <th>日期</th>
                <th :class="fin.num">应收</th>
                <th :class="fin.num">待履约应收</th>
                <th :class="fin.num">应付</th>
                <th :class="fin.num">预计日末</th>
                <th>合同</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="day in days" :key="day.date">
                <td>{{ ddmmyyyy(day.date) }}</td>
                <td :class="fin.num">{{ fixed02(day.incoming) }}</td>
                <td :class="fin.num">{{ fixed02(day.conditional) }}</td>
                <td :class="fin.num">{{ fixed02(day.outgoing) }}</td>
                <td :class="[fin.num, negativeClass(day.balance)]">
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
        </div>
        <div v-else :class="$style.days">
          <div v-for="(day, i) in days" :key="day.date" :class="[fin.card, $style.day]">
            <div :class="$style.dayHead">
              <span>
                {{ ddmmyyyy(day.date) }}
                <span v-if="i === 0" :class="fin.tag">今天</span>
              </span>
              <span :class="[fin.num, negativeClass(day.balance)]">
                {{ day.balance === undefined ? '—' : fixed02(day.balance) }}
              </span>
            </div>
            <div :class="fin.cardSub">
              应收 +{{ fixed02(day.incoming) }} · 待履约 +{{ fixed02(day.conditional) }} · 应付 −{{
                fixed02(day.outgoing)
              }}
            </div>
            <details v-if="day.due.length > 0">
              <summary>合同（{{ day.due.length }}）</summary>
              <div v-for="item in day.due" :key="item.id">
                <ContractLink :contract="item.contract" />
                {{ item.incoming ? '+' : '−' }}{{ fixed02(item.amount) }}
                <span v-if="item.estimated"> · 截止日估算</span>
              </div>
            </details>
          </div>
        </div>

        <details v-if="unscheduled.length > 0">
          <summary>无可用截止日（{{ unscheduled.length }} 笔）</summary>
          <div v-for="item in unscheduled" :key="item.id">
            <ContractLink :contract="item.contract" />
            {{ item.incoming ? '+' : '−' }}{{ fixed02(item.amount) }}
          </div>
        </details>
      </div>
    </template>
    <EmptyState v-else>暂无币种数据。</EmptyState>
  </div>
</template>

<style module>
.currencies {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-bottom: 6px;
}

.summary {
  margin-bottom: 6px;
}

.days {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dayHead {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  font-weight: 600;
}
</style>
