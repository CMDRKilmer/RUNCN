import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PENDING_SAVE_STORAGE_KEY,
  PENDING_SNAPSHOT_MAX_AGE_MS,
  PENDING_SNAPSHOT_VERSION,
  clearPendingUserDataSnapshot,
  computeUserDataFingerprint,
  decidePendingSnapshotRecovery,
  readPendingUserDataSnapshot,
  savePendingUserDataSnapshot,
} from './pending-save';

function createMemoryStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return [...store.keys()].at(index) ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

describe('pending-save snapshot', () => {
  let memoryStorage: Storage;

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('stores a secret-stripped snapshot in sessionStorage, reads it back, and clears it', () => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', memoryStorage);
    const localStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', localStorage);

    const data = {
      settings: {
        theme: 'default',
        translation: {
          providerConfigs: {
            OPENAI_LLM: { apiKey: 'sk-secret-1', apiUrl: 'https://api.example.com' },
          },
        },
        cloudSync: {
          s3: { secretAccessKey: 's3-secret-1', bucket: 'b' },
        },
      },
      marker: 1,
    };

    expect(savePendingUserDataSnapshot(data, { basedOn: 'base-fingerprint' })).toBe(true);
    const raw = memoryStorage.getItem(PENDING_SAVE_STORAGE_KEY) ?? '';
    expect(raw).not.toContain('sk-secret-1');
    expect(raw).not.toContain('s3-secret-1');
    expect(localStorage.length).toBe(0);

    const pending = readPendingUserDataSnapshot();
    expect(pending).not.toBeNull();
    expect(pending?.version).toBe(PENDING_SNAPSHOT_VERSION);
    expect(pending?.basedOn).toBe('base-fingerprint');
    expect(pending?.data).toEqual({
      settings: {
        theme: 'default',
        translation: {
          providerConfigs: {
            OPENAI_LLM: { apiKey: '', apiUrl: 'https://api.example.com' },
          },
        },
        cloudSync: {
          s3: { secretAccessKey: '', bucket: 'b' },
        },
      },
      marker: 1,
    });
    expect(typeof pending?.timestamp).toBe('number');

    clearPendingUserDataSnapshot();
    expect(memoryStorage.getItem(PENDING_SAVE_STORAGE_KEY)).toBeNull();
    expect(readPendingUserDataSnapshot()).toBeNull();
  });

  it('discards malformed, unsupported-version, and expired snapshots', () => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', memoryStorage);

    memoryStorage.setItem(PENDING_SAVE_STORAGE_KEY, 'not-json');
    expect(readPendingUserDataSnapshot()).toBeNull();
    expect(memoryStorage.getItem(PENDING_SAVE_STORAGE_KEY)).toBeNull();

    memoryStorage.setItem(
      PENDING_SAVE_STORAGE_KEY,
      JSON.stringify({ version: PENDING_SNAPSHOT_VERSION, data: null, timestamp: Date.now() }),
    );
    expect(readPendingUserDataSnapshot()).toBeNull();
    expect(memoryStorage.getItem(PENDING_SAVE_STORAGE_KEY)).toBeNull();

    memoryStorage.setItem(
      PENDING_SAVE_STORAGE_KEY,
      JSON.stringify({
        version: PENDING_SNAPSHOT_VERSION + 1,
        data: { settings: {} },
        timestamp: Date.now(),
        basedOn: null,
      }),
    );
    expect(readPendingUserDataSnapshot()).toBeNull();
    expect(memoryStorage.getItem(PENDING_SAVE_STORAGE_KEY)).toBeNull();

    memoryStorage.setItem(
      PENDING_SAVE_STORAGE_KEY,
      JSON.stringify({
        version: PENDING_SNAPSHOT_VERSION,
        data: { settings: {} },
        timestamp: Date.now() - PENDING_SNAPSHOT_MAX_AGE_MS - 1,
        basedOn: null,
      }),
    );
    expect(readPendingUserDataSnapshot()).toBeNull();
    expect(memoryStorage.getItem(PENDING_SAVE_STORAGE_KEY)).toBeNull();
  });

  it('reports a failed staging write when sessionStorage quota is exceeded', () => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('sessionStorage', memoryStorage);
    vi.spyOn(memoryStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    expect(savePendingUserDataSnapshot({ settings: {} }, { basedOn: null })).toBe(false);
  });

  it('only restores a snapshot when storage still matches the fingerprint it was based on', () => {
    const base = { settings: { theme: 'default' }, marker: 1 };
    const updated = { settings: { theme: 'default' }, marker: 2 };
    const newer = { settings: { theme: 'default' }, marker: 3 };
    const baseFingerprint = computeUserDataFingerprint(base);
    const snapshot = {
      version: PENDING_SNAPSHOT_VERSION,
      data: updated,
      timestamp: Date.now(),
      basedOn: baseFingerprint,
    };

    expect(decidePendingSnapshotRecovery(snapshot, base)).toBe('restore');
    expect(decidePendingSnapshotRecovery(snapshot, updated)).toBe('already-applied');
    // Another tab saved newer data after the snapshot was staged.
    expect(decidePendingSnapshotRecovery(snapshot, newer)).toBe('discard');
    // Storage became empty after being populated when the snapshot was staged.
    expect(decidePendingSnapshotRecovery(snapshot, undefined)).toBe('discard');
    // Fresh installs have no stored data yet and can restore a snapshot based on absence.
    expect(decidePendingSnapshotRecovery({ ...snapshot, basedOn: null }, undefined)).toBe(
      'restore',
    );
  });

  it('computes the same fingerprint regardless of object property order', () => {
    expect(computeUserDataFingerprint({ b: 1, a: { d: 2, c: 3 } })).toBe(
      computeUserDataFingerprint({ a: { c: 3, d: 2 }, b: 1 }),
    );
    expect(computeUserDataFingerprint({ a: 1 })).not.toBe(computeUserDataFingerprint({ a: 2 }));
  });

  it('matches JSON storage semantics for undefined, function, and symbol values', () => {
    const droppedKeys = computeUserDataFingerprint({ a: 1, b: undefined });
    expect(droppedKeys).toBe(computeUserDataFingerprint({ a: 1 }));
    expect(droppedKeys).toBe(computeUserDataFingerprint({ a: 1, fn: () => 1, sym: Symbol('x') }));
    // Array elements are serialized as null by JSON, matching storage round-trips.
    expect(computeUserDataFingerprint([1, undefined])).toBe(computeUserDataFingerprint([1, null]));
  });
});
