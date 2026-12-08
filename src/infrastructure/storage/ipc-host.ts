// Content-script side of the authenticated MessageChannel IPC and
// encrypted-at-rest secret loading/migration.
//
// Privileged messages (`rp-save-user-data`, `rp-save-secret-keys`,
// `rp-decrypt-api-key`) are never accepted on `window.postMessage`.
// Instead, the page script transfers one `MessagePort` via a single-use
// `rp-ipc-connect` handshake and authenticates it inside the port with
// the per-session random `ipcNonce`. Once authenticated, the `window`
// listener is removed and every privileged message on the port must
// still carry the matching `ipcNonce`.

import {
  decryptSecrets,
  encryptSecrets,
  isEncryptedSecretBlob,
  needsSecretMigration,
} from './crypto-secrets';
import { decryptWithSessionKey } from './session-key';

const ENCRYPTED_API_KEY_PREFIX = '__rpenc__:';
const IPC_NONCE_BYTES = 32;
const SECRET_WRITE_LOCK_NAME = 'refined-prun:secret-migration';
const SECRET_LOCK_TIMEOUT_MS = 5_000;

async function withSecretsWriteLock<T>(
  fn: () => Promise<T>,
  timeoutMs: number = SECRET_LOCK_TIMEOUT_MS,
): Promise<T> {
  const locks =
    typeof navigator !== 'undefined' ? (navigator.locks as LockManager | undefined) : undefined;
  if (locks !== undefined && typeof locks.request === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await locks.request(
        SECRET_WRITE_LOCK_NAME,
        { signal: controller.signal },
        async () => {
          clearTimeout(timer);
          return await fn();
        },
      );
    } finally {
      clearTimeout(timer);
    }
  }
  return await fn();
}

export function generateIpcNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(IPC_NONCE_BYTES));
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += (bytes[i] as number).toString(16).padStart(2, '0');
  }
  return hex;
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function decryptSecretMap(
  blob: unknown,
  legacyExtensionId: string,
): Promise<Record<string, string> | null> {
  if (!isEncryptedSecretBlob(blob)) {
    return null;
  }
  const json = await decryptSecrets(blob, legacyExtensionId);
  if (json === null) {
    return null;
  }
  const secretKeys: Record<string, string> = {};
  try {
    const parsed = JSON.parse(json) as Record<string, string>;
    for (const id of Object.keys(parsed)) {
      const value = parsed[id];
      if (typeof value === 'string' && value.length > 0) {
        secretKeys[id] = value;
      }
    }
    return secretKeys;
  } catch {
    console.warn('refined-prun: Failed to parse stored secrets JSON');
    return null;
  }
}

export interface LoadStoredSecretsResult {
  secrets: Record<string, string>;
  ok: boolean;
}

export async function loadStoredSecrets(
  storedSecrets: unknown,
  legacyExtensionId: string,
  secretKeysKey: string,
): Promise<LoadStoredSecretsResult> {
  if (storedSecrets === undefined) {
    return { secrets: {}, ok: true };
  }
  if (!isEncryptedSecretBlob(storedSecrets)) {
    return { secrets: {}, ok: false };
  }
  const initialKeys = await decryptSecretMap(storedSecrets, legacyExtensionId);
  if (initialKeys === null) {
    return { secrets: {}, ok: false };
  }
  let resolvedKeys = initialKeys;
  let ok = true;

  if (needsSecretMigration(storedSecrets)) {
    try {
      await withSecretsWriteLock(async () => {
        const latest = await chrome.storage.local.get(secretKeysKey);
        const current = latest[secretKeysKey];
        if (
          isEncryptedSecretBlob(current) &&
          needsSecretMigration(current) &&
          current.ct === storedSecrets.ct
        ) {
          const migrated = await encryptSecrets(JSON.stringify(initialKeys));
          await chrome.storage.local.set({ [secretKeysKey]: migrated });
          return;
        }
        // Another tab migrated or updated secrets while waiting for the lock;
        // return the authoritative keys instead of replaying the superseded v1 snapshot.
        if (current === undefined) {
          resolvedKeys = {};
          return;
        }
        const latestKeys = await decryptSecretMap(current, legacyExtensionId);
        if (latestKeys === null) {
          resolvedKeys = {};
          ok = false;
          return;
        }
        resolvedKeys = latestKeys;
      });
    } catch {
      console.warn('refined-prun: Failed to migrate legacy encrypted secret keys');
      // Re-verify storage before returning the initial v1 snapshot so a lock timeout
      // cannot replay superseded keys if another tab already migrated or updated them.
      try {
        const latest = await chrome.storage.local.get(secretKeysKey);
        const current = latest[secretKeysKey];
        if (current === undefined) {
          resolvedKeys = {};
        } else if (
          !isEncryptedSecretBlob(current) ||
          !needsSecretMigration(current) ||
          current.ct !== storedSecrets.ct
        ) {
          const latestKeys = await decryptSecretMap(current, legacyExtensionId);
          if (latestKeys === null) {
            resolvedKeys = {};
            ok = false;
          } else {
            resolvedKeys = latestKeys;
          }
        }
      } catch {
        resolvedKeys = {};
        ok = false;
      }
    }
  }

  return { secrets: resolvedKeys, ok };
}

export interface StorageIpcHostOptions {
  ipcNonce: string;
  userDataKey: string;
  secretKeysKey: string;
  secretsLoadFailed?: boolean;
}

export interface StorageIpcHost {
  dispose: () => void;
}

