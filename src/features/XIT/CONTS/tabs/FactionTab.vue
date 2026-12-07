<script setup lang="ts">
import { isEmpty } from 'ts-extras';
import dayjs from 'dayjs';
import '@src/utils/dayjs';
import StatusFilter from '@src/components/StatusFilter.vue';
import ProgressBarWithText from '@src/components/ProgressBarWithText.vue';
import MaterialIcon from '@src/components/MaterialIcon.vue';
import ShipmentIcon from '@src/components/ShipmentIcon.vue';
import ContractLink from '@src/features/XIT/CONTS/ContractLink.vue';
import PartnerLink from '@src/features/XIT/CONTS/PartnerLink.vue';
import {
  calculateContractReceivable,
  calculateContractTotals,
  calculateProgress,
  compareContracts,
  formatAmount,
  getContractIcons,
  getStatusClass,
  getStatusText,
} from '@src/features/XIT/CONTS/utils';
import { contractsStore, isFactionContract } from '@src/infrastructure/prun-api/data/contracts';
import { timestampEachSecond } from '@src/utils/dayjs';
import { objectId } from '@src/utils/object-id';
import shared from '@src/features/XIT/CONTS/conts-shared.module.css';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';

const activeFilters = ref(
  new Set<string>(['OPEN', 'CLOSED', 'PARTIALLY_FULFILLED', 'DEADLINE_EXCEEDED']),
);
const showFilters = ref(false);

const filtered = computed(() =>
  (contractsStore.all.value ?? [])
    .filter(isFactionContract)
    .filter(x => activeFilters.value.has(x.status))
    .sort(compareContracts),
);

const totals = computed(() => calculateContractTotals(filtered.value));

function getReceivable(contract: PrunApi.Contract) {
  return calculateContractReceivable(contract);
}

function getDeadline(contract: PrunApi.Contract) {
  const deadline = contract.dueDate;
  if (!deadline || deadline.timestamp === undefined || deadline.timestamp === null) {
    return '-';
  }
  const remaining = deadline.timestamp - timestampEachSecond.value;
  if (remaining <= 0) {
    return '已逾期';
  }
  const d = dayjs.duration(remaining);
  if (d.days() > 0) {
    return `${d.days()}天 ${d.hours()}小时`;
  }
  if (d.hours() > 0) {
    return `${d.hours()}小时 ${d.minutes()}分钟`;
  }
  return `${d.minutes()}分钟`;
}
</script>

<template>
  <div :class="hub.page">
    <div :class="hub.toolbarCard">
      <div :class="hub.toolbarRow">
        <div :class="hub.cardMeta">
          <span>派系合同 {{ filtered.length }} 单</span>
          <span v-if="totals.hasMixedCurrency" :class="hub.warn">多币种未换汇</span>
          <span v-if="totals.receivable > 0 && !totals.hasMixedCurrency" :class="hub.good">
            待收 {{ formatAmount(totals.receivable, totals.currency) }}
          </span>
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
      <div :class="hub.tableWrap">
        <table>
          <thead>
            <tr>
              <th>合同</th>
              <th>物品</th>
              <th>对方</th>
              <th>待收款</th>
              <th>限期</th>
              <th>进度</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isEmpty(filtered)">
              <td colspan="7" :class="hub.emptyCell">没有活动派系合同</td>
            </tr>
            <template v-else>
              <tr v-for="contract in filtered" :key="contract.id">
                <td>
                  <ContractLink :contract="contract" />
                </td>
                <td>
                  <div :class="shared.iconGrid">
                    <template v-for="icon in getContractIcons(contract)" :key="objectId(icon)">
                      <div :class="[icon.fulfilled && shared.dimmed]">
                        <ShipmentIcon
                          v-if="icon.type === 'SHIPMENT'"
                          size="small"
                          :shipment-id="icon.shipmentId" />
                        <MaterialIcon
                          v-if="icon.type === 'MATERIAL'"
                          size="small"
                          compact
                          :ticker="icon.ticker"
                          :amount="icon.amount" />
                      </div>
                    </template>
                  </div>
                </td>
                <td>
                  <PartnerLink :contract="contract" />
                </td>
                <td :class="shared.receivable">
                  {{
                    formatAmount(getReceivable(contract).total, getReceivable(contract).currency)
                  }}
                </td>
                <td :class="shared.deadlineCell">{{ getDeadline(contract) }}</td>
                <td>
                  <ProgressBarWithText
                    :current="calculateProgress(contract).fulfilled"
                    :total="calculateProgress(contract).total"
                    :show-text="true" />
                </td>
                <td :class="getStatusClass(contract.status)">
                  {{ getStatusText(contract.status) }}
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
