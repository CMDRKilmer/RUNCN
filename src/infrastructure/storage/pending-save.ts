import { stripSecretsForStorage } from './secret-fields';

// Recovery snapshot written right before an extension-context-invalidated
// page reloads, and consumed by the freshly injected content script on the
// next load. Stored in localStorage so it survives the reload and remains
// available even while chrome.storage is unreachable.
export const PENDING_SAVE_STORAGE_KEY = 'refined-prun-pending-save';

export interface PendingUserDataSnapshot {
  data: unknown;
  timestamp: number;
}

function getLocalStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') {
      return null;
    }
    return localStorage;
  } catch {
    return null;
  }
}

export function savePendingUserDataSnapshot(data: unknown): boolean {
  const storage = getLocalStorage();
  if (storage === null) {
    return false;
  }
  try {
    const snapshot: PendingUserDataSnapshot = {
      data: stripSecretsForStorage(data),
      timestamp: Date.now(),
    };
    storage.setItem(PENDING_SAVE_STORAGE_KEY, JSON.stringify(snapshot));
    return true;
  } catch (error) {
    console.warn('refined-prun: Failed to stage pending user data snapshot', error);
    return false;
  }
}

export function readPendingUserDataSnapshot(): PendingUserDataSnapshot | null {
  const storage = getLocalStorage();
  if (storage === null) {
    return null;
  }
  let raw: string | null;
  try {
    raw = storage.getItem(PENDING_SAVE_STORAGE_KEY);
  } catch {
    return null;
  }
  if (raw === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown> | null;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid pending user data snapshot wrapper');
    }
    const data = parsed.data;
    if (data === null || data === undefined || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Invalid pending user data snapshot payload');
    }
    return {
      data,
      timestamp: typeof parsed.timestamp === 'number' ? parsed.timestamp : 0,
    };
  } catch (error) {
    console.warn('refined-prun: Discarding invalid pending user data snapshot', error);
    try {
      storage.removeItem(PENDING_SAVE_STORAGE_KEY);
    } catch {
      // Ignore cleanup failures; the invalid entry will be retried next load.
    }
    return null;
  }
}

export function clearPendingUserDataSnapshot(): void {
  const storage = getLocalStorage();
  if (storage === null) {
    return;
  }
  try {
    storage.removeItem(PENDING_SAVE_STORAGE_KEY);
  } catch (error) {
    console.warn('refined-prun: Failed to clear pending user data snapshot', error);
  }
}
