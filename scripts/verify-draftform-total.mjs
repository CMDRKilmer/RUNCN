// 用法：node --experimental-strip-types scripts/verify-draftform-total.mjs
// 回归检查 DraftForm 共享纯计算模块（src/features/XIT/CONTGEN/draft-pricing.ts）：
// 有效行筛选、总价拆分、单行舍入差额披露、预估合计口径、以及外部导入模板切换白名单。
// 退出码：0 = 全通过（末行 PASS n/n）；1 = 有失败（FAIL <场景> expected=… actual=…）。
// 局限：只驱动纯 TS 计算模块，不挂载 Vue 组件或 DOM。
import {
  calcItemsEstimatedTotal,
  isValidDraftRow,
  resolveImportedTemplate,
  splitTotalPrice,
} from '../src/features/XIT/CONTGEN/draft-pricing.ts';

let pass = 0;
let fail = 0;

function check(name, expected, actual) {
  const e = JSON.stringify(expected);
  const a = JSON.stringify(actual);
  if (e === a) {
    pass++;
    console.log(`PASS ${name}`);
  } else {
    fail++;
    console.log(`FAIL ${name} expected=${e} actual=${a}`);
  }
}

// 1. 次行 ticker 已清空时，只按首行有效物品拆分，残行不参与扣款也不被改价。
{
  const items = [
    { ticker: 'COF', amount: 100, price: 0 },
    { ticker: '', amount: 100, price: 7 },
  ];
  const r = splitTotalPrice(items, 1000);
  check('残行不计入拆分：首行单价 10', true, r.ok && r.unit === 10);
  check('残行不计入拆分：实际合计 1000', true, r.ok && r.sum === 1000 && r.validCount === 1);
  check('残行本身不被写入单价', 7, items[1].price);
  // 独立按输出合同有效行重算总额。
  const contractTotal = items
    .filter(isValidDraftRow)
    .reduce((s, it) => s + it.amount * (it.price ?? 0), 0);
  check('输出合同总额等于 1000', 1000, contractTotal);
}

// 2. 单一有效行存在 0.01 单价精度差额时，必须标出差额与真实合计（例如 149 / 10000 → 0.01，合计 100）。
{
  const items = [
    { ticker: 'COF', amount: 10000, price: 0 },
    { ticker: '', amount: 50, price: 0 },
  ];
  const r = splitTotalPrice(items, 149);
  check(
    '单有效行舍入差额：unit=0.01, sum=100, difference=-49',
    { ok: true, unit: 0.01, sum: 100, difference: -49, hasRoundingDiff: true, validCount: 1 },
    r,
  );
}

// 3. 全部行有效时拆分结果不变。
{
  const items = [
    { ticker: 'COF', amount: 100, price: 0 },
    { ticker: 'RAT', amount: 200, price: 0 },
  ];
  const r = splitTotalPrice(items, 1300);
  check('全有效：首行单价 11、其余 1、合计 1300', true, r.ok && r.unit === 11 && r.sum === 1300);
  check('全有效：次行单价写为 1', 1, items[1].price);
}

// 4. 首行无效、次行有效时由次行承担余价。
{
  const items = [
    { ticker: '', amount: 50, price: 0 },
    { ticker: 'RAT', amount: 100, price: 0 },
  ];
  const r = splitTotalPrice(items, 500);
  check('首行无效时次行承担余价：单价 5', true, r.ok && r.unit === 5 && items[1].price === 5);
}

// 5. 单一有效行整除场景。
{
  const items = [{ ticker: 'COF', amount: 7, price: 0 }];
  const r = splitTotalPrice(items, 70);
  check(
    '单行整除：单价 10 且无差额',
    true,
    r.ok && r.unit === 10 && r.sum === 70 && !r.hasRoundingDiff,
  );
}

// 6. 总价不足时报错且不污染已有单价。
{
  const items = [
    { ticker: 'COF', amount: 100, price: 12 },
    { ticker: 'RAT', amount: 2000, price: 34 },
  ];
  const r = splitTotalPrice(items, 500);
  check(
    '总价不足返回 insufficient_total',
    { ok: false, reason: 'insufficient_total', otherTotal: 2000 },
    r,
  );
  check('总价不足不污染原有单价', [12, 34], [items[0].price, items[1].price]);
}

// 7. 预估合计忽略残行，与 output 口径一致。
{
  const est = calcItemsEstimatedTotal([
    { ticker: 'COF', amount: 100, price: 10 },
    { ticker: '', amount: 100, price: 1 },
  ]);
  check('预估合计忽略残行：1000', 1000, est);

  const estAll = calcItemsEstimatedTotal([
    { ticker: 'COF', amount: 100, price: 10 },
    { ticker: 'RAT', amount: 10, price: 5 },
  ]);
  check('全有效行预估合计：1050', 1050, estAll);
}

// 8. 外部导入模板切换边界：仅跨面板投递允许切换，且仅限含物品模板。
{
  check('INV 投递 SELL 允许切换', 'SELL', resolveImportedTemplate({ template: 'SELL' }, true));
  check('INV 投递 SHIP 允许切换', 'SHIP', resolveImportedTemplate({ template: 'SHIP' }, true));
  check(
    'INV 投递 LOAN_STABLE 拒绝切换（会丢弃物品行）',
    undefined,
    resolveImportedTemplate({ template: 'LOAN_STABLE' }, true),
  );
  check(
    '手动粘贴/上传 SELL 不切换当前模板',
    undefined,
    resolveImportedTemplate({ template: 'SELL' }, false),
  );
  check(
    '手动粘贴/上传 LOAN_ANNUITY 不切换当前模板',
    undefined,
    resolveImportedTemplate({ template: 'LOAN_ANNUITY' }, false),
  );
}

const total = pass + fail;
console.log(fail === 0 ? `PASS ${pass}/${total}` : `FAIL ${fail}/${total}`);
process.exit(fail === 0 ? 0 : 1);
