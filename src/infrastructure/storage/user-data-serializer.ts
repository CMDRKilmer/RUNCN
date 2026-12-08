import { downloadJson, uploadJson } from '@src/utils/json-file';
import { migrateUserData } from '@src/store/user-data-migrations';
import { applyInitialUserData, applyUserData, userData } from '@src/store/user-data';
import { deepToRaw } from '@src/utils/deep-to-raw';
import { backupUserData, getUserDataBackups } from '@src/infrastructure/storage/user-data-backup';
import { userDataStore } from '@src/infrastructure/prun-api/data/user-data';
import dayjs from 'dayjs';
import {
  isEncryptedApiKeyValue,
  postSaveSecretKeys,
  postSaveUserData,
  resolveApiKey,
} from './api-key-gateway';
import { clearStorageSaveError, showStorageSaveError } from './storage-error-banner';

const fileType = 'rp-user-data';
const SAVE_TIMEOUT_MS = 10_000;
let nextSaveRequestId = 0;
let saveQueue: Promise<boolean> = Promise.resolve(true);
let userDataMutationEpoch = 0;
let secretsRecovered = false;
let pageHoldsSecrets = false;

function isSecretsLoadFailed(): boolean {
  return !secretsRecovered && config.secretsLoadFailed === true;
}

function hasAnyApiKey(data: unknown): boolean {
  if (data === null || typeof data !== 'object') {
    return false;
  }
  const configs = (data as { settings?: { translation?: { providerConfigs?: unknown } } })?.settings
    ?.translation?.providerConfigs;
  if (configs === null || typeof configs !== 'object') {
    return false;
  }
  const configMap = configs as Record<string, unknown>;
  for (const id of Object.keys(configMap)) {
    const cfg = configMap[id];
    if (cfg !== null && typeof cfg === 'object') {
      const apiKey = (cfg as { apiKey?: unknown }).apiKey;
      if (typeof apiKey === 'string' && apiKey.length > 0) {
        return true;
      }
    }
  }
  return false;
}

export function loadUserData() {
  let loaded = false;
  let userDataToLoad = config.userData;
  if (!userDataToLoad) {
    const backups = getUserDataBackups();
    if (backups.length > 0) {
      userDataToLoad = backups[0].data;
    }
  }
  if (userDataToLoad) {
    try {
      const userData = migrateUserData(userDataToLoad);
      applyUserData(userData);
      loaded = true;
    } catch (e) {
      console.error('Error loading user data', e);
      loaded = false;
    }
  }
  if (loaded) {
    pageHoldsSecrets = hasAnyApiKey(userData);
  } else {
    pageHoldsSecrets = false;
    migrateUserData(userData);
    disableFullEquityModeForNewUsers();
  }
  watchUserData();
}

function disableFullEquityModeForNewUsers() {
  const age = dayjs.duration(Date.now() - userDataStore.created.timestamp).asDays();
  userData.fullEquityMode = age >= 90;
}

function watchUserData() {
  let saveQueued = false;

  watch(
    userData,
    () => {
      if (import.meta.env.DEV) {
        // Never log the live object: providerConfigs[*].apiKey holds
        // either an encrypted-at-rest wrapper or (transiently) a
        // plaintext. Either way we only report whether *something* is
        // configured, never the key itself.
        const translation = userData.settings.translation;
        const provider = translation.provider;
        const hasKey = (translation.providerConfigs[provider]?.apiKey ?? '').length > 0;
        console.log('userData changed', {
          provider,
          hasApiKey: hasKey,
          enabled: translation.enabled,
        });
      }
      if (!saveQueued) {
        setTimeout(() => {
          void saveUserData().catch(error => {
            console.error('refined-prun: Failed to save user data', error);
          });
          saveQueued = false;
        }, 1000);
        saveQueued = true;
      }
    },
    { deep: true },
  );
}

export interface SaveUserDataOptions {
  skipSecretKeysSave?: boolean;
  allowSecretKeysOverwrite?: boolean;
}

export interface ImportUserDataResult {
  skippedSecretProviders: string[];
}

export function saveUserData(options?: SaveUserDataOptions): Promise<boolean> {
  const requestId = ++nextSaveRequestId;
  const data = deepToRaw(userData);
  const task = saveQueue
    .catch(() => false)
    .then(() => persistUserDataSnapshot(data, requestId, options));
  saveQueue = task;
  return task;
}

export async function flushUserDataSaves(): Promise<boolean> {
  let lastOk = true;
  let observedId = -1;
  while (observedId !== nextSaveRequestId) {
    observedId = nextSaveRequestId;
    lastOk = await saveQueue;
  }
  return lastOk;
}