export function installStorageIpcHost(options: StorageIpcHostOptions): StorageIpcHost {
  const { ipcNonce, userDataKey, secretKeysKey } = options;
  let secretsLoadFailed = options.secretsLoadFailed === true;
  let authenticatedPort: MessagePort | null = null;
  let disposed = false;

  const handleAuthenticatedMessage = async (port: MessagePort, portEvent: MessageEvent) => {
    const data = portEvent.data as Record<string, unknown> | null | undefined;
    if (data === null || data === undefined || typeof data !== 'object') {
      return;
    }
    const nonce = data.nonce;
    if (typeof nonce !== 'string' || !constantTimeEqual(nonce, ipcNonce)) {
      return;
    }
    const requestId = data.requestId;
    const type = data.type;

    if (type === 'rp-save-user-data') {
      const userData = data.userData;
      let ok = true;
      let errorMessage: string | undefined;
      try {
        await chrome.storage.local.set({ [userDataKey]: userData });
      } catch (error) {
        ok = false;
        errorMessage = error instanceof Error ? error.message : String(error);
        console.warn('refined-prun: Failed to save user data to storage', error);
      }
      port.postMessage({ type: 'rp-user-data-saved', requestId, ok, error: errorMessage });
      return;
    }

    if (type === 'rp-save-secret-keys') {
      const clear = data.clear === true;
      const allowOverwrite = data.allowOverwrite === true;
      if (secretsLoadFailed && !allowOverwrite) {
        port.postMessage({
          type: 'rp-secret-keys-saved',
          requestId,
          ok: false,
          error: 'Secret keys failed to load at startup; refusing to overwrite stored secrets',
        });
        return;
      }
      const secretKeys = data.secretKeys as Record<string, unknown> | null | undefined;
      const sanitized: Record<string, string> = {};
      if (typeof secretKeys === 'object' && secretKeys !== null) {
        for (const id of Object.keys(secretKeys)) {
          const value = secretKeys[id];
          if (typeof value === 'string' && value.length > 0) {
            sanitized[id] = value;
          }
        }
      }
      const isEmpty = Object.keys(sanitized).length === 0;
      if (isEmpty && !clear) {
        port.postMessage({
          type: 'rp-secret-keys-saved',
          requestId,
          ok: false,
          error: 'Refusing to clear secret keys without explicit clear flag',
        });
        return;
      }
      let ok = true;
      let errorMessage: string | undefined;
      try {
        await withSecretsWriteLock(async () => {
          if (isEmpty) {
            await chrome.storage.local.remove(secretKeysKey);
            return;
          }
          const encrypted = await encryptSecrets(JSON.stringify(sanitized));
          await chrome.storage.local.set({ [secretKeysKey]: encrypted });
        });
        if (allowOverwrite) {
          secretsLoadFailed = false;
        }
      } catch (error) {
        ok = false;
        errorMessage = error instanceof Error ? error.message : String(error);
        console.warn('refined-prun: Failed to save secret keys to storage');
      }
      port.postMessage({ type: 'rp-secret-keys-saved', requestId, ok, error: errorMessage });
      return;
    }

    if (type === 'rp-decrypt-api-key') {
      const wrapped = data.wrapped;
      let plaintext: string | null = null;
      try {
        if (typeof wrapped === 'string' && wrapped.startsWith(ENCRYPTED_API_KEY_PREFIX)) {
          const payload = JSON.parse(wrapped.slice(ENCRYPTED_API_KEY_PREFIX.length)) as unknown;
          if (payload !== null && typeof payload === 'object' && 'v' in payload) {
            plaintext = await decryptWithSessionKey(
              payload as { v: number; iv: string; ct: string },
            );
          }
        }
      } catch {
        plaintext = null;
      }
      port.postMessage({ type: 'rp-api-key-decrypted', requestId, plaintext });
    }
  };

  const onWindowMessage = (e: MessageEvent) => {
    if (disposed || authenticatedPort !== null) {
      return;
    }
    if (e.source !== window) {
      return;
    }
    if (e.origin !== location.origin) {
      return;
    }
    const data = e.data as { type?: unknown } | null | undefined;
    if (data === null || data === undefined || typeof data !== 'object') {
      return;
    }
    if (data.type !== 'rp-ipc-connect') {
      return;
    }
    if (e.ports.length !== 1) {
      return;
    }
    e.stopImmediatePropagation();
    const candidatePort = e.ports[0];
    candidatePort.onmessage = (authEvent: MessageEvent) => {
      if (disposed || authenticatedPort !== null) {
        candidatePort.close();
        return;
      }
      const authData = authEvent.data as { type?: unknown; nonce?: unknown } | null | undefined;
      if (
        authData === null ||
        authData === undefined ||
        typeof authData !== 'object' ||
        authData.type !== 'rp-ipc-auth' ||
        typeof authData.nonce !== 'string' ||
        !constantTimeEqual(authData.nonce, ipcNonce)
      ) {
        candidatePort.close();
        return;
      }
      authenticatedPort = candidatePort;
      window.removeEventListener('message', onWindowMessage, true);
      candidatePort.onmessage = (portEvent: MessageEvent) => {
        void handleAuthenticatedMessage(candidatePort, portEvent);
      };
      candidatePort.postMessage({ type: 'rp-ipc-ready' });
    };
  };

  window.addEventListener('message', onWindowMessage, true);

  return {
    dispose: () => {
      disposed = true;
      window.removeEventListener('message', onWindowMessage, true);
      if (authenticatedPort !== null) {
        authenticatedPort.close();
        authenticatedPort = null;
      }
    },
  };
}
