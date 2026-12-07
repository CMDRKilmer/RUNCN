<script setup lang="ts">
import SelectInput from '@src/components/forms/SelectInput.vue';
import ContractLink from '@src/features/XIT/CONTS/ContractLink.vue';
import { getStatusClass, getStatusText } from '@src/features/XIT/CONTS/utils';
import { contractsStore, isFactionContract } from '@src/infrastructure/prun-api/data/contracts';
import { ddmmyyyy, fixed02 } from '@src/utils/format';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';

const selected = ref('');
const partnerKey = (partner: PrunApi.ContractPartner) => partner.id ?? partner.code ?? partner.name;

const partnerOptions = computed(() => {
  const options = new Map<string, string>();
  for (const contract of contractsStore.all.value ?? []) {
    const partner = contract.partner;
    options.set(
      partnerKey(partner),
      partner.code ? `${partner.name} (${partner.code})` : partner.name,
    );
  }
  const sorted = [...options]
    .sort((a, b) => a[1].localeCompare(b[1]))
    .map(([value, label]) => ({ value, label }));
  return [{ value: '', label: '选择公司或机构' }, ...sorted];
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

interface OutstandingItem {
  contract: PrunApi.Contract;
  condition: PrunApi.ContractCondition;
  action: string;
  detail: string;
  isPayable?: boolean;
}

const outstanding = computed<OutstandingItem[]>(() => {
  const result: OutstandingItem[] = [];
  for (const contract of active.value) {
    for (const condition of contract.conditions) {
      if (condition.status === 'FULFILLED' || condition.status === 'VIOLATED') {
        continue;
      }
      if (condition.status === 'PARTLY_FULFILLED' && condition.pickedUp == null) {
        continue;
      }

      const party = condition.party === contract.party ? '我方' : '对方';
      const payment = paymentAmount(condition);
      if (payment) {
        const detail = `${fixed02(payment.amount)} ${payment.currency}`;
        result.push({
          contract,
          condition,
          action: `${party}待付`,
          detail,
          isPayable: party === '我方',
        });
        continue;
      }

      const action = materialActions[condition.type];
      const quantity = condition.quantity;
      if (
        action === undefined ||
        !quantity?.material.ticker ||
        (condition.type === 'PROVISION_SHIPMENT' && !isFactionContract(contract))
      ) {
        continue;
      }
      const remaining = quantity.amount - (condition.pickedUp?.amount ?? 0);
      if (remaining <= 0) {
        continue;
      }
      const detail = `${fixed02(remaining)} ${quantity.material.ticker}`;
      result.push({ contract, condition, action: `${party}${action}`, detail });
    }
  }
  return result;
});
</script>

<template>
  <div :class="hub.page">
    <div :class="hub.partnerBar">
      <span>合作方</span>
      <SelectInput
        v-model="selected"
        :options="partnerOptions"
        :width="220"
        aria-label="选择合作方" />
      <span v-if="selected" :class="hub.muted">
        活跃 {{ active.length }} 单 / 最近 {{ displayedContracts.length }} 单
      </span>
    </div>

    <div v-if="!selected" :class="hub.card">
      <div :class="hub.emptyCell">请先选择一位合作方以查看往来款项、待交付货物及合同记录。</div>
    </div>

    <div v-else :class="hub.twoColGrid">
      <div :class="hub.card">
        <div :class="hub.cardHeader">
          <div :class="hub.cardTitleGroup">
            <span>待处理款项与货物</span>
            <span :class="hub.countBadge">{{ outstanding.length }}</span>
          </div>
        </div>
        <div :class="hub.tableWrap">
          <table>
            <thead>
              <tr>
                <th>合同</th>
                <th>责任方</th>
                <th>金额或数量</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="outstanding.length === 0">
                <td colspan="3" :class="hub.emptyCell">暂无可核算的待处理条款。</td>
              </tr>
              <tr v-for="item in outstanding" :key="item.condition.id">
                <td><ContractLink :contract="item.contract" /></td>
                <td>{{ item.action }}</td>
                <td
                  :class="[
                    item.isPayable === true && hub.warn,
                    item.isPayable === false && hub.good,
                  ]">
                  {{ item.detail }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div :class="hub.card">
        <div :class="hub.cardHeader">
          <div :class="hub.cardTitleGroup">
            <span>进行中的合同与最近往来</span>
            <span :class="hub.countBadge">{{ displayedContracts.length }}</span>
          </div>
        </div>
        <div :class="hub.tableWrap">
          <table>
            <thead>
              <tr>
                <th>日期</th>
                <th>合同</th>
                <th>状态</th>
              </tr>
            </thead>
            <tbody>
              <tr v-if="displayedContracts.length === 0">
                <td colspan="3" :class="hub.emptyCell">暂无合同记录。</td>
              </tr>
              <tr v-for="contract in displayedContracts" :key="contract.id">
                <td>{{ ddmmyyyy(contract.date.timestamp) }}</td>
                <td><ContractLink :contract="contract" /></td>
                <td :class="getStatusClass(contract.status)">
                  {{ getStatusText(contract.status) }}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </div>
</template>
