import { act } from '@src/features/XIT/ACT/act-registry';
import { fixed0, fixed01, fixed02 } from '@src/utils/format';
import { fillAmount } from '@src/features/XIT/ACT/actions/cx-buy/utils';
import { storagesStore } from '@src/infrastructure/prun-api/data/storage';
import { exchangesStore } from '@src/infrastructure/prun-api/data/exchanges';
import { warehousesStore } from '@src/infrastructure/prun-api/data/warehouses';
import { materialsStore } from '@src/infrastructure/prun-api/data/materials';
import { AssertFn } from '@src/features/XIT/ACT/shared-types';
import { cxStore } from '@src/infrastructure/fio/cx';
import {
  ComexOrderUnconfirmedError,
  socketGetBrokerData,
  socketPlaceComexOrder,
} from '@src/infrastructure/prun-api/comex-socket';

export const STORAGE_UPDATE_TIMEOUT_MS = 5000;

export function waitForStorageUpdate(
  condition: () => boolean,
  isCancelled: () => boolean = () => false,
  timeoutMs = STORAGE_UPDATE_TIMEOUT_MS,
): Promise<boolean> {
  if (condition()) {
    return Promise.resolve(true);
  }
  if (isCancelled()) {
    return Promise.resolve(false);
  }
  return new Promise<boolean>(resolve => {
    let settled = false;
    const finish = (result: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      stopWatch();
      resolve(result);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    const stopWatch = watch(
      () => condition() || isCancelled(),
      done => {
        if (done) {
          finish(condition());
        }
      },
    );
  });
}

interface Data {
  exchange: string;
  ticker: string;
  amount: number;
  priceLimit: number;
  buyPartial: boolean;
  allowUnfilled: boolean;
  skipMissing?: boolean;
  /** 并行组标识：自动模式下同一组的连续步骤并发执行（多窗口同时购买）。 */
  parallelGroup?: string;
}

type ResolvedBuyOrder =
  | {
      status: 'ok';
      orderAmount: number;
      orderPrice: number;
      amountToFill: number;
      warning?: string;
    }
  | { status: 'skip'; warning?: string }
  | { status: 'fail'; message: string };

function resolveBuyOrder(
  cxTicker: string,
  data: Data,
  orderBook?: PrunApi.CXBroker,
): ResolvedBuyOrder {
  const { amount, ticker, exchange, priceLimit } = data;
  const filled = fillAmount(cxTicker, amount, priceLimit, orderBook);
  if (!filled) {
    return { status: 'fail', message: `无法获取 ${cxTicker} 订单簿数据` };
  }

  let warning: string | undefined;
  if (filled.amount < amount && !data.allowUnfilled) {
    if (data.skipMissing) {
      return {
        status: 'skip',
        warning: `${exchange} 上没有足够的材料购买 ${fixed0(amount)} ${ticker}，跳过该操作`,
      };
    }
    if (!data.buyPartial) {
      let message = `${exchange} 上没有足够的材料购买 ${fixed0(amount)} ${ticker}`;
      if (isFinite(priceLimit)) {
        message += ` with price limit ${fixed02(priceLimit)}/u`;
      }
      return { status: 'fail', message };
    }

    const leftover = amount - filled.amount;
    let message =
      `${fixed0(leftover)} ${ticker} 将不会在 ${exchange} 上购买 ` +
      `（${fixed0(filled.amount)}/${fixed0(amount)} 可用`;
    if (isFinite(priceLimit)) {
      message += ` with price limit ${fixed02(priceLimit)}/u`;
    }
    message += ')';
    if (filled.amount === 0) {
      return { status: 'skip', warning: message };
    }
    warning = message;
  }

  if (data.allowUnfilled) {
    if (!isFinite(data.priceLimit) || data.priceLimit <= 0) {
      return {
        status: 'fail',
        message: `${ticker} 启用了「允许未满足」但未设置有效价格限制，无法确定投标价格`,
      };
    }
    return {
      status: 'ok',
      orderAmount: data.amount,
      orderPrice: data.priceLimit,
      amountToFill: filled.amount,
      warning,
    };
  }

  if (!isFinite(filled.priceLimit) || filled.priceLimit <= 0) {
    return {
      status: 'fail',
      message: `${cxTicker} 无法确定有效的下单价格`,
    };
  }

  return {
    status: 'ok',
    orderAmount: filled.amount,
    orderPrice: filled.priceLimit,
    amountToFill: filled.amount,
    warning,
  };
}

function getHistoricalComparison(
  ticker: string,
  exchange: string,
  priceLimit?: number,
): string | undefined {
  if (!cxStore.fetched) {
    return undefined;
  }
  const info = cxStore.prices.get(exchange)?.get(ticker);
  if (!info) {
    return undefined;
  }
  const vwap7D = info.VWAP7D ?? null;
  const vwap30D = info.VWAP30D ?? null;
  if (vwap7D === null && vwap30D === null) {
    return undefined;
  }

  // Calculate the effective price the buy would execute at (priceLimit if set, else best ask).
  const effective = priceLimit ?? info.Ask ?? null;
  const deviation7D = computeDeviation(effective, vwap7D);
  const deviation30D = computeDeviation(effective, vwap30D);

  const parts: string[] = [];
  if (vwap7D !== null) {
    parts.push(`7D均价 ${fixed02(vwap7D)}${deviation7D ? ` (${deviation7D})` : ''}`);
  }
  if (vwap30D !== null) {
    parts.push(`30D均价 ${fixed02(vwap30D)}${deviation30D ? ` (${deviation30D})` : ''}`);
  }
  return parts.join(' | ');
}

function computeDeviation(current: number | null, average: number | null) {
  if (current === null || average === null) {
    return undefined;
  }
  if (average === 0) {
    return undefined;
  }
  const d = (current - average) / average;
  if (Math.abs(d) < 0.0005) {
    return undefined;
  }
  const sign = d > 0 ? '+' : '';
  return `${sign}${fixed01(d * 100)}%`;
}

export const CXPO_BUY = act.addActionStep<Data>({
  type: 'CXPO_BUY',
  preProcessData: data => ({ ...data, ticker: data.ticker.toUpperCase() }),
  description: (data, getOrderBook) => {
    const { ticker, exchange } = data;
    const cxTicker = `${ticker}.${exchange}`;
    const filled = fillAmount(cxTicker, data.amount, data.priceLimit, getOrderBook?.(cxTicker));
    const amount = filled?.amount ?? data.amount;
    const priceLimit = filled?.priceLimit ?? data.priceLimit;
    const allowUnfilled = data.allowUnfilled ?? false;
    const willFillCompletely = filled && filled.amount === data.amount;

    if (!willFillCompletely && allowUnfilled) {
      let description = `在 ${exchange} 上投标 ${fixed0(data.amount)} ${ticker}`;
      // 投标价是 data.priceLimit（与 execute 一致），而非成交价 filled.priceLimit，
      // 否则会展示一个比实际投标价更低的「总费用」误导用户。
      if (isFinite(data.priceLimit)) {
        description += `，价格 ${fixed02(data.priceLimit)}`;
        description += `（总费用 ${fixed0(data.amount * data.priceLimit)}）`;
      }
      const comparison = getHistoricalComparison(
        ticker,
        exchange,
        isFinite(data.priceLimit) ? data.priceLimit : undefined,
      );
      if (comparison) {
        description += ` [${comparison}]`;
      }
      return description;
    }

    let description = `在 ${exchange} 上购买 ${fixed0(amount)} ${ticker}`;
    if (allowUnfilled) {
      // 委托限价口径与 execute 及偏离计算一致（allowUnfilled 下实际以 data.priceLimit 挂单）。
      if (isFinite(data.priceLimit)) {
        description += `，价格限制 ${fixed02(data.priceLimit)}`;
        description += `（总费用 ${fixed0(data.amount * data.priceLimit)}）`;
      }
    } else {
      if (isFinite(priceLimit)) {
        description += `，价格限制 ${fixed02(priceLimit)}`;
      }
      if (filled) {
        description += `（总费用 ${fixed0(filled.cost)}）`;
      } else {
        description += '（暂无价格数据）';
      }
    }
    // 与预览排序口径一致：allowUnfilled 时按委托限价比较，否则仅在有实际成交时按盘口价比较（零成交回退缓存 Ask）。
    const comparisonPrice = allowUnfilled
      ? isFinite(data.priceLimit)
        ? data.priceLimit
        : undefined
      : filled && filled.amount > 0 && isFinite(filled.priceLimit)
        ? filled.priceLimit
        : undefined;
    const comparison = getHistoricalComparison(ticker, exchange, comparisonPrice);
    if (comparison) {
      description += ` [${comparison}]`;
    }
    return description;
  },
  cost: (data, getOrderBook) => {
    const cxTicker = `${data.ticker}.${data.exchange}`;
    return fillAmount(cxTicker, data.amount, data.priceLimit, getOrderBook?.(cxTicker))?.cost;
  },
  weight: data => {
    const material = materialsStore.getByTicker(data.ticker);
    return material ? material.weight * data.amount : undefined;
  },
  volume: data => {
    const material = materialsStore.getByTicker(data.ticker);
    return material ? material.volume * data.amount : undefined;
  },
  execute: async ctx => {
    const { data, log, setStatus, waitAct, complete, skip, fail } = ctx;
    const assert: AssertFn = ctx.assert;
    const { amount, ticker, exchange } = data;
    const cxTicker = `${ticker}.${exchange}`;
    const exchangeInfo = exchangesStore.getByCode(exchange);
    assert(exchangeInfo, `Exchange ${exchange} not found`);
    const cxWarehouse = computed(() => {
      const naturalId = exchangesStore.getNaturalIdFromCode(exchange);
      const warehouse = warehousesStore.getByEntityNaturalId(naturalId);
      return storagesStore.getById(warehouse?.storeId);
    });
    assert(cxWarehouse.value, `CX warehouse not found for ${exchange}`);
    const storeId = cxWarehouse.value.id;

    if (amount <= 0) {
      log.warning(`${ticker} 未购买（目标数量为 0）`);
      skip();
      return;
    }

    const material = materialsStore.getByTicker(ticker);
    assert(material, `Unknown material ${ticker}`);

    const canFitWeight =
      material.weight * amount <= cxWarehouse.value.weightCapacity - cxWarehouse.value.weightLoad;
    const canFitVolume =
      material.volume * amount <= cxWarehouse.value.volumeCapacity - cxWarehouse.value.volumeLoad;
    assert(
      canFitWeight && canFitVolume,
      `Cannot not buy ${fixed0(amount)} ${ticker} (will not fit in the warehouse)`,
    );

    let preCheckBroker: PrunApi.CXBroker;
    setStatus(`正在获取 ${cxTicker} 订单簿...`);
    try {
      preCheckBroker = await socketGetBrokerData(cxTicker);
    } catch (e: unknown) {
      if (ctx.isCancelled()) {
        return;
      }
      fail(`${cxTicker} 获取订单簿失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (ctx.isCancelled()) {
      return;
    }

    // 确认前先校验当前盘口是否可买，避免将必然跳过/失败的步骤抛给用户确认。
    const preCheck = resolveBuyOrder(cxTicker, data, preCheckBroker);
    if (preCheck.status === 'fail') {
      fail(preCheck.message);
      return;
    }
    if (preCheck.status === 'skip') {
      if (preCheck.warning) {
        log.warning(preCheck.warning);
      }
      skip();
      return;
    }

    await waitAct();
    if (ctx.isCancelled()) {
      return;
    }

    // 确认后重新拉取订单簿，避免等待确认期间盘口变动导致按旧盘口计算下单参数。
    let freshBroker: PrunApi.CXBroker;
    setStatus(`正在刷新 ${cxTicker} 订单簿...`);
    try {
      freshBroker = await socketGetBrokerData(cxTicker);
    } catch (e: unknown) {
      if (ctx.isCancelled()) {
        return;
      }
      fail(`${cxTicker} 获取订单簿失败：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (ctx.isCancelled()) {
      return;
    }

    const order = resolveBuyOrder(cxTicker, data, freshBroker);
    if (order.status === 'fail') {
      fail(order.message);
      return;
    }
    if (order.status === 'skip') {
      if (order.warning) {
        log.warning(order.warning);
      }
      skip();
      return;
    }
    if (order.warning) {
      log.warning(order.warning);
    }

    // 在提交买单之前按最新盘口缓存描述，因为下单后订单簿数据会发生变化。
    ctx.cacheDescription();

    const warehouseAmount = computed(() => {
      return (
        cxWarehouse.value?.items
          .map(x => x.quantity ?? undefined)
          .filter(x => x !== undefined)
          .find(x => x.material.ticker === ticker)?.amount ?? 0
      );
    });
    const currentAmount = warehouseAmount.value;
    const shouldWaitForUpdate = order.amountToFill > 0;

    setStatus(`正在提交 ${ticker} 买单...`);
    try {
      await socketPlaceComexOrder({
        comExId: exchangeInfo.id,
        materialId: material.id,
        type: 'BUYING',
        amount: order.orderAmount,
        price: order.orderPrice,
        currency: exchangeInfo.currency.code,
        currencyDecimals: exchangeInfo.currency.decimals,
        storeId,
      });
    } catch (e: unknown) {
      const isUnconfirmed = e instanceof ComexOrderUnconfirmedError;
      const reason = e instanceof Error ? e.message : String(e);
      if (ctx.isCancelled()) {
        if (isUnconfirmed) {
          log.warning(`${ticker} ${reason}`);
        }
        return;
      }
      fail(isUnconfirmed ? `${ticker} ${reason}` : `${ticker} 购买失败：${reason}`);
      return;
    }
    if (ctx.isCancelled()) {
      return;
    }

    if (shouldWaitForUpdate) {
      setStatus('等待存储更新...');
      const updated = await waitForStorageUpdate(
        () => warehouseAmount.value !== currentAmount,
        () => ctx.isCancelled(),
        STORAGE_UPDATE_TIMEOUT_MS,
      );
      if (ctx.isCancelled()) {
        return;
      }
      if (!updated) {
        log.warning(`${ticker} 买单已提交，但仓库数量未在预期时间内变化（可能未立即成交）`);
      }
    } else {
      setStatus('买单已创建');
    }

    complete();
  },
});
