import { describe, expect, it } from 'vitest';
import {
  collectSecretEntries,
  hasAnyStoredSecret,
  hasSecretSlots,
  S3_SECRET_KEY_ID,
  setSecretEntry,
  stripSecretsForStorage,
} from './secret-fields';
import { migrateUserData } from '@src/store/user-data-migrations';
import { initialUserData } from '@src/store/user-data';

describe('secret-fields', () => {
  it('collects and strips both translation apiKeys and S3 secretAccessKey without mutating input', () => {
    const sample = {
      settings: {
        translation: {
          providerConfigs: {
            OPENAI_LLM: {
              apiKey: 'sk-openai-plain',
              apiUrl: 'https://api.openai.com',
              apiModel: 'gpt-4o',
            },
            DEEPSEEK: { apiKey: '__rpenc__:{"v":1,"iv":"a","ct":"b"}', apiUrl: '', apiModel: '' },
            GOOGLE: { apiKey: '', apiUrl: '', apiModel: '' },
          },
        },
        cloudSync: {
          provider: 'S3',
          s3: {
            endpoint: 'https://r2.example.com',
            region: 'auto',
            bucket: 'prun-sync',
            objectKey: 'refined-prun/user-data.json.gz',
            forcePathStyle: true,
            accessKeyId: 'AKIAEXAMPLE',
            secretAccessKey: 'super-secret-s3-key',
          },
        },
      },
      balanceHistory: { v1: [[1, 2, 3, 4]], v2: [], v3: [] },
    };

    expect(hasSecretSlots(sample)).toBe(true);
    expect(hasAnyStoredSecret(sample)).toBe(true);
    expect(collectSecretEntries(sample)).toEqual({
      OPENAI_LLM: 'sk-openai-plain',
      DEEPSEEK: '__rpenc__:{"v":1,"iv":"a","ct":"b"}',
      'sync:s3:secretAccessKey': 'super-secret-s3-key',
    });

    const stripped = stripSecretsForStorage(sample);
    expect(stripped.settings.translation.providerConfigs.OPENAI_LLM.apiKey).toBe('');
    expect(stripped.settings.translation.providerConfigs.DEEPSEEK.apiKey).toBe('');
    expect(stripped.settings.cloudSync.s3.secretAccessKey).toBe('');
    expect(stripped.settings.cloudSync.s3.accessKeyId).toBe('AKIAEXAMPLE');
    expect(stripped.settings.cloudSync.s3.bucket).toBe('prun-sync');
    expect(stripped.balanceHistory.v1).toEqual([[1, 2, 3, 4]]);
    expect(hasAnyStoredSecret(stripped)).toBe(false);

    // Original object must stay untouched.
    expect(sample.settings.translation.providerConfigs.OPENAI_LLM.apiKey).toBe('sk-openai-plain');
    expect(sample.settings.cloudSync.s3.secretAccessKey).toBe('super-secret-s3-key');
  });

  it('writes secret entries back into translation and S3 slots', () => {
    const target = {
      settings: {
        translation: {
          providerConfigs: {
            OPENAI_LLM: { apiKey: '', apiUrl: '', apiModel: '' },
          },
        },
        cloudSync: {
          provider: 'S3',
          s3: {
            secretAccessKey: '',
          },
        },
      },
    };

    setSecretEntry(target, 'OPENAI_LLM', 'restored-openai');
    setSecretEntry(target, S3_SECRET_KEY_ID, 'restored-s3');

    expect(target.settings.translation.providerConfigs.OPENAI_LLM.apiKey).toBe('restored-openai');
    expect(target.settings.cloudSync.s3.secretAccessKey).toBe('restored-s3');
  });

  it('backfills default cloudSync settings during userData migration', () => {
    const legacy = structuredClone(initialUserData) as Record<string, unknown>;
    const legacySettings = legacy.settings as Record<string, unknown>;
    delete legacySettings.cloudSync;
    legacy.migrations = ['10.03.2026 Checkpoint'];

    const migrated = migrateUserData(legacy);
    expect(migrated.settings.cloudSync).toEqual({
      provider: 'ORG',
      s3: {
        endpoint: '',
        region: 'auto',
        bucket: '',
        objectKey: 'refined-prun/user-data.json.gz',
        forcePathStyle: true,
        accessKeyId: '',
        secretAccessKey: '',
      },
    });
  });
});
