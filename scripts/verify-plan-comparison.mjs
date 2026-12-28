// 用法：node --experimental-strip-types scripts/verify-plan-comparison.mjs
// JH 方案对比（真实模块 src/features/XIT/PLAN/plan-comparison.ts 与 plan-production.ts）。
// 退出码：0 = 全通过（末行 PASS n/n）；1 = 有失败（FAIL <场景> expected=… actual=…）。
//
// 覆盖（12 个场景）：① 生产税 + 生产建筑折损（1/180）计入日利润，非生产建筑不计折损；
//      ② CoGC 效率提升同步放大生产税而不放大折损；③ 生产税币种与交易所不一致时利润置空并告警；
//      ④ 未指定星球按基础建材折损且生产税为 0；⑤ 指定星球缺少生产税规则时利润置空；
//      ⑥ 开采建筑（EXT）FIO 配方为空时仍计入折损与生产税；⑦ 畸形费率项安全置空不抛错；
//      ⑧ 公司总部阵营加成与集团总部 +10% 同步放大产量与生产税；
//      ⑨ UNIVERSE 全宇宙均价下生产税按 1:1 计入不报币种冲突；
//      ⑩ 闲置住房空床位不计入人口消耗品；⑪ 农场肥力系数（含贫瘠星球 -1 不可生产）；
//      ⑫ 新增许可证折算与无阵营外星区（OUT）总部加成。
// 局限：不覆盖 Vue 面板渲染与实时 FIO 网络拉取。
import { register } from 'node:module';

globalThis.shallowReactive = x => x;

register('./lib/plan-comparison-loader.mjs', import.meta.url);

