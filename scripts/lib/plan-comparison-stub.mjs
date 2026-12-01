// JH 方案对比（plan-comparison.ts）在 Node 下的测试替身。
// 只替换浏览器侧 store（cxStore / exchangesStore / materialsStore）；
// 生产、折损、生产税与对比汇总均运行真实实现。

export const cxStore = {
  fetched: true,
  prices: new Map(),
};

const EXCHANGE_CURRENCIES = new Map([
  ['AI1', 'AIC'],
  ['CI1', 'CIS'],
  ['CI2', 'CIS'],
  ['IC1', 'ICA'],
  ['NC1', 'NCC'],
  ['NC2', 'NCC'],
]);

export const exchangesStore = {
  getByCode(code) {
    const currencyCode = EXCHANGE_CURRENCIES.get(code);
    return currencyCode !== undefined ? { code, currency: { code: currencyCode } } : undefined;
  },
};

export const materialsStore = {
  fetched: { value: true },
  getById() {
    return undefined;
  },
};
