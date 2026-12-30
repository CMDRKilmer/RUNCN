import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import { HABITATION_FALLBACK, wfTiers, type WfTier } from '@src/features/XIT/PLAN/plan-housing';
import { MAX_BASE_AREA } from './types';

export const SINGLE_HAB_TICKERS = ['HB1', 'HB2', 'HB3', 'HB4', 'HB5'] as const;
export const DUAL_HAB_TICKERS = ['HBB', 'HBC', 'HBM', 'HBL'] as const;
export const HAB_TICKERS = ['HB1', 'HB2', 'HB3', 'HB4', 'HB5', 'HBB', 'HBC', 'HBM', 'HBL'] as const;

export interface HabOpt {
  ticker: string;
  area: number;
  caps: Record<WfTier, number>;
}

export interface HousingSolution {
  housing: { ticker: string; count: number; area: number }[];
  totalArea: number;
  providedWorkforce: Record<WfTier, number>;
  buildCost: number;
}

const ZERO_WF: Record<WfTier, number> = {
  Pioneers: 0,
  Settlers: 0,
  Technicians: 0,
  Engineers: 0,
  Scientists: 0,
};

export const createEmptyWorkforce = (): Record<WfTier, number> => ({ ...ZERO_WF });

export const workforceToBilledCounts = (
  n: Readonly<Record<WfTier, number>>,
): Record<string, number> => ({
  PIONEER: n.Pioneers,
  SETTLER: n.Settlers,
  TECHNICIAN: n.Technicians,
  ENGINEER: n.Engineers,
  SCIENTIST: n.Scientists,
});

const safeInt = (v: number) => (Number.isFinite(v) ? Math.max(0, Math.floor(v)) : 0);

export function buildHabOptions(catalog: readonly FioBuilding[]): Map<string, HabOpt> {
  return new Map<string, HabOpt>(
    catalog
      .filter(b => HABITATION_FALLBACK[b.Ticker] !== undefined)
      .map(b => [
        b.Ticker,
        {
          ticker: b.Ticker,
          area: b.AreaCost,
          caps: Object.fromEntries(
            wfTiers.map(t => [t, HABITATION_FALLBACK[b.Ticker][t] ?? 0]),
          ) as Record<WfTier, number>,
        },
      ]),
  );
}

export function buildHousingSol(
  housingOptionByTicker: ReadonlyMap<string, HabOpt>,
  entries: Iterable<readonly [string, number]>,
  getUnitBuildCost?: (ticker: string) => number,
): HousingSolution {
  const housing: { ticker: string; count: number; area: number }[] = [];
  const providedWorkforce = createEmptyWorkforce();
  let totalArea = 0;
  let buildCost = 0;
  for (const [ticker, raw] of entries) {
    const count = safeInt(raw);
    const opt = count > 0 ? housingOptionByTicker.get(ticker) : undefined;
    if (!opt) {
      continue;
    }
    housing.push({ ticker, count, area: opt.area * count });
    totalArea += opt.area * count;
    for (const tier of wfTiers) {
      providedWorkforce[tier] += (opt.caps[tier] ?? 0) * count;
    }
    if (getUnitBuildCost) {
      buildCost += getUnitBuildCost(ticker) * count;
    }
  }
  return { housing, totalArea, providedWorkforce, buildCost };
}

export function buildFallbackSingleTierHousing(
  req: Readonly<Record<WfTier, number>>,
  housingOptionByTicker: ReadonlyMap<string, HabOpt>,
  getUnitBuildCost?: (ticker: string) => number,
): HousingSolution {
  return buildHousingSol(
    housingOptionByTicker,
    SINGLE_HAB_TICKERS.flatMap((t, i) => {
      const d = Math.max(0, Math.ceil(req[wfTiers[i]]));
      const s = housingOptionByTicker.get(t);
      const cap = s?.caps[wfTiers[i]] ?? 0;
      return d > 0 && s && cap > 0 ? [[t, Math.ceil(d / cap)] as const] : [];
    }),
    getUnitBuildCost,
  );
}

