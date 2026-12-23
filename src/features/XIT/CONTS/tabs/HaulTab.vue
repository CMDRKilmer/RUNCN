<script setup lang="ts">
import { isEmpty } from 'ts-extras';
import StatusFilter from '@src/components/StatusFilter.vue';
import HaulRow from '@src/features/XIT/HAUL/HaulRow.vue';
import { formatAmount, isTransportContract } from '@src/features/XIT/CONTS/utils';
import { getTransportSummary, isCarrierContract } from '@src/features/XIT/CONTS/summaries';
import { fixed0, fixed2 } from '@src/utils/format';
import { contractsStore } from '@src/infrastructure/prun-api/data/contracts';
import hub from '@src/features/XIT/CONTS/conts-hub.module.css';

const activeFilters = ref(
  new Set<string>(['OPEN', 'CLOSED', 'PARTIALLY_FULFILLED', 'DEADLINE_EXCEEDED']),
);
const showFilters = ref(false);

const transportContracts = computed(() =>
  (contractsStore.all.value ?? []).filter(
    x => isTransportContract(x) && activeFilters.value.has(x.status),
  ),
);

const carrying = computed(() =>
  transportContracts.value
    .filter(isCarrierContract)
    .sort((a, b) => (b.date?.timestamp ?? 0) - (a.date?.timestamp ?? 0)),
);

const shipping = computed(() =>
  transportContracts.value
    .filter(x => !isCarrierContract(x))
    .sort((a, b) => (b.date?.timestamp ?? 0) - (a.date?.timestamp ?? 0)),
);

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
