// POPID 维护供给单元格里的时间文本解析。独立成纯函数，便于锁住中英文简写
// 以及「没有命中时间单位时不要退回 0」的边界。
export function parseIntervalText(text: string): number | undefined {
  const match =
    text.match(/每\s*(\d+)\s*(?:天|days?|d)(?![a-z])/i) ??
    text.match(/every\s+(\d+)\s*(?:days?|d)(?![a-z])/i);
  if (!match) {
    return undefined;
  }
  const days = Number(match[1]);
  return Number.isFinite(days) && days > 0 ? days : undefined;
}

// 支持「1天 10小时内」「1 day 10 hours」「1d 10h」「30m」「45s」「45秒」「soon」「即将」。
// 必须至少命中一个时间单位或 imminent 文案；只有数字（例如进度 50/50）返回 undefined。
export function parseDurationText(text: string): number | undefined {
  const units = [
    { hours: 24, pattern: /(\d+)\s*(?:天|days?|d)(?![a-z])/i },
    { hours: 1, pattern: /(\d+)\s*(?:小时|hours?|hrs?|h)(?![a-z])/i },
    { hours: 1 / 60, pattern: /(\d+)\s*(?:分钟|minutes?|mins?|m)(?![a-z])/i },
    { hours: 1 / 3600, pattern: /(\d+)\s*(?:秒|seconds?|secs?|s)(?![a-z])/i },
  ];
  let matched = false;
  let totalHours = 0;
  for (const { hours, pattern } of units) {
    const match = text.match(pattern);
    if (!match) {
      continue;
    }
    matched = true;
    totalHours += Number(match[1]) * hours;
  }
  if (matched) {
    return totalHours / 24;
  }
  if (/(?<![a-z])soon(?![a-z])/i.test(text) || /即将/.test(text)) {
    return 0;
  }
  return undefined;
}

interface CountdownNodeLike {
  textContent: string | null;
}

interface CountdownCellLike {
  querySelector(selector: string): CountdownNodeLike | null;
}

// 从「下一次消耗」单元格读取倒计时：只读 consumptionInner 子节点，避免把
// 进度「50/50」与倒计时拼成「50/501天…」；同时去掉括号后的周期说明。
export function parseCountdownFromCell(
  cell: CountdownCellLike | undefined,
  findSemanticInner?: () => CountdownNodeLike | null | undefined,
): number | undefined {
  const inner = findSemanticInner?.() ?? cell?.querySelector('[class*="consumptionInner"]');
  if (!inner) {
    return undefined;
  }
  const countdown = (inner.textContent ?? '').split(/[（(]/)[0] ?? '';
  return parseDurationText(countdown);
}
