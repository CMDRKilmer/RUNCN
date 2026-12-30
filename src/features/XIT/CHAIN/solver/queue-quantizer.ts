import type { ChainBaseRecipeLine } from '../domain/types';

const DAY_MS = 86_400_000;
const EPS = 1e-8;

const safeInt = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

export interface QuantizeBatchMetric {
  bpb: number;
  task: {
    option: {
      recipe: {
        DurationMs: number;
      };
    };
  };
}

interface ActiveWeightShares {
  activeIdx: number[];
  shares: number[];
  safeMax: number;
}

function prepareActiveWeightShares(
  weights: readonly number[],
  maxSlots: number,
): ActiveWeightShares | undefined {
  const activeIdx: number[] = [];
  let totalWeight = 0;
  for (let i = 0; i < weights.length; i++) {
    const w = weights[i];
    if (Number.isFinite(w) && w > EPS) {
      activeIdx.push(i);
      totalWeight += w;
    }
  }
  if (activeIdx.length < 2 || totalWeight <= EPS) {
    return undefined;
  }
  return {
    activeIdx,
    shares: activeIdx.map(i => weights[i] / totalWeight),
    safeMax: Math.max(activeIdx.length, safeInt(maxSlots)),
  };
}

export function gcdInt(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    [x, y] = [y, x % y];
  }
  return x > 0 ? x : 1;
}

export function findBestIntegerRatios(
  shares: readonly number[],
  safeMax: number,
  isFeasible?: (counts: readonly number[]) => boolean,
): number[] | undefined {
  if (shares.length === 0 || safeMax < shares.length) {
    return undefined;
  }
  let best: { counts: number[]; err: number; sum: number } | undefined;
  for (let total = shares.length; total <= safeMax; total++) {
    const counts = shares.map(s => Math.max(1, Math.round(s * total)));
    let sum = counts.reduce((a, b) => a + b, 0);
    while (sum > safeMax) {
      let drop = -1;
      let maxEx = -Infinity;
      for (let j = 0; j < counts.length; j++) {
        if (counts[j] > 1 && counts[j] / sum - shares[j] > maxEx) {
          maxEx = counts[j] / sum - shares[j];
          drop = j;
        }
      }
      if (drop < 0) {
        break;
      }
      counts[drop]--;
      sum--;
    }
    if (sum <= 0 || sum > safeMax || (isFeasible && !isFeasible(counts))) {
      continue;
    }
    const err = counts.reduce((m, c, j) => Math.max(m, Math.abs(c / sum - shares[j])), 0);
    if (!best || err < best.err - 1e-6 || (Math.abs(err - best.err) <= 1e-6 && sum < best.sum)) {
      best = { counts, err, sum };
    }
  }
  return best?.counts;
}

export function quantizeGroupBatches(
  metrics: readonly QuantizeBatchMetric[],
  rawBatches: readonly number[],
  floors: readonly number[],
  count: number,
  eff: number,
  spare: number,
  maxSlots: number,
): number[] {
  if (count <= 0 || eff <= EPS) {
    return [...rawBatches];
  }
  const prep = prepareActiveWeightShares(rawBatches, maxSlots);
  if (!prep) {
    return [...rawBatches];
  }
  const { activeIdx, shares, safeMax } = prep;
  const usedLoad = activeIdx.reduce((s, i) => s + rawBatches[i] / metrics[i].bpb, 0);
  if (usedLoad <= EPS) {
    return [...rawBatches];
  }
  const runScale = spare <= 1e-4 ? count : Math.min(count, usedLoad);

  // 若在队列槽位上限内找不到同时满足全部任务最低产出的整数配比，
  // 宁可退回原始批次（允许非整数批比）也不能产出低于需求的任务行。
  const chosen = findBestIntegerRatios(shares, safeMax, counts => {
    const totalTime = counts.reduce(
      (s, c, j) => s + (metrics[activeIdx[j]].task.option.recipe.DurationMs * c) / eff,
      0,
    );
    const runs = totalTime > EPS ? (DAY_MS * runScale) / totalTime : 0;
    return counts.every((c, j) => c * runs >= floors[activeIdx[j]] - 1e-5);
  });
  if (!chosen) {
    return [...rawBatches];
  }
  const totalTime = chosen.reduce(
    (s, c, j) => s + (metrics[activeIdx[j]].task.option.recipe.DurationMs * c) / eff,
    0,
  );
  const runs = totalTime > EPS ? (DAY_MS * runScale) / totalTime : 0;
  const out = rawBatches.map(() => 0);
  for (let j = 0; j < activeIdx.length; j++) {
    out[activeIdx[j]] = chosen[j] * runs;
  }
  return out;
}

export function computeGroupRecipeRatios(
  lines: readonly ChainBaseRecipeLine[],
  maxSlots = 20,
): number[] {
  if (lines.length <= 1) {
    return lines.map(() => 1);
  }
  const weights = lines.map(l =>
    Number.isFinite(l.dailyBatches) ? Math.max(0, l.dailyBatches) : 0,
  );
  const prep = prepareActiveWeightShares(weights, maxSlots);
  if (!prep) {
    const firstActive = weights.findIndex(w => w > EPS);
    if (firstActive < 0) {
      return lines.map(() => 1);
    }
    return lines.map((_, i) => (i === firstActive ? 1 : 0));
  }
  const { activeIdx, shares, safeMax } = prep;
  const best = findBestIntegerRatios(shares, safeMax) ?? activeIdx.map(() => 1);
  const g = best.reduce(gcdInt);
  const reduced = g > 1 ? best.map(c => c / g) : best;
  const out = lines.map(() => 0);
  for (let j = 0; j < activeIdx.length; j++) {
    out[activeIdx[j]] = reduced[j];
  }
  return out;
}
