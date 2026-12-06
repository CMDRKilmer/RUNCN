// 4 种货币两两组合，共 6 对；顺序即 FXPO ticker 的 BASE/QUOTE 方向。
export const PAIRS = ['ICA/NCC', 'ICA/AIC', 'ICA/CIS', 'NCC/AIC', 'NCC/CIS', 'AIC/CIS'] as const;

export type Pair = (typeof PAIRS)[number];

/** ⇄ 只表示「这对货币可互换」，方向由 FXPO 面板自带的买入/卖出按钮决定。 */
export function splitPair(pair: string) {
  const [base, quote] = pair.split('/');
  return { base, quote };
}
