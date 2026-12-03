<script setup lang="ts">
import { fxobStore } from '@src/infrastructure/prun-api/data/fxob';
import { isEmpty } from 'ts-extras';
import { fixed0 } from '@src/utils/format';
import FxOrderRow from './FxOrderRow.vue';

// 外汇下单窗（FXPO）右侧的盘口。买卖按钮不在这里——它们在左下角原生「发布订单」那一行，
// 读的就是左侧已填好的手数与限价（买入=价格上限、卖出=价格下限），所以左右天然联动。
//
// 方向语义：卖单（sellingOrders，别人卖基准货币）→ 点它相当于买入；买单反之。
// 点挂单行会把该行手数、价格写进左侧原生输入框（onPick），游戏随即算出总价与费用。
const { ticker, onPick } = defineProps<{
  ticker?: string;
  /** 点价格列只传价格；点手数列连数量一起传（与 CXPO 的行为一致）。 */
  onPick: (side: Side, price: string, lots?: number) => void;
}>();

type Side = 'buy' | 'sell';

const book = computed(() => fxobStore.getByTicker(ticker));

/** 一手 = lotSize 个基准货币单位，与左侧「手数」输入框同一单位。 */
const lotSize = computed(() => book.value?.lotSize.amount ?? 1);
const decimals = computed(() => book.value?.pair.decimals ?? 4);

// 自己排序而不是信 API 顺序：卖单按价格升序（最优最低价在前）再反转，让最优卖价紧贴
// 价差行，与原生 FXOB 的排布一致；买单按价格降序（最优最高价在前）。
const offers = computed(() =>
  [...(book.value?.sellingOrders ?? [])].sort((a, b) => a.limit.rate - b.limit.rate).reverse(),
);
const requests = computed(() =>
  [...(book.value?.buyingOrders ?? [])].sort((a, b) => b.limit.rate - a.limit.rate),
);

const spread = computed(() => {
  const ask = book.value?.ask?.rate;
  const bid = book.value?.bid?.rate;
  if (ask === undefined || bid === undefined) {
    return '--';
  }
  return (ask - bid).toFixed(decimals.value);
});

/** 价差占中间价的百分比：绝对值看不出贵不贵，比例才有可比性。 */
const spreadPercent = computed(() => {
  const ask = book.value?.ask?.rate;
  const bid = book.value?.bid?.rate;
  if (ask === undefined || bid === undefined || ask + bid === 0) {
    return '--';
  }
  return `${(((ask - bid) / ((ask + bid) / 2)) * 100).toFixed(2)}%`;
});

/** 价格列的单位：报价货币代码（如 AIC）。注意 pair.quote 是完整 Currency 对象，
 *  与挂单里 CurrencyAmount.currency（裸字符串）的类型不同。 */
const quoteCurrency = computed(() => book.value?.pair.quote.code ?? '');

const dayLow = computed(() => book.value?.price.low.rate);
const dayHigh = computed(() => book.value?.price.high.rate);
const dayVolume = computed(() => book.value?.price.traded);

/** 盘口两侧合计的挂单手数，用来判断这对货币的深度。 */
const totalLots = computed(() => {
  const sum = (list: PrunApi.FXBrokerOrder[] | undefined) =>
    (list ?? []).reduce((acc, x) => acc + (x.amount.amount ?? 0), 0) / lotSize.value;
  return { sell: sum(book.value?.sellingOrders), buy: sum(book.value?.buyingOrders) };
});

const fmtRate = (rate: number | undefined) =>
  rate === undefined ? '--' : rate.toFixed(decimals.value);