function stripApiKeysForStorage(data: unknown): unknown {
  if (data === null || typeof data !== 'object') {
    return data;
  }
  const root = data as Record<string, unknown>;
  const settings = root.settings;
  if (settings === null || typeof settings !== 'object') {
    return data;
  }
  const settingsObj = settings as Record<string, unknown>;
  const translation = settingsObj.translation;
  if (translation === null || typeof translation !== 'object') {
    return data;
  }
  const translationObj = translation as Record<string, unknown>;
  const providerConfigs = translationObj.providerConfigs;
  if (providerConfigs === null || typeof providerConfigs !== 'object') {
    return data;
  }
  const configsObj = providerConfigs as Record<string, unknown>;
  const strippedConfigs: Record<string, unknown> = {};
  for (const id of Object.keys(configsObj)) {
    const cfg = configsObj[id];
    if (cfg !== null && typeof cfg === 'object') {
      strippedConfigs[id] = { ...(cfg as Record<string, unknown>), apiKey: '' };
    } else {
      strippedConfigs[id] = cfg;
    }
  }
  return {
    ...root,
    settings: {
      ...settingsObj,
      translation: {
        ...translationObj,
        providerConfigs: strippedConfigs,
      },
    },
  };
}

async function persistUserDataSnapshot(
  data: unknown,
  requestId: number,
  options?: SaveUserDataOptions,
): Promise<boolean> {
  // Persist API keys exclusively via the encrypted rp-secret-keys channel and
  // strip apiKey fields from the rp-user-data copy so plaintext keys are never
  // written to rp-user-data. Startup rehydrates apiKey from rp-secret-keys.
  const skipSecretKeysSave = options?.skipSecretKeysSave === true;
  const allowSecretKeysOverwrite = options?.allowSecretKeysOverwrite === true;
  const secretsLoadUnrecovered = isSecretsLoadFailed() && !allowSecretKeysOverwrite;
  const configs = (data as { settings?: { translation?: { providerConfigs?: unknown } } })?.settings
    ?.translation?.providerConfigs;
  const hasConfigs = typeof configs === 'object' && configs !== null;
  const configMap = hasConfigs ? (configs as Record<string, { apiKey?: string }>) : undefined;
  const secretKeys: Record<string, string> = {};
  let hasUnresolvedSecret = false;
  try {
    if (!skipSecretKeysSave && configMap !== undefined) {
      for (const id of Object.keys(configMap)) {
        const config = configMap[id];
        if (config === undefined || typeof config !== 'object' || config === null) {
          continue;
        }
        const wrapped = config.apiKey;
        if (typeof wrapped !== 'string' || wrapped.length === 0) {
          continue;
        }
        if (!isEncryptedApiKeyValue(wrapped)) {
          // Plaintext key (e.g. newly entered or legacy data). Ship via the
          // encrypted secrets channel only.
          secretKeys[id] = wrapped;
          continue;
        }
        const plain = await resolveApiKey(wrapped);
        if (plain.length > 0) {
          secretKeys[id] = plain;
        } else {
          hasUnresolvedSecret = true;
        }
      }
    }
    const persistedData = stripApiKeysForStorage(data);
    const userDataResult = await postSaveUserData(persistedData, SAVE_TIMEOUT_MS);
    if (!userDataResult.ok) {
      showStorageSaveError(userDataResult.error ?? 'Unknown storage error');
      return false;
    }
    if (!skipSecretKeysSave) {
      if (secretsLoadUnrecovered) {
        if (Object.keys(secretKeys).length > 0 || hasUnresolvedSecret) {
          console.warn(
            'refined-prun: Skipping secret keys save because stored secrets failed to load at startup',
          );
          showStorageSaveError('启动时密钥加载失败，已跳过密钥写入以免覆盖旧密钥，请刷新页面重试');
          return false;
        }
        // Normal settings were saved; leave unverified rp-secret-keys untouched.
      } else if (hasUnresolvedSecret) {
        console.warn(
          'refined-prun: Skipping secret keys save because one or more encrypted keys could not be resolved',
        );
        showStorageSaveError('部分加密 API Key 解密失败，已跳过密钥写入');
        return false;
      } else if (configMap !== undefined) {
        const isClear = Object.keys(secretKeys).length === 0;
        if (!isClear || pageHoldsSecrets || allowSecretKeysOverwrite) {
          const secretResult = await postSaveSecretKeys(secretKeys, SAVE_TIMEOUT_MS, {
            clear: isClear,
            allowOverwrite: allowSecretKeysOverwrite,
          });
          if (!secretResult.ok) {
            showStorageSaveError(secretResult.error ?? 'Unknown storage error');
            return false;
          }
          pageHoldsSecrets = !isClear;
          if (allowSecretKeysOverwrite) {
            secretsRecovered = true;
          }
        }
      }
    }
    if (requestId === nextSaveRequestId) {
      clearStorageSaveError();
    }
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showStorageSaveError(message);
    return false;
  } finally {
    // Persist localStorage backup after primary storage settles so a backup
    // quota failure can never block chrome.storage.local persistence, while
    // still attempting a best-effort fallback copy when primary save fails.
    try {
      backupUserData(data);
    } catch (error) {
      console.warn('refined-prun: Failed to save user data backup', error);
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function restoreBackup(backup: any): Promise<ImportUserDataResult | null> {
  const restoreEpoch = ++userDataMutationEpoch;
  const migrated = migrateUserData(backup);
  const currentConfigs = deepToRaw(userData).settings?.translation?.providerConfigs as
    Record<string, { apiKey?: string }> | undefined;
  const skippedSecretProviders = await reconcileImportedSecrets(migrated, currentConfigs);
  if (restoreEpoch !== userDataMutationEpoch) {
    return null;
  }
  applyUserData(migrated);
  return { skippedSecretProviders };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function downloadBackup(backup: any, timestamp: number) {
  const json = {
    type: fileType,
    data: backup,
  };
  downloadJson(json, `${fileType}-${timestamp}.json`);
}

export async function reconcileImportedSecrets(
  migrated: unknown,
  currentConfigs?: Record<string, { apiKey?: string }>,
): Promise<string[]> {
  const importedConfigs = (
    migrated as { settings?: { translation?: { providerConfigs?: unknown } } }
  )?.settings?.translation?.providerConfigs as Record<string, { apiKey?: string }> | undefined;
  if (importedConfigs === undefined || importedConfigs === null) {
    return [];
  }
  const skippedProviders: string[] = [];
  for (const id of Object.keys(importedConfigs)) {
    const cfg = importedConfigs[id];
    if (cfg === undefined || typeof cfg !== 'object' || cfg === null) {
      continue;
    }
    const wrapped = cfg.apiKey;
    if (typeof wrapped !== 'string' || !isEncryptedApiKeyValue(wrapped)) {
      continue;
    }
    const plain = await resolveApiKey(wrapped);
    if (plain.length === 0) {
      skippedProviders.push(id);
    }
  }
  if (skippedProviders.length > 0) {
    // Keep existing in-memory credentials intact so neither the import save nor
    // the debounced watcher overwrites stored secrets with an incomplete table.
    for (const id of Object.keys(importedConfigs)) {
      const cfg = importedConfigs[id];
      if (cfg !== undefined && typeof cfg === 'object' && cfg !== null) {
        cfg.apiKey = currentConfigs?.[id]?.apiKey ?? '';
      }
    }
    if (currentConfigs !== undefined) {
      for (const id of Object.keys(currentConfigs)) {
        const existing = currentConfigs[id];
        if (
          existing !== undefined &&
          typeof existing.apiKey === 'string' &&
          existing.apiKey.length > 0 &&
          importedConfigs[id] === undefined
        ) {
          importedConfigs[id] = { ...existing };
        }
      }
    }
  }
  return skippedProviders;
}

export function importUserData(onSuccess?: (result: ImportUserDataResult) => void) {
  const importEpoch = ++userDataMutationEpoch;
  uploadJson(json => {
    if (importEpoch !== userDataMutationEpoch || json?.type !== fileType) {
      return;
    }
    void (async () => {
      const migrated = migrateUserData(json.data);
      const currentConfigs = deepToRaw(userData).settings?.translation?.providerConfigs as
        Record<string, { apiKey?: string }> | undefined;
      const skippedSecretProviders = await reconcileImportedSecrets(migrated, currentConfigs);
      if (importEpoch !== userDataMutationEpoch) {
        return;
      }
      applyUserData(migrated);
      onSuccess?.({ skippedSecretProviders });
    })();
  });
}

export function exportUserData() {
  const json = {
    type: fileType,
    data: userData,
  };
  downloadJson(json, `${fileType}-${Date.now()}.json`);
}

export function resetUserData() {
  userDataMutationEpoch++;
  applyInitialUserData();
  migrateUserData(userData);
}
