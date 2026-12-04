import { balanceHistory } from '@src/core/finance/history';
import {
  calcEquity,
  calcTotalAssets,
  calcTotalLiabilities,
} from '@src/core/balance/balance-sheet-summary';
import {
  EXPENSE_GROUPS,
  expenseGroupOf,
  labelOf,
  type ExpenseGroup,
} from '@src/core/accounting/account-labels';
import { derived } from '@src/core/finance/sources/derived';
import { nativeLedger, sumAmounts } from '@src/core/finance/sources/native';
import { figure, reconcile, type Figure } from '@src/core/finance/reconcile';
import { sitesStore } from '@src/infrastructure/prun-api/data/sites';
import { calculateSiteProfitability } from '@src/core/profitability';
import { sumBy } from '@src/utils/sum-by';

export type { Figure, Source } from '@src/core/finance/reconcile';

export type StatementKind = 'revenue' | 'expense';

export interface StatementLine {
  type: number;
  name: string;
  hint?: string;
  /** 仅支出类有分组。 */
  group?: ExpenseGroup;
  /** 该期发生额，各货币直接相加，不换汇。 */
  value: Figure;
  byCurrency: Map<string, number>;
}

export interface StatementGroup {
  id: ExpenseGroup;
  name: string;
  hint?: string;
  total: Figure;
  lines: StatementLine[];
}

export interface Statement {
  /** 请求的期间不存在时为 undefined，此时 total 也是 undefined。 */
  period: number | undefined;
  /** 金额为 0 的科目不占行。 */
  lines: StatementLine[];
  total: Figure;
  /** 支出按性质分组后的小计；收入表为空数组。 */
  groups: StatementGroup[];
}

export interface CashFigure {
  currency: string;
  amount: number | undefined;
}

export interface CashReport {
  /** 各货币现金余额；未加载时为空数组。 */
  byCurrency: CashFigure[];
  ownCurrency: string;
  /** 各货币直接相加，不换汇。 */
  total: Figure;
}

export interface Ratios {
  quickAssets: Figure;
  quickLiabilities: Figure;
  acidTestRatio: Figure;
  debtRatio: Figure;
  currentAssets: Figure;
  currentLiabilities: Figure;
  totalAssets: Figure;
  totalLiabilities: Figure;
  equity: Figure;
  liquidationValue: Figure;
}

export interface TrendPoint {
  timestamp: number;
  assets: Figure;
  liabilities: Figure;
  equity: Figure;
}

/** 会计期间号，按时间升序。 */
export function periods(): number[] {
  return nativeLedger.periods.map(x => x.period);
}

export function statement(period: number, kind: StatementKind): Statement {
  const exists = nativeLedger.periods.some(x => x.period === period);
  const lines: StatementLine[] = [];
  for (const [type, byCurrency] of nativeLedger.amounts(period, kind)) {
    const label = labelOf(type);
    lines.push({
      type,
      name: label.name,
      hint: label.hint,
      group: kind === 'expense' ? expenseGroupOf(type) : undefined,
      value: figure(sumAmounts(byCurrency), 'native'),
      byCurrency,
    });
  }
  const visible = lines.filter(x => (x.value.value ?? 0) !== 0);
  visible.sort((a, b) => Math.abs(b.value.value ?? 0) - Math.abs(a.value.value ?? 0));
  return {
    period: exists ? period : undefined,
    lines: visible,
    // 期间存在但没有发生额时合计是 0；期间不存在时保持 undefined。
    total: figure(exists ? sumLines(visible) : undefined, 'native'),
    groups: kind === 'expense' ? groupExpenses(visible) : [],
  };
}

function sumLines(lines: StatementLine[]) {
  let total = 0;
  for (const line of lines) {
    total += line.value.value ?? 0;
  }
  return total;
}

// 组内按金额降序（已在上游排好），组间按经营逻辑排：材料 → 人工 → 设施 → 出资 → 其他。
function groupExpenses(lines: StatementLine[]): StatementGroup[] {
  const buckets = new Map<ExpenseGroup, StatementLine[]>();
  for (const line of lines) {
    const group = line.group ?? 'other';
    const bucket = buckets.get(group) ?? [];
    bucket.push(line);
    buckets.set(group, bucket);
  }
  const groups: StatementGroup[] = [];
  for (const { id, name, hint } of EXPENSE_GROUPS) {
    const bucket = buckets.get(id);
    if (bucket === undefined) {
      continue;
    }
    groups.push({ id, name, hint, lines: bucket, total: figure(sumLines(bucket), 'native') });
  }
  return groups;
}

/** 已入账利润 = 已入账收入 − 已入账支出；缺期保持 undefined。 */
export function netProfit(period: number): Figure {
  const revenue = statement(period, 'revenue').total.value;
  const expense = statement(period, 'expense').total.value;
  return figure(
    revenue === undefined || expense === undefined ? undefined : revenue - expense,
    'native',
  );
}

export function cash(): CashReport {
  const native = nativeLedger.cash();
  const byCurrency: CashFigure[] = [];
  if (native !== undefined) {
    for (const [currency, amount] of native) {
      byCurrency.push({ currency, amount });
    }
  }
  return {
    ownCurrency: nativeLedger.ownCurrency,
    byCurrency,
    total: reconcile('cash', sumAmounts(native), derived.cash.value),
  };
}

// 速动资产里混着原生现金和估值应收，所以整组按估值口径给出来源，不冒充原生账面。
export function ratios(): Ratios {
  return {
    quickAssets: figure(derived.quick.assets.value, 'derived'),
    quickLiabilities: figure(derived.quick.liabilities.value, 'derived'),
    acidTestRatio: figure(derived.quick.ratio.value, 'derived'),
    debtRatio: figure(derived.debtRatio.value, 'derived'),
    currentAssets: figure(derived.assets.current.value, 'derived'),
    currentLiabilities: figure(derived.liabilities.current.value, 'derived'),
    totalAssets: figure(derived.assets.total.value, 'derived'),
    totalLiabilities: figure(derived.liabilities.total.value, 'derived'),
    equity: figure(derived.equity.value, 'derived'),
    liquidationValue: figure(derived.liquidationValue.value, 'derived'),
  };
}

/** 历史快照趋势。V1/V2 老数据只有合计，逐项细分为 undefined。 */
export function trend(): TrendPoint[] {
  return balanceHistory.value.map(x => ({
    timestamp: x.timestamp,
    assets: figure(calcTotalAssets(x), 'derived'),
    liabilities: figure(calcTotalLiabilities(x), 'derived'),
    equity: figure(calcEquity(x), 'derived'),
  }));
}

/**
 * 按基地产量与价格估的日利润合计；数据不全时只含可估算的基地。
 * 站点数据未加载、或有基地但一个都估算不出来时为 undefined，不能当 0。
 */
export function estimatedDailyProfit(): Figure {
  const sites = sitesStore.all.value;
  if (sites === undefined) {
    return figure(undefined, 'derived');
  }
  const profits: number[] = [];
  for (const site of sites) {
    const entry = calculateSiteProfitability(site);
    if (entry !== undefined) {
      profits.push(entry.profit);
    }
  }
  if (sites.length > 0 && profits.length === 0) {
    return figure(undefined, 'derived');
  }
  return figure(
    sumBy(profits, x => x),
    'derived',
  );
}
