import { afterEach, describe, expect, it, vi } from 'vitest';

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

describe('user-data-backup force option and secret stripping', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it('throttles normal backups within 24h, bypasses throttle with force:true, and strips all secrets', async () => {
    const memoryStorage = createMemoryStorage();
    vi.stubGlobal('localStorage', memoryStorage);
    vi.resetModules();

    const { backupUserData, getUserDataBackups } = await import('./user-data-backup');

    const first = {
      settings: {
        theme: 'default',
        translation: {
          providerConfigs: {
            OPENAI_LLM: { apiKey: 'sk-secret-1', apiUrl: '', apiModel: '' },
          },
        },
        cloudSync: {
          provider: 'S3',
          s3: {
            endpoint: 'https://r2.example.com',
            region: 'auto',
            bucket: 'b',
            objectKey: 'k',
            forcePathStyle: true,
            accessKeyId: 'AKIA1',
            secretAccessKey: 's3-secret-1',
          },
        },
      },
    };

    expect(backupUserData(first)).toBe(true);
    expect(getUserDataBackups()).toHaveLength(1);

    // Second regular call within 24h is throttled.
    expect(backupUserData({ ...first, marker: 'throttled' })).toBe(true);
    expect(getUserDataBackups()).toHaveLength(1);

    // Forced pre-pull backup bypasses the 24h throttle and receives a strictly newer timestamp.
    expect(backupUserData({ ...first, marker: 'forced' }, { force: true })).toBe(true);
    const backups = getUserDataBackups();
    expect(backups).toHaveLength(2);
    expect(backups[0].data.marker).toBe('forced');
    expect(backups[0].timestamp).toBeGreaterThan(backups[1].timestamp);

    const rawStored = memoryStorage.getItem('refined-prun') ?? '';
    expect(rawStored).not.toContain('sk-secret-1');
    expect(rawStored).not.toContain('s3-secret-1');
  });
});
