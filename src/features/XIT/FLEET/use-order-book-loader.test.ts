import { effectScope, nextTick, ref, shallowReactive, type Ref } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  cxobFetched: { value: true },
  cxobBooks: new Map<string, unknown>(),
}));

vi.mock('@src/infrastructure/prun-api/data/cxob', () => ({
  cxobStore: {
    fetched: mockState.cxobFetched,
    getByTicker: (key: string) => mockState.cxobBooks.get(key),
  },
}));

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
  ORDER_BOOK_MAX_RETRIES,
  ORDER_BOOK_RETRY_COOLDOWN_MS,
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
    mockState.cxobFetched.value = true;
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
    storeFetched?: boolean;
    companyContextId?: string | undefined;
    isOwnContext?: boolean;
    fetchImpl?: (key: string, timeoutMs: number) => Promise<unknown>;
  }) {
    const active = ref(overrides?.active ?? true);
    const keys = ref(overrides?.keys ?? ['RAT.IC1']);
    const resetKey = ref(overrides?.resetKey ?? 'group-a\0ship-1');
    const storeFetched = ref(overrides?.storeFetched ?? true);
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
        storeFetched: () => storeFetched.value,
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
      storeFetched,
      companyContextId,
      isOwnContext,
      books,
      calls,
      fetchOrderBook,
      ...state,
    };
  }

  it('waits until companyContextId is ready before fetching', async () => {
    const loader = setupLoader({
      companyContextId: undefined,
      keys: ['DW.IC1', 'RAT.IC1'],
    });

    await flushAsync();
    expect(loader.calls).toEqual([]);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);

    loader.companyContextId.value = 'company-1';
    await flushAsync();
    expect(loader.calls).toEqual(['DW.IC1', 'RAT.IC1']);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);
  });

  it('does not fetch or schedule retries in non-own contexts', async () => {
    const loader = setupLoader({
      isOwnContext: false,
      keys: ['RAT.IC1'],
      fetchImpl: async () => {
        throw new Error('should not be called');
      },
    });

    await flushAsync();
    await vi.advanceTimersByTimeAsync(ORDER_BOOK_RETRY_COOLDOWN_MS * 5);
    await flushAsync();

    expect(loader.calls).toEqual([]);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.activeOrderBookKeys.value.size).toBe(0);
  });

  it('clears failures, resets retry counts, and re-fetches on reconnect wipe', async () => {
    let shouldFail = true;
    const loader = setupLoader({
      keys: ['RAT.IC1'],
      fetchImpl: async key => {
        if (shouldFail) {
          throw new Error('timeout');
        }
        loader.books.set(key, { ticker: key });
      },
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);
    expect(loader.failedOrderBookKeys.value.has('RAT.IC1')).toBe(true);

    // Exhaust all automatic retries while staying connected.
    for (let i = 0; i < ORDER_BOOK_MAX_RETRIES; i++) {
      await vi.advanceTimersByTimeAsync(ORDER_BOOK_RETRY_COOLDOWN_MS);
      await flushAsync();
    }
    expect(loader.calls).toHaveLength(1 + ORDER_BOOK_MAX_RETRIES);

    // Simulate CLIENT_CONNECTION_OPENED wiping cxobStore.
    shouldFail = false;
    loader.books.clear();
    loader.storeFetched.value = false;
    await flushAsync();

    expect(loader.calls).toHaveLength(1 + ORDER_BOOK_MAX_RETRIES + 1);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.books.has('RAT.IC1')).toBe(true);
  });

  it('ignores stale pre-reconnect failures and re-queues missing keys once settled', async () => {
    const first = createDeferred();
    let attempt = 0;
    const loader = setupLoader({
      keys: ['RAT.IC1'],
      fetchImpl: async key => {
        attempt++;
        if (attempt === 1) {
          return first.promise;
        }
        loader.books.set(key, { ticker: key });
      },
    });

    await flushAsync();
    expect(loader.calls).toEqual(['RAT.IC1']);

    loader.storeFetched.value = false;
    await flushAsync();
    // Still in-flight: must not issue a duplicate concurrent request.
    expect(loader.calls).toEqual(['RAT.IC1']);

    first.reject(new Error('old socket closed'));
    await flushAsync();

    expect(loader.calls).toEqual(['RAT.IC1', 'RAT.IC1']);
    expect(loader.failedOrderBookKeys.value.size).toBe(0);
    expect(loader.books.has('RAT.IC1')).toBe(true);
  });

  it('retries after cooldown up to max retries and resets budget on tab leave or scope change', async () => {
    const loader = setupLoader({
      keys: ['RAT.IC1'],
      fetchImpl: async () => {
        throw new Error('network error');
      },
    });

    await flushAsync();
    expect(loader.calls).toHaveLength(1);

    for (let i = 1; i <= ORDER_BOOK_MAX_RETRIES; i++) {
      await vi.advanceTimersByTimeAsync(ORDER_BOOK_RETRY_COOLDOWN_MS - 1);
      await flushAsync();
      expect(loader.calls).toHaveLength(i);

      await vi.advanceTimersByTimeAsync(1);
      await flushAsync();
      expect(loader.calls).toHaveLength(i + 1);
    }

    // No further automatic retries after hitting the cap.
    await vi.advanceTimersByTimeAsync(ORDER_BOOK_RETRY_COOLDOWN_MS * 3);
    await flushAsync();
    expect(loader.calls).toHaveLength(1 + ORDER_BOOK_MAX_RETRIES);

    // Switching ship/group resets retry budget and retries once cooldown has elapsed.
    loader.resetKey.value = 'group-b\0ship-1';
    await flushAsync();
    expect(loader.calls).toHaveLength(1 + ORDER_BOOK_MAX_RETRIES + 1);

    // Leaving plan cancels scheduled retry timer and resets retry budget on return.
    loader.active.value = false;
    await flushAsync();
    await vi.advanceTimersByTimeAsync(ORDER_BOOK_RETRY_COOLDOWN_MS * 2);
    await flushAsync();
    expect(loader.calls).toHaveLength(1 + ORDER_BOOK_MAX_RETRIES + 1);

    loader.active.value = true;
    await flushAsync();
    expect(loader.calls).toHaveLength(1 + ORDER_BOOK_MAX_RETRIES + 2);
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

  it('clears retry timer on scope dispose', async () => {
    const loader = setupLoader({
      keys: ['RAT.IC1'],
      fetchImpl: async () => {
        throw new Error('timeout');
      },
    });

    await flushAsync();
    expect(loader.calls).toHaveLength(1);

    loader.scope.stop();
    await vi.advanceTimersByTimeAsync(ORDER_BOOK_RETRY_COOLDOWN_MS * 3);
    await flushAsync();
    expect(loader.calls).toHaveLength(1);
  });

  it('uses default own-context check allowing user contexts and blocking foreign contexts', async () => {
    mockUrlContext.value = 'foreign-entity';
    const scope = effectScope();
    scopes.push(scope);
    scope.run(() =>
      useOrderBookLoader({
        active: () => true,
        keys: () => ['RAT.IC1'],
        resetKey: () => 'group-a\0ship-1',
      }),
    );

    await flushAsync();
    expect(socketGetBrokerData).not.toHaveBeenCalled();

    // Government/user-owned context should be allowed immediately.
    writableUserContextIds.value = new Set(['company-1', 'foreign-entity']);
    await flushAsync();
    expect(socketGetBrokerData).toHaveBeenCalledWith('RAT.IC1', 5000);
  });
});
