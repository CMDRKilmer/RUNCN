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
  const getUnitBuildCost = options?.getUnitBuildCost;
  const cache = options?.cache;
  const def = wfTiers.map(t => Math.max(0, Math.ceil(req[t])));
  const nz = def.reduce<number[]>((a, d, i) => (d > 0 ? [...a, i] : a), []);
  if (nz.length === 0) {
    return { housing: [], totalArea: 0, providedWorkforce: createEmptyWorkforce(), buildCost: 0 };
  }
  const key = maxArea === MAX_BASE_AREA ? def.join(',') : `${maxArea}|${def.join(',')}`;
  const hit = cache?.get(key);
  if (hit !== undefined) {
    return hit;
  }
  if (nz.length === 1) {
    const s = housingOptionByTicker.get(SINGLE_HAB_TICKERS[nz[0]]);
    const cap = s?.caps[wfTiers[nz[0]]] ?? 0;
    if (s && cap > 0) {
      const sc = Math.ceil(def[nz[0]] / cap);
      const sol =
        sc * s.area <= maxArea
          ? buildHousingSol(housingOptionByTicker, [[s.ticker, sc]], getUnitBuildCost)
          : null;
      cache?.set(key, sol);
      return sol;
    }
  }
  type Dp = { area: number; pop: number; sc: number[]; dc: number[] };
  let states = new Map<number, Dp>([[def[0], { area: 0, pop: 0, sc: [], dc: [] }]]);
  for (let t = 0; t < 5; t++) {
    const sOpt = housingOptionByTicker.get(SINGLE_HAB_TICKERS[t]);
    const sCap = sOpt?.caps[wfTiers[t]] ?? 0;
    const dOpt = t < 4 ? housingOptionByTicker.get(DUAL_HAB_TICKERS[t]) : undefined;
    const dA = dOpt?.caps[wfTiers[t]] ?? 0;
    const dB = dOpt && t < 4 ? (dOpt.caps[wfTiers[t + 1]] ?? 0) : 0;
    const nextDef = t < 4 ? def[t + 1] : 0;
    const next = new Map<number, Dp>();
    for (const [remT, st] of states) {
      const maxD =
        dOpt && dOpt.area > 0 && (remT > 0 || nextDef > 0)
          ? Math.min(
              Math.floor((maxArea - st.area) / dOpt.area),
              Math.max(dA > 0 ? Math.ceil(remT / dA) : 0, dB > 0 ? Math.ceil(nextDef / dB) : 0),
            )
          : 0;
      for (let dc = 0; dc <= maxD; dc++) {
        const after = Math.max(0, remT - dc * dA);
        if (after > 0 && (!sOpt || sCap <= 0)) {
          continue;
        }
        const sc = after > 0 && sOpt ? Math.ceil(after / sCap) : 0;
        const area = st.area + (dOpt ? dc * dOpt.area : 0) + (sOpt ? sc * sOpt.area : 0);
        if (area > maxArea) {
          continue;
        }
        const pop = st.pop + dc * (dA + dB) + sc * sCap;
        const rem = t < 4 ? Math.max(0, nextDef - dc * dB) : 0;
        const prev = next.get(rem);
        if (!prev || area < prev.area || (area === prev.area && pop < prev.pop)) {
          next.set(rem, { area, pop, sc: [...st.sc, sc], dc: t < 4 ? [...st.dc, dc] : st.dc });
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
          ...SINGLE_HAB_TICKERS.map((t, i) => [t, best.sc[i] ?? 0] as const),
          ...DUAL_HAB_TICKERS.map((t, i) => [t, best.dc[i] ?? 0] as const),
        ],
        getUnitBuildCost,
      )
    : null;
  cache?.set(key, sol);
  return sol;
}
