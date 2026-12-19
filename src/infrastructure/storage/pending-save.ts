import { stripSecretsForStorage } from './secret-fields';

// Recovery snapshot staged before the user reloads a page whose extension
// context was invalidated. sessionStorage is per-tab and survives a reload in
// the same tab, so concurrent tabs cannot overwrite each other's snapshot and
// closing the tab discards stale data instead of leaking it into a later load.
export const PENDING_SAVE_STORAGE_KEY = 'refined-prun-pending-save';
export const PENDING_SNAPSHOT_VERSION = 1;
export const PENDING_SNAPSHOT_MAX_AGE_MS = 30 * 60 * 1000;

export interface PendingUserDataSnapshot {
  version: number;
  data: unknown;
  timestamp: number;
  // Fingerprint of the data that was in chrome.storage.local when the
  // snapshot was staged. Recovery only overwrites storage when it still
  // matches, so another tab's newer save is never replaced.
  basedOn: string | null;
}

export interface SavePendingSnapshotOptions {
  basedOn: string | null;
}

export type PendingSnapshotRecoveryDecision = 'restore' | 'already-applied' | 'discard';

function getSessionStorage(): Storage | null {
  try {
    if (typeof sessionStorage === 'undefined') {
      return null;
    }
    return sessionStorage;
  } catch {
    return null;
  }
}

function stableStringify(value: unknown): string {
  if (value === undefined || value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => stableStringify(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record)
    .filter(key => {
      const entry = record[key];
      return entry !== undefined && typeof entry !== 'function' && typeof entry !== 'symbol';
    })
    .sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

export function computeUserDataFingerprint(data: unknown): string {
  const text = stableStringify(data);
  let hashA = 0x811c9dc5;
  let hashB = 0x9e3779b9;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hashA = Math.imul(hashA ^ code, 0x01000193);
    hashB = Math.imul(hashB ^ code, 0x85ebca6b);
  }
  return `${text.length}:${(hashA >>> 0).toString(16)}:${(hashB >>> 0).toString(16)}`;
}

export function savePendingUserDataSnapshot(
  data: unknown,
  options: SavePendingSnapshotOptions,
): boolean {
  const storage = getSessionStorage();
  if (storage === null) {
    return false;
  }
  try {
    const snapshot: PendingUserDataSnapshot = {
      version: PENDING_SNAPSHOT_VERSION,
      data: stripSecretsForStorage(data),
      timestamp: Date.now(),
      basedOn: options.basedOn,
    };
    storage.setItem(PENDING_SAVE_STORAGE_KEY, JSON.stringify(snapshot));
    return true;
  } catch (error) {
    console.warn('refined-prun: Failed to stage pending user data snapshot', error);
    return false;
  }
}

function discardPendingSnapshot(storage: Storage) {
  try {
    storage.removeItem(PENDING_SAVE_STORAGE_KEY);
  } catch {
    // Ignore cleanup failures; the invalid entry will be retried next load.
  }
}

export function readPendingUserDataSnapshot(): PendingUserDataSnapshot | null {
  const storage = getSessionStorage();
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
    if (parsed.version !== PENDING_SNAPSHOT_VERSION) {
      throw new Error('Unsupported pending user data snapshot version');
    }
    const data = parsed.data;
    if (data === null || data === undefined || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error('Invalid pending user data snapshot payload');
    }
    const timestamp = parsed.timestamp;
    if (
      typeof timestamp !== 'number' ||
      !Number.isFinite(timestamp) ||
      timestamp <= 0 ||
      Date.now() - timestamp > PENDING_SNAPSHOT_MAX_AGE_MS
    ) {
      throw new Error('Expired pending user data snapshot');
    }
    const basedOn = parsed.basedOn;
    if (basedOn !== null && typeof basedOn !== 'string') {
      throw new Error('Invalid pending user data snapshot base fingerprint');
    }
    return {
      version: PENDING_SNAPSHOT_VERSION,
      data,
      timestamp,
      basedOn,
    };
  } catch (error) {
    console.warn('refined-prun: Discarding invalid pending user data snapshot', error);
    discardPendingSnapshot(storage);
    return null;
  }
}

export function decidePendingSnapshotRecovery(
  snapshot: PendingUserDataSnapshot,
  currentStorageValue: unknown,
): PendingSnapshotRecoveryDecision {
  if (currentStorageValue === undefined) {
    return snapshot.basedOn === null ? 'restore' : 'discard';
  }
  const currentFingerprint = computeUserDataFingerprint(currentStorageValue);
  if (currentFingerprint === computeUserDataFingerprint(snapshot.data)) {
    return 'already-applied';
  }
  return snapshot.basedOn === currentFingerprint ? 'restore' : 'discard';
}

export function clearPendingUserDataSnapshot(): void {
  const storage = getSessionStorage();
  if (storage === null) {
    return;
  }
  try {
    storage.removeItem(PENDING_SAVE_STORAGE_KEY);
  } catch (error) {
    console.warn('refined-prun: Failed to clear pending user data snapshot', error);
  }
}
