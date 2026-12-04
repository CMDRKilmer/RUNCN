export type Source = 'native' | 'derived' | 'merged';

export interface Mismatch {
  native: number;
  derived: number;
}

// value 为 undefined 表示缺数据，界面显示 —，绝不当作 0。
export interface Figure {
  value: number | undefined;
  source: Source;
  mismatch?: Mismatch;
}

// 对账取值来源：现金、存款类现金、应收应付取原生账面；
// 库存、在制品、建筑净值、飞船、无形资产取扩展估值；利润表取原生。
export const SOURCE_PREFERENCE = {
  cash: 'native',
  deposits: 'native',
  receivables: 'native',
  payables: 'native',
  inventory: 'derived',
  workInProgress: 'derived',
  buildings: 'derived',
  ships: 'derived',
  intangible: 'derived',
  revenue: 'native',
  expense: 'native',
} as const;

export type ReconciledItem = keyof typeof SOURCE_PREFERENCE;

// 两源口径天然不同：原生按账面，估值按市价和用户价格设置，还有取整差异。
// 低于阈值的差异视为一致，超过才在界面标出来，避免小数抖动反复报差异。
const MISMATCH_ABSOLUTE = 1;
const MISMATCH_RELATIVE = 0.005;

export function figure(value: number | undefined, source: Source): Figure {
  return { value, source };
}

// 严格按来源表取值：偏好来源没有数据时结果是 undefined，不回退到另一源，
// 否则页面会把估值数字当成原生账面显示。
export function reconcile(
  item: ReconciledItem,
  native: number | undefined,
  derived: number | undefined,
): Figure {
  const source = SOURCE_PREFERENCE[item];
  return {
    value: source === 'native' ? native : derived,
    source,
    mismatch: mismatchOf(native, derived),
  };
}

function mismatchOf(native: number | undefined, derived: number | undefined): Mismatch | undefined {
  if (native === undefined || derived === undefined) {
    return undefined;
  }
  const tolerance = Math.max(MISMATCH_ABSOLUTE, Math.abs(native) * MISMATCH_RELATIVE);
  return Math.abs(native - derived) > tolerance ? { native, derived } : undefined;
}
