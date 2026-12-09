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
import {
  clearStorageLoadError,
  clearStorageSaveError,
  showStorageLoadError,
  showStorageSaveError,
} from './storage-error-banner';

const fileType = 'rp-user-data';
const SAVE_TIMEOUT_MS = 10_000;
let nextSaveRequestId = 0;
let saveQueue: Promise<boolean> = Promise.resolve(true);
let userDataMutationEpoch = 0;
let secretsRecovered = false;
let pageHoldsSecrets = false;
let watchingUserData = false;
let userDataReadOnly = false;
let userDataLoadFailureReason: string | undefined;
let userDataLoadedFromBackup = false;
let userDataPrimaryStorageEmpty = false;

export function isUserDataReadOnly(): boolean {
  return userDataReadOnly;
}

function isSecretsLoadFailed(): boolean {
  return !secretsRecovered && config.secretsLoadFailed === true;
}

// The retained backup list must never share nested objects with the data
// that is loaded into the page. Restoring or importing rewrites the API key
// fields in place, and a later backup write would then persist those
// rewritten values (a plaintext key) into localStorage.
function cloneUserData<T>(data: T): T {
  if (data === null || data === undefined) {
    return data;
  }
  return JSON.parse(JSON.stringify(data)) as T;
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

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function tryLoadFromBackups(): { loaded: boolean; error?: string } {
  const backups = getUserDataBackups();
  if (!Array.isArray(backups)) {
    return { loaded: false, error: '本地备份数据格式无效' };
  }
  let firstError: string | undefined;
  for (const backup of backups) {
    try {
      if (
        backup === null ||
        typeof backup !== 'object' ||
        backup.data === null ||
        typeof backup.data !== 'object' ||
        Array.isArray(backup.data)
      ) {
        throw new Error('本地备份数据格式无效');
      }
      const migrated = migrateUserData(cloneUserData(backup.data));
      applyUserData(migrated);
      return { loaded: true };
    } catch (e) {
      console.error('Error loading user data backup', e);
      if (firstError === undefined) {
        firstError = formatErrorMessage(e);
      }
    }
  }
  return { loaded: false, error: firstError };
}

function enterReadOnlyMode(
  reason: string,
  loadedFromBackup: boolean,
  primaryStorageEmpty: boolean = false,
) {
  userDataReadOnly = true;
  userDataLoadFailureReason = reason;
  userDataLoadedFromBackup = loadedFromBackup;
  userDataPrimaryStorageEmpty = primaryStorageEmpty;
  showStorageLoadError(reason, { loadedFromBackup, primaryStorageEmpty });
}

export function loadUserData() {
  userDataReadOnly = false;
  userDataLoadFailureReason = undefined;
  userDataLoadedFromBackup = false;
  userDataPrimaryStorageEmpty = false;
  clearStorageLoadError();

  // Primary storage read failed at startup: try localStorage backups for a
  // usable read-only session, but never enable auto-save so stale or blank
  // state cannot overwrite real chrome.storage.local data.
  if (config.userDataLoadFailed === true) {
    const reason =
      typeof config.userDataLoadError === 'string' && config.userDataLoadError.length > 0
        ? config.userDataLoadError
        : '无法读取浏览器存储';
    const backupResult = tryLoadFromBackups();
    pageHoldsSecrets = backupResult.loaded ? hasAnyApiKey(userData) : false;
    enterReadOnlyMode(reason, backupResult.loaded);
    return;
  }

  // Primary storage read succeeded and returned a stored value.
  if (config.userData !== undefined) {
    if (
      config.userData === null ||
      typeof config.userData !== 'object' ||
      Array.isArray(config.userData)
    ) {
      const backupResult = tryLoadFromBackups();
      pageHoldsSecrets = backupResult.loaded ? hasAnyApiKey(userData) : false;
      enterReadOnlyMode('存储中的用户数据格式无效', backupResult.loaded);
      return;
    }
    try {
      const migrated = migrateUserData(cloneUserData(config.userData));
      applyUserData(migrated);
      pageHoldsSecrets = hasAnyApiKey(userData);
      watchUserData();
      return;
    } catch (e) {
      console.error('Error loading user data', e);
      const reason = `用户数据迁移失败：${formatErrorMessage(e)}`;
      const backupResult = tryLoadFromBackups();
      pageHoldsSecrets = backupResult.loaded ? hasAnyApiKey(userData) : false;
      enterReadOnlyMode(reason, backupResult.loaded);
      return;
    }
  }

  // Primary storage read succeeded and the key was absent. Restore from a
  // localStorage backup if one exists; otherwise initialize a fresh install.
  const backups = getUserDataBackups();
  if (Array.isArray(backups) && backups.length > 0) {
    const backupResult = tryLoadFromBackups();
    if (backupResult.loaded) {
      pageHoldsSecrets = hasAnyApiKey(userData);
      watchUserData();
      return;
    }
    pageHoldsSecrets = false;
    enterReadOnlyMode(`本地备份迁移失败：${backupResult.error ?? '未知错误'}`, false, true);
    return;
  }

  pageHoldsSecrets = false;
  try {
    migrateUserData(userData);
    disableFullEquityModeForNewUsers();
  } catch (e) {
    console.error('Error initializing fresh user data', e);
    enterReadOnlyMode(`初始化默认用户数据失败：${formatErrorMessage(e)}`, false);
    return;
  }
  watchUserData();
}

function disableFullEquityModeForNewUsers() {
  const age = dayjs.duration(Date.now() - userDataStore.created.timestamp).asDays();
  userData.fullEquityMode = age >= 90;
}

function watchUserData() {
  if (watchingUserData) {
    return;
  }
  watchingUserData = true;
  let saveQueued = false;

  watch(
    userData,
    () => {
      if (userDataReadOnly) {
        return;
      }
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
  allowOverwriteOnLoadFailure?: boolean;
}

export interface ImportUserDataResult {
  skippedSecretProviders: string[];
  hasValidImportedSecrets: boolean;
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
  const allowOverwriteOnLoadFailure = options?.allowOverwriteOnLoadFailure === true;
  if (userDataReadOnly && !allowOverwriteOnLoadFailure) {
    console.warn(
      'refined-prun: Skipping user data save because user data is in read-only degraded mode',
    );
    showStorageLoadError(userDataLoadFailureReason ?? '启动时加载或迁移用户数据失败', {
      loadedFromBackup: userDataLoadedFromBackup,
      primaryStorageEmpty: userDataPrimaryStorageEmpty,
    });
    return false;
  }
  const secretsLoadUnrecovered = isSecretsLoadFailed() && !allowSecretKeysOverwrite;
  const configs = (data as { settings?: { translation?: { providerConfigs?: unknown } } })?.settings
    ?.translation?.providerConfigs;
  const hasConfigs = typeof configs === 'object' && configs !== null;
  const configMap = hasConfigs ? (configs as Record<string, { apiKey?: string }>) : undefined;
  const secretKeys: Record<string, string> = {};
  let hasUnresolvedSecret = false;
  // The page holds secret material as soon as the snapshot carries an API
  // key (plaintext or session ciphertext), even when the write has not been
  // confirmed yet. Without this a save that timed out would leave the page
  // believing it never held a key, and the next explicit clear would be
  // skipped instead of removing the stored key.
  if (hasAnyApiKey(data)) {
    pageHoldsSecrets = true;
  }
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
    const userDataResult = await postSaveUserData(persistedData, SAVE_TIMEOUT_MS, {
      allowOverwrite: allowOverwriteOnLoadFailure,
    });
    if (!userDataResult.ok) {
      showStorageSaveError(userDataResult.error ?? 'Unknown storage error');
      return false;
    }
    if (userDataReadOnly && allowOverwriteOnLoadFailure) {
      userDataReadOnly = false;
      userDataLoadFailureReason = undefined;
      userDataLoadedFromBackup = false;
      userDataPrimaryStorageEmpty = false;
      clearStorageLoadError();
      watchUserData();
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
        // An empty key table only means "remove the stored keys" when this
        // page held a key before. A page that never loaded one must not
        // wipe the keys that another tab saved.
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
      // Backups live in localStorage, which any same-origin script can read.
      // Persist the stripped snapshot so a plaintext API key never ends up
      // in a backup (and never leaves through an exported backup file).
      backupUserData(stripApiKeysForStorage(data));
    } catch (error) {
      console.warn('refined-prun: Failed to save user data backup', error);
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function restoreBackup(backup: any): Promise<ImportUserDataResult | null> {
  const restoreEpoch = ++userDataMutationEpoch;
  // Clone before migrating: reconcileImportedSecrets rewrites the API key
  // fields in place, and the backup list has to keep its own copy so that
  // deleting another backup cannot write those values into localStorage.
  const migrated = migrateUserData(cloneUserData(backup));
  const currentConfigs = deepToRaw(userData).settings?.translation?.providerConfigs as
    Record<string, { apiKey?: string }> | undefined;
  const { skippedSecretProviders, hasValidImportedSecrets } =
    await reconcileImportedSecretsDetailed(migrated, currentConfigs, {
      preserveExistingWhenEmpty: true,
    });
  if (restoreEpoch !== userDataMutationEpoch) {
    return null;
  }
  applyUserData(migrated);
  return { skippedSecretProviders, hasValidImportedSecrets };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function downloadBackup(backup: any, timestamp: number) {
  const json = {
    type: fileType,
    data: backup,
  };
  downloadJson(json, `${fileType}-${timestamp}.json`);
}

async function reconcileImportedSecretsDetailed(
  migrated: unknown,
  currentConfigs?: Record<string, { apiKey?: string }>,
  options?: { preserveExistingWhenEmpty?: boolean },
): Promise<ImportUserDataResult> {
  const importedConfigs = (
    migrated as { settings?: { translation?: { providerConfigs?: unknown } } }
  )?.settings?.translation?.providerConfigs as Record<string, { apiKey?: string }> | undefined;
  if (importedConfigs === undefined || importedConfigs === null) {
    return { skippedSecretProviders: [], hasValidImportedSecrets: false };
  }
  const skippedProviders: string[] = [];
  let hasValidImportedSecrets = false;
  for (const id of Object.keys(importedConfigs)) {
    const cfg = importedConfigs[id];
    if (cfg === undefined || typeof cfg !== 'object' || cfg === null) {
      continue;
    }
    const wrapped = cfg.apiKey;
    if (typeof wrapped !== 'string' || wrapped.length === 0) {
      continue;
    }
    if (!isEncryptedApiKeyValue(wrapped)) {
      hasValidImportedSecrets = true;
      continue;
    }
    const plain = await resolveApiKey(wrapped);
    if (plain.length === 0) {
      skippedProviders.push(id);
    } else {
      hasValidImportedSecrets = true;
    }
  }
  if (skippedProviders.length > 0) {
    // Only restore existing keys for providers whose imported ciphertext could
    // not be resolved, keeping any valid plaintext or resolvable imported keys.
    for (const id of skippedProviders) {
      const cfg = importedConfigs[id];
      if (cfg !== undefined && typeof cfg === 'object' && cfg !== null) {
        cfg.apiKey = currentConfigs?.[id]?.apiKey ?? '';
      }
    }
    if (currentConfigs !== undefined) {
      for (const id of Object.keys(currentConfigs)) {
        const existing = currentConfigs[id];
        if (
          existing === undefined ||
          typeof existing.apiKey !== 'string' ||
          existing.apiKey.length === 0
        ) {
          continue;
        }
        const target = importedConfigs[id];
        if (target === undefined) {
          importedConfigs[id] = { ...existing };
        } else if (
          options?.preserveExistingWhenEmpty === true &&
          !hasValidImportedSecrets &&
          typeof target === 'object' &&
          target !== null &&
          (typeof target.apiKey !== 'string' || target.apiKey.length === 0)
        ) {
          target.apiKey = existing.apiKey;
        }
      }
    }
  } else if (
    options?.preserveExistingWhenEmpty === true &&
    !hasValidImportedSecrets &&
    currentConfigs !== undefined
  ) {
    // Sanitized backups / exported backup files have all apiKey fields stripped.
    // Preserve the current session's credentials so restoring or importing them
    // does not treat stripped fields as an explicit request to delete stored keys.
    for (const id of Object.keys(currentConfigs)) {
      const existing = currentConfigs[id];
      if (
        existing === undefined ||
        typeof existing.apiKey !== 'string' ||
        existing.apiKey.length === 0
      ) {
        continue;
      }
      const target = importedConfigs[id];
      if (target !== undefined && typeof target === 'object' && target !== null) {
        target.apiKey = existing.apiKey;
      } else {
        importedConfigs[id] = { ...existing };
      }
    }
  }
  return { skippedSecretProviders: skippedProviders, hasValidImportedSecrets };
}

export async function reconcileImportedSecrets(
  migrated: unknown,
  currentConfigs?: Record<string, { apiKey?: string }>,
  options?: { preserveExistingWhenEmpty?: boolean },
): Promise<string[]> {
  const { skippedSecretProviders } = await reconcileImportedSecretsDetailed(
    migrated,
    currentConfigs,
    options,
  );
  return skippedSecretProviders;
}

export function importUserData(onSuccess?: (result: ImportUserDataResult) => void) {
  const importEpoch = ++userDataMutationEpoch;
  uploadJson(json => {
    if (importEpoch !== userDataMutationEpoch || json?.type !== fileType) {
      return;
    }
    if (json.data === null || typeof json.data !== 'object') {
      alert('Invalid JSON file.');
      return;
    }
    void (async () => {
      try {
        const migrated = migrateUserData(cloneUserData(json.data));
        const currentConfigs = deepToRaw(userData).settings?.translation?.providerConfigs as
          Record<string, { apiKey?: string }> | undefined;
        const { skippedSecretProviders, hasValidImportedSecrets } =
          await reconcileImportedSecretsDetailed(migrated, currentConfigs, {
            preserveExistingWhenEmpty: true,
          });
        if (importEpoch !== userDataMutationEpoch) {
          return;
        }
        applyUserData(migrated);
        onSuccess?.({ skippedSecretProviders, hasValidImportedSecrets });
      } catch (error) {
        console.error('Error importing user data', error);
        alert('Invalid JSON file.');
      }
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
