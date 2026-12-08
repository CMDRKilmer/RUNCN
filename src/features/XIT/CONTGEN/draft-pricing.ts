// DraftForm 的纯计算逻辑：有效行筛选、预估合计、按总价拆分、以及外部导入时的模板切换判据。
// 抽为无 Vue/DOM 依赖的纯模块，供 DraftForm.vue 与 scripts/verify-draftform-total.mjs 共用。

export interface DraftItem {
  ticker: string;
  amount: number;
  price?: number;
}

export type ItemTemplate = 'BUY' | 'SELL' | 'SHIP';

const ITEM_TEMPLATES: readonly ItemTemplate[] = ['BUY', 'SELL', 'SHIP'];

// 该行是否会进入输出合同：ticker 非空且数量为有限正数。
// output、预估合计与总价拆分共用这个判断，避免残行导致界面数字与合同不一致。
export function isValidDraftRow(row: DraftItem) {
  return row.ticker.trim().length > 0 && Number.isFinite(row.amount) && row.amount > 0;
}

export function computeUnitPrice(total: number, amount: number) {
  const safeAmount = Math.max(1, Math.ceil(amount));
  return Math.round((total / safeAmount) * 100) / 100;
}

export function calcItemsEstimatedTotal(items: readonly DraftItem[]) {
  let sum = 0;
  for (const item of items) {
    if (!isValidDraftRow(item)) {
      continue;
    }
    const unit = Number(item.price ?? 0);
    if (Number.isFinite(unit) && unit > 0) {
      sum += Number(item.amount) * unit;
    }
  }
  return sum;
}

export type SplitTotalResult =
  | {
      ok: true;
      unit: number;
      sum: number;
      difference: number;
      hasRoundingDiff: boolean;
      validCount: number;
    }
  | {
      ok: false;
      reason: 'invalid_total' | 'no_valid_rows' | 'insufficient_total';
      otherTotal?: number;
    };

// 按总价拆分到首条有效行（其余有效行单价置 1），不修改无效残行；校验失败时不污染表单。
export function splitTotalPrice(items: DraftItem[], total: number): SplitTotalResult {
  if (!Number.isFinite(total) || total < 0) {
    return { ok: false, reason: 'invalid_total' };
  }
  const validRows = items.filter(isValidDraftRow);
  const first = validRows.at(0);
  if (first === undefined) {
    return { ok: false, reason: 'no_valid_rows' };
  }
  let otherTotal = 0;
  for (const row of validRows.slice(1)) {
    otherTotal += Number(row.amount);
  }
  const remainder = total - otherTotal;
  const amount = Math.max(1, Math.ceil(first.amount));
  const unit = computeUnitPrice(remainder, amount);
  if (remainder <= 0 || unit <= 0) {
    return { ok: false, reason: 'insufficient_total', otherTotal };
  }
  for (const row of validRows.slice(1)) {
    row.price = 1;
  }
  first.price = unit;
  const sum = calcItemsEstimatedTotal(validRows);
  const difference = sum - total;
  return {
    ok: true,
    unit,
    sum,
    difference,
    hasRoundingDiff: Math.abs(difference) >= 0.01,
    validCount: validRows.length,
  };
}

// 决定外部导入 JSON 是否应切换合同模板。
// 仅在受信任的跨面板投递（如 INV 右键「发送到合同草案」）且目标为含物品模板（BUY/SELL/SHIP）
// 时允许自动切换；手动粘贴或上传文件不改玩家当前选中的模板，也绝不切到会丢弃物品行的贷款模板。
export function resolveImportedTemplate(
  rawJson: unknown,
  allowTemplateSwitch: boolean,
): ItemTemplate | undefined {
  if (!allowTemplateSwitch || rawJson === null || typeof rawJson !== 'object') {
    return undefined;
  }
  const rawTemplate = (rawJson as { template?: unknown }).template;
  if (
    typeof rawTemplate === 'string' &&
    (ITEM_TEMPLATES as readonly string[]).includes(rawTemplate)
  ) {
    return rawTemplate as ItemTemplate;
  }
  return undefined;
}
