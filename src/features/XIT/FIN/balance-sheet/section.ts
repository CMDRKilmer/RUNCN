import { PartialBalanceSheet } from '@src/core/balance/balance-sheet';
import type { Figure } from '@src/core/finance/reconcile';

type ValueGetter = (x: PartialBalanceSheet) => number | undefined;

export interface SectionData {
  name: string;
  chartId: string;
  coloredChange?: boolean;
  tooltip?: string;
  less?: boolean;
  excluded?: boolean;
  /**
   * 当前期间的取值与来源。缺省时用 value 从当前估值快照里算。
   * 历史列始终用 value，因为历史快照没有来源标记。
   */
  figure?: () => Figure;
  value: ValueGetter;
  children?: SectionData[];
}