const { cxStore } = await import('@src/infrastructure/fio/cx');
const { fioBuildingsStore } = await import('../src/features/XIT/PLAN/fio-buildings.ts');
const { workforceNeedsStore } = await import('../src/features/XIT/PLAN/workforce-needs.ts');
const { comparePlanAtMarket } = await import('../src/features/XIT/PLAN/plan-comparison.ts');
const { getAddedPermits } = await import('../src/features/XIT/PLAN/plan-production.ts');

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
    {
      Ticker: 'FRM',
      Name: 'Farm',
      AreaCost: 30,
      Expertise: 'AGRICULTURE',
      Pioneers: 50,
      Settlers: 0,
      Technicians: 0,
      Engineers: 0,
      Scientists: 0,
      BuildingCosts: [{ CommodityTicker: 'BSE', Amount: 10 }],
      Recipes: [
        {
          RecipeName: '=>4xAL',
          DurationMs: 86_400_000,
          Inputs: [],
          Outputs: [{ CommodityTicker: 'AL', Amount: 4 }],
        },
      ],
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
    ['UNIVERSE', quotes],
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
  // 产出 18×(86400000/44434286)×50 ≈ 1749.99998875，人口 60 Pioneer 按实际需求精确消耗 2.4 DW → 48，净 1701.99998875 - 折损 - 50。
  expectClose(failures, 'EXT 日利润估算', 1642.2222109696504, result?.profit);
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

check('公司总部阵营加成与集团总部 +10% 同步放大产量与生产税', failures => {
  resetStores();
  // CI 总部对 MANUFACTURING 加成 0.1；已用 10/20 许可、已有基地 addedPermits=0 → 1 + 0.1*(3 - 2*10/20) = 1.2。
  // 叠加集团总部 ×1.1 → 总效率 1.32。
  // 基础毛利 4*(4*500 - 2*50) = 7600 → ×1.32 = 10032；劳动力 9 DW × 20 = 180；净经营 9852。
  // 生产税 300 × 1.32 = 396；折损不变 2960/180。
  const result = comparePlanAtMarket(makeBasePlan({ corporateHq: true }), makeEnv(), 'AI1', {
    companyHq: { faction: 'CI', usedPermits: 10, totalPermits: 20 },
    addedPermits: 0,
  });
  expectClose(failures, '每日折损不变', 16.444444444444443, result?.maintenance);
  expectClose(failures, '生产税按总效率放大', 396, result?.feeTotal);
  expectClose(failures, '日利润估算', 9439.555555555557, result?.profit);
});

check('UNIVERSE 全宇宙均价下生产税按 1:1 计入不报币种冲突', failures => {
  resetStores();
  const result = comparePlanAtMarket(makeBasePlan(), makeEnv(), 'UNIVERSE');
  expectEqual(failures, '不报币种冲突', false, result?.feeCurrencyMismatch);
  expectClose(failures, '生产税 1:1 汇总', 300, result?.feeTotal);
  expectClose(failures, '日利润估算', 7103.555555555556, result?.profit);
});

check('闲置住房空床位不计入人口消耗品', failures => {
  resetStores();
  // HB1×2 提供 200 Pioneer（BMP×2 仅需 100 Pioneer + 100 Settler），多出 100 空床位不消耗物资，日利润与 HB1×1 一致。
  const plan = makeBasePlan({
    buildings: [
      { ticker: 'CM', count: 1, recipes: [] },
      { ticker: 'HB1', count: 2, recipes: [] },
      { ticker: 'BMP', count: 2, recipes: [{ recipeIdx: 0, count: 1 }] },
    ],
  });
  const result = comparePlanAtMarket(plan, makeEnv(), 'AI1');
  expectClose(failures, '日利润仅按实际需求人口扣除消耗品', 7103.555555555556, result?.profit);
});

check('人口教育 CoGC（WORKFORCE_PIONEERS +10%）正确加成使用对应工种的建筑', failures => {
  resetStores();
  // BMP 使用 Pioneer 与 Settler，WORKFORCE_PIONEERS 提供 +10% 效率：
  // 净毛利 7600 × 1.1 = 8360，劳动力 9 DW × 20 = 180，生产税 300 × 1.1 = 330，折损 2960/180。
  const result = comparePlanAtMarket(
    makeBasePlan({ cogcIndustry: 'WORKFORCE_PIONEERS' }),
    makeEnv(),
    'AI1',
  );
  expectClose(failures, '生产税放大 10%', 330, result?.feeTotal);
  expectClose(failures, '日利润估算', 7833.555555555556, result?.profit);
});

check('农场肥力系数生效且贫瘠星球(-1)不可生产', failures => {
  resetStores();
  const plan = makeBasePlan({
    buildings: [{ ticker: 'FRM', count: 1, recipes: [{ recipeIdx: 0, count: 1 }] }],
  });
  const env = makeEnv({
    fertility: 0.33,
    productionFees: [
      { Category: 'AGRICULTURE', WorkforceLevel: 'PIONEER', FeeAmount: 100, FeeCurrency: 'AIC' },
    ],
  });
  // 肥力 0.33 → 1 + 0.33*10/33 = 1.1；产出 4*1.1*500 = 2200；50 Pioneer 消耗 2 DW = 40；
  // 折损 (10*100 + 120*10)/180 = 2200/180；生产税 100*1.1 = 110。
  const fertile = comparePlanAtMarket(plan, env, 'AI1');
  expectClose(failures, '肥力放大生产税', 110, fertile?.feeTotal);
  expectClose(failures, '肥力日利润估算', 2037.7777777777778, fertile?.profit);

  const infertile = comparePlanAtMarket(plan, { ...env, fertility: -1 }, 'AI1');
  expectEqual(failures, '贫瘠星球标记不完整', true, infertile?.incomplete);
  expectEqual(failures, '贫瘠星球日利润置空', undefined, infertile?.profit);
});

check('新增许可证折算与无阵营外星区(OUT)总部加成', failures => {
  expectEqual(failures, '已有基地不重复叠加', 0, getAddedPermits(1, 1));
  expectEqual(failures, '已有基地扩建只算增量', 2, getAddedPermits(3, 1));
  expectEqual(failures, '新星球按全部许可算', 2, getAddedPermits(2));
  resetStores();
  const plan = makeBasePlan({
    buildings: [{ ticker: 'EXT', count: 1, recipes: [{ recipeIdx: 0, count: 1 }] }],
  });
  const env = makeEnv({ resources: [{ ticker: 'FE', type: 'MINERAL', factor: 0.5 }] });
  // OUT(faction=null) 对 RESOURCE_EXTRACTION 加成 0.04；10/20 许可、addedPermits=0 → 1 + 0.04*(3 - 1) = 1.08。
  const result = comparePlanAtMarket(plan, env, 'AI1', {
    companyHq: { faction: null, usedPermits: 10, totalPermits: 20 },
    addedPermits: 0,
  });
  expectClose(failures, 'OUT 总部放大生产税', 54, result?.feeTotal);
});

console.log(
  summary.fail === 0
    ? `PASS ${summary.pass}/${summary.pass}`
    : `FAIL ${summary.pass}/${summary.pass + summary.fail}`,
);
process.exitCode = summary.fail === 0 ? 0 : 1;
