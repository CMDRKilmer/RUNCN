import {
  accountingPeriods,
  type Account as NativeAccount,
  type Period as NativePeriod,
} from '@src/infrastructure/prun-api/data/accounting-periods';
import { balancesStore } from '@src/infrastructure/prun-api/data/balances';

export type { NativeAccount, NativePeriod };

// 利润表分区。只有 REVENUE / EXPENSES 两个分类取值在游戏数据里被确认
// （原生 FINIS 同口径）；资产/负债的分类取值未经确认，所以本模块不按分类
// 筛选资产负债表科目，只提供利润表分区。
export type NativeSection = 'revenue' | 'expense';

const CATEGORY: Record<NativeSection, string> = {
  revenue: 'REVENUE',
  expense: 'EXPENSES',
};

export interface NativeLedger {
  /** 已收到会计期间数据。 */
  readonly fetched: boolean;
  /** 按期间升序，末尾是当前期。 */
  readonly periods: NativePeriod[];
  /** 该期某分区的科目发生额：科目类型 → 货币 → 金额。期间不存在时为空表。 */
  amounts(period: number, section: NativeSection): Map<number, Map<string, number>>;
  /** 该期已入账收入/支出合计（各货币直接相加）；期间不存在时两项都是 undefined。 */
  periodTotals(period: number): { revenue: number | undefined; expense: number | undefined };
  /** 各货币现金余额；未加载为 undefined。 */
  cash(): Map<string, number> | undefined;
  /** 自有货币代码；未加载为空串。 */
  readonly ownCurrency: string;
}

// 收入/支出类科目的期末余额就是当期发生额（每期结转到利润），所以直接读余额，
// 不对流水做差。同一 type 在期间里可能有多条分录，按货币累加。
function amounts(period: number, section: NativeSection) {
  const result = new Map<number, Map<string, number>>();
  const data = accountingPeriods.all.value.find(x => x.period === period);
  if (data === undefined) {
    return result;
  }
  const category = CATEGORY[section];
  for (const account of data.accounts) {
    if (account.category !== category) {
      continue;
    }
    const currency = account.bookBalance.currency;
    const byCurrency = result.get(account.type) ?? new Map<string, number>();
    byCurrency.set(currency, (byCurrency.get(currency) ?? 0) + account.bookBalance.amount);
    result.set(account.type, byCurrency);
  }
  return result;
}

function cash() {
  const amounts = balancesStore.all.value;
  if (amounts === undefined) {
    return undefined;
  }
  const result = new Map<string, number>();
  for (const amount of amounts) {
    result.set(amount.currency, amount.amount);
  }
  return result;
}

function totalOf(period: number, section: NativeSection) {
  let total = 0;
  for (const byCurrency of amounts(period, section).values()) {
    total += sumAmounts(byCurrency) ?? 0;
  }
  return total;
}

// 期间存在但没有任何科目时合计是 0；期间不存在才是「没有数据」。
function periodTotals(period: number) {
  const exists = accountingPeriods.all.value.some(x => x.period === period);
  if (!exists) {
    return { revenue: undefined, expense: undefined };
  }
  return { revenue: totalOf(period, 'revenue'), expense: totalOf(period, 'expense') };
}

export const nativeLedger: NativeLedger = {
  get fetched() {
    return accountingPeriods.all.value.length > 0;
  },
  get periods() {
    return accountingPeriods.all.value;
  },
  amounts,
  periodTotals,
  cash,
  get ownCurrency() {
    return balancesStore.ownCurrency.value;
  },
};

/** 各货币直接相加，不换汇。 */
export function sumAmounts(amounts: Map<string, number> | undefined) {
  if (amounts === undefined) {
    return undefined;
  }
  let total = 0;
  for (const amount of amounts.values()) {
    total += amount;
  }
  return total;
}
