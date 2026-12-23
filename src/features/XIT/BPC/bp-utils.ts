// 造船蓝图配件全市场比价工具。
//
// 读取玩家蓝图的物料清单（BOM），统计每种配件在各 CX 交易所的买入价，
// 给出「单交易所总价」「最优混合采购总价」。
//
// 价格源：仅使用玩家已打开过 CXOB 缓冲窗的实时订单簿（cxobStore），
// 取其最低卖一价（聚合该价位挂单量，遇到 MM 无限量订单即止）。
// 无实时盘的交易所直接显示「--」，不读 FIO（避免 15 分钟聚合价误导）。
//
// 币种按 1:1 比较，不做汇率换算（同 ARB 的约定）；各交易所总价仍以本币种展示。

import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { isFiniteOrder } from '@src/core/orders';

export interface BpcExchange {
  code: string;
  currency: string;
}

export interface BpcPricePoint {
  // 单价。
  price: number;
  // 该价位上的可买量（实时盘聚合挂单量）。
  amount: number;
  // 是否来自玩家已打开的实时订单簿。
  live: boolean;
}

export interface BpcComponent {
  ticker: string;
  name: string;
  // 蓝图需求量。
  amount: number;
  // 交易所代码 -> 价格点。无该交易所价格时不包含此 key。
  prices: Map<string, BpcPricePoint>;
  // 全市场最便宜的交易所。
  bestExchange?: string;
  bestPrice?: number;
  bestAmount?: number;
  bestLive: boolean;
}

export interface BpcExchangeTotal {
  code: string;
  currency: string;
  // 该交易所采购全部「有价」配件的总价（本币种）。
  total: number;
  // 该交易所无报价的配件数。
  missing: number;
  // 该交易所是否凑齐全部配件。
  complete: boolean;
}

export interface BpcTotals {
  exchanges: BpcExchangeTotal[];
  // 最便宜的单交易所（complete 优先，再比 total）。
  cheapestSingle?: BpcExchangeTotal;
  // 最优混合：每种配件都按全市场最低价采购，1:1 合计。
  mixedTotal: number;
  // 任意交易所都没有报价的配件数。
  mixedMissing: number;
}

// 把实时订单簿的卖单聚合为「价位 -> 总量」，遇到 MM 无限量订单即止
// （与 ARB levelsFromOrders 同约定）。
function aggregateSellLevels(orders: PrunApi.CXBrokerOrder[]): Map<number, number> {
  const totals = new Map<number, number>();
  for (const order of orders) {
    if (!isFiniteOrder(order)) {
      break;
    }
    const price = order.limit.amount;
    totals.set(price, (totals.get(price) ?? 0) + order.amount);
  }
  return totals;
}

// 读取某 (ticker, 交易所) 的买入价（我们可拿到的最便宜卖单）。
// 只看实时盘（玩家已打开的 CXOB）。无实时盘或实时盘全部卖单 amount<=0
// 时返回 undefined，由上层显示「--」。
// 注意：PrUn 在订单被全部买空后，可能仍把该订单以 amount=0 留在
// sellingOrders 里一段时间才清理。如果只看价位不看挂单量，会一直显示
// 「被买空」的那个价位与 0 数量，不再向上爬到下一档。这里跳过 amount<=0
// 的价位：实时盘无正挂单就视为无价格。
function readBuyPrice(ticker: string, exchange: BpcExchange): BpcPricePoint | undefined {
  const orderBook = cxobStore.getByTicker(`${ticker}.${exchange.code}`);
  if (orderBook === undefined) {
    return undefined;
  }
  const levels = aggregateSellLevels(orderBook.sellingOrders);
  let bestPrice = Infinity;
  let bestAmount = 0;
  for (const [price, amount] of levels) {
    if (amount <= 0) {
      continue;
    }
    if (price < bestPrice) {
      bestPrice = price;
      bestAmount = amount;
    }
  }
  if (bestPrice === Infinity) {
    return undefined;
  }
  return { price: bestPrice, amount: bestAmount, live: true };
}

// 把蓝图 BOM 聚合为按 ticker 合计的需求数（防御性处理同 ticker 多条目）。
export interface BpcMaterialNeed {
  ticker: string;
  name: string;
  amount: number;
}