/** 大数字压缩成 1.23M / 45.6k：成交量动辄七位数，全写会撑破这一栏。 */
function compact(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(2)}M`;
  }
  if (abs >= 1_000) {
    return `${(value / 1_000).toFixed(1)}k`;
  }
  return fixed0(value);
}
</script>

<template>
  <div :class="$style.container" data-rp-fxpo-book>
    <div :class="$style.summary" data-rp-fxpo-summary>
      <div :class="$style.summaryRow">
        <span :class="$style.summaryLabel">卖一</span>
        <span :class="[$style.summaryValue, C.ForExOrderBook.offerPrice]">{{
          fmtRate(book?.ask?.rate)
        }}</span>
        <span :class="$style.summaryLabel">买一</span>
        <span :class="[$style.summaryValue, C.ForExOrderBook.requestPrice]">{{
          fmtRate(book?.bid?.rate)
        }}</span>
      </div>
      <div :class="$style.summaryRow">
        <span :class="$style.summaryLabel">价差</span>
        <span :class="$style.summaryValue">{{ spread }}</span>
        <span :class="$style.summaryMuted">({{ spreadPercent }})</span>
      </div>
      <div :class="$style.summaryRow">
        <span :class="$style.summaryLabel">24h</span>
        <span :class="$style.summaryValue">{{ fmtRate(dayLow) }}–{{ fmtRate(dayHigh) }}</span>
      </div>
      <div :class="$style.summaryRow">
        <span :class="$style.summaryLabel">量</span>
        <span :class="$style.summaryValue">
          成交 {{ dayVolume ? compact(dayVolume.amount) : '--' }} · 挂单
          {{ compact(totalLots.sell) }}/{{ compact(totalLots.buy) }}
        </span>
      </div>
    </div>
    <div :class="$style.tableArea">
      <table>
        <thead>
          <tr>
            <th :class="$style.lotsHeader">手数</th>
            <th :class="$style.priceHeader">价格 {{ quoteCurrency }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="isEmpty(offers)">
            <td :class="C.ForExOrderBook.empty" colSpan="2">暂无卖单</td>
          </tr>
          <template v-else>
            <FxOrderRow
              v-for="order in offers"
              :key="order.id"
              :order="order"
              side="buy"
              :lot-size="lotSize"
              :decimals="decimals"
              :on-pick="onPick" />
          </template>
        </tbody>
        <tbody>
          <tr>
            <td colSpan="2" :class="[C.ForExOrderBook.spread, $style.spread]">
              差价：<span :style="{ color: '#eee' }">{{ spread }}</span>
            </td>
          </tr>
        </tbody>
        <tbody>
          <tr v-if="isEmpty(requests)">
            <td :class="C.ForExOrderBook.empty" colSpan="2">暂无买单</td>
          </tr>
          <template v-else>
            <FxOrderRow
              v-for="order in requests"
              :key="order.id"
              :order="order"
              side="sell"
              :lot-size="lotSize"
              :decimals="decimals"
              :on-pick="onPick" />
          </template>
        </tbody>
      </table>
    </div>
  </div>
</template>

<style module>
.container {
  /* 与左侧表单等分随窗口伸缩（左侧也是 flex: 1 1 0），不再是固定宽。 */
  flex: 1 1 0;
  min-width: 190px;
  min-height: 0;
  display: flex;
  flex-direction: column;
  /* 与左侧原生表单拉开一条分隔线，两块读作同一个窗口的两栏而不是互不相干。 */
  padding-left: 8px;
  border-left: 1px solid var(--rp-skin-border, rgba(128, 128, 128, 0.35));
  font-size: 11px;
}

.summary {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-bottom: 3px;
  margin-bottom: 2px;
  border-bottom: 1px solid var(--rp-skin-border, rgba(128, 128, 128, 0.35));
  font-size: 10px;
}

.summaryRow {
  display: flex;
  align-items: baseline;
  gap: 4px;
  white-space: nowrap;
}

.summaryLabel {
  flex: 0 0 auto;
  opacity: 0.6;
}

.summaryValue {
  flex: 0 0 auto;
  font-variant-numeric: tabular-nums;
}

.summaryMuted {
  flex: 1 1 auto;
  opacity: 0.55;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tableArea {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  scrollbar-width: none;
}

.container table {
  width: 100%;
  /* 用自动布局而不是 fixed：fixed 下「手数 / 价格」写死的宽度放不下 20,000 这类数字，
     会溢出到隔壁列；同时剩余宽度还会被算进一个不存在的列，右侧留一大片空白。
     自动布局按内容给宽度，多出来的空间自然全给「交易方」。 */
}

.container thead th {
  padding: 1px 2px;
  text-align: right;
}

.lotsHeader {
  text-align: right;
}

.priceHeader {
  text-align: right;
}

.container td {
  padding: 1px 2px;
}

.spread {
  text-align: center;
  white-space: nowrap;
}
</style>
