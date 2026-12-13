<script setup lang="ts">
import { shallowRef } from 'vue';
import Tabs, { Tab } from '@src/components/Tabs.vue';
import { useXitParameters } from '@src/hooks/use-xit-parameters';
import ContractSwap from './ContractSwap.vue';
import ExchangeSwap from './ExchangeSwap.vue';

// XIT FX = 两个换汇通道：
//   合同换汇 —— 原 FX 的两笔 RAT 合同（玩家之间一买一卖，1 元货物换汇）；
//   交易所换汇 —— 顶部 6 个货币对快捷按钮 + 改造版 FXPO 下单界面。
const tabs: Tab[] = [
  { id: 'CONTRACT', label: '合同换汇', component: ContractSwap },
  { id: 'EXCHANGE', label: '交易所换汇', component: ExchangeSwap },
];

// `FX NCC/ICA` 这类带参数的入口（右下角余额点进来）默认停到交易所换汇。
const parameters = useXitParameters();
const activeTab = shallowRef(parameters.length > 0 ? tabs[1] : tabs[0]);
</script>

<template>
  <Tabs v-model="activeTab" :tabs="tabs" />
</template>
