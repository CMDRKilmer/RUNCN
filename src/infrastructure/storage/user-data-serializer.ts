import { downloadJson, uploadJson } from '@src/utils/json-file';
import { migrateUserData } from '@src/store/user-data-migrations';
import { applyInitialUserData, applyUserData, userData } from '@src/store/user-data';
import { deepToRaw } from '@src/utils/deep-to-raw';
import { backupUserData, getUserDataBackups } from '@src/infrastructure/storage/user-data-backup';
import { userDataStore } from '@src/infrastructure/prun-api/data/user-data';
import dayjs from 'dayjs';
import {
  isEncryptedApiKeyValue,
  onIpcMessage,
  postSaveSecretKeys,
  postSaveUserData,
  resolveApiKey,
} from './api-key-gateway';
import {
  clearStorageLoadError,
  clearStorageSaveError,
  showExtensionReloadingNotice,
  showStorageLoadError,
  showStorageSaveError,
} from './storage-error-banner';
import {
  S3_SECRET_KEY_ID,
  collectSecretEntries,
  formatSecretFieldLabel,
  hasAnyStoredSecret,
  hasSecretSlots,
  stripSecretsForStorage,
} from './secret-fields';
import {
  clearPendingUserDataSnapshot,
  computeUserDataFingerprint,
  savePendingUserDataSnapshot,
} from './pending-save';
import { isExtensionContextInvalidatedError } from './extension-context';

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
let extensionContextWatcherRegistered = false;
let storedDataFingerprint: string | null = null;
let lastSavedSnapshotFingerprint: string | null = null;
let lastSavedSecretEntriesFingerprint: string | null = null;
let pendingSnapshotStaged = false;
let extensionSecretsUnsaved = false;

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
  return hasAnyStoredSecret(data);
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
  lastSavedSecretEntriesFingerprint = computeUserDataFingerprint(
    collectSecretEntries(deepToRaw(userData)),
  );
  showStorageLoadError(reason, { loadedFromBackup, primaryStorageEmpty });
}

