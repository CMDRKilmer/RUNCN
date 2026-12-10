// 维修最优/次优日的口径回归。
//
// 两条规则：
// 1) 最优日硬上限 90 天——任何曲线都不允许选出 >90 的最优。
// 2) 次优日 = 最优之后**第一个**局部峰（不是利润最高的峰）。
//
// 真实案例（APF @ IA-158b，2026-12-10 实测）：
//   54 天最优 77144.86；72 天 73066.86；90 天 73277.85。
//   旧口径（取利润最高的峰）给出 90；新口径应给 72。

const OPTIMAL_DAY_CAP = 90;

function pickOptimal(curve) {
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
  return { bestDay, bestProfit };
}

function pickAlt(curve, bestDay) {
  let altDay;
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
    altDay = day;
    break;
  }
  return altDay;
}

let pass = 0;
let fail = 0;
function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`PASS ${name}`);
  } else {
    fail++;
    console.log(`FAIL ${name} -> ${JSON.stringify(detail)}`);
  }
}

const mk = pairs => pairs.map(([day, profit]) => ({ day, profit }));

// ── 规则 1：最优不超过 90 ─────────────────────────────────────────────
// 构造一条利润在 120 天才见顶的曲线（长期上升），旧实现会选 120。
const longRise = [];
for (let d = 0; d <= 180; d++) {
  longRise.push({ day: d, profit: d <= 120 ? d * 10 : (180 - d) * 10 + 1200 });
}
const o1 = pickOptimal(longRise);
check('最优被 90 天硬上限卡住', o1.bestDay <= 90, o1);

// 顶点恰好在 90：应选 90。
const peak90 = [];
for (let d = 0; d <= 180; d++) {
  peak90.push({ day: d, profit: 1e6 - Math.abs(d - 90) ** 2 });
}
const o2 = pickOptimal(peak90);
check('顶点在 90 时选 90', o2.bestDay === 90, o2);

// 顶点在 89：正常选出。
const peak89 = [];
for (let d = 0; d <= 180; d++) {
  peak89.push({ day: d, profit: 1e6 - Math.abs(d - 89) ** 2 });
}
check('顶点在 89 时选 89', pickOptimal(peak89).bestDay === 89, pickOptimal(peak89));

// ── 规则 2：次优取「第一个局部峰」 ────────────────────────────────────
// 真实 APF 曲线形态（连续 0..180，按实测关键点插值）：
// 54 最优 → 下降到 67 → 回升到 72 峰 → 下降到 80 → 再升到 90 更高的峰 → 断崖
function buildApfCurve() {
  const anchors = [
    [0, 40000], [30, 62000], [50, 76000], [54, 77144.86], [60, 68252.05],
    [67, 68450.68], [72, 73066.86], [80, 67333.65], [88, 72301.14],
    [89, 72801.08], [90, 73277.85], [91, 58137.32], [120, 57421.37], [180, 30000],
  ];
  const byDay = new Map(anchors);
  const out = [];
  let last = anchors[0][1];
  for (let d = 0; d <= 180; d++) {
    if (byDay.has(d)) {
      last = byDay.get(d);
      out.push({ day: d, profit: last });
      continue;
    }
    // 线性逼近下一个锚点
    const nxt = anchors.find(a => a[0] > d);
    const prv = [...anchors].reverse().find(a => a[0] < d);
    if (nxt && prv) {
      const t = (d - prv[0]) / (nxt[0] - prv[0]);
      out.push({ day: d, profit: prv[1] + (nxt[1] - prv[1]) * t });
    } else {
      out.push({ day: d, profit: last });
    }
  }
  return out;
}

const apf = buildApfCurve();
const best = pickOptimal(apf).bestDay;
const alt = pickAlt(apf, best);
check('APF 最优 = 54', best === 54, { best });
check('APF 次优 = 72（第一个峰，不是 90）', alt === 72, { alt });

// 对照：若取利润最高峰，会是 90
function altByHighestPeak(curve, bestDay) {
  let day, ap = -Infinity;
  for (let i = bestDay + 1; i < curve.length - 1; i++) {
    const { day: d, profit } = curve[i];
    if (!Number.isFinite(profit)) continue;
    const p = curve[i - 1].profit, n = curve[i + 1].profit;
    if (!Number.isFinite(p) || !Number.isFinite(n)) continue;
    if (profit < p || profit < n) continue;
    if (profit > ap) { ap = profit; day = d; }
  }
  return day;
}
check('对照：旧口径会选 90', altByHighestPeak(apf, best) === 90, {
  old: altByHighestPeak(apf, best),
});

