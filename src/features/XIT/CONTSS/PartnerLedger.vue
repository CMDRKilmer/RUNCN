<script setup lang="ts">
import ContractLink from '@src/features/XIT/CONTS/ContractLink.vue';
import { getStatusText } from '@src/features/XIT/CONTS/utils';
import { contractsStore, isFactionContract } from '@src/infrastructure/prun-api/data/contracts';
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
const materialActions: Partial<Record<PrunApi.ContractConditionType, string>> = {
  DELIVERY: '待交付',
  PROVISION: '待供货',
  PROVISION_SHIPMENT: '待供货',
  PICKUP: '待提货',
  COMEX_PURCHASE_PICKUP: '待提货',
};

function paymentAmount(condition: PrunApi.ContractCondition) {
  if (condition.type === 'PAYMENT' || condition.type === 'LOAN_PAYOUT') {
    return condition.amount;
  }
  if (condition.type !== 'LOAN_INSTALLMENT') {
    return undefined;
  }
  const { total, repayment, interest } = condition;
  const currency = repayment?.currency ?? interest?.currency;
  return (
    total ??
    (currency === undefined
      ? undefined
      : { currency, amount: (repayment?.amount ?? 0) + (interest?.amount ?? 0) })
  );
}

const outstanding = computed(() =>
  active.value.flatMap(contract =>
    contract.conditions.flatMap(condition => {
      if (condition.status === 'FULFILLED' || condition.status === 'VIOLATED') {
        return [];
      }
      if (condition.status === 'PARTLY_FULFILLED' && condition.pickedUp == null) {
        return [];
      }

      const party = condition.party === contract.party ? '我方' : '对方';
      const payment = paymentAmount(condition);
      if (payment) {
        const detail = `${fixed02(payment.amount)} ${payment.currency}`;
        return [{ contract, condition, action: `${party}待付`, detail }];
      }

      const action = materialActions[condition.type];
      const quantity = condition.quantity;
      if (
        action === undefined ||
        !quantity?.material.ticker ||
        (condition.type === 'PROVISION_SHIPMENT' && !isFactionContract(contract))
      ) {
        return [];
      }
      const remaining = quantity.amount - (condition.pickedUp?.amount ?? 0);
      if (remaining <= 0) {
        return [];
      }
      const detail = `${fixed02(remaining)} ${quantity.material.ticker}`;
      return [{ contract, condition, action: `${party}${action}`, detail }];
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
