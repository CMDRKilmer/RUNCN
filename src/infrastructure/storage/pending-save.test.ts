import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  PENDING_SAVE_STORAGE_KEY,
  clearPendingUserDataSnapshot,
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

  it('stores a secret-stripped snapshot, reads it back, and clears it', () => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', memoryStorage);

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

    expect(savePendingUserDataSnapshot(data)).toBe(true);
    const raw = memoryStorage.getItem(PENDING_SAVE_STORAGE_KEY) ?? '';
    expect(raw).not.toContain('sk-secret-1');
    expect(raw).not.toContain('s3-secret-1');

    const pending = readPendingUserDataSnapshot();
    expect(pending).not.toBeNull();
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

  it('discards malformed snapshots instead of blocking recovery', () => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', memoryStorage);

    memoryStorage.setItem(PENDING_SAVE_STORAGE_KEY, 'not-json');
    expect(readPendingUserDataSnapshot()).toBeNull();
    expect(memoryStorage.getItem(PENDING_SAVE_STORAGE_KEY)).toBeNull();

    memoryStorage.setItem(PENDING_SAVE_STORAGE_KEY, JSON.stringify({ data: null, timestamp: 1 }));
    expect(readPendingUserDataSnapshot()).toBeNull();
    expect(memoryStorage.getItem(PENDING_SAVE_STORAGE_KEY)).toBeNull();
  });

  it('reports a failed staging write when localStorage quota is exceeded', () => {
    memoryStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', memoryStorage);
    vi.spyOn(memoryStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });

    expect(savePendingUserDataSnapshot({ settings: {} })).toBe(false);
  });
});