// 连续单调下降：最优后没有峰，应无次优。
const falling = [];
for (let d = 0; d <= 180; d++) {
  falling.push({ day: d, profit: 100000 - d * 300 });
}
check('单调下降时没有次优', pickAlt(falling, 54) === undefined, {
  alt: pickAlt(falling, 54),
});

// 连续平台峰：两峰同高，应取较早那天。
const plateau = [];
for (let d = 0; d <= 180; d++) {
  let p = 50000;
  if (d <= 54) p = 90000;
  else if (d === 55) p = 60000;
  else if (d === 56 || d === 57) p = 70000; // 平台峰
  else if (d === 58) p = 60000;
  else p = 50000;
  plateau.push({ day: d, profit: p });
}
check('平台峰取较早的一天（56）', pickAlt(plateau, 54) === 56, { alt: pickAlt(plateau, 54) });

// 最优之后紧邻着峰也能作为次优。
const adj = [];
for (let d = 0; d <= 180; d++) {
  let p = 50000;
  if (d <= 54) p = 90000;
  else if (d === 55) p = 60000;
  else if (d === 56) p = 75000;
  else if (d === 57) p = 60000;
  adj.push({ day: d, profit: p });
}
check('最优后第二天的峰可作为次优（56）', pickAlt(adj, 54) === 56, { alt: pickAlt(adj, 54) });

// NaN 点被跳过。
const withNaN = [];
for (let d = 0; d <= 180; d++) {
  let p = 50000;
  if (d <= 54) p = 90000;
  else if (d === 55) p = 60000;
  else if (d === 56) p = Number.NaN;
  else if (d === 57) p = 75000;
  else if (d === 58) p = 60000;
  withNaN.push({ day: d, profit: p });
}
check('NaN 点附近跳过，选出 57 之后的有效峰', pickAlt(withNaN, 54) !== undefined, {
  alt: pickAlt(withNaN, 54),
});

// ── 规则 3：次优同样不超过 90 天 ────────────────────────────────────
// 最优 54 之后一路平缓，第一个峰出现在 120 天：超过上限，应视为没有次优。
const lateFirstPeak = [];
for (let d = 0; d <= 180; d++) {
  let p;
  if (d <= 54) { p = 1000; }
  else if (d < 120) { p = 500 + d; }        // 缓慢上升，无局部峰
  else if (d === 120) { p = 700; }          // 120 处的峰
  else { p = 400; }
  lateFirstPeak.push({ day: d, profit: p });
}
check('首个峰在 120 天：被 90 上限挡掉，无次优', pickAlt(lateFirstPeak, 54) === undefined, {
  alt: pickAlt(lateFirstPeak, 54),
});

// 峰在 88 天：在上限内，应选中。
const peak88 = [];
for (let d = 0; d <= 180; d++) {
  let p;
  if (d <= 54) { p = 1000; }
  else if (d < 88) { p = 500 + d * 0.2; }
  else if (d === 88) { p = 800; }
  else { p = 400; }
  peak88.push({ day: d, profit: p });
}
check('峰在 88 天：上限内，选中 88', pickAlt(peak88, 54) === 88, { alt: pickAlt(peak88, 54) });

// 峰恰在 90：应选中。
const peak90alt = [];
for (let d = 0; d <= 180; d++) {
  let p;
  if (d <= 54) { p = 1000; }
  else if (d < 90) { p = 500 + d * 0.2; }
  else if (d === 90) { p = 800; }
  else { p = 400; }
  peak90alt.push({ day: d, profit: p });
}
check('峰恰在 90：选中 90', pickAlt(peak90alt, 54) === 90, { alt: pickAlt(peak90alt, 54) });

// 峰在 91：超出上限，不选。
const peak91 = [];
for (let d = 0; d <= 180; d++) {
  let p;
  if (d <= 54) { p = 1000; }
  else if (d < 91) { p = 500 + d * 0.2; }
  else if (d === 91) { p = 800; }
  else { p = 400; }
  peak91.push({ day: d, profit: p });
}
check('峰在 91 天：超上限，无次优', pickAlt(peak91, 54) === undefined, { alt: pickAlt(peak91, 54) });

console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