export function collectBlueprintNeeds(blueprint?: PrunApi.Blueprint): BpcMaterialNeed[] {
  if (!blueprint) {
    return [];
  }
  const quantities = blueprint.billOfMaterial?.quantities ?? [];
  if (quantities.length === 0) {
    return [];
  }
  const byTicker = new Map<string, BpcMaterialNeed>();
  for (const item of quantities) {
    const ticker = item.material?.ticker;
    if (!ticker) {
      continue;
    }
    const amount = item.amount ?? 0;
    const existing = byTicker.get(ticker);
    if (existing) {
      existing.amount += amount;
    } else {
      byTicker.set(ticker, { ticker, name: item.material?.name ?? ticker, amount });
    }
  }
  return Array.from(byTicker.values());
}

export interface BpcUpgradeNeed extends BpcMaterialNeed {
  originAmount: number;
  targetAmount: number;
}

// 升级材料按旧/新蓝图 BOM 的逐物料正差额计算：
//   need = max(target - origin, 0)
// 只返回需要补的正差额；旧物料不返还，不能抵扣其他物料。
// 任一蓝图缺失时返回空数组，避免把未知旧蓝图误当成空 BOM 导致全量采购。
export function diffBlueprintNeeds(
  origin?: PrunApi.Blueprint,
  target?: PrunApi.Blueprint,
): BpcUpgradeNeed[] {
  if (!origin || !target) {
    return [];
  }
  const originNeeds = new Map(collectBlueprintNeeds(origin).map(x => [x.ticker, x]));
  const targetNeeds = collectBlueprintNeeds(target);
  const rows: BpcUpgradeNeed[] = [];
  // 仅按目标蓝图顺序遍历，并跳过非有限数值 / 负旧用量引发的异常行。
  for (const newItem of targetNeeds) {
    const rawOriginAmount = originNeeds.get(newItem.ticker)?.amount ?? 0;
    const targetAmount = newItem.amount;
    if (!Number.isFinite(targetAmount) || !Number.isFinite(rawOriginAmount)) {
      continue;
    }
    const originAmount = Math.max(rawOriginAmount, 0);
    const amount = targetAmount - originAmount;
    if (amount <= 0) {
      continue;
    }
    rows.push({
      ticker: newItem.ticker,
      name: newItem.name,
      originAmount,
      targetAmount,
      amount,
    });
  }
  return rows;
}

export interface BpcEmptyMessageContext {
  isUpgrade: boolean;
  needsCount: number;
  allCoveredByInventory: boolean;
  transferToShip: boolean;
  shipsFetched?: boolean;
  hasShips?: boolean;
  hasSelectedShip?: boolean;
  hasOriginBlueprint?: boolean;
  hasTargetBlueprint?: boolean;
  sameBlueprint?: boolean;
}

export function getBpcEmptyMessage(ctx: BpcEmptyMessageContext): string {
  const subject = ctx.isUpgrade ? '需补物料' : '配件';
  if (ctx.needsCount === 0) {
    if (ctx.isUpgrade) {
      if (!ctx.hasShips) {
        return ctx.shipsFetched ? '当前没有可用舰船。' : '舰船数据尚未加载，请稍候。';
      }
      if (!ctx.hasSelectedShip) {
        return '请先选择现有舰船。';
      }
      if (!ctx.hasOriginBlueprint) {
        return '无法读取现有舰船当前蓝图的物料清单，暂不能计算升级差额。';
      }
      if (!ctx.hasTargetBlueprint) {
        return '请先选择新蓝图。';
      }
      if (ctx.sameBlueprint) {
        return '现有舰船与新蓝图没有需要补的物料（物料清单一致）。';
      }
      return '新蓝图相对现有舰船没有需要补的物料。';
    }
    return '该蓝图暂无物料清单。';
  }
  if (ctx.allCoveredByInventory) {
    return ctx.transferToShip
      ? `全部${subject}已由 CX 仓库满足，可生成搬运包。`
      : `全部${subject}已由 CX 仓库满足，无需采购；勾选「转移到飞船」可生成搬运包。`;
  }
  return `没有匹配的${subject}。`;
}

