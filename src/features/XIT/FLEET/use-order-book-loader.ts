import { computed, onScopeDispose, shallowRef, watch } from 'vue';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';
import { companyContextId, userContextIds } from '@src/infrastructure/prun-api/data/user-data';
import { context as urlContext } from '@src/infrastructure/prun-api/data/screens';

export const ORDER_BOOK_TIMEOUT_MS = 5000;
export const ORDER_BOOK_CONCURRENCY = 6;

export interface OrderBookLoaderOptions {
  /** Whether one-shot auto-fetching is active (e.g. `chainTab === 'plan'`). */
  active: () => boolean;
  /** Deduplicated `TICKER.EXCHANGE` keys needed for the current plan. */
  keys: () => readonly string[];
  /** Plan scope key (e.g. group/ship selection); changing it clears failure marks and re-syncs once. */
  resetKey: () => string;
  /** Defaults to `cxobStore.resetVersion.value`; bumped on every `CLIENT_CONNECTION_OPENED` wipe. */
  storeResetVersion?: () => number;
  /** Defaults to `cxobStore.getByTicker`. */
  getOrderBook?: (key: string) => unknown;
  /** Defaults to `socketGetBrokerData`. */
  fetchOrderBook?: (key: string, timeoutMs: number) => Promise<unknown>;
  /** Defaults to `companyContextId.value`. */
  companyContextId?: () => string | undefined;
  /** Defaults to the same own-context check as `prun-api-listener.ts`. */
  isOwnContext?: () => boolean;
}

function defaultIsOwnContext() {
  const activeUrlContext = urlContext.value;
  return (
    !activeUrlContext ||
    !companyContextId.value ||
    activeUrlContext === companyContextId.value ||
    userContextIds.value.has(activeUrlContext)
  );
}

/**
 * 航线规划「规划中」页签打开或切换计划时，一次性自动拉取采购清单缺失的 CX 订单簿
 * （并发上限 6、单次超时 5s）——服务端通信玩家点击规则里批准的例外（PR #244 许可例外）。
 *
 * 不做后台定时重试，也不在断线重连清空 cxobStore 后自动重拉；
 * 请求失败或重连清空后，由用户显式点击「重试」按钮（或重新切入页签 / 切换计划）再拉取。
 */
