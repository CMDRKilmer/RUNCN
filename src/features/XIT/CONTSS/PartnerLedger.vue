<script setup lang="ts">
import ContractLink from '@src/features/XIT/CONTS/ContractLink.vue';
import { getStatusText } from '@src/features/XIT/CONTS/utils';
import { contractsStore } from '@src/infrastructure/prun-api/data/contracts';
import { ddmmyyyy, fixed02 } from '@src/utils/format';

const selected = ref('');
const partnerKey = (partner: PrunApi.ContractPartner) => partner.id ?? partner.code ?? partner.name;
const partners = computed(() => {
  const options = new Map<string, string>();
  for (const contract of contractsStore.all.value ?? []) {
    const partner = contract.partner;
    options.set(
      partnerKey(partner),
      partner.code ? `${partner.name} (${partner.code})` : partner.name,
    );
  }
  return [...options].sort((a, b) => a[1].localeCompare(b[1]));
});
const recent = computed(() =>
  (contractsStore.all.value ?? [])
    .filter(x => partnerKey(x.partner) === selected.value)
    .sort((a, b) => b.date.timestamp - a.date.timestamp),
);
const activeIds = computed(() => new Set((contractsStore.active.value ?? []).map(x => x.id)));
const active = computed(() => recent.value.filter(x => activeIds.value.has(x.id)));
const history = computed(() => recent.value.filter(x => !activeIds.value.has(x.id)).slice(0, 20));
const displayedContracts = computed(() => [...active.value, ...history.value]);
const outstanding = computed(() =>
  active.value.flatMap(contract =>
    contract.conditions.flatMap(condition => {
      if (condition.status === 'FULFILLED' || condition.status === 'VIOLATED') {
        return [];
      }
      const cash =
        condition.type === 'PAYMENT' || condition.type === 'LOAN_PAYOUT'
          ? condition.amount
          : undefined;
      const quantity = ['DELIVERY', 'PROVISION', 'PICKUP'].includes(condition.type)
        ? condition.quantity
        : undefined;
      const loan =
        condition.type === 'LOAN_INSTALLMENT'
          ? (condition.total ?? condition.repayment)
          : undefined;
      const payment = cash ?? loan;
      const material = quantity?.material.ticker;
      const remaining = quantity ? quantity.amount - (condition.pickedUp?.amount ?? 0) : undefined;
      const unknownPartial = condition.status === 'PARTLY_FULFILLED' && condition.pickedUp == null;
      if (
        unknownPartial ||
        (!payment && (!material || remaining === undefined || remaining <= 0))
      ) {
        return [];
      }
      const action = condition.party === contract.party ? '我方待付／交付' : '对方待付／交付';
      const detail = payment
        ? `${fixed02(payment.amount)} ${payment.currency}`
        : `${fixed02(remaining ?? 0)} ${material}`;
      return [{ contract, condition, action, detail }];
    }),
  ),
);
</script>

<template>
  <label>
    合作方
    <select v-model="selected">
      <option value="">选择公司或机构</option>
      <option v-for="[key, label] in partners" :key="key" :value="key">{{ label }}</option>
    </select>
  </label>
  <template v-if="selected">
    <h4>待处理款项与货物</h4>
    <table>
      <thead
        ><tr><th>合同</th><th>责任方</th><th>金额或数量</th></tr></thead
      >
      <tbody>
        <tr v-if="outstanding.length === 0"><td colspan="3">暂无可核算的待处理条款。</td></tr>
        <tr v-for="item in outstanding" :key="item.condition.id">
          <td><ContractLink :contract="item.contract" /></td>
          <td>{{ item.action }}</td
          ><td>{{ item.detail }}</td>
        </tr>
      </tbody>
    </table>
    <h4>进行中的合同与最近往来</h4>
    <table>
      <thead
        ><tr><th>日期</th><th>合同</th><th>状态</th></tr></thead
      >
      <tbody>
        <tr v-for="contract in displayedContracts" :key="contract.id">
          <td>{{ ddmmyyyy(contract.date.timestamp) }}</td>
          <td><ContractLink :contract="contract" /></td>
          <td>{{ getStatusText(contract.status) }}</td>
        </tr>
      </tbody>
    </table>
  </template>
</template>
