// 验证总价拆分只按有效行计算（复现 CodeRabbit 场景）。
// 场景：首行 100 COF，次行数量 100 但 ticker 已清空，总价 1000。
// 期望：只按首行拆分 → 单价 10，合同总价 1000。

function isValidRow(row) {
  return row.ticker.trim().length > 0 && row.amount > 0;
}

function computeUnit(total, amount) {
  const safeAmount = Math.max(1, Math.ceil(amount));
  return Math.round((total / safeAmount) * 100) / 100;
}

function simulate(items, total) {
  const validRows = items.filter(isValidRow);
  const first = validRows.at(0);
  if (first === undefined) {
    return { error: '无有效行' };
  }
  let otherTotal = 0;
  for (const row of validRows.slice(1)) {
    otherTotal += Number(row.amount);
  }
  const remainder = total - otherTotal;
  const amount = Math.max(1, Math.ceil(first.amount));
  const unit = computeUnit(remainder, amount);
  if (remainder <= 0 || unit <= 0) {
    return { error: `总价不足以拆分（需大于 ${otherTotal}）` };
  }
  for (const row of validRows.slice(1)) {
    row.price = 1;
  }
  first.price = unit;
  const sum = validRows.reduce((s, it) => s + Number(it.amount) * Number(it.price ?? 0), 0);
  // 模拟 output 生成的合同总额
  const contractTotal = validRows.reduce((s, it) => s + Number(it.amount) * Number(it.price ?? 0), 0);
  return { unit, sum, contractTotal, validCount: validRows.length };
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

// 1. CodeRabbit 场景：次行 ticker 清空
const r1 = simulate(
  [
    { ticker: 'COF', amount: 100, price: 0 },
    { ticker: '', amount: 100, price: 0 },
  ],
  1000,
);
check('残行不计入拆分：首行单价 10', r1.unit === 10, r1);
check('合同总价等于 1000', r1.contractTotal === 1000, r1);

// 2. 旧行为对照：按原来的 items.length 判断，会得到 9
const oldUnit = computeUnit(1000 - 100, 100);
check('对照：旧实现会算成 9', oldUnit === 9, { oldUnit });

// 3. 全部行有效时结果不变
const r3 = simulate(
  [
    { ticker: 'COF', amount: 100, price: 0 },
    { ticker: 'RAT', amount: 200, price: 0 },
  ],
  1300,
);
check('全有效：首行单价 11（1300-200=1100，/100）', r3.unit === 11, r3);
check('全有效：总价 1300', r3.contractTotal === 1300, r3);

// 4. 首行无效、次行有效时由次行承担余价
const r4 = simulate(
  [
    { ticker: '', amount: 50, price: 0 },
    { ticker: 'RAT', amount: 100, price: 0 },
  ],
  500,
);
check('首行无效时次行承担余价：单价 5', r4.unit === 5, r4);

// 5. 单一有效行
const r5 = simulate([{ ticker: 'COF', amount: 7, price: 0 }], 70);
check('单行：单价 10', r5.unit === 10, r5);

// 6. 总价不足
const r6 = simulate(
  [
    { ticker: 'COF', amount: 100, price: 0 },
    { ticker: 'RAT', amount: 2000, price: 0 },
  ],
  500,
);
check('总价不足时报错', typeof r6.error === 'string', r6);

// 预估合计：必须与 output 同口径，残行不计入。
function estimatedTotal(items) {
  let sum = 0;
  for (const it of items.filter(isValidRow)) {
    const unit = Number(it.price ?? 0);
    if (Number.isFinite(unit) && unit > 0) {
      sum += Number(it.amount) * unit;
    }
  }
  return sum;
}

const est = estimatedTotal([
  { ticker: 'COF', amount: 100, price: 10 },
  { ticker: '', amount: 100, price: 1 },
]);
check('预估合计忽略残行：1000 而非 1100', est === 1000, { est });

const estAll = estimatedTotal([
  { ticker: 'COF', amount: 100, price: 10 },
  { ticker: 'RAT', amount: 10, price: 5 },
]);
check('全有效行时预估合计 1050', estAll === 1050, { estAll });

console.log(`\n${pass} 通过, ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
