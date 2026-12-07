<script setup lang="ts">
import { isEmpty } from 'ts-extras';
import StatusFilter from '@src/components/StatusFilter.vue';
import HaulRow from '@src/features/XIT/HAUL/HaulRow.vue';
import { formatAmount, isTransportContract } from '@src/features/XIT/CONTS/utils';
import { fixed0, fixed2 } from '@src/utils/format';
import { contractsStore } from '@src/infrastructure/prun-api/data/contracts';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';

const activeFilters = ref(
  new Set<string>(['OPEN', 'CLOSED', 'PARTIALLY_FULFILLED', 'DEADLINE_EXCEEDED']),
);
const showFilters = ref(false);

function isCarrier(contract: PrunApi.Contract) {
  const pickup = contract.conditions.find(x => x.type === 'PICKUP_SHIPMENT');
  if (pickup) {
    return pickup.party === contract.party;
  }
  const delivery = contract.conditions.find(x => x.type === 'DELIVERY_SHIPMENT');
  if (delivery) {
    return delivery.party === contract.party;
  }
  return false;
}

const transportContracts = computed(() =>
  (contractsStore.all.value ?? []).filter(
    x => isTransportContract(x) && activeFilters.value.has(x.status),
  ),
);

const carrying = computed(() =>
  transportContracts.value
    .filter(isCarrier)
    .sort((a, b) => (b.date?.timestamp ?? 0) - (a.date?.timestamp ?? 0)),
);

const shipping = computed(() =>
  transportContracts.value
    .filter(x => !isCarrier(x))
    .sort((a, b) => (b.date?.timestamp ?? 0) - (a.date?.timestamp ?? 0)),
);

function getTransportSummary(contracts: PrunApi.Contract[]) {
  let totalPayment = 0;
  let currency = '';
  let hasMixedCurrency = false;
  let completedContracts = 0;
  let totalWeight = 0;
  let totalVolume = 0;
  const shipTypes = ['PROVISION_SHIPMENT', 'PICKUP_SHIPMENT', 'DELIVERY_SHIPMENT'] as const;

  for (const contract of contracts) {
    if (contract.status === 'FULFILLED') {
      completedContracts++;
    }
    for (const cond of contract.conditions) {
      if (cond.type === 'PAYMENT' && cond.amount) {
        totalPayment += cond.amount.amount;
        if (!currency) {
          currency = cond.amount.currency;
        } else if (currency !== cond.amount.currency) {
          hasMixedCurrency = true;
        }
      }
    }
    // 同一批货物出现在多种条件类型中，只取第一种有数据的类型累加。
    for (const type of shipTypes) {
      const conds = contract.conditions.filter(
        x => x.type === type && x.weight != null && x.volume != null,
      );
      if (conds.length > 0) {
        for (const c of conds) {
          totalWeight += c.weight!;
          totalVolume += c.volume!;
        }
        break;
      }
    }
  }

  return {
    totalPayment,
    currency,
    hasMixedCurrency,
    totalContracts: contracts.length,
    completedContracts,
    totalWeight,
    totalVolume,
    avgRatePerT: totalWeight > 0 ? totalPayment / totalWeight : 0,
  };
}

const carryingSummary = computed(() => getTransportSummary(carrying.value));
const shippingSummary = computed(() => getTransportSummary(shipping.value));
</script>

<template>
  <div :class="hub.page">
    <div :class="hub.toolbarCard">
      <div :class="hub.toolbarRow">
        <div :class="hub.cardMeta">
          <span>承运 {{ carryingSummary.totalContracts }} 单</span>
          <span>委托 {{ shippingSummary.totalContracts }} 单</span>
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
          <span>承运合同</span>
          <span :class="hub.countBadge">{{ carryingSummary.totalContracts }}</span>
        </div>
        <div v-if="!isEmpty(carrying)" :class="[hub.cardMeta, hub.muted]">
          <span>已完成 {{ carryingSummary.completedContracts }}</span>
          <span v-if="carryingSummary.hasMixedCurrency" :class="hub.warn">多币种未换汇</span>
          <span v-else-if="carryingSummary.totalPayment > 0" :class="hub.good">
            运费 {{ formatAmount(carryingSummary.totalPayment, carryingSummary.currency) }}
          </span>
          <span>
            {{ fixed2(carryingSummary.totalWeight) }}t / {{ fixed2(carryingSummary.totalVolume) }}m³
          </span>
          <span v-if="!carryingSummary.hasMixedCurrency">
            均 {{ fixed0(carryingSummary.avgRatePerT) }}/t
          </span>
        </div>
      </div>
      <div :class="hub.tableWrap">
        <table>
          <thead>
            <tr>
              <th>合同</th>
              <th>对方</th>
              <th>起点</th>
              <th>终点</th>
              <th>货物</th>
              <th>运费</th>
              <th>费率</th>
              <th>进度</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isEmpty(carrying)">
              <td colspan="9" :class="hub.emptyCell">暂无承运合同</td>
            </tr>
            <template v-else>
              <HaulRow
                v-for="contract in carrying"
                :key="contract.id"
                :contract="contract"
                type="carrier" />
            </template>
          </tbody>
        </table>
      </div>
    </div>

    <div :class="hub.card">
      <div :class="hub.cardHeader">
        <div :class="hub.cardTitleGroup">
          <span>委托运输</span>
          <span :class="hub.countBadge">{{ shippingSummary.totalContracts }}</span>
        </div>
        <div v-if="!isEmpty(shipping)" :class="[hub.cardMeta, hub.muted]">
          <span>已完成 {{ shippingSummary.completedContracts }}</span>
          <span v-if="shippingSummary.hasMixedCurrency" :class="hub.warn">多币种未换汇</span>
          <span v-else-if="shippingSummary.totalPayment > 0" :class="hub.warn">
            运费 {{ formatAmount(shippingSummary.totalPayment, shippingSummary.currency) }}
          </span>
          <span>
            {{ fixed2(shippingSummary.totalWeight) }}t / {{ fixed2(shippingSummary.totalVolume) }}m³
          </span>
          <span v-if="!shippingSummary.hasMixedCurrency">
            均 {{ fixed0(shippingSummary.avgRatePerT) }}/t
          </span>
        </div>
      </div>
      <div :class="hub.tableWrap">
        <table>
          <thead>
            <tr>
              <th>合同</th>
              <th>对方</th>
              <th>起点</th>
              <th>终点</th>
              <th>货物</th>
              <th>运费</th>
              <th>费率</th>
              <th>进度</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="isEmpty(shipping)">
              <td colspan="9" :class="hub.emptyCell">暂无委托运输</td>
            </tr>
            <template v-else>
              <HaulRow
                v-for="contract in shipping"
                :key="contract.id"
                :contract="contract"
                type="shipper" />
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
