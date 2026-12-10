// 维修利润曲线的最优/次优日选择。纯函数、无浏览器依赖，
// 供 src/core/repair-plan.ts 与 scripts/verify-repair-altday.mjs 共用，
// 让回归断言驱动的就是生产选择逻辑本身。

export interface ProfitPoint {
  day: number;
  profit: number;
}

// 维修间隔硬上限：任何计算方式得出的最优/次优日都不得超过 90 天。
// 效率在 90 天附近已降到很平缓，再往后拖的边际收益远小于风险（一次忘修就从
// 90% 掉到 33%）。sweep 仍扫到 180 天，是为了刻画完整曲线，但选日被这道闸卡住。
export const OPTIMAL_DAY_CAP = 90;

export function pickOptimalDay(curve: ProfitPoint[]): { day: number; profit: number } | undefined {
  let bestDay = 0;
  let bestProfit = -Infinity;
  for (const { day, profit } of curve) {
    if (day > OPTIMAL_DAY_CAP) {
      break;
    }
    if (Number.isFinite(profit) && profit > bestProfit) {
      bestProfit = profit;
      bestDay = day;
    }
  }
  return Number.isFinite(bestProfit) ? { day: bestDay, profit: bestProfit } : undefined;
}

// 次优 = 最优之后第一个局部峰（比左右邻居都不低的点，含平台顶端）。
// 取「第一个」而非「利润最高的」：玩家错过最优后关心的是最近一次还划算的机会；
// 取最高会跳到很晚的大峰（实测 APF 在 IA-158b：72 天 73066.86 < 90 天 73277.85）。
// 同样受 OPTIMAL_DAY_CAP 约束——90 天之后的峰不作为「还能等」的提示。
export function pickAltDay(curve: ProfitPoint[], bestDay: number): number | undefined {
  for (let i = bestDay + 1; i < curve.length - 1; i++) {
    const { day, profit } = curve[i];
    if (!Number.isFinite(profit)) {
      continue;
    }
    if (day > OPTIMAL_DAY_CAP) {
      break;
    }
    const prev = curve[i - 1].profit;
    const next = curve[i + 1].profit;
    if (!Number.isFinite(prev) || !Number.isFinite(next)) {
      continue;
    }
    if (profit < prev || profit < next) {
      continue;
    }
    return day;
  }
  return undefined;
}
