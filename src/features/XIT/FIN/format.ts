import { formatCurrency } from '@src/utils/format';
import type { Figure } from '@src/core/finance/reconcile';

/**
 * 缺数据显示 —，绝不当 0。
 * 金额向下取整（含负数），与原生会计页面的取整规则一致；内部仍保留原始小数。
 */
export function money(value: number | undefined) {
  return value === undefined ? '—' : formatCurrency(Math.floor(value));
}

export function figureMoney(figure: Figure) {
  return money(figure.value);
}
