// BPC / BMAT 的 CX 仓库库存抵扣回归脚本 —— 带退出码，可自动判定成败。
//
// 用法：node --experimental-strip-types scripts/test-bpc-inventory.mjs
//
// 当前契约：
//   ① 四家 CX 仓库按给出顺序汇总抵扣，同一配件分散在多家也算已满足；
//   ② 抵扣量不超过需求，剩余量 = 需求 − 抵扣量；
//   ③ applyCxDeduction 丢弃完全满足的条目，部分满足的条目改写为剩余量并保留名称；
//   ④ collectCxTransfers 按「完整需求」拆转移量：抵扣库存从所在仓库搬，剩余从购买市场搬；
//      remaining 0（完全由库存满足）也生成转移组，用于只含 MTRA 的搬运包。
//
// 局限：不读取游戏 store（由 scripts/lib/bpc-node-stub.mjs 替身），
// 只驱动纯函数 deductCxInventory / applyCxDeduction / collectCxTransfers。
import assert from 'node:assert/strict';
import { register } from 'node:module';

register('./lib/bpc-node-loader.mjs', import.meta.url);
const { deductCxInventory, applyCxDeduction, collectCxTransfers } =
  await import('../src/features/XIT/BPC/bp-inventory.ts');

let pass = 0;
const check = (name, fn) => {
  try {
    fn();
    pass++;
    console.log(`PASS ${name}`);
  } catch (e) {
    console.error(`FAIL ${name}: ${e.message}`);
    process.exitCode = 1;
  }
};

check('① 跨仓库汇总：AI1 有 4、CI1 有 6 → 需求 10 已完全满足', () => {
  const deductions = deductCxInventory([{ ticker: 'DW', amount: 10 }], {
    AI1: { DW: 4 },
    CI1: { DW: 6 },
  });
  const dw = deductions.get('DW');
  assert.equal(dw.gross, 10);
  assert.equal(dw.deducted, 10);
  assert.equal(dw.remaining, 0);
  assert.deepEqual(dw.byExchange, [
    { code: 'AI1', amount: 4 },
    { code: 'CI1', amount: 6 },
  ]);
});

check('② 部分满足：需求 10、AI1 只有 4 → 剩余 6', () => {
  const deductions = deductCxInventory([{ ticker: 'DW', amount: 10 }], { AI1: { DW: 4 } });
  const dw = deductions.get('DW');
  assert.equal(dw.deducted, 4);
  assert.equal(dw.remaining, 6);
});

check('② 库存超过需求时只抵扣需求数量', () => {
  const deductions = deductCxInventory([{ ticker: 'DW', amount: 10 }], { AI1: { DW: 100 } });
  const dw = deductions.get('DW');
  assert.equal(dw.deducted, 10);
  assert.equal(dw.remaining, 0);
  assert.deepEqual(dw.byExchange, [{ code: 'AI1', amount: 10 }]);
});

check('① 抵扣顺序跟随仓库顺序，且不读不存在的物料', () => {
  const deductions = deductCxInventory([{ ticker: 'RAT', amount: 5 }], {
    CI1: { RAT: 2, DW: 99 },
    AI1: { RAT: 10 },
  });
  const rat = deductions.get('RAT');
  assert.deepEqual(rat.byExchange, [
    { code: 'CI1', amount: 2 },
    { code: 'AI1', amount: 3 },
  ]);
});

check('③ 完全满足的条目被丢弃，部分满足的改写为剩余量', () => {
  const needs = [
    { ticker: 'DW', name: 'Drinks', amount: 10 },
    { ticker: 'RAT', name: 'Rations', amount: 10 },
  ];
  const deductions = deductCxInventory(needs, { AI1: { DW: 10, RAT: 4 } });
  const remaining = applyCxDeduction(needs, deductions);
  assert.deepEqual(remaining, [{ ticker: 'RAT', name: 'Rations', amount: 6 }]);
});

check('④ 转移按完整需求拆分：库存所在仓库 + 购买市场', () => {
  const needs = [{ ticker: 'DW', amount: 10 }];
  const deductions = deductCxInventory(needs, { AI1: { DW: 4 } });
  const requests = [{ ticker: 'DW', remaining: 6, buyExchange: 'CI1' }];
  assert.deepEqual(Object.fromEntries(collectCxTransfers(requests, deductions)), {
    AI1: { DW: 4 },
    CI1: { DW: 6 },
  });
});

check('④ 购买市场与库存同仓时合并为一个转移组', () => {
  const needs = [{ ticker: 'DW', amount: 10 }];
  const deductions = deductCxInventory(needs, { AI1: { DW: 4 } });
  const requests = [{ ticker: 'DW', remaining: 6, buyExchange: 'AI1' }];
  assert.deepEqual(Object.fromEntries(collectCxTransfers(requests, deductions)), {
    AI1: { DW: 10 },
  });
});

check('④ 无抵扣条目时整单仍从购买市场转移', () => {
  const needs = [{ ticker: 'DW', amount: 10 }];
  const deductions = deductCxInventory(needs, {});
  const requests = [{ ticker: 'DW', remaining: 10, buyExchange: 'CI1' }];
  assert.deepEqual(Object.fromEntries(collectCxTransfers(requests, deductions)), {
    CI1: { DW: 10 },
  });
});

check('④ 完全由库存满足（remaining 0）仍生成转移组，供只含 MTRA 的包', () => {
  const needs = [{ ticker: 'DW', amount: 10 }];
  const deductions = deductCxInventory(needs, { AI1: { DW: 10 } });
  const requests = [{ ticker: 'DW', remaining: 0 }];
  assert.deepEqual(Object.fromEntries(collectCxTransfers(requests, deductions)), {
    AI1: { DW: 10 },
  });
});

check('④ 部分满足 + 完全满足混排时，两者都生成转移组', () => {
  const needs = [
    { ticker: 'DW', amount: 10 },
    { ticker: 'RAT', amount: 10 },
  ];
  const deductions = deductCxInventory(needs, { AI1: { DW: 4 }, IC1: { RAT: 10 } });
  const requests = [
    { ticker: 'DW', remaining: 6, buyExchange: 'CI1' },
    { ticker: 'RAT', remaining: 0 },
  ];
  assert.deepEqual(Object.fromEntries(collectCxTransfers(requests, deductions)), {
    AI1: { DW: 4 },
    CI1: { DW: 6 },
    IC1: { RAT: 10 },
  });
});

check('④ 同一 ticker 拆到多个请求时，库存抵扣量只计一次', () => {
  const needs = [{ ticker: 'DW', amount: 10 }];
  const deductions = deductCxInventory(needs, { AI1: { DW: 4 } });
  const requests = [
    { ticker: 'DW', remaining: 6, buyExchange: 'CI1' },
    { ticker: 'DW', remaining: 4, buyExchange: 'IC1' },
  ];
  assert.deepEqual(Object.fromEntries(collectCxTransfers(requests, deductions)), {
    AI1: { DW: 4 },
    CI1: { DW: 6 },
    IC1: { DW: 4 },
  });
});

console.log(`\n${pass} 项通过`);
