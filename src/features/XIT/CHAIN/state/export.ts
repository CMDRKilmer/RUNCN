import { configurableValue } from '@src/features/XIT/ACT/shared-types';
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

export const EXCHANGE_STATION_MAP: Readonly<Record<string, string>> = {
  AI1: 'Antares Station',
  CI1: 'Benten Station',
  IC1: 'Hortus Station',
  NC1: 'Moria Station',
  CI2: 'Arclight Station',
  NC2: 'Hubur Station',
};

export interface ChainBaseConstructionMaterialEntry {
  baseKey: string;
  baseLabel: string;
  planetId?: string;
  isRetrofit: boolean;
  hasEnv: boolean;
  /** Raw net construction materials (`build - reclaim`; retrofit bases may have negative surplus). */
  netMaterials: Readonly<Record<string, number>>;
}

export type ChainMaterialsActScope = 'all' | 'retrofit_only';

export interface AggregatedChainNetMaterials {
  materials: Record<string, number>;
  baseCount: number;
  retrofitBaseCount: number;
  newBaseCount: number;
  hasCrossBaseSurplus: boolean;
  missingEnvLabels: string[];
}

export interface BuildConstructionActPackageParams {
  packageName: string;
  exchange: string;
  useCXInv: boolean;
  materials: Readonly<Record<string, number>>;
  includeTransfer?: boolean;
}

const NET_MAT_EPS = 1e-6;
const DEFAULT_ACT_PACKAGE_NAME = 'GOUCAI CHAIN';
const RESERVED_ACT_LEADING_TOKENS = new Set(['gen', 'edit']);

