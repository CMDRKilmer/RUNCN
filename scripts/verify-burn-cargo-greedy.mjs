// 用法：node --experimental-strip-types scripts/verify-burn-cargo-greedy.mjs
// 验证 BURN ACT 补给贪心装船算法（真实模块 src/features/XIT/BURN/cargo-greedy.ts）。
// 退出码：0 = 全通过（末行 PASS n/n）；1 = 有失败（FAIL <场景> expected=… actual=…）。
//
// 覆盖：
//   1. 需求小于舱容：完整保留需求量，不超买，clipped=false；
//   2. 重量受限：均衡拉齐可撑天数，大件放不下后小件继续填满残余空间；
//   3. 体积受限：同时满足重量和体积约束并尽量填满；
//   4. 现有库存差异：先补库存天数最短的物料，再一起上涨；
//   5. 飞船已满（剩余舱容为 0）：返回空账单，clipped=true；
//   6. 大数量（10 万级）需求：批量推进正确且不超容。
// 局限：合成物料与消耗数据，不覆盖 Vue 组件交互与 PrUn store 读取。

const { packResupplyGreedy } = await import('../src/features/XIT/BURN/cargo-greedy.ts');

const summary = { pass: 0, fail: 0 };

function check(name, fn) {
  const failures = [];
  try {
    fn(failures);
  } catch (e) {
    failures.push(`抛出异常 ${String(e)}`);
  }
  if (failures.length === 0) {
    summary.pass++;
    console.log(`PASS ${name}`);
  } else {
    summary.fail++;
    console.log(`FAIL ${name} ${failures.join(' | ')}`);
  }
}

