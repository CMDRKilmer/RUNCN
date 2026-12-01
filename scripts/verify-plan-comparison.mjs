// 用法：node --experimental-strip-types scripts/verify-plan-comparison.mjs
// JH 方案对比（真实模块 src/features/XIT/PLAN/plan-comparison.ts 与 plan-production.ts）。
// 退出码：0 = 全通过（末行 PASS n/n）；1 = 有失败（FAIL <场景> expected=… actual=…）。
//
// 覆盖（7 个场景）：① 生产税 + 生产建筑折损（1/180）计入日利润，非生产建筑不计折损；
//      ② CoGC 效率提升同步放大生产税而不放大折损；③ 生产税币种与交易所不一致时利润置空并告警；
//      ④ 未指定星球按基础建材折损且生产税为 0；⑤ 指定星球缺少生产税规则时利润置空；
//      ⑥ 开采建筑（EXT）FIO 配方为空时仍计入折损与生产税；⑦ 畸形费率项安全置空不抛错。
// 局限：不覆盖 Vue 面板渲染与实时 FIO 网络拉取。
import { register } from 'node:module';

globalThis.shallowReactive = x => x;

register('./lib/plan-comparison-loader.mjs', import.meta.url);

const { cxStore } = await import('@src/infrastructure/fio/cx');
const { fioBuildingsStore } = await import('../src/features/XIT/PLAN/fio-buildings.ts');
const { workforceNeedsStore } = await import('../src/features/XIT/PLAN/workforce-needs.ts');
const { comparePlanAtMarket } = await import('../src/features/XIT/PLAN/plan-comparison.ts');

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

function expectEqual(failures, label, expected, actual) {
  const e = JSON.stringify(expected);
  const a = JSON.stringify(actual);
  if (e !== a) {
    failures.push(`${label} expected=${e} actual=${a}`);
  }
}

function expectClose(failures, label, expected, actual, eps = 1e-6) {
  if (actual === undefined || !(Math.abs(actual - expected) < eps)) {
    failures.push(`${label} expected=${expected} actual=${actual}`);
  }
}

function resetStores() {
  fioBuildingsStore.buildings = [
    {
      Ticker: 'CM',
      Name: 'CoreModule',
      AreaCost: 25,
      Expertise: null,
      Pioneers: 0,
      Settlers: 0,
      Technicians: 0,
      Engineers: 0,
      Scientists: 0,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
      Recipes: [],
    },
    {
      Ticker: 'HB1',
      Name: 'HabitationPioneer',
      AreaCost: 10,
      Expertise: null,
      Pioneers: 100,
      Settlers: 0,
      Technicians: 0,
      Engineers: 0,
      Scientists: 0,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 4 }],
      Recipes: [],
    },
    {
      Ticker: 'BMP',
      Name: 'BasicMaterialsPlant',
      AreaCost: 12,
      Expertise: 'MANUFACTURING',
      Pioneers: 50,
      Settlers: 50,
      Technicians: 0,
      Engineers: 0,
      Scientists: 0,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
      Recipes: [
        {
          RecipeName: '2xFE=>4xAL',
          DurationMs: 43_200_000,
          Inputs: [{ CommodityTicker: 'FE', Amount: 2 }],
          Outputs: [{ CommodityTicker: 'AL', Amount: 4 }],
        },
      ],
    },
    {
      Ticker: 'EXT',
      Name: 'Extractor',
      AreaCost: 19,
      Expertise: 'RESOURCE_EXTRACTION',
      Pioneers: 60,
      Settlers: 0,
      Technicians: 0,
      Engineers: 0,
      Scientists: 0,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
      Recipes: [],
    },
  ];
  workforceNeedsStore.fetched = true;
  workforceNeedsStore.needs = [
    { WorkforceType: 'PIONEER', Needs: [{ MaterialTicker: 'DW', Amount: 4 }] },
    { WorkforceType: 'SETTLER', Needs: [{ MaterialTicker: 'DW', Amount: 5 }] },
  ];
  const quotes = new Map([
    ['BSE', { VWAP30D: 100 }],
    ['MCG', { VWAP30D: 10 }],
    ['FE', { VWAP30D: 50 }],
    ['AL', { VWAP30D: 500 }],
    ['DW', { VWAP30D: 20 }],
  ]);
  cxStore.fetched = true;
  cxStore.prices = new Map([
    ['AI1', quotes],
    ['IC1', quotes],
  ]);
}

function makeBasePlan(overrides = {}) {
  return {
    id: 'plan-1',
    name: '测试方案',
    savedAt: 0,
    planet: 'ZV-307',
    permits: 1,
    exchange: 'AI1',
    buildings: [
      { ticker: 'CM', count: 1, recipes: [] },
      { ticker: 'HB1', count: 1, recipes: [] },
      { ticker: 'BMP', count: 2, recipes: [{ recipeIdx: 0, count: 1 }] },
    ],
    experts: {},
    cogcIndustry: '',
    customInputPrices: {},
    customOutputPrices: {},
    customWfPrices: {},
    ...overrides,
  };
}

