// Shared secret-field descriptors for userData persistence, backups, startup
// rehydration, and cloud sync. Every credential that must live exclusively in
// the encrypted `rp-secret-keys` store is listed here so storage stripping,
// backup sanitization, and import reconciliation stay single-sourced.

export const S3_SECRET_KEY_ID = 'sync:s3:secretAccessKey';

interface TranslationConfigsLike {
  [id: string]: { apiKey?: unknown } | null | undefined;
}

interface CloudSyncS3Like {
  secretAccessKey?: unknown;
}

interface UserDataSecretRoot {
  settings?: {
    translation?: {
      providerConfigs?: unknown;
    } | null;
    cloudSync?: {
      s3?: unknown;
    } | null;
  } | null;
}

function getTranslationConfigs(data: unknown): TranslationConfigsLike | undefined {
  if (data === null || typeof data !== 'object') {
    return undefined;
  }
  const configs = (data as UserDataSecretRoot).settings?.translation?.providerConfigs;
  if (configs === null || configs === undefined || typeof configs !== 'object') {
    return undefined;
  }
  return configs as TranslationConfigsLike;
}

function getS3Config(data: unknown): CloudSyncS3Like | undefined {
  if (data === null || typeof data !== 'object') {
    return undefined;
  }
  const s3 = (data as UserDataSecretRoot).settings?.cloudSync?.s3;
  if (s3 === null || s3 === undefined || typeof s3 !== 'object') {
    return undefined;
  }
  return s3 as CloudSyncS3Like;
}

export function hasSecretSlots(data: unknown): boolean {
  return getTranslationConfigs(data) !== undefined || getS3Config(data) !== undefined;
}

export function hasAnyStoredSecret(data: unknown): boolean {
  const configs = getTranslationConfigs(data);
  if (configs !== undefined) {
    for (const id of Object.keys(configs)) {
      const cfg = configs[id];
      if (cfg !== null && cfg !== undefined && typeof cfg === 'object') {
        if (typeof cfg.apiKey === 'string' && cfg.apiKey.length > 0) {
          return true;
        }
      }
    }
  }
  const s3 = getS3Config(data);
  if (s3 !== undefined && typeof s3.secretAccessKey === 'string' && s3.secretAccessKey.length > 0) {
    return true;
  }
  return false;
}

export function collectSecretEntries(data: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  const configs = getTranslationConfigs(data);
  if (configs !== undefined) {
    for (const id of Object.keys(configs)) {
      const cfg = configs[id];
      if (cfg !== null && cfg !== undefined && typeof cfg === 'object') {
        if (typeof cfg.apiKey === 'string' && cfg.apiKey.length > 0) {
          result[id] = cfg.apiKey;
        }
      }
    }
  }
  const s3 = getS3Config(data);
  if (s3 !== undefined && typeof s3.secretAccessKey === 'string' && s3.secretAccessKey.length > 0) {
    result[S3_SECRET_KEY_ID] = s3.secretAccessKey;
  }
  return result;
}

export function setSecretEntry(data: unknown, id: string, value: string): void {
  if (id === S3_SECRET_KEY_ID) {
    const s3 = getS3Config(data);
    if (s3 !== undefined) {
      s3.secretAccessKey = value;
    }
    return;
  }
  const configs = getTranslationConfigs(data);
  if (configs === undefined) {
    return;
  }
  const existing = configs[id];
  if (existing !== null && existing !== undefined && typeof existing === 'object') {
    existing.apiKey = value;
  } else {
    configs[id] = { apiKey: value };
  }
}

export function formatSecretFieldLabel(id: string): string {
  if (id === S3_SECRET_KEY_ID) {
    return 'S3 Secret Access Key';
  }
  return id;
}

export function stripSecretsForStorage<T>(data: T): T {
  if (data === null || data === undefined || typeof data !== 'object') {
    return data;
  }
  const clone = JSON.parse(JSON.stringify(data)) as T;
  const configs = getTranslationConfigs(clone);
  if (configs !== undefined) {
    for (const id of Object.keys(configs)) {
      const cfg = configs[id];
      if (cfg !== null && cfg !== undefined && typeof cfg === 'object') {
        cfg.apiKey = '';
      }
    }
  }
  const s3 = getS3Config(clone);
  if (s3 !== undefined) {
    s3.secretAccessKey = '';
  }
  return clone;
}
