import type { TickerPriceInfo } from '@src/infrastructure/fio/cx';
import type { FioBuilding, FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';
import { envMaterials, type PlanetEnv } from '@src/features/XIT/PLAN/plan-materials';
import type {
  ChainBaseProductionGroup,
  ChainBaseRealEvaluation,
  ChainBaseRetrofitPlan,
  ChainConfig,
  ChainEconomics,
  ChainMarketLiquidity,
  ChainPlanResult,
  ChainPriceMode,
  ChainProductionFeeDetail,
  ChainRecipeOption,
} from './types';

const EPS = 1e-8;
const NET_FLOW_EPS = 1e-6;

export const STANDARD_ROCKY_ENV: PlanetEnv = {
  surface: true,
  gravity: 1,
  pressure: 1,
  temperature: 20,
};

const hasPos = (v: number | undefined): v is number =>
  v !== undefined && Number.isFinite(v) && v > 0;

const addMap = (m: Map<string, number>, k: string, v: number) => {
  if (k && Math.abs(v) >= EPS) {
    m.set(k, (m.get(k) ?? 0) + v);
  }
};

const sumPriced = (
  items: readonly { CommodityTicker: string; Amount: number }[],
  getP: (t: string) => number | undefined,
  unpriced: string[],
) => {
  let tot = 0;
  for (const it of items) {
    if (it.CommodityTicker && it.Amount > 0) {
      const p = getP(it.CommodityTicker);
      if (p === undefined) {
        unpriced.push(it.CommodityTicker);
      } else {
        tot += p * it.Amount;
      }
    }
  }
  return tot;
};

export function addRecipeFlows(
  recipe: FioRecipe,
  batches: number,
  outs: Map<string, number>,
  ins: Map<string, number>,
  net?: Map<string, number>,
) {
  for (const o of recipe.Outputs) {
    if (o.CommodityTicker && o.Amount > 0) {
      addMap(outs, o.CommodityTicker, o.Amount * batches);
      if (net) {
        addMap(net, o.CommodityTicker, o.Amount * batches);
      }
    }
  }
  for (const i of recipe.Inputs) {
    if (i.CommodityTicker && i.Amount > 0) {
      addMap(ins, i.CommodityTicker, i.Amount * batches);
      if (net) {
        addMap(net, i.CommodityTicker, -i.Amount * batches);
      }
    }
  }
}

export interface AggregatedFlows {
  outputs: Map<string, number>;
  inputs: Map<string, number>;
  netFlows: Map<string, number>;
}

export function aggregateProductionFlows(
  production: readonly Pick<ChainBaseProductionGroup, 'lines'>[],
  workforceConsumption?: Readonly<Record<string, number>>,
): AggregatedFlows {
  const outputs = new Map<string, number>();
  const inputs = new Map<string, number>();
  const netFlows = new Map<string, number>();
  for (const g of production) {
    for (const l of g.lines) {
      if (l.dailyBatches > EPS) {
        addRecipeFlows(l.option.recipe, l.dailyBatches, outputs, inputs, netFlows);
      }
    }
  }
  if (workforceConsumption) {
    for (const [ticker, amount] of Object.entries(workforceConsumption)) {
      if (amount > 0) {
        addMap(netFlows, ticker, -amount);
      }
    }
  }
  return { outputs, inputs, netFlows };
}

export function calcBuildingBuildCost(
  building: FioBuilding,
  economics: ChainEconomics,
  env: PlanetEnv = STANDARD_ROCKY_ENV,
) {
  const unpriced: string[] = [];
  let cost = sumPriced(building.BuildingCosts, t => economics.getBuyPrice(t), unpriced);
  for (const [t, a] of Object.entries(envMaterials(building.AreaCost, env))) {
    cost += (economics.getBuyPrice(t) ?? 0) * a;
  }
  return { cost, unpriced };
}

export function calcRecipeBatchMargin(option: ChainRecipeOption, economics: ChainEconomics) {
  const unpriced: string[] = [];
  const revenue = sumPriced(option.recipe.Outputs, t => economics.getSellPrice(t), unpriced);
  const materialCost = sumPriced(option.recipe.Inputs, t => economics.getBuyPrice(t), unpriced);
  return { revenue, materialCost, margin: revenue - materialCost, unpriced };
}

export function getMarketSellCap(
  ticker: string,
  economics: ChainEconomics,
  maxShare: number | undefined,
): number | undefined {
  if (!hasPos(maxShare)) {
    return undefined;
  }
  const liq = economics.getMarketLiquidity?.(ticker);
  return !liq ||
    liq.hasMmBuy === true ||
    liq.dailyMarketVolume === undefined ||
    !Number.isFinite(liq.dailyMarketVolume)
    ? undefined
    : Math.max(0, liq.dailyMarketVolume * maxShare);
}

export function calcUnabsorbableSurplusValue(
  outs: ReadonlyMap<string, number>,
  ins: ReadonlyMap<string, number>,
  extDemand: ReadonlyMap<string, number>,
  targets: ReadonlySet<string>,
  econ: ChainEconomics,
  maxShare: number | undefined,
  wfCons?: Readonly<Record<string, number>>,
): number {
  if (!hasPos(maxShare)) {
    return 0;
  }
  let total = 0;
  for (const [t, outAmt] of outs) {
    if (targets.has(t)) {
      continue;
    }
    const surplus =
      outAmt - (ins.get(t) ?? 0) - (wfCons?.[t] ?? 0) - Math.max(0, extDemand.get(t) ?? 0);
    const cap = surplus > EPS ? getMarketSellCap(t, econ, maxShare) : undefined;
    if (cap !== undefined && surplus > cap + EPS) {
      total += (surplus - cap) * Math.max(0, econ.getSellPrice(t) ?? 0);
    }
  }
  return total;
}

export function calcProductionCashflow(
  outs: ReadonlyMap<string, number>,
  ins: ReadonlyMap<string, number>,
  wfCons: Readonly<Record<string, number>>,
  econ: ChainEconomics,
) {
  let revenue = 0;
  let materialCost = 0;
  let workforceCost = 0;
  for (const [t, outAmt] of outs) {
    if (outAmt > EPS) {
      const sp = econ.getSellPrice(t) ?? 0;
      const selfIn = Math.min(outAmt, Math.max(0, ins.get(t) ?? 0));
      revenue += outAmt * sp;
      materialCost += selfIn * sp;
      workforceCost += Math.min(outAmt - selfIn, Math.max(0, wfCons[t] ?? 0)) * sp;
    }
  }
  for (const [t, inAmt] of ins) {
    const net = inAmt - Math.min(inAmt, Math.max(0, outs.get(t) ?? 0));
    if (net > EPS) {
      materialCost += net * (econ.getBuyPrice(t) ?? 0);
    }
  }
  for (const t in wfCons) {
    const wfAmt = wfCons[t];
    const remOut = Math.max(0, Math.max(0, outs.get(t) ?? 0) - Math.max(0, ins.get(t) ?? 0));
    const net = wfAmt - Math.min(remOut, wfAmt);
    if (net > EPS) {
      workforceCost += net * (econ.getBuyPrice(t) ?? 0);
    }
  }
  return { revenue, materialCost, workforceCost };
}

export function calcNetFlowProfits(
  netAll: ReadonlyMap<string, number>,
  totalRepairs: number,
  targetSet: ReadonlySet<string>,
  econ: ChainEconomics,
  maxShare: number | undefined,
) {
  let finProfit = -totalRepairs;
  let effectiveProfit = -totalRepairs;
  for (const [t, net] of netAll) {
    if (net > NET_FLOW_EPS) {
      const p = econ.getSellPrice(t) ?? 0;
      finProfit += net * p;
      const cap = targetSet.has(t) ? undefined : getMarketSellCap(t, econ, maxShare);
      effectiveProfit += (cap !== undefined ? Math.min(net, cap) : net) * p;
    } else if (net < -NET_FLOW_EPS) {
      const c = net * (econ.getBuyPrice(t) ?? 0);
      finProfit += c;
      effectiveProfit += c;
    }
  }
  return { finProfit, effectiveProfit };
}

export function calcPaybackDays(
  buildCost: number,
  dailyProfit: number,
  zeroCostReturnsZero = false,
): number | undefined {
  if (!Number.isFinite(dailyProfit) || dailyProfit <= 0 || !Number.isFinite(buildCost)) {
    return undefined;
  }
  if (zeroCostReturnsZero) {
    return buildCost > 1e-6 ? buildCost / dailyProfit : 0;
  }
  return buildCost > 0 ? buildCost / dailyProfit : undefined;
}

const numOr = (v: number | null | undefined, pos: boolean) =>
  typeof v === 'number' && Number.isFinite(v) && (pos ? v > 0 : v >= 0) ? v : undefined;
const addOpt = (a: number | undefined, b: number | undefined) =>
  b !== undefined ? (a ?? 0) + b : a;

const pickPrice = (i: TickerPriceInfo | undefined, mode: ChainPriceMode, side: 'buy' | 'sell') => {
  if (!i) {
    return undefined;
  }
  // 与 FIN 的 getPrice 保持同口径：DEFAULT 走 nullish 回退链，0 是有效报价不再跳过。
  const p = (v: number | null | undefined, pos = false) => numOr(v, pos);
  if (mode === 'DEFAULT') {
    return p(i.VWAP7D) ?? p(i.VWAP30D) ?? p(i.PriceAverage) ?? p(i.Ask) ?? p(i.Bid);
  }
  if (mode === 'ASK_BID') {
    return p(side === 'buy' ? i.Ask : i.Bid) ?? p(i.VWAP7D) ?? p(i.VWAP30D) ?? p(i.PriceAverage);
  }
  return p(
    { ASK: i.Ask, BID: i.Bid, AVG: i.PriceAverage, VWAP7D: i.VWAP7D, VWAP30D: i.VWAP30D }[mode],
  );
};

const pickFallbackPrice = (
  i: TickerPriceInfo | undefined,
  mode: ChainPriceMode,
  side: 'buy' | 'sell',
) => {
  if (!i) {
    return undefined;
  }
  const p = (v: number | null | undefined, pos = false) => numOr(v, pos);
  if (mode === 'BID' || (mode === 'ASK_BID' && side === 'sell')) {
    return p(i.VWAP7D) ?? p(i.VWAP30D) ?? p(i.PriceAverage) ?? p(i.Bid);
  }
  if (mode === 'ASK' || (mode === 'ASK_BID' && side === 'buy')) {
    return p(i.VWAP7D) ?? p(i.VWAP30D) ?? p(i.PriceAverage) ?? p(i.Ask);
  }
  return pickPrice(i, 'DEFAULT', side);
};

export function createChainEconomics(
  cxPrices: Map<string, Map<string, TickerPriceInfo>> | undefined,
  cxCode: string,
  mode: ChainPriceMode,
  ignored: ReadonlySet<string>,
  mm: ReadonlySet<string>,
  massMap: ReadonlyMap<string, { weight: number; volume: number }>,
): ChainEconomics {
  const cxMap = cxPrices?.get(cxCode);
  const uniMap = cxPrices?.get('UNIVERSE');
  const pc = {
    buy: new Map<string, number | undefined>(),
    sell: new Map<string, number | undefined>(),
  };
  const lc = new Map<string, ChainMarketLiquidity | undefined>();
  const get = (m: Map<string, TickerPriceInfo> | undefined, t: string, u: string) =>
    m?.get(u) ?? m?.get(t);
  const price = (t: string, side: 'buy' | 'sell') => {
    const u = t.toUpperCase();
    if (pc[side].has(u)) {
      return pc[side].get(u);
    }
    const loc = get(cxMap, t, u);
    const uni = get(uniMap, t, u);
    const val = ignored.has(u)
      ? 0
      : mm.has(u)
        ? (numOr(loc?.MMBuy, true) ??
          numOr(uni?.MMBuy, true) ??
          pickPrice(loc, 'DEFAULT', side) ??
          pickPrice(uni, 'DEFAULT', side))
        : (pickPrice(loc, mode, side) ??
          pickFallbackPrice(loc, mode, side) ??
          pickPrice(uni, mode, side) ??
          pickFallbackPrice(uni, mode, side));
    pc[side].set(u, val);
    return val;
  };
  const liq = (t: string): ChainMarketLiquidity | undefined => {
    const u = t.toUpperCase();
    if (lc.has(u)) {
      return lc.get(u);
    }
    const maps = !cxPrices
      ? []
      : cxCode === 'UNIVERSE'
        ? [...cxPrices.entries()].filter(([c]) => c !== 'UNIVERSE').map(([, m]) => m)
        : cxMap
          ? [cxMap]
          : [];
    let d7: number | undefined;
    let d30: number | undefined;
    let daily: number | undefined;
    let dem: number | undefined;
    let sup: number | undefined;
    let mmBuy = false;
    for (const m of maps) {
      const info = get(m, t, u);
      if (!info) {
        continue;
      }
      const t7 = numOr(info.Traded7D, false);
      const v7 = numOr(info.AverageTraded7D, false) ?? (t7 !== undefined ? t7 / 7 : undefined);
      const t30 = numOr(info.Traded30D, false);
      const v30 = numOr(info.AverageTraded30D, false) ?? (t30 !== undefined ? t30 / 30 : undefined);
      d7 = addOpt(d7, v7);
      d30 = addOpt(d30, v30);
      daily = addOpt(daily, v7 !== undefined && v7 > 0 ? v7 : (v30 ?? v7));
      dem = addOpt(dem, numOr(info.Demand, false));
      sup = addOpt(sup, numOr(info.Supply, false));
      mmBuy = mmBuy || numOr(info.MMBuy, true) !== undefined;
    }
    const res =
      daily !== undefined || dem !== undefined || sup !== undefined || mmBuy
        ? {
            dailyTraded7D: d7,
            dailyTraded30D: d30,
            dailyMarketVolume: daily,
            orderBookDemand: dem,
            orderBookSupply: sup,
            hasMmBuy: mmBuy,
          }
        : undefined;
    lc.set(u, res);
    return res;
  };
  return {
    getBuyPrice: t => price(t, 'buy'),
    getSellPrice: t => price(t, 'sell'),
    getMaterialMass: t => massMap.get(t) ?? massMap.get(t.toUpperCase()),
    getMarketLiquidity: liq,
  };
}

/** 按净需求建材（仅计正数待采购部分）计算改造成本。 */
export function calcRetrofitNetMaterialCost(
  netMaterials: Readonly<Record<string, number>>,
  economics: Pick<ChainEconomics, 'getBuyPrice'>,
): number {
  let total = 0;
  for (const [ticker, amount] of Object.entries(netMaterials)) {
    if (Number.isFinite(amount) && amount > 1e-6) {
      total += amount * (economics.getBuyPrice(ticker) ?? 0);
    }
  }
  return total;
}

export type ChainRetrofitCostInput =
  | number
  | ReadonlyMap<string, number | undefined>
  | ReadonlyMap<string, Pick<ChainBaseRetrofitPlan, 'isNewBase' | 'materials'> | undefined>;

export interface ChainLandedTotals {
  dailyProfit: number;
  effectiveDailyProfit: number;
  avgBaseProfit: number;
  minBaseProfit: number;
  minStorageCycleDays: number;
  buildCost: number;
  paybackDays: number | undefined;
  productionFees: ChainProductionFeeDetail[];
  unlandedCount: number;
}

export function computeLandedTotals(
  plan: ChainPlanResult,
  evalMap: ReadonlyMap<string, ChainBaseRealEvaluation>,
  econ: ChainEconomics,
  cfg: ChainConfig,
  retrofitBuildCosts?: ChainRetrofitCostInput,
): ChainLandedTotals | undefined {
  if (evalMap.size === 0) {
    return undefined;
  }
  const netMap = new Map<string, number>();
  const fees = new Map<string, number>();
  let repairs = 0;
  let buildCost = 0;
  let minBaseProfit = Infinity;
  let minStorageCycleDays = Infinity;
  const useAggregatedRetrofitCost =
    typeof retrofitBuildCosts === 'number' && Number.isFinite(retrofitBuildCosts);
  let matchedRetrofitCount = 0;
  if (useAggregatedRetrofitCost) {
    buildCost = Math.max(0, retrofitBuildCosts);
  }
  for (const b of plan.bases) {
    const ev = evalMap.get(b.key);
    for (const [t, n] of ev?.netFlows ?? b.netFlows) {
      netMap.set(t, (netMap.get(t) ?? 0) + n);
    }
    repairs += ev?.dailyRepairs ?? b.dailyRepairs;
    if (!useAggregatedRetrofitCost) {
      const retrofitEntry =
        retrofitBuildCosts !== undefined && typeof retrofitBuildCosts !== 'number'
          ? retrofitBuildCosts.get(b.key)
          : undefined;
      if (typeof retrofitEntry === 'number' && Number.isFinite(retrofitEntry)) {
        buildCost += Math.max(0, retrofitEntry);
        matchedRetrofitCount++;
      } else if (
        retrofitEntry !== undefined &&
        typeof retrofitEntry !== 'number' &&
        !retrofitEntry.isNewBase
      ) {
        buildCost += calcRetrofitNetMaterialCost(retrofitEntry.materials.net, econ);
        matchedRetrofitCount++;
      } else {
        buildCost += ev?.buildCost ?? b.buildCost;
      }
    }
    // 门槛判定使用有效利润口径（扣不可消化余量），与规划器剪枝口径一致。
    minBaseProfit = Math.min(minBaseProfit, ev?.effectiveDailyProfit ?? b.dailyProfit);
    minStorageCycleDays = Math.min(
      minStorageCycleDays,
      ev?.storage.cycleDays ?? b.storage.cycleDays,
    );
    for (const f of ev?.productionFees ?? []) {
      fees.set(f.currency, (fees.get(f.currency) ?? 0) + f.dailyAmount);
    }
  }
  const { finProfit: dailyProfit, effectiveProfit: effectiveDailyProfit } = calcNetFlowProfits(
    netMap,
    repairs,
    new Set(plan.targetTickers),
    econ,
    cfg.maxSurplusMarketShare,
  );
  const n = plan.bases.length;
  const allRetrofitCosts = useAggregatedRetrofitCost || (n > 0 && matchedRetrofitCount === n);
  const paybackDays = calcPaybackDays(buildCost, dailyProfit, allRetrofitCosts);
  const productionFees = [...fees]
    .sort((a, b) => b[1] - a[1])
    .map(([currency, dailyAmount]) => ({ currency, dailyAmount }));
  return {
    dailyProfit,
    effectiveDailyProfit,
    avgBaseProfit: n > 0 ? effectiveDailyProfit / n : 0,
    minBaseProfit: Number.isFinite(minBaseProfit) ? minBaseProfit : 0,
    minStorageCycleDays,
    buildCost,
    paybackDays,
    productionFees,
    unlandedCount: Math.max(0, n - evalMap.size),
  };
}
