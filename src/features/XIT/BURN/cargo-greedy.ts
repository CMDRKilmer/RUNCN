export interface GreedyResupplyItem {
  ticker: string;
  demand: number;
  dailyConsume: number;
  inventory: number;
  unitWeight: number;
  unitVolume: number;
}

export interface CargoCapacity {
  weight: number;
  volume: number;
}

export interface GreedyPackResult {
  amounts: Record<string, number>;
  weight: number;
  volume: number;
  clipped: boolean;
  minDays: number | undefined;
}

interface ActiveItem extends GreedyResupplyItem {
  packed: number;
}

const EPS = 1e-9;

function maxAdditionalUnits(item: ActiveItem, remW: number, remV: number): number {
  const byDemand = item.demand - item.packed;
  if (byDemand <= 0) {
    return 0;
  }
  const byW = item.unitWeight > 0 ? Math.floor((remW + EPS) / item.unitWeight) : byDemand;
  const byV = item.unitVolume > 0 ? Math.floor((remV + EPS) / item.unitVolume) : byDemand;
  return Math.min(byDemand, Math.max(0, byW), Math.max(0, byV));
}

function itemDaysLeft(item: ActiveItem): number {
  return (item.inventory + item.packed) / item.dailyConsume;
}

function calcMinDays(
  items: readonly ActiveItem[],
  getPacked: (x: ActiveItem) => number,
): number | undefined {
  if (items.length === 0) {
    return undefined;
  }
  let minDays = Number.POSITIVE_INFINITY;
  for (const item of items) {
    const days = (item.inventory + getPacked(item)) / item.dailyConsume;
    if (days < minDays) {
      minDays = days;
    }
  }
  return minDays;
}

// 均衡水位 + 残余贪心填满：在不超过需求量与舱容上限的前提下，
// 优先拉齐当前可撑天数最短的物料，大件放不下时跳过并用小件继续填满剩余舱容。
export function packResupplyGreedy(
  items: readonly GreedyResupplyItem[],
  capacity: CargoCapacity,
): GreedyPackResult {
  const capW = Math.max(0, capacity.weight);
  const capV = Math.max(0, capacity.volume);

  let fullW = 0;
  let fullV = 0;
  const active: ActiveItem[] = [];
  for (const item of items) {
    if (item.demand <= 0 || item.dailyConsume <= 0) {
      continue;
    }
    fullW += item.unitWeight * item.demand;
    fullV += item.unitVolume * item.demand;
    active.push({ ...item, packed: 0 });
  }

  // 全部需求可完整装下时直接返回，避免无谓裁剪与浮点误差。
  if (fullW <= capW + EPS && fullV <= capV + EPS) {
    const amounts: Record<string, number> = {};
    for (const item of active) {
      amounts[item.ticker] = item.demand;
    }
    return {
      amounts,
      weight: fullW,
      volume: fullV,
      clipped: false,
      minDays: calcMinDays(active, x => x.demand),
    };
  }

  let usedW = 0;
  let usedV = 0;

  while (true) {
    const remW = Math.max(0, capW - usedW);
    const remV = Math.max(0, capV - usedV);

    // 筛出仍未满需求且至少能再装 1 件的候选物料。
    const feasible: ActiveItem[] = [];
    for (const item of active) {
      if (maxAdditionalUnits(item, remW, remV) >= 1) {
        feasible.push(item);
      }
    }
    if (feasible.length === 0) {
      break;
    }

    // 找到当前可撑天数最短的一组物料，以及次短天数作为本轮水位上限。
    let minDays = Number.POSITIVE_INFINITY;
    for (const item of feasible) {
      const d = itemDaysLeft(item);
      if (d < minDays) {
        minDays = d;
      }
    }

    const group: ActiveItem[] = [];
    let nextDays = Number.POSITIVE_INFINITY;
    for (const item of feasible) {
      const d = itemDaysLeft(item);
      if (d <= minDays + EPS) {
        group.push(item);
      } else if (d < nextDays) {
        nextDays = d;
      }
    }

    // 尝试将最短天数一组按日耗比例整批推高到 nextDays 或舱容边界。
    let maxDelta = nextDays - minDays;
    let wRate = 0;
    let vRate = 0;
    for (const item of group) {
      const needDays = (item.demand - item.packed) / item.dailyConsume;
      if (needDays < maxDelta) {
        maxDelta = needDays;
      }
      wRate += item.dailyConsume * item.unitWeight;
      vRate += item.dailyConsume * item.unitVolume;
    }
    if (wRate > 0) {
      maxDelta = Math.min(maxDelta, remW / wRate);
    }
    if (vRate > 0) {
      maxDelta = Math.min(maxDelta, remV / vRate);
    }

    let addedBatch = 0;
    if (maxDelta > 0 && Number.isFinite(maxDelta)) {
      for (const item of group) {
        const curRemW = Math.max(0, capW - usedW);
        const curRemV = Math.max(0, capV - usedV);
        const limit = maxAdditionalUnits(item, curRemW, curRemV);
        const want = Math.floor(maxDelta * item.dailyConsume + EPS);
        const add = Math.min(limit, want);
        if (add > 0) {
          item.packed += add;
          usedW += item.unitWeight * add;
          usedV += item.unitVolume * add;
          addedBatch += add;
        }
      }
    }

    if (addedBatch > 0) {
      continue;
    }

    // 剩余空间不足以按比例整批推进时，向当前组中推进后天数仍最短的物料单件 +1。
    let best = group[0];
    let bestNextDays = (best.inventory + best.packed + 1) / best.dailyConsume;
    for (let i = 1; i < group.length; i++) {
      const candidate = group[i];
      const candNextDays = (candidate.inventory + candidate.packed + 1) / candidate.dailyConsume;
      if (
        candNextDays < bestNextDays - EPS ||
        (Math.abs(candNextDays - bestNextDays) <= EPS &&
          candidate.ticker.localeCompare(best.ticker) < 0)
      ) {
        best = candidate;
        bestNextDays = candNextDays;
      }
    }

    best.packed += 1;
    usedW += best.unitWeight;
    usedV += best.unitVolume;
  }

  const amounts: Record<string, number> = {};
  let clipped = false;
  for (const item of active) {
    if (item.packed < item.demand) {
      clipped = true;
    }
    if (item.packed > 0) {
      amounts[item.ticker] = item.packed;
    }
  }
  return {
    amounts,
    weight: usedW,
    volume: usedV,
    clipped,
    minDays: calcMinDays(active, x => x.packed),
  };
}