export function loadUserData() {
  watchExtensionContextInvalidation();
  userDataReadOnly = false;
  userDataLoadFailureReason = undefined;
  userDataLoadedFromBackup = false;
  userDataPrimaryStorageEmpty = false;
  storedDataFingerprint = null;
  lastSavedSnapshotFingerprint = null;
  lastSavedSecretEntriesFingerprint = null;
  pendingSnapshotStaged = false;
  extensionSecretsUnsaved = false;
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
      storedDataFingerprint = computeUserDataFingerprint(config.userData);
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
  lastSavedSnapshotFingerprint = computeUserDataFingerprint(getSanitizedUserDataSnapshot());
  lastSavedSecretEntriesFingerprint = computeUserDataFingerprint(
    collectSecretEntries(deepToRaw(userData)),
  );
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

function stripApiKeysForStorage<T>(data: T): T {
  return stripSecretsForStorage(data);
}

export function getSanitizedUserDataSnapshot() {
  return stripSecretsForStorage(deepToRaw(userData));
}

export function createForcedLocalBackup(): boolean {
  return backupUserData(getSanitizedUserDataSnapshot(), { force: true });
}

function watchExtensionContextInvalidation() {
  if (extensionContextWatcherRegistered) {
    return;
  }
  extensionContextWatcherRegistered = true;
  onIpcMessage(data => {
    if (data.type === 'rp-extension-context-invalidated') {
      handleExtensionContextInvalidated();
    }
  });
}

type PendingSnapshotStageResult = 'staged' | 'unchanged' | 'failed';

function hasUnsavedSecretChanges(data: unknown): boolean {
  const rawSecretEntries = collectSecretEntries(data);
  if (lastSavedSecretEntriesFingerprint === null) {
    return Object.keys(rawSecretEntries).length > 0;
  }
  return computeUserDataFingerprint(rawSecretEntries) !== lastSavedSecretEntriesFingerprint;
}

function stageCurrentSnapshot(): PendingSnapshotStageResult {
  try {
    const snapshot = getSanitizedUserDataSnapshot();
    const fingerprint = computeUserDataFingerprint(snapshot);
    if (lastSavedSnapshotFingerprint !== null && fingerprint === lastSavedSnapshotFingerprint) {
      if (pendingSnapshotStaged) {
        clearPendingUserDataSnapshot();
        pendingSnapshotStaged = false;
      }
      return 'unchanged';
    }
    const staged = savePendingUserDataSnapshot(snapshot, { basedOn: storedDataFingerprint });
    pendingSnapshotStaged = staged;
    return staged ? 'staged' : 'failed';
  } catch (error) {
    console.warn('refined-prun: Failed to stage user data snapshot', error);
    return 'failed';
  }
}

function updateExtensionReloadNotice(stagingResult: PendingSnapshotStageResult) {
  showExtensionReloadingNotice({
    hasStagedSnapshot: pendingSnapshotStaged,
    stagingFailed: stagingResult === 'failed',
    secretsFailed: extensionSecretsUnsaved,
    onReload: handleReloadRequest,
  });
}

function handleExtensionContextInvalidated(options?: { secretsFailed?: boolean }) {
  if (options?.secretsFailed === true) {
    extensionSecretsUnsaved = true;
  }
  clearStorageSaveError();
  const stagingResult: PendingSnapshotStageResult = userDataReadOnly
    ? 'unchanged'
    : stageCurrentSnapshot();
  updateExtensionReloadNotice(stagingResult);
}

function handleReloadRequest() {
  if (!userDataReadOnly) {
    const stagingResult = stageCurrentSnapshot();
    if (stagingResult === 'failed') {
      updateExtensionReloadNotice('failed');
      const confirmed = window.confirm('未能暂存未保存的更改。确定已导出数据备份并刷新页面吗？');
      if (!confirmed) {
        return;
      }
    }
  }
  window.location.reload();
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
  const hasSecretsContainer = hasSecretSlots(data);
  const rawSecretEntries = collectSecretEntries(data);
  const secretKeys: Record<string, string> = {};
  let hasUnresolvedSecret = false;
  // The page holds secret material as soon as the snapshot carries any secret
  // (plaintext or session ciphertext), even when the write has not been
  // confirmed yet. Without this a save that timed out would leave the page
  // believing it never held a key, and the next explicit clear would be
  // skipped instead of removing the stored key.
  if (hasAnyApiKey(data)) {
    pageHoldsSecrets = true;
  }
  try {
    if (!skipSecretKeysSave && hasSecretsContainer) {
      for (const id of Object.keys(rawSecretEntries)) {
        const wrapped = rawSecretEntries[id];
        if (wrapped === undefined || wrapped.length === 0) {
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
      if (userDataResult.contextInvalidated === true) {
        handleExtensionContextInvalidated({
          secretsFailed: !skipSecretKeysSave && hasUnsavedSecretChanges(data),
        });
      } else {
        showStorageSaveError(userDataResult.error ?? 'Unknown storage error');
      }
      return false;
    }
    storedDataFingerprint = computeUserDataFingerprint(persistedData);
    lastSavedSnapshotFingerprint = storedDataFingerprint;
    if (pendingSnapshotStaged) {
      clearPendingUserDataSnapshot();
      pendingSnapshotStaged = false;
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
      } else if (hasSecretsContainer) {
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
            if (secretResult.contextInvalidated === true) {
              handleExtensionContextInvalidated({ secretsFailed: true });
            } else {
              showStorageSaveError(secretResult.error ?? 'Unknown storage error');
            }
            return false;
          }
          pageHoldsSecrets = !isClear;
          lastSavedSecretEntriesFingerprint = computeUserDataFingerprint(
            collectSecretEntries(data),
          );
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
    if (isExtensionContextInvalidatedError(error)) {
      handleExtensionContextInvalidated({
        secretsFailed: !skipSecretKeysSave && hasUnsavedSecretChanges(data),
      });
    } else {
      const message = error instanceof Error ? error.message : String(error);
      showStorageSaveError(message);
    }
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

export interface ApplyImportedUserDataOptions {
  preserveLocalCloudSync?: boolean;
}

export async function applyImportedUserData(
  rawData: unknown,
  options?: ApplyImportedUserDataOptions,
): Promise<ImportUserDataResult | null> {
  const mutationEpoch = ++userDataMutationEpoch;
  // Clone before migrating: reconcileImportedSecrets rewrites secret fields in
  // place, and external callers (such as the retained backup list) must keep
  // their own sanitized copy untouched.
  const migrated = migrateUserData(cloneUserData(rawData));
  const currentRaw = deepToRaw(userData);
  const currentConfigs = currentRaw.settings?.translation?.providerConfigs as
    Record<string, { apiKey?: string }> | undefined;
  const currentS3Secret = currentRaw.settings?.cloudSync?.s3?.secretAccessKey;
  const { skippedSecretProviders, hasValidImportedSecrets } =
    await reconcileImportedSecretsDetailed(migrated, currentConfigs, {
      preserveExistingWhenEmpty: true,
      currentS3Secret,
    });
  if (mutationEpoch !== userDataMutationEpoch) {
    return null;
  }
  if (
    options?.preserveLocalCloudSync === true &&
    migrated.settings !== undefined &&
    migrated.settings !== null &&
    currentRaw.settings?.cloudSync !== undefined
  ) {
    migrated.settings.cloudSync = cloneUserData(currentRaw.settings.cloudSync);
  }
  applyUserData(migrated);
  return { skippedSecretProviders, hasValidImportedSecrets };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function restoreBackup(backup: any): Promise<ImportUserDataResult | null> {
  return await applyImportedUserData(backup);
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
  options?: { preserveExistingWhenEmpty?: boolean; currentS3Secret?: string },
): Promise<ImportUserDataResult> {
  const importedConfigs = (
    migrated as { settings?: { translation?: { providerConfigs?: unknown } } }
  )?.settings?.translation?.providerConfigs as Record<string, { apiKey?: string }> | undefined;
  const skippedProviders: string[] = [];
  let hasValidImportedSecrets = false;
  let hasValidTranslationSecrets = false;

  if (importedConfigs !== undefined && importedConfigs !== null) {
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
        hasValidTranslationSecrets = true;
        hasValidImportedSecrets = true;
        continue;
      }
      const plain = await resolveApiKey(wrapped);
      if (plain.length === 0) {
        skippedProviders.push(id);
      } else {
        hasValidTranslationSecrets = true;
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
            !hasValidTranslationSecrets &&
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
      !hasValidTranslationSecrets &&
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
  }

  // Reconcile S3 secret independently so importing translation keys never wipes
  // a locally configured S3 secret (and vice versa).
  const importedS3 = (migrated as { settings?: { cloudSync?: { s3?: unknown } } })?.settings
    ?.cloudSync?.s3 as { secretAccessKey?: string } | undefined;
  if (importedS3 !== undefined && importedS3 !== null && typeof importedS3 === 'object') {
    const wrappedS3 = importedS3.secretAccessKey;
    if (typeof wrappedS3 === 'string' && wrappedS3.length > 0) {
      if (!isEncryptedApiKeyValue(wrappedS3)) {
        hasValidImportedSecrets = true;
      } else {
        const plain = await resolveApiKey(wrappedS3);
        if (plain.length === 0) {
          skippedProviders.push(formatSecretFieldLabel(S3_SECRET_KEY_ID));
          importedS3.secretAccessKey = options?.currentS3Secret ?? '';
        } else {
          hasValidImportedSecrets = true;
        }
      }
    } else if (
      options?.preserveExistingWhenEmpty === true &&
      typeof options.currentS3Secret === 'string' &&
      options.currentS3Secret.length > 0
    ) {
      importedS3.secretAccessKey = options.currentS3Secret;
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
        const result = await applyImportedUserData(json.data);
        if (result === null) {
          return;
        }
        onSuccess?.(result);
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
