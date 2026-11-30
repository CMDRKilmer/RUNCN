<script setup lang="ts">
import PrunLink from '@src/components/PrunLink.vue';
import SearchInput from '@src/components/forms/SearchInput.vue';
import { timestampEachMinute } from '@src/utils/dayjs';
import { fixed0, fixed2 } from '@src/utils/format';

const { orders } = defineProps<{ orders: PrunApi.CXOrder[] }>();
const tickerQuery = ref('');
const days = ref(30);

interface SummaryRow {
  ticker: string;
  exchange: string;
  currency: string;
  bought: number;
  sold: number;
  buyCost: number;
  saleValue: number;
}

const rows = computed(() => {
  const query = tickerQuery.value.trim().toUpperCase();
  const start = timestampEachMinute.value - days.value * 86400000;
  const result = new Map<string, SummaryRow>();

  for (const order of orders) {
    const { ticker } = order.material;
    const exchange = order.exchange.code;
    if (query && !ticker.toUpperCase().includes(query)) {
      continue;
    }
    for (const trade of order.trades) {
      const rawTime = trade.time.timestamp;
      const time = rawTime < 1e12 ? rawTime * 1000 : rawTime;
      if (!Number.isFinite(time) || time < start || trade.amount <= 0) {
        continue;
      }
      const currency = trade.price.currency;
      const key = `${ticker}.${exchange}/${currency}`;
      const row = result.get(key) ?? {
        ticker,
        exchange,
        currency,
        bought: 0,
        sold: 0,
        buyCost: 0,
        saleValue: 0,
      };
      if (order.type === 'SELLING') {
        row.sold += trade.amount;
        row.saleValue += trade.amount * trade.price.amount;
      } else {
        row.bought += trade.amount;
        row.buyCost += trade.amount * trade.price.amount;
      }
      result.set(key, row);
    }
  }

  return [...result.values()].sort((a, b) => {
    const bySold = b.sold - a.sold;
    return bySold === 0 ? b.bought - a.bought : bySold;
  });
});

function average(value: number, quantity: number, currency: string) {
  return quantity > 0 ? `${fixed2(value / quantity)} ${currency}` : '—';
}
</script>

<template>
  <div :class="$style.filters">
    <SearchInput v-model="tickerQuery" placeholder="输入物料代码" />
    <label>
      时间
      <select v-model="days">
        <option :value="7">近 7 天</option>
        <option :value="30">近 30 天</option>
        <option :value="90">近 90 天</option>
      </select>
    </label>
  </div>
  <table>
    <thead>
      <tr>
        <th>物料</th><th>交易所</th><th>买入量</th><th>买入均价</th> <th>卖出量</th><th>卖出均价</th
        ><th>卖出金额</th>
      </tr>
    </thead>
    <tbody>
      <tr v-if="rows.length === 0"><td colspan="7">该范围内没有可见成交记录。</td></tr>
      <tr v-for="row in rows" :key="`${row.ticker}.${row.exchange}/${row.currency}`">
        <td><PrunLink inline :command="`MAT ${row.ticker}`" /></td>
        <td
          ><PrunLink inline :command="`CXOB ${row.ticker}.${row.exchange}`">{{
            row.exchange
          }}</PrunLink></td
        >
        <td>{{ fixed0(row.bought) }}</td>
        <td>{{ average(row.buyCost, row.bought, row.currency) }}</td>
        <td>{{ fixed0(row.sold) }}</td>
        <td>{{ average(row.saleValue, row.sold, row.currency) }}</td>
        <td>{{ fixed2(row.saleValue) }} {{ row.currency }}</td>
      </tr>
    </tbody>
  </table>
</template>

<style module>
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}
</style>
