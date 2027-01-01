<script setup lang="ts">
import { companyStore } from '@src/infrastructure/prun-api/data/company';
import { showBuffer } from '@src/infrastructure/prun-ui/buffers';
import link from '@src/infrastructure/prun-ui/css/link.module.css';
import { fixed0 } from '@src/utils/format';

const { order, side, lotSize, decimals, onPick } = defineProps<{
  order: PrunApi.FXBrokerOrder;
  side: 'buy' | 'sell';
  lotSize: number;
  decimals: number;
  /** lots 省略时只把价格传到左侧价格框（点价格列 / 点整行）。 */
  onPick: (side: 'buy' | 'sell', price: string, lots?: number) => void;
}>();

const isOwnOrder = computed(() => order.trader.id === companyStore.value?.id);

// 挂单数量可能不是整手（部分成交后会有零头），向下取整到整手：多填一手会超出这一行的
// 可成交量，宁可少一手也不越界；不足一手时按一手填，免得点上去没有任何反应。
const lots = computed(() => Math.max(1, Math.floor((order.amount.amount ?? 0) / lotSize)));
const price = computed(() => order.limit.rate.toFixed(decimals));

function guardOwnOrder() {
  // 自己的挂单点开编辑窗，与 CXOB 里点自己订单的行为一致。
  if (isOwnOrder.value) {
    void showBuffer(`FXO ${order.id.substring(0, 8)}`);
    return true;
  }
  return false;
}

/** 点价格列（或整行）：只传价格，数量保持玩家已填的值。 */
function onPriceClick() {
  if (guardOwnOrder()) {
    return;
  }
  onPick(side, price.value);
}

/** 点手数列：价格 + 这一行可成交的手数一起传，等于「按这档吃」。 */
function onLotsClick() {
  if (guardOwnOrder()) {
    return;
  }
  onPick(side, price.value, lots.value);
}
</script>

<template>
  <tr :class="[$style.row, isOwnOrder ? $style.ownRow : undefined]" @click="onPriceClick">
    <td :class="[C.ForExOrderBook.amount, $style.lots]" @click.stop="onLotsClick">
      <div :class="isOwnOrder ? link.link : undefined">{{ fixed0(lots) }}</div>
    </td>
    <td
      :class="[
        side === 'buy' ? C.ForExOrderBook.offerPrice : C.ForExOrderBook.requestPrice,
        C.ForExOrderBook.amount,
        $style.price,
      ]">
      <div>{{ price }}</div>
    </td>
  </tr>
</template>

<style module>
.row {
  cursor: pointer;
}

.row:hover {
  background-color: var(--rp-skin-hover, rgba(128, 128, 128, 0.2));
}

/* 自己的挂单（不论下单时间）整行强调，便于和公开盘口区分。用单元格内阴影
   铺主题强调色，避免被表格斑马纹的 !important 背景覆盖；左侧再加色条。 */
.row.ownRow > td {
  box-shadow: inset 0 0 0 9999px rgba(var(--rp-accent-rgb, 247, 166, 0), 0.16);
}

.row.ownRow > td:first-child {
  box-shadow:
    inset 2px 0 0 0 rgb(var(--rp-accent-rgb, 247, 166, 0)),
    inset 0 0 0 9999px rgba(var(--rp-accent-rgb, 247, 166, 0), 0.16);
}

.lots {
  text-align: right;
}

.price {
  text-align: right;
}
</style>