// 仅保留 ASCII 字母 / 数字 / hyphen（兼容 BP-DHEZ-4037 与舰船注册号），
// 避免 PrUn XIT 参数解析失败；连续符号与空白折叠为单个空格。
export function sanitizeBpcAsciiName(raw?: string): string {
  return (raw ?? '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[^A-Za-z0-9-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface BpcActPackageNameOptions {
  blueprintNaturalId?: string;
  blueprintName?: string;
  isUpgrade: boolean;
  transferOnly: boolean;
  originShipRegistration?: string;
}

// 生成 BPC ACT 包名：
// - 造船采购：`<bpId> [asciiName] <Buy|Move>`
// - 升级采购：`<bpId> [asciiName] [originShipReg] <Upgrade|UpgradeMove>`
// 升级模式附加来源舰船注册号，避免多艘船升级到同一目标蓝图时相互覆盖。
export function buildBpcActPackageName(options: BpcActPackageNameOptions): string {
  const bpId = sanitizeBpcAsciiName(options.blueprintNaturalId) || 'Blueprint';
  const asciiName = sanitizeBpcAsciiName(options.blueprintName);
  const shipReg = options.isUpgrade ? sanitizeBpcAsciiName(options.originShipRegistration) : '';
  const suffix = options.isUpgrade
    ? options.transferOnly
      ? 'UpgradeMove'
      : 'Upgrade'
    : options.transferOnly
      ? 'Move'
      : 'Buy';
  return [bpId, asciiName, shipReg, suffix].filter(Boolean).join(' ');
}

// 计算每种配件在各交易所的买入价及全市场最优价。
export function computeComponents(
  needs: BpcMaterialNeed[],
  exchanges: BpcExchange[],
): BpcComponent[] {
  return needs.map(need => {
    const prices = new Map<string, BpcPricePoint>();
    let bestExchange: string | undefined;
    let bestPrice: number | undefined;
    let bestAmount: number | undefined;
    let bestLive = false;
    for (const exchange of exchanges) {
      const point = readBuyPrice(need.ticker, exchange);
      if (!point) {
        continue;
      }
      prices.set(exchange.code, point);
      if (bestPrice === undefined || point.price < bestPrice) {
        bestPrice = point.price;
        bestExchange = exchange.code;
        bestAmount = point.amount;
        bestLive = point.live;
      }
    }
    return {
      ticker: need.ticker,
      name: need.name,
      amount: need.amount,
      prices,
      bestExchange,
      bestPrice,
      bestAmount,
      bestLive,
    };
  });
}

// 计算各交易所总价、最便宜单交易所、最优混合总价。
// 若传入 selectedTickers，只计算被选中配件的合计。
// 若传入 amountByExchange（交易所 code → 物料 ticker → 该市场的实际采购量），
// 每张卡片用自己的数量算总额：同一物料在不同市场的仓库库存不同，抵扣后的采购量
// 也不同，复用同一个数量会让库存充足的市场漏算该物料、虚假地变成最便宜
// （PR #60 审查）。
export function computeTotals(
  components: BpcComponent[],
  exchanges: BpcExchange[],
  selectedTickers?: Set<string>,
  amountByExchange?: ReadonlyMap<string, ReadonlyMap<string, number>>,
): BpcTotals {
  const selected = selectedTickers
    ? components.filter(c => selectedTickers.has(c.ticker))
    : components;

  const exchangeTotals: BpcExchangeTotal[] = exchanges.map(exchange => {
    let total = 0;
    let missing = 0;
    const perTicker = amountByExchange?.get(exchange.code);
    for (const component of selected) {
      // 该市场这件不用买（库存已覆盖 / 不需要运到基地）：既不计价也不算缺报价，
      // 否则会把这个市场误判成「不完整」而排除在 cheapestSingle 之外。
      const amount =
        perTicker === undefined ? component.amount : (perTicker.get(component.ticker) ?? 0);
      if (amount <= 0) {
        continue;
      }
      const point = component.prices.get(exchange.code);
      if (point === undefined || point === null) {
        missing++;
        continue;
      }
      total += point.price * amount;
    }
    return {
      code: exchange.code,
      currency: exchange.currency,
      total,
      missing,
      complete: missing === 0,
    };
  });

  let cheapestSingle: BpcExchangeTotal | undefined;
  for (const et of exchangeTotals) {
    if (!et.complete) {
      continue;
    }
    if (!cheapestSingle || et.total < cheapestSingle.total) {
      cheapestSingle = et;
    }
  }

  let mixedTotal = 0;
  let mixedMissing = 0;
  for (const component of selected) {
    if (component.bestPrice === undefined || component.bestPrice === null) {
      mixedMissing++;
      continue;
    }
    mixedTotal += component.bestPrice * component.amount;
  }

  return { exchanges: exchangeTotals, cheapestSingle, mixedTotal, mixedMissing };
}
