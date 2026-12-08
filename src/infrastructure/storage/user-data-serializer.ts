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
  if (!loaded) {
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

export function saveUserData(): Promise<boolean> {
  const requestId = ++nextSaveRequestId;
  const data = deepToRaw(userData);
  const task = saveQueue
    .catch(() => false)
    .then(() => persistUserDataSnapshot(data, requestId));
  saveQueue = task;
  return task;
}

async function persistUserDataSnapshot(data: unknown, requestId: number): Promise<boolean> {
  // The apiKey fields in userData are wrapped ciphertext by default.
  // Pull the plaintext out for any non-empty wrapped key and ship it
  // to the content script in a dedicated, separately-encrypted
  // message. The main userData blob is persisted with the ciphertext
  // values unchanged so reads on the next page load are self
  // contained.
  const configs = (data as { settings?: { translation?: { providerConfigs?: unknown } } })?.settings
    ?.translation?.providerConfigs as Record<string, { apiKey?: string }> | undefined;
  const secretKeys: Record<string, string> = {};
  let hasUnresolvedSecret = false;
  try {
    if (configs !== undefined) {
      for (const id of Object.keys(configs)) {
        const config = configs[id];
        if (config === undefined || typeof config !== 'object' || config === null) {
          continue;
        }
        const wrapped = config.apiKey;
        if (typeof wrapped !== 'string' || wrapped.length === 0) {
          continue;
        }
        if (!isEncryptedApiKeyValue(wrapped)) {
          // Plaintext key (e.g. legacy data). Just ship it as-is.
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
    const userDataResult = await postSaveUserData(data, SAVE_TIMEOUT_MS);
    if (!userDataResult.ok) {
      showStorageSaveError(userDataResult.error ?? 'Unknown storage error');
      return false;
    }
    if (hasUnresolvedSecret) {
      console.warn(
        'refined-prun: Skipping secret keys save because one or more encrypted keys could not be resolved',
      );
      showStorageSaveError('部分加密 API Key 解密失败，已跳过密钥写入');
      return false;
    }
    if (Object.keys(secretKeys).length > 0) {
      const secretResult = await postSaveSecretKeys(secretKeys, SAVE_TIMEOUT_MS);
      if (!secretResult.ok) {
        showStorageSaveError(secretResult.error ?? 'Unknown storage error');
        return false;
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
export function restoreBackup(backup: any) {
  const userData = migrateUserData(backup);
  applyUserData(userData);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function downloadBackup(backup: any, timestamp: number) {
  const json = {
    type: fileType,
    data: backup,
  };
  downloadJson(json, `${fileType}-${timestamp}.json`);
}

export function importUserData(onSuccess?: () => void) {
  uploadJson(json => {
    if (json?.type !== fileType) {
      return;
    }
    const userData = migrateUserData(json.data);
    applyUserData(userData);
    onSuccess?.();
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
  applyInitialUserData();
  migrateUserData(userData);
}