function makeEnv(overrides = {}) {
  return {
    gravity: 1,
    temperature: 20,
    pressure: 1,
    surface: true,
    resources: [],
    productionFees: [
      { Category: 'MANUFACTURING', WorkforceLevel: 'PIONEER', FeeAmount: 100, FeeCurrency: 'AIC' },
      { Category: 'MANUFACTURING', WorkforceLevel: 'SETTLER', FeeAmount: 200, FeeCurrency: 'AIC' },
      {
        Category: 'RESOURCE_EXTRACTION',
        WorkforceLevel: 'PIONEER',
        FeeAmount: 50,
        FeeCurrency: 'AIC',
      },
    ],
    ...overrides,
  };
}

check('同币种：生产税与仅生产建筑折损（1/180）计入日利润', failures => {
  resetStores();
  const result = comparePlanAtMarket(makeBasePlan(), makeEnv(), 'AI1');
  expectEqual(failures, '占用面积', 59, result?.area);
  expectClose(failures, '总建材投入', 5760, result?.cost);
  // 折损只计 BMP×2（BSE:20 + MCG:96 = 2960），不含 CM 与 HB1。
  expectClose(failures, '每日折损', 16.444444444444443, result?.maintenance);
  expectClose(failures, '每日生产税', 300, result?.feeTotal);
  expectEqual(failures, '币种一致', false, result?.feeCurrencyMismatch);
  // 净经营 7420 - 折损 16.444444... - 生产税 300。
  expectClose(failures, '日利润估算', 7103.555555555556, result?.profit);
});

check('CoGC 加成放大生产税但不放大建筑折损', failures => {
  resetStores();
  const result = comparePlanAtMarket(
    makeBasePlan({ cogcIndustry: 'MANUFACTURING' }),
    makeEnv(),
    'AI1',
  );
  expectClose(failures, '每日折损不变', 16.444444444444443, result?.maintenance);
  expectClose(failures, '生产税随标准工时放大', 375, result?.feeTotal);
  expectClose(failures, '日利润估算', 8928.555555555556, result?.profit);
});

check('生产税币种与交易所不一致时利润置空并告警', failures => {
  resetStores();
  const result = comparePlanAtMarket(makeBasePlan(), makeEnv(), 'IC1');
  expectEqual(failures, '币种不一致标记', true, result?.feeCurrencyMismatch);
  expectEqual(failures, '折算税额为空', undefined, result?.feeTotal);
  expectEqual(failures, '日利润置空', undefined, result?.profit);
  expectClose(failures, '原始税额保留 AIC', 300, result?.productionFees?.get('AIC'));
  expectClose(failures, '折损仍按交易所估值', 16.444444444444443, result?.maintenance);
});

check('未指定星球：按基础建材折损，生产税为 0', failures => {
  resetStores();
  const result = comparePlanAtMarket(makeBasePlan({ planet: '' }), undefined, 'AI1');
  expectClose(failures, '基础建材折损', 11.11111111111111, result?.maintenance);
  expectClose(failures, '生产税为 0', 0, result?.feeTotal);
  expectEqual(failures, '无币种冲突', false, result?.feeCurrencyMismatch);
  expectClose(failures, '日利润估算', 7408.888888888889, result?.profit);
});

check('指定星球缺少生产税规则时利润置空', failures => {
  resetStores();
  const result = comparePlanAtMarket(makeBasePlan(), makeEnv({ productionFees: undefined }), 'AI1');
  expectEqual(failures, '比较结果存在', true, result !== undefined);
  if (result === undefined) {
    return;
  }
  expectClose(failures, '折损仍正常计算', 16.444444444444443, result.maintenance);
  expectEqual(failures, '生产税为空', undefined, result.productionFees);
  expectEqual(failures, '税额汇总为空', undefined, result.feeTotal);
  expectEqual(failures, '日利润置空', undefined, result.profit);
});

check('开采建筑 EXT 计入折损与生产税', failures => {
  resetStores();
  const plan = makeBasePlan({
    buildings: [{ ticker: 'EXT', count: 1, recipes: [{ recipeIdx: 0, count: 1 }] }],
  });
  const env = makeEnv({
    resources: [{ ticker: 'FE', type: 'MINERAL', factor: 0.5 }],
  });
  const result = comparePlanAtMarket(plan, env, 'AI1');
  // EXT 建材：BSE 10×100 + MCG 76×10 = 1760，日折损 1760/180。
  expectClose(failures, 'EXT 每日折损', 9.777777777777779, result?.maintenance);
  expectClose(failures, 'EXT 每日生产税', 50, result?.feeTotal);
  // 产出 18×(86400000/44434286)×50 ≈ 1749.99998875，人口 60 Pioneer 消耗 ceil(2.4)=3 DW → 60，净 1689.99998875 - 折损 - 50。
  expectClose(failures, 'EXT 日利润估算', 1630.2222109696504, result?.profit);
});

check('畸形生产税数组项安全返回待核算而不抛错', failures => {
  resetStores();
  const result = comparePlanAtMarket(makeBasePlan(), makeEnv({ productionFees: [null] }), 'AI1');
  expectEqual(failures, '比较结果存在', true, result !== undefined);
  if (result === undefined) {
    return;
  }
  expectClose(failures, '折损仍正常计算', 16.444444444444443, result.maintenance);
  expectEqual(failures, '生产税为空', undefined, result.productionFees);
  expectEqual(failures, '日利润置空', undefined, result.profit);
});

console.log(
  summary.fail === 0
    ? `PASS ${summary.pass}/${summary.pass}`
    : `FAIL ${summary.pass}/${summary.pass + summary.fail}`,
);
process.exitCode = summary.fail === 0 ? 0 : 1;
