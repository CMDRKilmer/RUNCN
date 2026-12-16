/* eslint-disable @typescript-eslint/no-explicit-any */
import { stripSecretsForStorage } from './secret-fields';

const storageKey = 'refined-prun';
const maxBackups = 5;
const hoursBetweenBackups = 24;

export interface UserDataBackup {
  data: any;
  timestamp: number;
}

export interface BackupUserDataOptions {
  force?: boolean;
}

interface Backups {
  backups: UserDataBackup[];
}

const refBackups = shallowRef<UserDataBackup[]>(loadBackups());

export function getUserDataBackups() {
  return refBackups.value;
}

function loadBackups() {
  try {
    const json = localStorage.getItem(storageKey);
    if (!json) {
      return [];
    }
    const backups = JSON.parse(json);
    if (!Array.isArray(backups?.backups)) {
      return [];
    }
    return (backups as Backups).backups;
  } catch {
    return [];
  }
}

function saveBackups(backups: UserDataBackup[]): boolean {
  try {
    // Every write goes through the sanitizer. The backup list can contain
    // entries that were restored into the page and rewritten there, and a
    // plaintext API key must never reach localStorage.
    const sanitized = backups.map(backup => ({
      ...backup,
      data: sanitizeForBackup(backup.data),
    }));
    localStorage.setItem(storageKey, JSON.stringify({ backups: sanitized }));
    refBackups.value = sanitized;
    return true;
  } catch (error) {
    console.warn('refined-prun: Failed to save user data backup to localStorage', error);
    return false;
  }
}

export function backupUserData(data: any, options?: BackupUserDataOptions): boolean {
  const backups = getUserDataBackups();
  const hasRecentBackup =
    options?.force !== true &&
    backups.length > 0 &&
    backups[0].timestamp > Date.now() - hoursBetweenBackups * 3600000;
  if (hasRecentBackup) {
    return true;
  }
  let sanitized: any;
  try {
    sanitized = sanitizeForBackup(data);
  } catch (error) {
    console.warn('refined-prun: Failed to sanitize user data for backup', error);
    return false;
  }
  const prevTimestamp = backups[0]?.timestamp ?? 0;
  const timestamp = Math.max(Date.now(), prevTimestamp + 1);
  const nextBackups = [
    {
      // Strip credentials before writing to localStorage. Any same-origin
      // script can read localStorage with no effort, so secrets must not live
      // there. Users restoring from backup will need to re-enter API keys.
      data: sanitized,
      timestamp,
    },
    ...backups,
  ].slice(0, maxBackups);
  return saveBackups(nextBackups);
}

// Returns a deep clone with all credential-bearing fields blanked out.
function sanitizeForBackup(data: any): any {
  return stripSecretsForStorage(data);
}

export function deleteUserDataBackup(backup: UserDataBackup) {
  // Match by timestamp: saveBackups rewrites the stored entries into fresh
  // objects, so object identity is not stable across writes.
  const backups = getUserDataBackups().filter(x => x.timestamp !== backup.timestamp);
  saveBackups(backups);
}