function normalizeActNameTokens(raw: string): string {
  const tokens = raw
    .replace(/[_\s/\\:?*"<>|]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  while (tokens.length > 0 && RESERVED_ACT_LEADING_TOKENS.has(tokens[0].toLowerCase())) {
    tokens.shift();
  }
  return tokens.join(' ');
}

/**
 * Normalizes an ACT package name into space-separated tokens so `XIT ACT_<name>`
 * (`xit-commands.ts` splits on `/[_ ]+/g`, `ACT.vue` joins with spaces) round-trips
 * back to `pkg.global.name`, and never starts with reserved editor tokens (`GEN` / `EDIT`).
 */
export function sanitizeActPackageName(raw: string, fallback = DEFAULT_ACT_PACKAGE_NAME): string {
  return (
    normalizeActNameTokens(raw) || normalizeActNameTokens(fallback) || DEFAULT_ACT_PACKAGE_NAME
  );
}

/** Encodes an ACT package name into a `XIT ACT_...` command whose XIT split round-trips to `global.name`. */
export function formatActBufferCommand(packageName: string): string {
  return `XIT ACT_${sanitizeActPackageName(packageName).replace(/\s+/g, '_')}`;
}

/**
 * Extracts positive integer purchase quantities (`Math.ceil`) from a raw net-material bag
 * (`build - reclaim`), filtering out zero or reclaimed surplus (`<= 0`) entries.
 */
export function extractPositiveNetMaterials(
  net: Readonly<Record<string, number>> | undefined,
): Record<string, number> {
  const out: Record<string, number> = {};
  if (!net) {
    return out;
  }
  const entries = Object.entries(net)
    .filter(([, amount]) => Number.isFinite(amount) && amount > NET_MAT_EPS)
    .sort(([a], [b]) => a.localeCompare(b));
  for (const [ticker, amount] of entries) {
    out[ticker] = Math.max(1, Math.ceil(amount - NET_MAT_EPS));
  }
  return out;
}

/**
 * Aggregates net construction material demand across multiple bases.
 * - `scope: 'all'` includes both existing-site retrofit net demand and new-base build materials.
 * - `scope: 'retrofit_only'` includes only matched existing-site retrofit bases.
 * - `offsetAcrossBases: false` (default) sums per-base positive net demand (`sum_i max(0, net_i)`),
 *   matching PrUn logistics where reclaimed materials remain in each base's local storage.
 * - `offsetAcrossBases: true` offsets negative reclaimed surplus from one base against another
 *   base's demand (`max(0, sum_i net_i)`).
 */
export function aggregateChainNetConstructionMaterials(
  entries: readonly ChainBaseConstructionMaterialEntry[],
  options: { scope?: ChainMaterialsActScope; offsetAcrossBases?: boolean } = {},
): AggregatedChainNetMaterials {
  const scope = options.scope ?? 'all';
  const offsetAcrossBases = options.offsetAcrossBases === true;

  const scoped =
    scope === 'retrofit_only' ? entries.filter(entry => entry.isRetrofit) : [...entries];

  let retrofitBaseCount = 0;
  let newBaseCount = 0;
  const missingEnvLabels: string[] = [];
  const positiveTickers = new Set<string>();
  const negativeTickers = new Set<string>();

  for (const entry of scoped) {
    if (entry.isRetrofit) {
      retrofitBaseCount++;
    } else {
      newBaseCount++;
    }
    let hasPositive = false;
    for (const [ticker, amount] of Object.entries(entry.netMaterials)) {
      if (!Number.isFinite(amount)) {
        continue;
      }
      if (amount > NET_MAT_EPS) {
        hasPositive = true;
        positiveTickers.add(ticker);
      } else if (amount < -NET_MAT_EPS) {
        negativeTickers.add(ticker);
      }
    }
    if (!entry.hasEnv && hasPositive) {
      missingEnvLabels.push(
        entry.planetId ? `${entry.baseLabel} (${entry.planetId})` : entry.baseLabel,
      );
    }
  }

  let hasCrossBaseSurplus = false;
  for (const ticker of negativeTickers) {
    if (positiveTickers.has(ticker)) {
      hasCrossBaseSurplus = true;
      break;
    }
  }

  const summed: Record<string, number> = {};
  if (offsetAcrossBases) {
    for (const entry of scoped) {
      for (const [ticker, amount] of Object.entries(entry.netMaterials)) {
        if (!Number.isFinite(amount) || Math.abs(amount) <= NET_MAT_EPS) {
          continue;
        }
        summed[ticker] = (summed[ticker] ?? 0) + amount;
      }
    }
  } else {
    for (const entry of scoped) {
      const perBasePos = extractPositiveNetMaterials(entry.netMaterials);
      for (const [ticker, amount] of Object.entries(perBasePos)) {
        summed[ticker] = (summed[ticker] ?? 0) + amount;
      }
    }
  }

  return {
    materials: extractPositiveNetMaterials(summed),
    baseCount: scoped.length,
    retrofitBaseCount,
    newBaseCount,
    hasCrossBaseSurplus,
    missingEnvLabels,
  };
}

/** Builds a `UserData.ActionPackageData` for purchasing net construction materials on CX. */
export function buildConstructionActPackage(
  params: BuildConstructionActPackageParams,
): UserData.ActionPackageData {
  const packageName = sanitizeActPackageName(params.packageName);
  const exchange = params.exchange in EXCHANGE_STATION_MAP ? params.exchange : 'IC1';
  const station = EXCHANGE_STATION_MAP[exchange] ?? EXCHANGE_STATION_MAP.IC1;
  const groupName = 'Construction';
  const materials = extractPositiveNetMaterials(params.materials);

  const actions: UserData.ActionData[] = [
    {
      type: 'CX Buy',
      name: 'CX Buy',
      group: groupName,
      exchange,
      buyPartial: false,
      allowUnfilled: false,
      useCXInv: params.useCXInv,
    },
  ];
  if (params.includeTransfer !== false) {
    actions.push({
      type: 'MTRA',
      name: 'Transfer to Base',
      group: groupName,
      origin: `${station} Warehouse`,
      dest: configurableValue,
    });
  }

  return {
    global: { name: packageName },
    groups: [
      {
        type: 'Manual',
        name: groupName,
        materials,
      },
    ],
    actions,
  };
}
