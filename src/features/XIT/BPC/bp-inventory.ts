// BPC / BMAT 共用的 CX 仓库库存抵扣。
//
// 只读取游戏推送的本地 store（与 XIT CBUY 同源），不发起任何网络请求：
//   交易所代码 -> 交易所站点 naturalId -> 玩家仓库 -> WAREHOUSE_STORE 内的物料数量。
// 四家 CX 仓库按顺序汇总抵扣，同一配件分散在多家仓库也算已满足。

import {
  getExchangeWarehouseInventory,
  isCbuyInventoryReady,
  type CbuyInventory,
} from '@src/features/XIT/CART/cbuy-inventory';

export interface CxInventoryDeduction {
  ticker: string;
  // 蓝图 / 基地计划的原始需求。
  gross: number;
  // 各交易所仓库的实际抵扣量（只列出抵扣量 > 0 的市场）。
  byExchange: { code: string; amount: number }[];
  // 仓库抵扣总量。
  deducted: number;
  // 抵扣后仍需采购的数量。
  remaining: number;
}

export function collectCxInventories(
  exchangeCodes: readonly string[],
): Record<string, CbuyInventory> {
  const result: Record<string, CbuyInventory> = {};
  for (const code of exchangeCodes) {
    result[code] = getExchangeWarehouseInventory(code);
  }
  return result;
}

// 三个 store 未就绪时不能把「还没有数据」当成「仓库没有库存」。
export function isCxInventoryReady(): boolean {
  return isCbuyInventoryReady();
}

// 按 exchangeCodes 的给出顺序依次扣减，保证同样的库存每次分配到同一个市场。
export function deductCxInventory(
  needs: ReadonlyArray<{ ticker: string; amount: number }>,
  inventories: Record<string, CbuyInventory>,
): Map<string, CxInventoryDeduction> {
  const deductions = new Map<string, CxInventoryDeduction>();
  for (const need of needs) {
    const gross = Number.isFinite(need.amount) ? Math.max(0, Math.ceil(need.amount)) : 0;
    let remaining = gross;
    const byExchange: CxInventoryDeduction['byExchange'] = [];
    for (const [code, inventory] of Object.entries(inventories)) {
      if (remaining <= 0) {
        break;
      }
      const stock = Math.max(0, inventory[need.ticker] ?? 0);
      if (stock <= 0) {
        continue;
      }
      const amount = Math.min(remaining, stock);
      byExchange.push({ code, amount });
      remaining -= amount;
    }
    deductions.set(need.ticker, {
      ticker: need.ticker,
      gross,
      byExchange,
      deducted: gross - remaining,
      remaining,
    });
  }
  return deductions;
}

// 把需求替换为抵扣后的剩余量，并丢弃已完全满足的条目。
export function applyCxDeduction<T extends { ticker: string; amount: number }>(
  needs: readonly T[],
  deductions: ReadonlyMap<string, CxInventoryDeduction>,
): T[] {
  const result: T[] = [];
  for (const need of needs) {
    const remaining = deductions.get(need.ticker)?.remaining ?? need.amount;
    if (remaining > 0) {
      result.push({ ...need, amount: remaining });
    }
  }
  return result;
}
