import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import {
  STO_AREA_FALLBACK,
  STO_STORAGE_CAPACITY,
  type ChainMaterialInfo,
  type ChainStorageSummary,
} from './chain-types';

export const getStoArea = (catalog: readonly FioBuilding[]) =>
  catalog.find(x => x.Ticker === 'STO')?.AreaCost ?? STO_AREA_FALLBACK;

export function computeBaseStorage(
  netFlows: ReadonlyMap<string, number>,
  stoCount: number,
  baseStorage: { weight: number; volume: number },
  getMaterialMass: (ticker: string) => ChainMaterialInfo | undefined,
  minStorageDays: number,
): ChainStorageSummary {
  const safeSto = Number.isFinite(stoCount) ? Math.max(0, Math.floor(stoCount)) : 0;
  const baseW = Number.isFinite(baseStorage.weight) ? Math.max(0, baseStorage.weight) : 0;
  const baseV = Number.isFinite(baseStorage.volume) ? Math.max(0, baseStorage.volume) : 0;
  const safeMinDays = Number.isFinite(minStorageDays) ? Math.max(0, minStorageDays) : 0;
  const capacityWeight = baseW + safeSto * STO_STORAGE_CAPACITY.weight;
  const capacityVolume = baseV + safeSto * STO_STORAGE_CAPACITY.volume;
  let importWeight = 0;
  let importVolume = 0;
  let exportWeight = 0;
  let exportVolume = 0;
  for (const [ticker, net] of netFlows) {
    if (!Number.isFinite(net)) {
      continue;
    }
    const abs = Math.abs(net);
    const mass = abs >= 1e-8 ? getMaterialMass(ticker) : undefined;
    if (!mass) {
      continue;
    }
    const mw = Number.isFinite(mass.weight) ? Math.max(0, mass.weight) : 0;
    const mv = Number.isFinite(mass.volume) ? Math.max(0, mass.volume) : 0;
    const w = abs * mw;
    const v = abs * mv;
    if (net > 0) {
      exportWeight += w;
      exportVolume += v;
    } else {
      importWeight += w;
      importVolume += v;
    }
  }
  const lim = (w: number, v: number): [number, 't' | 'm³'] => {
    const cw = w > 1e-8 ? capacityWeight / w : Infinity;
    const cv = v > 1e-8 ? capacityVolume / v : Infinity;
    return [Math.min(cw, cv), cw <= cv ? 't' : 'm³'];
  };
  const [cycleDays, cycleLimiting] = lim(
    Math.max(importWeight, exportWeight),
    Math.max(importVolume, exportVolume),
  );
  const [fillDays, fillLimiting] = lim(exportWeight, exportVolume);
  return {
    capacityWeight,
    capacityVolume,
    importWeight,
    importVolume,
    exportWeight,
    exportVolume,
    cycleDays,
    fillDays,
    cycleLimiting,
    fillLimiting,
    stoCount: safeSto,
    meetsTargetCycle: Number.isFinite(cycleDays)
      ? cycleDays >= safeMinDays - 1e-6
      : !Number.isNaN(cycleDays),
  };
}
