import { computed, onScopeDispose, shallowRef, watch } from 'vue';
import { cxobStore } from '@src/infrastructure/prun-api/data/cxob';
import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';
import { companyContextId, userContextIds } from '@src/infrastructure/prun-api/data/user-data';
import { context as urlContext } from '@src/infrastructure/prun-api/data/screens';

export const ORDER_BOOK_TIMEOUT_MS = 5000;
export const ORDER_BOOK_CONCURRENCY = 6;
export const ORDER_BOOK_RETRY_COOLDOWN_MS = 30_000;
export const ORDER_BOOK_MAX_RETRIES = 3;

export interface OrderBookLoaderOptions {
  /** Whether auto-fetching is active (e.g. `chainTab === 'plan'`). */
  active: () => boolean;
  /** Deduplicated `TICKER.EXCHANGE` keys needed for the current plan. */
  keys: () => readonly string[];
  /** Plan scope key (e.g. group/ship selection); changing it resets retry budgets. */
  resetKey: () => string;
  /** Defaults to `cxobStore.fetched.value`. */
  storeFetched?: () => boolean;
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
 * Coordinates automatic fetching of missing CX order books with bounded concurrency,
 * per-key retry cooldown and cap, reconnect wipe recovery, and context/lifecycle guards.
 */
export function useOrderBookLoader(options: OrderBookLoaderOptions) {
  const getStoreFetched = options.storeFetched ?? (() => cxobStore.fetched.value);
  const getOrderBook = options.getOrderBook ?? (key => cxobStore.getByTicker(key));
  const fetchOrderBook = options.fetchOrderBook ?? socketGetBrokerData;
  const getCompanyContextId = options.companyContextId ?? (() => companyContextId.value);
  const getIsOwnContext = options.isOwnContext ?? defaultIsOwnContext;

  const inFlightOrderBookKeys = new Set<string>();
  const activeOrderBookKeys = shallowRef(new Set<string>());
  const failedOrderBookKeys = shallowRef(new Map<string, number>());
  const retryCounts = new Map<string, number>();

  let orderBookQueue: string[] = [];
  let activeOrderBookWorkers = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let requestEpoch = 0;
  let disposed = false;

  const requiredKeySet = computed(() => new Set(options.keys()));

  function canFetchNow() {
    return !disposed && options.active() && Boolean(getCompanyContextId()) && getIsOwnContext();
  }

  function clearRetryTimer() {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  function syncActiveOrderBookKeys() {
    if (orderBookQueue.length === 0 && inFlightOrderBookKeys.size === 0) {
      if (activeOrderBookKeys.value.size > 0) {
        activeOrderBookKeys.value = new Set();
      }
      return;
    }
    activeOrderBookKeys.value = new Set([...orderBookQueue, ...inFlightOrderBookKeys]);
  }

  function setOrderBookFailed(key: string, failedAt?: number) {
    const current = failedOrderBookKeys.value;
    if (failedAt === undefined && !current.has(key)) {
      return;
    }
    const next = new Map(current);
    if (failedAt === undefined) {
      next.delete(key);
    } else {
      next.set(key, failedAt);
    }
    failedOrderBookKeys.value = next;
  }

  function clearFailedOrderBooks() {
    if (failedOrderBookKeys.value.size > 0) {
      failedOrderBookKeys.value = new Map();
    }
  }

  function scheduleRetryTimer() {
    clearRetryTimer();
    if (!canFetchNow()) {
      return;
    }
    let earliestRetryAt = Infinity;
    for (const key of options.keys()) {
      if (
        getOrderBook(key) !== undefined ||
        inFlightOrderBookKeys.has(key) ||
        activeOrderBookKeys.value.has(key)
      ) {
        continue;
      }
      const failedAt = failedOrderBookKeys.value.get(key);
      if (failedAt === undefined || (retryCounts.get(key) ?? 0) >= ORDER_BOOK_MAX_RETRIES) {
        continue;
      }
      const retryAt = failedAt + ORDER_BOOK_RETRY_COOLDOWN_MS;
      if (retryAt < earliestRetryAt) {
        earliestRetryAt = retryAt;
      }
    }
    if (earliestRetryAt < Infinity) {
      retryTimer = setTimeout(
        () => {
          retryTimer = undefined;
          syncOrderBookRequests();
        },
        Math.max(0, earliestRetryAt - Date.now()),
      );
    }
  }

  function pumpOrderBookQueue() {
    while (
      canFetchNow() &&
      activeOrderBookWorkers < ORDER_BOOK_CONCURRENCY &&
      orderBookQueue.length > 0
    ) {
      activeOrderBookWorkers++;
      void (async () => {
        try {
          while (canFetchNow()) {
            const key = orderBookQueue.shift();
            if (key === undefined) {
              break;
            }
            if (
              !requiredKeySet.value.has(key) ||
              getOrderBook(key) !== undefined ||
              inFlightOrderBookKeys.has(key)
            ) {
              syncActiveOrderBookKeys();
              continue;
            }
            if (failedOrderBookKeys.value.has(key)) {
              const retries = retryCounts.get(key) ?? 0;
              if (retries >= ORDER_BOOK_MAX_RETRIES) {
                syncActiveOrderBookKeys();
                continue;
              }
              retryCounts.set(key, retries + 1);
            }
            const epoch = requestEpoch;
            inFlightOrderBookKeys.add(key);
            syncActiveOrderBookKeys();
            try {
              await fetchOrderBook(key, ORDER_BOOK_TIMEOUT_MS);
              if (disposed) {
                break;
              }
              if (epoch === requestEpoch) {
                if (getOrderBook(key) !== undefined) {
                  setOrderBookFailed(key);
                  retryCounts.delete(key);
                } else {
                  setOrderBookFailed(key, Date.now());
                }
              }
            } catch {
              if (!disposed && epoch === requestEpoch) {
                setOrderBookFailed(key, Date.now());
              }
            } finally {
              inFlightOrderBookKeys.delete(key);
              if (!disposed) {
                syncActiveOrderBookKeys();
                if (
                  epoch !== requestEpoch &&
                  getOrderBook(key) === undefined &&
                  requiredKeySet.value.has(key)
                ) {
                  syncOrderBookRequests();
                } else {
                  scheduleRetryTimer();
                }
              }
            }
          }
        } finally {
          activeOrderBookWorkers--;
          if (canFetchNow() && orderBookQueue.length > 0) {
            pumpOrderBookQueue();
          }
        }
      })();
    }
  }

  function syncOrderBookRequests() {
    if (!canFetchNow()) {
      clearRetryTimer();
      orderBookQueue = [];
      syncActiveOrderBookKeys();
      return;
    }
    const now = Date.now();
    orderBookQueue = options.keys().filter(key => {
      if (getOrderBook(key) !== undefined || inFlightOrderBookKeys.has(key)) {
        return false;
      }
      const failedAt = failedOrderBookKeys.value.get(key);
      if (failedAt === undefined) {
        return true;
      }
      return (
        now - failedAt >= ORDER_BOOK_RETRY_COOLDOWN_MS &&
        (retryCounts.get(key) ?? 0) < ORDER_BOOK_MAX_RETRIES
      );
    });
    syncActiveOrderBookKeys();
    if (orderBookQueue.length > 0) {
      pumpOrderBookQueue();
    }
    scheduleRetryTimer();
  }

  function resetAfterStoreWipe() {
    requestEpoch++;
    clearRetryTimer();
    clearFailedOrderBooks();
    retryCounts.clear();
    syncOrderBookRequests();
  }

  watch(
    [
      () => options.active(),
      () => options.keys().join(','),
      () => options.resetKey(),
      () => getCompanyContextId(),
      () => getIsOwnContext(),
    ],
    ([isActive, , nextResetKey, nextContextId], prevValues) => {
      const [prevActive, , prevResetKey, prevContextId] = prevValues ?? [];
      if (
        (prevActive === true && !isActive) ||
        (prevValues !== undefined && nextResetKey !== prevResetKey)
      ) {
        retryCounts.clear();
      }
      if (prevContextId && nextContextId && nextContextId !== prevContextId) {
        requestEpoch++;
        clearFailedOrderBooks();
        retryCounts.clear();
      }
      syncOrderBookRequests();
    },
    { immediate: true },
  );

  watch(
    () => getStoreFetched(),
    fetched => {
      if (!fetched) {
        resetAfterStoreWipe();
      }
    },
  );

  onScopeDispose(() => {
    disposed = true;
    clearRetryTimer();
    orderBookQueue = [];
    retryCounts.clear();
  });

  return {
    activeOrderBookKeys,
    failedOrderBookKeys,
  };
}
