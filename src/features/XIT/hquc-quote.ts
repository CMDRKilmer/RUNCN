// XIT HQUC → XIT CBUY 的临时总部升级材料比价清单。
// 与 REPD 的 repair-quote、GOVH 的 govh-quote 同构：只放模块内存，不写
// userData.cart、不落盘、不加外部价格源。作为 XIT CBUY 的第五种清单来源
// （CART / <星球>BURN / REPD / GOVH / HQUC）。
//
// items 传「整段升级区间的完整材料需求」，不扣任何库存：仓库抵扣统一交给
// XIT CBUY 自己算，这样比价数量、ACT 购买量与 MTRA 转移量出自同一份原始数据。

import { shallowRef } from 'vue';

export const HQUC_QUOTE_PARAM = 'HQUC';

export interface HqucQuoteItem {
  ticker: string;
  name: string;
  amount: number;
}

export interface HqucQuote {
  /** 升级区间：from 级 → to 级。 */
  from: number;
  to: number;
  /** 总部所在星球的 naturalId：SFC 目的地，也是总部仓库所在星球。 */
  hqPlanet: string;
  items: HqucQuoteItem[];
}

// 必须是响应式 ref：CBUY 窗口会被 showBuffer 复用，普通模块变量会被组件内的
// computed 永久缓存，第二次点「比价购买」仍显示上一份清单。
export const hqucQuoteRef = shallowRef<HqucQuote | undefined>(undefined);

export function setHqucQuote(quote: HqucQuote) {
  hqucQuoteRef.value = quote;
}
