import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const showBufferMock = vi.fn();
const mockUserData = { basePlans: [] as UserData.BasePlan[] };

vi.mock('@src/infrastructure/prun-ui/buffers', () => ({
  showBuffer: (...args: unknown[]) => showBufferMock(...args),
}));

vi.mock('@src/store/user-data', () => ({
  userData: mockUserData,
}));

vi.mock('@src/infrastructure/prun-api/data/planets', () => ({
  planetsStore: {
    find: (input: string) => {
      const normalized = input.trim().toUpperCase();
      if (normalized === 'LS-014A' || normalized === 'MONTEM') {
        return { naturalId: 'LS-014a' };
      }
      if (normalized === 'VH-192C') {
        return { naturalId: 'VH-192c' };
      }
      return undefined;
    },
  },
}));

function makePlan(overrides: Partial<UserData.BasePlan> = {}): UserData.BasePlan {
  return {
    id: 'plan-1',
    name: 'Test Plan',
    planet: 'LS-014a',
    exchange: 'IC1',
    permits: 1,
    buildings: [],
    experts: {},
    cogcIndustry: '',
    savedAt: 1,
    ...overrides,
  } as UserData.BasePlan;
}

function createStorageMock(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      store.set(key, value);
    },
    removeItem: (key: string) => {
      store.delete(key);
    },
    clear: () => {
      store.clear();
    },
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() {
      return store.size;
    },
  };
}

describe('plan-act-launch', () => {
  beforeEach(() => {
    vi.resetModules();
    showBufferMock.mockReset();
    mockUserData.basePlans = [];
    vi.stubGlobal('sessionStorage', createStorageMock());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('survives corrupted sessionStorage payloads such as {"plans":null}', async () => {
    vi.stubGlobal(
      'sessionStorage',
      createStorageMock({
        'runcn-plan-act-planets': JSON.stringify({ plans: null }),
        'runcn-plan-act-launches': JSON.stringify({ plans: null }),
      }),
    );

    const mod = await import('./plan-act-launch');
    expect(mod.resolvePlanActLaunchEntry('GOUCAI', ['LS-014a'])).toBeUndefined();
    expect(mod.resolvePlanActLaunchEntry('BUJI', ['legacy-token'])).toBeUndefined();
  });

  it('normalizes launch keys case-insensitively on store, load, and lookup', async () => {
    vi.stubGlobal(
      'sessionStorage',
      createStorageMock({
        'runcn-plan-act-planets': JSON.stringify({
          plans: { 'GOUCAI:LS-014a': makePlan({ name: 'Persisted' }) },
        }),
      }),
    );

    const mod = await import('./plan-act-launch');
    expect(mod.resolvePlanActLaunchEntry('GOUCAI', ['ls-014a'])?.plan.name).toBe('Persisted');
    expect(mod.resolvePlanActLaunchEntry('GOUCAI', ['LS-014A'])?.plan.name).toBe('Persisted');

    showBufferMock.mockResolvedValue(undefined);
    mod.openPlanActWindow('BUJI', makePlan({ planet: ' ls-014A ', name: 'Updated' }));
    expect(mod.resolvePlanActLaunchEntry('BUJI', ['ls-014a'])?.plan.name).toBe('Updated');
    expect(mod.resolvePlanActLaunchEntry('BUJI', ['MONTEM'])?.plan.name).toBe('Updated');
  });

  it('deduplicates concurrent openPlanActWindow calls per key and allows subsequent opens after completion', async () => {
    let resolveFirst!: () => void;
    showBufferMock.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          resolveFirst = resolve;
        }),
    );

    const mod = await import('./plan-act-launch');
    mod.openPlanActWindow('GOUCAI', makePlan({ planet: 'LS-014a', name: 'First' }));
    const firstEntry = mod.resolvePlanActLaunchEntry('GOUCAI', ['LS-014a']);
    mod.openPlanActWindow('GOUCAI', makePlan({ planet: 'ls-014A', name: 'Second' }));
    const secondEntry = mod.resolvePlanActLaunchEntry('GOUCAI', ['LS-014a']);

    expect(showBufferMock).toHaveBeenCalledTimes(1);
    expect(showBufferMock).toHaveBeenCalledWith('XIT GOUCAI LS-014a');
    expect(secondEntry?.plan.name).toBe('Second');
    expect(secondEntry?.version).toBeGreaterThan(firstEntry?.version ?? 0);

    // Different kind on the same planet is tracked independently.
    showBufferMock.mockResolvedValueOnce(undefined);
    mod.openPlanActWindow('BUJI', makePlan({ planet: 'LS-014a', name: 'Supply' }));
    expect(showBufferMock).toHaveBeenCalledTimes(2);
    expect(showBufferMock).toHaveBeenLastCalledWith('XIT BUJI LS-014a');

    resolveFirst();
    await Promise.resolve();
    await Promise.resolve();

    showBufferMock.mockResolvedValueOnce(undefined);
    mod.openPlanActWindow('GOUCAI', makePlan({ planet: 'LS-014a', name: 'Third' }));
    expect(showBufferMock).toHaveBeenCalledTimes(3);
  });

  it('clears in-flight tracking when showBuffer rejects without throwing an unhandled rejection', async () => {
    let rejectFirst!: (reason?: unknown) => void;
    showBufferMock.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectFirst = reject;
        }),
    );

    const mod = await import('./plan-act-launch');
    mod.openPlanActWindow('GOUCAI', makePlan({ planet: 'VH-192c', name: 'Initial' }));
    mod.openPlanActWindow('GOUCAI', makePlan({ planet: 'VH-192c', name: 'DuringError' }));
    expect(showBufferMock).toHaveBeenCalledTimes(1);

    rejectFirst(new Error('timeout'));
    await new Promise(resolve => setTimeout(resolve, 0));

    showBufferMock.mockResolvedValueOnce(undefined);
    mod.openPlanActWindow('GOUCAI', makePlan({ planet: 'VH-192c', name: 'AfterError' }));
    expect(showBufferMock).toHaveBeenCalledTimes(2);
  });
});
