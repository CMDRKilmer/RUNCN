import type { FioBuilding } from '@src/features/XIT/PLAN/fio-buildings';
import {
  STO_AREA_FALLBACK,
  STO_STORAGE_CAPACITY,
  type ChainMaterialInfo,
  type ChainStorageSummary,
} from './chain-types';

export function getStoArea(catalog: readonly FioBuilding[]): number {
  return catalog.find(x => x.Ticker === 'STO')?.AreaCost ?? STO_AREA_FALLBACK;
}

/**
 * 基于单基地对外净物流计算库存周期。
 *
 * `netFlows` 约定：正数 = 净产出（待运出），负数 = 净消耗（原料 + 人口消耗品，待运入）。
 * 同一基地内自产自销的中间品已在 netFlows 中互相抵消，不占外部船运周转。
 */
export function computeBaseStorage(
  netFlows: ReadonlyMap<string, number>,
  stoCount: number,
  baseStorage: { weight: number; volume: number },
  getMaterialMass: (ticker: string) => ChainMaterialInfo | undefined,
  minStorageDays: number,
): ChainStorageSummary {
  const safeSto = Math.max(0, Math.floor(stoCount));
  const capacityWeight = Math.max(0, baseStorage.weight) + safeSto * STO_STORAGE_CAPACITY.weight;
  const capacityVolume = Math.max(0, baseStorage.volume) + safeSto * STO_STORAGE_CAPACITY.volume;

  let importWeight = 0;
  let importVolume = 0;
  let exportWeight = 0;
  let exportVolume = 0;

  for (const [ticker, net] of netFlows) {
    if (Math.abs(net) < 1e-8) {
      continue;
    }
    const mass = getMaterialMass(ticker);
    if (mass === undefined) {
      continue;
    }
    const w = Math.abs(net) * Math.max(0, mass.weight);
    const v = Math.abs(net) * Math.max(0, mass.volume);
    if (net > 0) {
      exportWeight += w;
      exportVolume += v;
    } else {
      importWeight += w;
      importVolume += v;
    }
  }

  const peakWeight = Math.max(importWeight, exportWeight);
  const peakVolume = Math.max(importVolume, exportVolume);

  const cycleW = peakWeight > 1e-8 ? capacityWeight / peakWeight : Infinity;
  const cycleV = peakVolume > 1e-8 ? capacityVolume / peakVolume : Infinity;
  const cycleDays = Math.min(cycleW, cycleV);
  const cycleLimiting: 't' | 'm³' = cycleW <= cycleV ? 't' : 'm³';

  const fillW = exportWeight > 1e-8 ? capacityWeight / exportWeight : Infinity;
  const fillV = exportVolume > 1e-8 ? capacityVolume / exportVolume : Infinity;
  const fillDays = Math.min(fillW, fillV);
  const fillLimiting: 't' | 'm³' = fillW <= fillV ? 't' : 'm³';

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
    meetsTargetCycle: !Number.isFinite(cycleDays) || cycleDays >= minStorageDays - 1e-6,
  };
}