export function solveMinAreaHousing(
  req: Readonly<Record<WfTier, number>>,
  housingOptionByTicker: ReadonlyMap<string, HabOpt>,
  options?: {
    maxArea?: number;
    getUnitBuildCost?: (ticker: string) => number;
    cache?: Map<string, HousingSolution | null>;
  },
): HousingSolution | null {
  const maxArea = options?.maxArea ?? MAX_BASE_AREA;
  const d0 = req.Pioneers > 0 ? Math.ceil(req.Pioneers) : 0;
  const d1 = req.Settlers > 0 ? Math.ceil(req.Settlers) : 0;
  const d2 = req.Technicians > 0 ? Math.ceil(req.Technicians) : 0;
  const d3 = req.Engineers > 0 ? Math.ceil(req.Engineers) : 0;
  const d4 = req.Scientists > 0 ? Math.ceil(req.Scientists) : 0;
  if (d0 === 0 && d1 === 0 && d2 === 0 && d3 === 0 && d4 === 0) {
    return { housing: [], totalArea: 0, providedWorkforce: createEmptyWorkforce(), buildCost: 0 };
  }
  const cache = options?.cache;
  const key =
    maxArea === MAX_BASE_AREA
      ? `${d0},${d1},${d2},${d3},${d4}`
      : `${maxArea}|${d0},${d1},${d2},${d3},${d4}`;
  if (cache !== undefined) {
    const hit = cache.get(key);
    if (hit !== undefined) {
      return hit;
    }
  }
  const getUnitBuildCost = options?.getUnitBuildCost;
  const nzCount =
    (d0 > 0 ? 1 : 0) + (d1 > 0 ? 1 : 0) + (d2 > 0 ? 1 : 0) + (d3 > 0 ? 1 : 0) + (d4 > 0 ? 1 : 0);
  if (nzCount === 1) {
    const nzIdx = d0 > 0 ? 0 : d1 > 0 ? 1 : d2 > 0 ? 2 : d3 > 0 ? 3 : 4;
    const nzVal = nzIdx === 0 ? d0 : nzIdx === 1 ? d1 : nzIdx === 2 ? d2 : nzIdx === 3 ? d3 : d4;
    const s = housingOptionByTicker.get(SINGLE_HAB_TICKERS[nzIdx]);
    const cap = s?.caps[wfTiers[nzIdx]] ?? 0;
    if (s && cap > 0) {
      const sc = Math.ceil(nzVal / cap);
      const sol =
        sc * s.area <= maxArea
          ? buildHousingSol(housingOptionByTicker, [[s.ticker, sc]], getUnitBuildCost)
          : null;
      cache?.set(key, sol);
      return sol;
    }
  }
  const def0 = d0;
  const def1 = d1;
  const def2 = d2;
  const def3 = d3;
  const def4 = d4;
  interface Dp {
    area: number;
    pop: number;
    s0: number;
    s1: number;
    s2: number;
    s3: number;
    s4: number;
    d0: number;
    d1: number;
    d2: number;
    d3: number;
  }
  let states = new Map<number, Dp>([
    [def0, { area: 0, pop: 0, s0: 0, s1: 0, s2: 0, s3: 0, s4: 0, d0: 0, d1: 0, d2: 0, d3: 0 }],
  ]);
  for (let t = 0; t < 5; t++) {
    const sOpt = housingOptionByTicker.get(SINGLE_HAB_TICKERS[t]);
    const sCap = sOpt?.caps[wfTiers[t]] ?? 0;
    const sArea = sOpt ? sOpt.area : 0;
    const dOpt = t < 4 ? housingOptionByTicker.get(DUAL_HAB_TICKERS[t]) : undefined;
    const dA = dOpt?.caps[wfTiers[t]] ?? 0;
    const dB = dOpt && t < 4 ? (dOpt.caps[wfTiers[t + 1]] ?? 0) : 0;
    const dArea = dOpt ? dOpt.area : 0;
    const nextDef = t === 0 ? def1 : t === 1 ? def2 : t === 2 ? def3 : t === 3 ? def4 : 0;
    const next = new Map<number, Dp>();
    for (const [remT, st] of states) {
      const maxD =
        dArea > 0 && (remT > 0 || nextDef > 0)
          ? Math.min(
              Math.floor((maxArea - st.area) / dArea),
              Math.max(dA > 0 ? Math.ceil(remT / dA) : 0, dB > 0 ? Math.ceil(nextDef / dB) : 0),
            )
          : 0;
      for (let dc = 0; dc <= maxD; dc++) {
        const after = remT > dc * dA ? remT - dc * dA : 0;
        if (after > 0 && sCap <= 0) {
          continue;
        }
        const sc = after > 0 ? Math.ceil(after / sCap) : 0;
        const area = st.area + dc * dArea + sc * sArea;
        if (area > maxArea) {
          continue;
        }
        const pop = st.pop + dc * (dA + dB) + sc * sCap;
        const rem = t < 4 ? (nextDef > dc * dB ? nextDef - dc * dB : 0) : 0;
        const prev = next.get(rem);
        if (!prev) {
          next.set(rem, {
            area,
            pop,
            s0: t === 0 ? sc : st.s0,
            s1: t === 1 ? sc : st.s1,
            s2: t === 2 ? sc : st.s2,
            s3: t === 3 ? sc : st.s3,
            s4: t === 4 ? sc : st.s4,
            d0: t === 0 ? dc : st.d0,
            d1: t === 1 ? dc : st.d1,
            d2: t === 2 ? dc : st.d2,
            d3: t === 3 ? dc : st.d3,
          });
        } else if (area < prev.area || (area === prev.area && pop < prev.pop)) {
          prev.area = area;
          prev.pop = pop;
          prev.s0 = t === 0 ? sc : st.s0;
          prev.s1 = t === 1 ? sc : st.s1;
          prev.s2 = t === 2 ? sc : st.s2;
          prev.s3 = t === 3 ? sc : st.s3;
          prev.s4 = t === 4 ? sc : st.s4;
          prev.d0 = t === 0 ? dc : st.d0;
          prev.d1 = t === 1 ? dc : st.d1;
          prev.d2 = t === 2 ? dc : st.d2;
          prev.d3 = t === 3 ? dc : st.d3;
        }
      }
    }
    states = next;
    if (states.size === 0) {
      cache?.set(key, null);
      return null;
    }
  }
  const best = states.get(0);
  const sol = best
    ? buildHousingSol(
        housingOptionByTicker,
        [
          [SINGLE_HAB_TICKERS[0], best.s0],
          [SINGLE_HAB_TICKERS[1], best.s1],
          [SINGLE_HAB_TICKERS[2], best.s2],
          [SINGLE_HAB_TICKERS[3], best.s3],
          [SINGLE_HAB_TICKERS[4], best.s4],
          [DUAL_HAB_TICKERS[0], best.d0],
          [DUAL_HAB_TICKERS[1], best.d1],
          [DUAL_HAB_TICKERS[2], best.d2],
          [DUAL_HAB_TICKERS[3], best.d3],
        ],
        getUnitBuildCost,
      )
    : null;
  cache?.set(key, sol);
  return sol;
}
