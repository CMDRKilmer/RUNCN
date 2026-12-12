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

// 按钮曾用反方向写法，玩家可能存了带旧参数的快捷键。旧方向映射到系统方向，
// 否则 `XIT FX ICA/NCC` 会打开空盘口。
const LEGACY_PAIRS: Readonly<Record<string, Pair>> = {
  'ICA/NCC': 'NCC/ICA',
  'AIC/CIS': 'CIS/AIC',
};

const DEFAULT_PAIR: Pair = 'NCC/ICA';

/**
 * 把 `XIT FX` 的入口参数解析成实际打开的货币对。
 *   - 受支持的完整对：原样采用
 *   - 旧的反向写法：映射到系统方向
 *   - 单币种（余额快捷入口）：取该币种参与的对子，优先它作基准的那组
 *   - 其余：回退默认对
 *
 * 标题（FX.ts）与 FXPO 命令（ExchangeSwap.vue）必须共用这一个结果，
 * 否则标题显示的市场会和实际加载的不一致。
 */
export function resolvePair(parameters: readonly string[]): Pair {
  const joined = parameters.join('/').toUpperCase().trim();
  if ((PAIRS as readonly string[]).includes(joined)) {
    return joined as Pair;
  }
  const legacy = LEGACY_PAIRS[joined];
  if (legacy !== undefined) {
    return legacy;
  }
  if (parameters.length === 1) {
    const code = (parameters.at(0) ?? '').toUpperCase().trim();
    const match =
      PAIRS.find(p => splitPair(p).base === code) ?? PAIRS.find(p => splitPair(p).quote === code);
    if (match !== undefined) {
      return match;
    }
  }
  return DEFAULT_PAIR;
}
