import { effectScope, nextTick, ref, shallowReactive, type Ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  cxobResetVersion: { value: 0 },
  cxobBooks: new Map<string, unknown>(),
}));

vi.mock('@src/infrastructure/prun-api/data/cxob', async () => {
  const { ref } = await import('vue');
  const resetVersion = ref(0);
  mockState.cxobResetVersion = resetVersion;
  return {
    cxobStore: {
      resetVersion,
      getByTicker: (key: string) => mockState.cxobBooks.get(key),
    },
  };
});

vi.mock('@src/infrastructure/prun-api/comex-socket', () => ({
  socketGetBrokerData: vi.fn(async () => ({})),
}));

vi.mock('@src/infrastructure/prun-api/data/user-data', async () => {
  const { ref } = await import('vue');
  return {
    companyContextId: ref<string | undefined>('company-1'),
    userContextIds: ref(new Set<string>(['company-1'])),
  };
});

vi.mock('@src/infrastructure/prun-api/data/screens', async () => {
  const { ref } = await import('vue');
  return {
    context: ref<string | undefined>(undefined),
  };
});

import { socketGetBrokerData } from '@src/infrastructure/prun-api/comex-socket';
import {
  companyContextId as mockCompanyContextId,
  userContextIds as mockUserContextIds,
} from '@src/infrastructure/prun-api/data/user-data';
import { context as mockUrlContext } from '@src/infrastructure/prun-api/data/screens';

