import type { FioRecipe } from '@src/features/XIT/PLAN/fio-buildings';
import { getPlanetRecipes, type PlanetEnvironment } from '@src/features/XIT/PLAN/plan-planet';
import { calcRequiredPermits } from '@src/features/XIT/PLAN/plan-production';
import type { PlannedBuilding } from '@src/features/XIT/PLAN/tile-state';
import { computeGroupRecipeRatios } from '../solver/queue-quantizer';
import {
  DEFAULT_CHAIN_QUEUE_SLOTS,
  type ChainFlowEntry,
  type ChainPlannedBase,
} from '../domain/types';

export interface BuildBasePlanExportParams {
  base: ChainPlannedBase;
  planName: string;
  exchange: string;
  planetId?: string;
  planetEnv?: PlanetEnvironment;
  corporateHq?: boolean;
  queueSlots?: number;
}

export interface CbuyQuoteItem {
  ticker: string;
  name: string;
  amount: number;
}

export interface CbuyQuotePayload {
  ticker: string;
  items: CbuyQuoteItem[];
}

const EPS = 1e-8;

/** Exports a planned chain base to `UserData.BasePlan` for BPLAN / JH / BMAT workflows. */
export function buildBasePlanForExport(params: BuildBasePlanExportParams): UserData.BasePlan {
  const {
    base,
    planName,
    exchange,
    planetId = '',
    planetEnv,
    corporateHq = false,
    queueSlots = DEFAULT_CHAIN_QUEUE_SLOTS,
  } = params;
  const idxOf = (
    opt: { isExtraction: boolean; recipeIdx: number; outputTicker: string },
    recipes: FioRecipe[],
  ) => {
    const idx = opt.isExtraction
      ? recipes.findIndex(r => r.Outputs.some(o => o.CommodityTicker === opt.outputTicker))
      : opt.recipeIdx;
    if (idx < 0 || idx >= recipes.length) {
      throw new Error(
        `无法导出配方 ${opt.outputTicker}（星球 ${planetId || '未选择'}）：缺少对应配方数据。`,
      );
    }
    return idx;
  };

  const buildings: PlannedBuilding[] = [
    { ticker: 'CM', count: 1, recipes: [] },
    ...base.production
      .filter(g => g.count > 0)
      .flatMap(g => {
        const recipes = getPlanetRecipes(g.building, planetEnv);
        const active = g.lines.filter(l => l.dailyBatches > 1e-6);
        if (active.length === 0) {
          return [];
        }
        const ratios = active.length > 1 ? computeGroupRecipeRatios(active, queueSlots) : [1];
        return [
          {
            ticker: g.building.Ticker,
            count: g.count,
            recipes: active.map((line, i) => ({
              recipeIdx: idxOf(line.option, recipes),
              count: ratios[i] ?? 1,
            })),
          },
        ];
      }),
    ...base.housing.map(h => ({ ticker: h.ticker, count: h.count, recipes: [] })),
    ...(base.stoCount > 0 ? [{ ticker: 'STO', count: base.stoCount, recipes: [] }] : []),
  ];

  return {
    id: crypto.randomUUID(),
    name: planName,
    savedAt: Date.now(),
    planet: planetId,
    permits: calcRequiredPermits(base.area),
    exchange,
    buildings,
    experts: { ...base.experts },
    cogcIndustry: base.cogcIndustry,
    corporateHq,
    customInputPrices: {},
    customOutputPrices: {},
    customWfPrices: {},
  };
}

/**
 * Pure helper aggregating net material purchases and workforce consumables into
 * rounded multi-day CBUY shopping list items.
 */
export function buildCbuyQuoteItems(
  netPurchases: readonly Pick<ChainFlowEntry, 'ticker' | 'dailyAmount'>[],
  workforcePurchases: readonly Pick<ChainFlowEntry, 'ticker' | 'dailyAmount'>[],
  days: number,
): CbuyQuoteItem[] {
  if (!Number.isFinite(days) || days <= 0) {
    return [];
  }
  const totals = new Map<string, number>();
  for (const entry of [...netPurchases, ...workforcePurchases]) {
    if (!entry.ticker || !Number.isFinite(entry.dailyAmount) || entry.dailyAmount <= EPS) {
      continue;
    }
    totals.set(entry.ticker, (totals.get(entry.ticker) ?? 0) + entry.dailyAmount * days);
  }
  const items: CbuyQuoteItem[] = [];
  for (const [ticker, amount] of totals) {
    if (amount > EPS) {
      items.push({ ticker, name: ticker, amount: Math.max(1, Math.ceil(amount)) });
    }
  }
  return items;
}

/**
 * Computes a deterministic short ASCII fingerprint (FNV-1a 32-bit, base36) for CBUY quote
 * deduplication so plans with the same target and horizon do not overwrite each other's ACT packs.
 */
export function hashCbuyQuote(
  items: readonly Pick<CbuyQuoteItem, 'ticker' | 'amount'>[],
  tag: string,
  days: number,
): string {
  const sig = `${tag}|${days}|${items
    .map(item => `${item.ticker}:${item.amount}`)
    .sort()
    .join(',')}`;
  let h = 2166136261;
  for (let i = 0; i < sig.length; i++) {
    h = Math.imul(h ^ sig.charCodeAt(i), 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 6).toUpperCase();
}

/** Builds a ready-to-dispatch CBUY recipe quote payload, or `undefined` when nothing needs buying. */
export function buildCbuyQuotePayload(
  netPurchases: readonly Pick<ChainFlowEntry, 'ticker' | 'dailyAmount'>[],
  workforcePurchases: readonly Pick<ChainFlowEntry, 'ticker' | 'dailyAmount'>[],
  tag: string,
  days: number,
): CbuyQuotePayload | undefined {
  const items = buildCbuyQuoteItems(netPurchases, workforcePurchases, days);
  if (items.length === 0) {
    return undefined;
  }
  const fingerprint = hashCbuyQuote(items, tag, days);
  return {
    ticker: `${tag}×${days}d ${fingerprint}`,
    items,
  };
}