export function useOrderBookLoader(options: OrderBookLoaderOptions) {
  const getStoreResetVersion = options.storeResetVersion ?? (() => cxobStore.resetVersion.value);
  const getOrderBook = options.getOrderBook ?? (key => cxobStore.getByTicker(key));
  const fetchOrderBook = options.fetchOrderBook ?? socketGetBrokerData;
  const getCompanyContextId = options.companyContextId ?? (() => companyContextId.value);
  const getIsOwnContext = options.isOwnContext ?? defaultIsOwnContext;

  const inFlightEpochs = new Map<string, number>();
  const activeOrderBookKeys = shallowRef(new Set<string>());
  const failedOrderBookKeys = shallowRef(new Set<string>());

  let orderBookQueue: string[] = [];
  let activeOrderBookWorkers = 0;
  let requestEpoch = 0;
  let pausedAfterWipe = false;
  let disposed = false;
  let lastKnownCompanyContextId: string | undefined;

  const requiredKeySet = computed(() => new Set(options.keys()));

  function canFetchNow() {
    return !disposed && options.active() && Boolean(getCompanyContextId()) && getIsOwnContext();
  }

  const canFetchOrderBooks = computed(() => canFetchNow());

  function syncActiveOrderBookKeys() {
    if (orderBookQueue.length === 0 && inFlightEpochs.size === 0) {
      if (activeOrderBookKeys.value.size > 0) {
        activeOrderBookKeys.value = new Set();
      }
      return;
    }
    activeOrderBookKeys.value = new Set([...orderBookQueue, ...inFlightEpochs.keys()]);
  }

  function setOrderBookFailed(key: string, failed: boolean) {
    const current = failedOrderBookKeys.value;
    if (failed === current.has(key)) {
      return;
    }
    const next = new Set(current);
    if (failed) {
      next.add(key);
    } else {
      next.delete(key);
    }
    failedOrderBookKeys.value = next;
  }

  function clearFailedOrderBooks(keys?: readonly string[]) {
    const current = failedOrderBookKeys.value;
    if (current.size === 0) {
      return;
    }
    if (!keys) {
      failedOrderBookKeys.value = new Set();
      return;
    }
    let changed = false;
    const next = new Set(current);
    for (const key of keys) {
      if (next.delete(key)) {
        changed = true;
      }
    }
    if (changed) {
      failedOrderBookKeys.value = next;
    }
  }

  function pumpOrderBookQueue() {
    while (
      canFetchNow() &&
      !pausedAfterWipe &&
      activeOrderBookWorkers < ORDER_BOOK_CONCURRENCY &&
      orderBookQueue.length > 0
    ) {
      activeOrderBookWorkers++;
      void (async () => {
        try {
          while (canFetchNow() && !pausedAfterWipe) {
            const key = orderBookQueue.shift();
            if (key === undefined) {
              break;
            }
            if (
              !requiredKeySet.value.has(key) ||
              getOrderBook(key) !== undefined ||
              inFlightEpochs.has(key) ||
              failedOrderBookKeys.value.has(key)
            ) {
              syncActiveOrderBookKeys();
              continue;
            }
            const epoch = requestEpoch;
            inFlightEpochs.set(key, epoch);
            syncActiveOrderBookKeys();
            try {
              // 已登记许可例外：规划中一次性补齐缺失盘口，不做后台定时重试。
              await fetchOrderBook(key, ORDER_BOOK_TIMEOUT_MS);
              if (disposed) {
                break;
              }
              if (epoch === requestEpoch && getIsOwnContext() && Boolean(getCompanyContextId())) {
                setOrderBookFailed(key, getOrderBook(key) === undefined);
              }
            } catch {
              if (
                !disposed &&
                epoch === requestEpoch &&
                getIsOwnContext() &&
                Boolean(getCompanyContextId())
              ) {
                setOrderBookFailed(key, true);
              }
            } finally {
              if (inFlightEpochs.get(key) === epoch) {
                inFlightEpochs.delete(key);
              }
              if (!disposed) {
                syncActiveOrderBookKeys();
              }
            }
          }
        } finally {
          activeOrderBookWorkers--;
          if (canFetchNow() && !pausedAfterWipe && orderBookQueue.length > 0) {
            pumpOrderBookQueue();
          }
        }
      })();
    }
  }

  function syncOrderBookRequests() {
    if (!canFetchNow() || pausedAfterWipe) {
      orderBookQueue = [];
      syncActiveOrderBookKeys();
      return;
    }
    orderBookQueue = options.keys().filter(key => {
      if (
        getOrderBook(key) !== undefined ||
        inFlightEpochs.has(key) ||
        failedOrderBookKeys.value.has(key)
      ) {
        return false;
      }
      return true;
    });
    syncActiveOrderBookKeys();
    if (orderBookQueue.length > 0) {
      pumpOrderBookQueue();
    }
  }

  function handleStoreWipe() {
    requestEpoch++;
    pausedAfterWipe = true;
    orderBookQueue = [];
    inFlightEpochs.clear();
    clearFailedOrderBooks();
    syncActiveOrderBookKeys();
  }

  /** 由用户显式点击「重试」触发：解除重连暂停、清理失败标记并补拉缺失盘口。 */
  function retryOrderBooks(targetKeys?: readonly string[]) {
    if (!canFetchNow()) {
      return;
    }
    pausedAfterWipe = false;
    clearFailedOrderBooks(targetKeys);
    syncOrderBookRequests();
  }

  watch(
    [
      () => getStoreResetVersion(),
      () => options.active(),
      () => options.keys().join(','),
      () => options.resetKey(),
      () => getCompanyContextId(),
      () => getIsOwnContext(),
    ],
    ([nextResetVersion, isActive, , nextResetKey, nextContextId, nextOwnContext], prevValues) => {
      const [prevResetVersion, prevActive, , prevResetKey, prevContextId, prevOwnContext] =
        prevValues ?? [];

      if (nextContextId !== undefined && lastKnownCompanyContextId === undefined) {
        lastKnownCompanyContextId = nextContextId;
      }

      if (prevResetVersion !== undefined && nextResetVersion !== prevResetVersion) {
        if (nextContextId !== undefined) {
          lastKnownCompanyContextId = nextContextId;
        }
        handleStoreWipe();
        return;
      }

      if (
        (prevActive === true && !isActive) ||
        (prevActive === false && isActive) ||
        (prevValues !== undefined && nextResetKey !== prevResetKey)
      ) {
        pausedAfterWipe = false;
        clearFailedOrderBooks();
      }
      if (prevOwnContext === true && !nextOwnContext) {
        requestEpoch++;
        inFlightEpochs.clear();
      } else if (prevOwnContext === false && nextOwnContext) {
        clearFailedOrderBooks();
      }
      if (prevContextId !== undefined && nextContextId === undefined) {
        requestEpoch++;
        inFlightEpochs.clear();
      } else if (
        nextContextId !== undefined &&
        lastKnownCompanyContextId !== undefined &&
        nextContextId !== lastKnownCompanyContextId
      ) {
        requestEpoch++;
        pausedAfterWipe = false;
        inFlightEpochs.clear();
        clearFailedOrderBooks();
      }
      if (nextContextId !== undefined) {
        lastKnownCompanyContextId = nextContextId;
      }
      syncOrderBookRequests();
    },
    { immediate: true },
  );

  onScopeDispose(() => {
    disposed = true;
    requestEpoch++;
    orderBookQueue = [];
    inFlightEpochs.clear();
  });

  return {
    activeOrderBookKeys,
    failedOrderBookKeys,
    canFetchOrderBooks,
    retryOrderBooks,
  };
}