// Mocked as writable refs above; cast away the production ComputedRef type.
const writableCompanyContextId = mockCompanyContextId as unknown as Ref<string | undefined>;
const writableUserContextIds = mockUserContextIds as unknown as Ref<Set<string>>;
import {
  ORDER_BOOK_CONCURRENCY,
  ORDER_BOOK_TIMEOUT_MS,
  useOrderBookLoader,
} from './use-order-book-loader';

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: Deferred<T>['resolve'];
  let reject!: Deferred<T>['reject'];
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsync() {
  await nextTick();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('XIT/FLEET/use-order-book-loader', () => {
  const scopes: ReturnType<typeof effectScope>[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    mockState.cxobResetVersion.value = 0;
    mockState.cxobBooks.clear();
    writableCompanyContextId.value = 'company-1';
    writableUserContextIds.value = new Set(['company-1']);
    mockUrlContext.value = undefined;
    vi.mocked(socketGetBrokerData).mockReset();
    vi.mocked(socketGetBrokerData).mockImplementation(async key => {
      mockState.cxobBooks.set(key, { ticker: key });
      return {} as PrunApi.CXBroker;
    });
  });

  afterEach(() => {
    for (const scope of scopes.splice(0)) {
      scope.stop();
    }
    vi.useRealTimers();
  });

  function setupLoader(overrides?: {
    active?: boolean;
    keys?: string[];
    resetKey?: string;
    storeResetVersion?: number;
    companyContextId?: string | undefined;
    isOwnContext?: boolean;
    fetchImpl?: (key: string, timeoutMs: number) => Promise<unknown>;
  }) {
    const active = ref(overrides?.active ?? true);
    const keys = ref(overrides?.keys ?? ['RAT.IC1']);
    const resetKey = ref(overrides?.resetKey ?? 'group-a\0ship-1');
    const storeResetVersion = ref(overrides?.storeResetVersion ?? 0);
    const companyContextId = ref<string | undefined>(
      overrides && 'companyContextId' in overrides ? overrides.companyContextId : 'company-1',
    );
    const isOwnContext = ref(overrides?.isOwnContext ?? true);
    const books = shallowReactive(new Map<string, { ticker: string }>());
    const calls: string[] = [];
    const fetchOrderBook = vi.fn(
      overrides?.fetchImpl ??
        (async (key: string) => {
          books.set(key, { ticker: key });
        }),
    );

    const scope = effectScope();
    scopes.push(scope);
    const state = scope.run(() =>
      useOrderBookLoader({
        active: () => active.value,
        keys: () => keys.value,
        resetKey: () => resetKey.value,
        storeResetVersion: () => storeResetVersion.value,
        getOrderBook: key => books.get(key),
        fetchOrderBook: (key, timeoutMs) => {
          calls.push(key);
          return fetchOrderBook(key, timeoutMs);
        },
        companyContextId: () => companyContextId.value,
        isOwnContext: () => isOwnContext.value,
      }),
    )!;

    return {
      scope,
      active,
      keys,
      resetKey,
      storeResetVersion,
      companyContextId,
      isOwnContext,
      books,
      calls,
      fetchOrderBook,
      ...state,
    };
  }

  it('waits until companyContextId is ready before one-shot auto-fetching', async () => {
    const loader = setupLoader({
      companyContextId: undefined,
      keys: ['DW.IC1', 'RAT.IC1'],
    });

    await flushAsync();
    expect(loader.calls).toEqual([]);
    expect(loader.canFetchOrderBooks.value).toBe(false);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);

    loader.companyContextId.value = 'company-1';
    await flushAsync();
    expect(loader.canFetchOrderBooks.value).toBe(true);
    expect(loader.calls).toEqual(['DW.IC1', 'RAT.IC1']);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);
  });

  it('does not fetch or manually retry in non-own contexts', async () => {
    const loader = setupLoader({
      isOwnContext: false,
      keys: ['RAT.IC1'],
      fetchImpl: async () => {
        throw new Error('should not be called');
      },
    });

    await flushAsync();
    loader.retryOrderBooks();
    await vi.advanceTimersByTimeAsync(120_000);
    await flushAsync();

    expect(loader.canFetchOrderBooks.value).toBe(false);
    expect(loader.calls).toEqual([]);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);
  });

  it('does not auto-retry failures on a timer; retries only on explicit retry, tab re-entry, or scope change', async () => {
    let shouldFail = true;
    const loader = setupLoader({
      keys: ['RAT.IC1'],
      fetchImpl: async key => {
        if (shouldFail) {
          throw new Error('network error');
        }
        loader.books.set(key, { ticker: key });
      },
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.failedOrderBookKeys.value.has('RAT.IC1')).toBe(true);

    // No background timer retries even after long elapsed time.
    await vi.advanceTimersByTimeAsync(300_000);
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);

    // Adding a new key only fetches the new key; failed key stays failed until explicit retry.
    loader.keys.value = ['DW.IC1', 'RAT.IC1'];
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'DW.IC1']);
    expect(loader.failedOrderBookKeys.value.has('RAT.IC1')).toBe(true);
    expect(loader.failedOrderBookKeys.value.has('DW.IC1')).toBe(true);

    // Explicit manual retry of a subset only retries that subset.
    shouldFail = false;
    loader.retryOrderBooks(['RAT.IC1']);
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'DW.IC1', 'RAT.IC1']);
    expect(loader.books.has('RAT.IC1')).toBe(true);
    expect(loader.failedOrderBookKeys.value.has('RAT.IC1')).toBe(false);
    expect(loader.failedOrderBookKeys.value.has('DW.IC1')).toBe(true);

    // Switching group/ship resets failure state and fetches remaining missing key once.
    loader.resetKey.value = 'group-b\0ship-1';
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'DW.IC1', 'RAT.IC1', 'DW.IC1']);
    expect(loader.books.has('DW.IC1')).toBe(true);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);

    // Tab leave + re-entry also clears failure state for a fresh one-shot fetch.
    shouldFail = true;
    loader.books.delete('RAT.IC1');
    loader.active.value = false;
    await flushAsync();
    loader.active.value = true;
    await flushAsync();
    expect(loader.calls).toHaveLength(5);
    expect(loader.failedOrderBookKeys.value.has('RAT.IC1')).toBe(true);
  });

  it('pauses auto-fetch on reconnect wipe (even across key re-hydration) and reloads on manual retry', async () => {
    let shouldFail = true;
    const loader = setupLoader({
      keys: ['RAT.IC1'],
      fetchImpl: async key => {
        if (shouldFail) {
          throw new Error('offline');
        }
        loader.books.set(key, { ticker: key });
      },
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.failedOrderBookKeys.value.has('RAT.IC1')).toBe(true);

    // Simulate CLIENT_CONNECTION_OPENED wiping stores while cxobStore never succeeded before.
    shouldFail = false;
    loader.books.clear();
    loader.storeResetVersion.value++;
    await flushAsync();

    // Must not auto-refetch on reconnect wipe.
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);

    // Even when stores re-hydrate keys ([] -> ['RAT.IC1']), stay paused until user clicks retry.
    loader.keys.value = [];
    await flushAsync();
    loader.keys.value = ['RAT.IC1'];
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);

    // Explicit user click on Retry resumes and loads the order book.
    loader.retryOrderBooks(['RAT.IC1']);
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1']);
    expect(loader.books.has('RAT.IC1')).toBe(true);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
  });

  it('ignores stale pre-reconnect in-flight rejections and allows immediate manual retry', async () => {
    const first = createDeferred();
    const second = createDeferred();
    let attempt = 0;
    const loader = setupLoader({
      keys: ['RAT.IC1'],
      fetchImpl: key => {
        attempt++;
        if (attempt === 1) {
          return first.promise;
        }
        return second.promise.then(() => {
          loader.books.set(key, { ticker: key });
        });
      },
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.activeOrderBookKeys.value.has('RAT.IC1')).toBe(true);

    // Reconnect wipe clears active status immediately without auto-refetching.
    loader.storeResetVersion.value++;
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);

    // User immediately clicks Retry before the old socket request times out.
    loader.retryOrderBooks(['RAT.IC1']);
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1']);
    expect(loader.activeOrderBookKeys.value.has('RAT.IC1')).toBe(true);

    // Stale pre-reconnect failure must not mark failed or clear the new epoch's active state.
    first.reject(new Error('old socket closed'));
    await flushAsync();
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.activeOrderBookKeys.value.has('RAT.IC1')).toBe(true);

    second.resolve();
    await flushAsync();
    expect(loader.books.has('RAT.IC1')).toBe(true);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
  });

  it('caps concurrency at 6 and does not reallocate an already empty active Set', async () => {
    const deferreds = new Map<string, Deferred>();
    const keys = Array.from({ length: 8 }, (_, i) => `M${i}.IC1`);
    const loader = setupLoader({
      keys,
      fetchImpl: key => {
        const d = createDeferred();
        deferreds.set(key, d);
        return d.promise;
      },
    });

    await flushAsync();
    expect(loader.calls).toHaveLength(ORDER_BOOK_CONCURRENCY);
    expect(loader.activeOrderBookKeys.value.size).toBe(8);

    for (const key of keys.slice(0, ORDER_BOOK_CONCURRENCY)) {
      loader.books.set(key, { ticker: key });
      deferreds.get(key)!.resolve();
    }
    await flushAsync();
    expect(loader.calls).toHaveLength(8);

    for (const key of keys.slice(ORDER_BOOK_CONCURRENCY)) {
      loader.books.set(key, { ticker: key });
      deferreds.get(key)!.resolve();
    }
    await flushAsync();

    const emptyRef = loader.activeOrderBookKeys.value;
    expect(emptyRef.size).toBe(0);

    loader.active.value = false;
    await flushAsync();
    expect(loader.activeOrderBookKeys.value).toBe(emptyRef);
  });

  it('stops processing queued keys and ignores late settlements after scope dispose', async () => {
    const deferreds = new Map<string, Deferred>();
    const keys = Array.from({ length: ORDER_BOOK_CONCURRENCY + 2 }, (_, i) => `M${i}.IC1`);
    const loader = setupLoader({
      keys,
      fetchImpl: key => {
        const d = createDeferred();
        deferreds.set(key, d);
        return d.promise;
      },
    });

    await flushAsync();
    // 6 requests are in flight while the remaining 2 sit in orderBookQueue.
    expect(loader.calls).toHaveLength(ORDER_BOOK_CONCURRENCY);
    expect(loader.activeOrderBookKeys.value.size).toBe(keys.length);

    loader.scope.stop();
    for (const [index, key] of keys.slice(0, ORDER_BOOK_CONCURRENCY).entries()) {
      if (index % 2 === 0) {
        deferreds.get(key)!.reject(new Error('late error'));
      } else {
        deferreds.get(key)!.resolve();
      }
    }
    await flushAsync();

    // Queued keys (M6.IC1, M7.IC1) must never be started and late settlements must not mark failures.
    expect(loader.calls).toHaveLength(ORDER_BOOK_CONCURRENCY);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
  });

  it('clears active keys and avoids poisoning failedOrderBookKeys across isOwnContext true -> false -> true', async () => {
    const first = createDeferred();
    let attempt = 0;
    const loader = setupLoader({
      keys: ['RAT.IC1'],
      fetchImpl: async key => {
        attempt++;
        if (attempt === 1) {
          // Simulate ACTION_COMPLETED resolving without populating cxobStore in foreign context.
          await first.promise;
          return;
        }
        loader.books.set(key, { ticker: key });
      },
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.activeOrderBookKeys.value.has('RAT.IC1')).toBe(true);

    // Switch to foreign context while request is in flight: active keys clear immediately.
    loader.isOwnContext.value = false;
    await flushAsync();
    expect(loader.canFetchOrderBooks.value).toBe(false);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);

    // In-flight request settles without populating cxobStore; must not poison failedOrderBookKeys.
    first.resolve();
    await flushAsync();
    expect(loader.failedOrderBookKeys.value.size).toBe(0);

    // Returning to own context immediately re-fetches and populates the order book.
    loader.isOwnContext.value = true;
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1']);
    expect(loader.books.has('RAT.IC1')).toBe(true);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);

    // Also verify same-tick foreign transition before watcher flush does not poison failedOrderBookKeys,
    // and returning false -> true after a reconnect wipe preserves pausedAfterWipe.
    const second = createDeferred();
    loader.books.delete('RAT.IC1');
    loader.fetchOrderBook.mockImplementationOnce(async () => {
      await second.promise;
    });
    loader.keys.value = ['DW.IC1'];
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1', 'DW.IC1']);

    // Flip foreign context and resolve in the same tick before Vue's watcher runs.
    loader.isOwnContext.value = false;
    second.resolve();
    await flushAsync();
    expect(loader.failedOrderBookKeys.value.size).toBe(0);

    // Wipe while in foreign context, then return to own context: stay paused until manual retry.
    loader.storeResetVersion.value++;
    await flushAsync();
    loader.isOwnContext.value = true;
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1', 'DW.IC1']);
  });

  it('does not auto-refetch when storeResetVersion increments in the same flush as a keys change', async () => {
    const loader = setupLoader({
      keys: ['RAT.IC1'],
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.books.has('RAT.IC1')).toBe(true);

    // Same synchronous tick: wipe store, increment resetVersion, and change keys.
    loader.books.clear();
    loader.storeResetVersion.value++;
    loader.keys.value = ['RAT.IC1', 'DW.IC1'];
    await flushAsync();

    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);

    // Manual retry resumes and fetches both keys.
    loader.retryOrderBooks();
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1', 'DW.IC1']);
  });

  it('resets state on direct or indirect companyContextId switch while staying paused on same-company reconnect', async () => {
    let shouldFail = true;
    const loader = setupLoader({
      keys: ['RAT.IC1'],
      companyContextId: 'company-1',
      fetchImpl: async key => {
        if (shouldFail) {
          throw new Error('fail');
        }
        loader.books.set(key, { ticker: key });
      },
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.failedOrderBookKeys.value.has('RAT.IC1')).toBe(true);

    // Direct company switch clears failures and fetches once for the new company.
    shouldFail = false;
    loader.companyContextId.value = 'company-2';
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1']);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.books.has('RAT.IC1')).toBe(true);

    // Same-company reconnect wipe ('company-2' -> undefined with wipe -> 'company-2') stays paused.
    loader.books.clear();
    loader.companyContextId.value = undefined;
    loader.storeResetVersion.value++;
    await flushAsync();
    loader.companyContextId.value = 'company-2';
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1']);

    // Indirect switch to a different company ('company-2' -> undefined -> 'company-3') unpauses and fetches.
    loader.companyContextId.value = undefined;
    await flushAsync();
    loader.companyContextId.value = 'company-3';
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1', 'RAT.IC1']);
    expect(loader.books.has('RAT.IC1')).toBe(true);
  });

  it('uses default cxobStore.resetVersion and own-context check', async () => {
    mockUrlContext.value = 'foreign-entity';
    const scope = effectScope();
    scopes.push(scope);
    const loader = scope.run(() =>
      useOrderBookLoader({
        active: () => true,
        keys: () => ['RAT.IC1'],
        resetKey: () => 'group-a\0ship-1',
      }),
    )!;

    await flushAsync();
    expect(socketGetBrokerData).not.toHaveBeenCalled();

    // Government/user-owned context should be allowed immediately.
    writableUserContextIds.value = new Set(['company-1', 'foreign-entity']);
    await flushAsync();
    expect(socketGetBrokerData).toHaveBeenCalledTimes(1);
    expect(socketGetBrokerData).toHaveBeenCalledWith('RAT.IC1', ORDER_BOOK_TIMEOUT_MS);

    // Default storeResetVersion wipe pauses auto-fetch until explicit retry.
    mockState.cxobBooks.clear();
    mockState.cxobResetVersion.value++;
    await flushAsync();
    expect(socketGetBrokerData).toHaveBeenCalledTimes(1);

    loader.retryOrderBooks();
    await flushAsync();
    expect(socketGetBrokerData).toHaveBeenCalledTimes(2);
  });

  it('does not record failedOrderBookKeys when an in-flight request settles after active becomes false', async () => {
    const failedDeferred = createDeferred();
    const emptyDeferred = createDeferred();
    const loader = setupLoader({
      keys: ['RAT.IC1', 'DW.IC1'],
      fetchImpl: key => (key === 'RAT.IC1' ? failedDeferred.promise : emptyDeferred.promise),
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'DW.IC1']);
    expect(loader.activeOrderBookKeys.value.size).toBe(2);

    loader.active.value = false;
    await flushAsync();

    failedDeferred.reject(new Error('late error after leaving tab'));
    emptyDeferred.resolve();
    await flushAsync();

    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);
  });

  it('keeps pausedAfterWipe across active toggles and resetKey changes until explicit retry', async () => {
    const loader = setupLoader({
      keys: ['RAT.IC1'],
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.books.has('RAT.IC1')).toBe(true);

    // Reconnect wipe pauses auto-fetch.
    loader.books.clear();
    loader.storeResetVersion.value++;
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);

    // Leaving and re-entering the tab must not bypass pausedAfterWipe.
    loader.active.value = false;
    await flushAsync();
    loader.active.value = true;
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);

    // Switching group/ship (resetKey) must not bypass pausedAfterWipe either.
    loader.resetKey.value = 'group-b\0ship-2';
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);

    // Explicit retry clears pausedAfterWipe and refetches missing order books.
    loader.retryOrderBooks(['RAT.IC1']);
    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1']);
    expect(loader.books.has('RAT.IC1')).toBe(true);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
  });
});
