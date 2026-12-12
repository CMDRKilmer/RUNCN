// 4 种货币两两组合，共 6 对。
//
// 顺序必须是「基准/报价」，且与游戏 FX 矩阵一致：矩阵行是基准、列是报价，
// 只有下三角有数据 —— 也就是**基准货币恒为字母序靠后的那个**。
// 写成相反方向（如 ICA/NCC）能加进按钮，但点开 FXPO 后订单簿是空的。
export const PAIRS = ['NCC/ICA', 'ICA/AIC', 'ICA/CIS', 'NCC/AIC', 'NCC/CIS', 'CIS/AIC'] as const;

export type Pair = (typeof PAIRS)[number];

/** ⇄ 只表示「这对货币可互换」，方向由 FXPO 面板自带的买入/卖出按钮决定。 */
export function splitPair(pair: string) {
  const [base, quote] = pair.split('/');
  return { base, quote };
}
