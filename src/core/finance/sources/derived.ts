import {
  calcAcidTestRatio,
  calcDebtRatio,
  calcEquity,
  calcLiquidationValue,
  calcQuickAssets,
  calcQuickLiabilities,
  calcTotalAssets,
  calcTotalBaseInventory,
  calcTotalBuildings,
  calcTotalCashAndCashEquivalents,
  calcTotalCurrentAssets,
  calcTotalCurrentLiabilities,
  calcTotalDeposits,
  calcTotalIntangibleAssets,
  calcTotalInventory,
  calcTotalLiabilities,
  calcTotalLongTermReceivables,
  calcTotalNonCurrentAssets,
  calcTotalNonCurrentLiabilities,
  calcTotalShips,
} from '@src/core/balance/balance-sheet-summary';
import { liveBalanceSheet } from '@src/core/balance/balance-sheet-live';

// 扩展估值：库存、在制品、建筑净值、飞船、无形资产等按市价估算的项。
// 这是模型读取估值的唯一入口，数值与 XIT FIN 各标签完全同源。
const sheet = liveBalanceSheet;

export const derived = {
  // 与原生现金同口径：只有现金余额，不含存款与 MM 材料。
  cash: computed(() => sheet.assets?.current?.cashAndCashEquivalents?.cash),
  cashAndEquivalents: computed(() => calcTotalCashAndCashEquivalents(sheet)),
  deposits: computed(() => calcTotalDeposits(sheet)),

  inventory: {
    total: computed(() => calcTotalInventory(sheet)),
    baseTotal: computed(() => calcTotalBaseInventory(sheet)),
  },

  buildings: computed(() => calcTotalBuildings(sheet)),
  ships: computed(() => calcTotalShips(sheet)),
  intangible: computed(() => calcTotalIntangibleAssets(sheet)),
  longTermReceivables: computed(() => calcTotalLongTermReceivables(sheet)),

  assets: {
    current: computed(() => calcTotalCurrentAssets(sheet)),
    nonCurrent: computed(() => calcTotalNonCurrentAssets(sheet)),
    total: computed(() => calcTotalAssets(sheet)),
  },

  liabilities: {
    current: computed(() => calcTotalCurrentLiabilities(sheet)),
    nonCurrent: computed(() => calcTotalNonCurrentLiabilities(sheet)),
    total: computed(() => calcTotalLiabilities(sheet)),
  },

  equity: computed(() => calcEquity(sheet)),

  quick: {
    assets: computed(() => calcQuickAssets(sheet)),
    liabilities: computed(() => calcQuickLiabilities(sheet)),
    ratio: computed(() => calcAcidTestRatio(sheet)),
  },

  debtRatio: computed(() => calcDebtRatio(sheet)),
  liquidationValue: computed(() => calcLiquidationValue(sheet)),
};