function expect(failures, label, condition, expected, actual) {
  if (!condition) {
    failures.push(`${label} expected=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
  }
}

function assertNoMoreFits(failures, items, result, cap) {
  const remW = cap.weight - result.weight;
  const remV = cap.volume - result.volume;
  expect(
    failures,
    'weight<=cap',
    result.weight <= cap.weight + 1e-9,
    `<= ${cap.weight}`,
    result.weight,
  );
  expect(
    failures,
    'volume<=cap',
    result.volume <= cap.volume + 1e-9,
    `<= ${cap.volume}`,
    result.volume,
  );
  for (const item of items) {
    const packed = result.amounts[item.ticker] ?? 0;
    expect(failures, `${item.ticker}<=demand`, packed <= item.demand, `<= ${item.demand}`, packed);
    if (packed < item.demand) {
      const canFit = item.unitWeight <= remW + 1e-9 && item.unitVolume <= remV + 1e-9;
      expect(failures, `${item.ticker} cannot fit 1 more`, !canFit, false, canFit);
    }
  }
}

check('1. 需求小于舱容不超买', failures => {
  const items = [
    {
      ticker: 'RAT',
      demand: 100,
      dailyConsume: 20,
      inventory: 0,
      unitWeight: 0.21,
      unitVolume: 0.1,
    },
    { ticker: 'DW', demand: 80, dailyConsume: 16, inventory: 0, unitWeight: 0.1, unitVolume: 0.1 },
  ];
  const res = packResupplyGreedy(items, { weight: 2000, volume: 2000 });
  expect(failures, 'clipped', res.clipped === false, false, res.clipped);
  expect(failures, 'RAT', res.amounts.RAT === 100, 100, res.amounts.RAT);
  expect(failures, 'DW', res.amounts.DW === 80, 80, res.amounts.DW);
});

check('2. 重量受限均衡水位且残余填满', failures => {
  const items = [
    {
      ticker: 'FE',
      demand: 1500,
      dailyConsume: 100,
      inventory: 0,
      unitWeight: 2.0,
      unitVolume: 0.5,
    },
    {
      ticker: 'RAT',
      demand: 750,
      dailyConsume: 50,
      inventory: 0,
      unitWeight: 0.21,
      unitVolume: 0.1,
    },
    {
      ticker: 'DW',
      demand: 650,
      dailyConsume: 50,
      inventory: 100,
      unitWeight: 0.1,
      unitVolume: 0.1,
    },
  ];
  const cap = { weight: 2000, volume: 2000 };
  const res = packResupplyGreedy(items, cap);
  expect(failures, 'clipped', res.clipped === true, true, res.clipped);
  assertNoMoreFits(failures, items, res, cap);
  // 残余重量应小于最轻未满物料（DW 0.1t）。
  expect(failures, 'almost full weight', res.weight > 1999.9, '> 1999.9', res.weight);
  // 三种物料均获得补给且天数接近均衡（约 9.3~9.5 天）。
  const daysFe = res.amounts.FE / 100;
  const daysRat = res.amounts.RAT / 50;
  const daysDw = (100 + res.amounts.DW) / 50;
  expect(
    failures,
    'balanced days spread',
    Math.max(daysFe, daysRat, daysDw) - Math.min(daysFe, daysRat, daysDw) < 0.2,
    '< 0.2',
    { daysFe, daysRat, daysDw },
  );
});

check('3. 体积受限按体积填满', failures => {
  const items = [
    {
      ticker: 'C',
      demand: 1000,
      dailyConsume: 100,
      inventory: 0,
      unitWeight: 0.2,
      unitVolume: 3.0,
    },
    {
      ticker: 'H2O',
      demand: 1000,
      dailyConsume: 100,
      inventory: 0,
      unitWeight: 0.2,
      unitVolume: 0.2,
    },
  ];
  const cap = { weight: 2000, volume: 1000 };
  const res = packResupplyGreedy(items, cap);
  expect(failures, 'clipped', res.clipped === true, true, res.clipped);
  assertNoMoreFits(failures, items, res, cap);
  // C(3m³) 装不下后，H2O(0.2m³) 应继续填满剩余体积（残余 < 0.2m³）。
  expect(failures, 'almost full volume', res.volume > 999.8, '> 999.8', res.volume);
});

check('4. 现有库存差异优先补最紧迫物料', failures => {
  const items = [
    { ticker: 'RAT', demand: 100, dailyConsume: 10, inventory: 0, unitWeight: 1, unitVolume: 1 },
    { ticker: 'OVE', demand: 50, dailyConsume: 10, inventory: 50, unitWeight: 1, unitVolume: 1 },
  ];
  const cap = { weight: 40, volume: 40 };
  const res = packResupplyGreedy(items, cap);
  // OVE 已有 5 天库存，40t 舱容只够把 RAT 补到 4 天，因此应全给 RAT。
  expect(failures, 'RAT gets all 40', res.amounts.RAT === 40, 40, res.amounts.RAT);
  expect(failures, 'OVE gets 0', res.amounts.OVE === undefined, undefined, res.amounts.OVE);
});

check('5. 剩余舱容为 0 返回空账单', failures => {
  const items = [
    {
      ticker: 'RAT',
      demand: 100,
      dailyConsume: 10,
      inventory: 0,
      unitWeight: 0.21,
      unitVolume: 0.1,
    },
  ];
  const res = packResupplyGreedy(items, { weight: 0, volume: 0 });
  expect(failures, 'clipped', res.clipped === true, true, res.clipped);
  expect(
    failures,
    'empty amounts',
    Object.keys(res.amounts).length === 0,
    0,
    Object.keys(res.amounts).length,
  );
  expect(failures, 'zero weight', res.weight === 0, 0, res.weight);
  expect(failures, 'zero volume', res.volume === 0, 0, res.volume);
});

check('6. 大数量需求批量推进不超容', failures => {
  const items = [
    {
      ticker: 'H2O',
      demand: 150000,
      dailyConsume: 10000,
      inventory: 0,
      unitWeight: 0.02,
      unitVolume: 0.02,
    },
    {
      ticker: 'DW',
      demand: 150000,
      dailyConsume: 10000,
      inventory: 0,
      unitWeight: 0.01,
      unitVolume: 0.01,
    },
  ];
  const cap = { weight: 2000, volume: 2000 };
  const res = packResupplyGreedy(items, cap);
  expect(failures, 'clipped', res.clipped === true, true, res.clipped);
  assertNoMoreFits(failures, items, res, cap);
  expect(failures, 'full weight', Math.abs(res.weight - 2000) < 0.02, 2000, res.weight);
});

const total = summary.pass + summary.fail;
console.log(`PASS ${summary.pass}/${total}`);
if (summary.fail > 0) {
  process.exit(1);
}
