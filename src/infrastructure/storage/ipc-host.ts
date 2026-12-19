// Content-script side of the authenticated MessageChannel IPC and
// encrypted-at-rest secret loading/migration.
//
// Privileged messages (`rp-save-user-data`, `rp-save-secret-keys`,
// `rp-decrypt-api-key`) are never accepted on `window.postMessage`.
// Instead, the page script transfers a `MessagePort` via `rp-ipc-connect`
// and authenticates it with a challenge-response: the host sends a random
// challenge on the port and the page answers with `HMAC-SHA-256(ipcNonce,
// challenge)`. The nonce itself never crosses the port, so observing the
// port does not hand out a reusable credential. The capture-phase `window`
// listener stays registered until `dispose()` so it continues to swallow
// `rp-ipc-connect` events via `stopImmediatePropagation()` and allows a
// legitimate page to re-authenticate if a handshake attempt timed out.

import {
  decryptSecrets,
  encryptSecretsStable,
  isEncryptedSecretBlob,
  needsSecretMigration,
} from './crypto-secrets';
import { decryptWithSessionKey } from './session-key';
import { computeIpcAuthProof, constantTimeEqual } from './ipc-auth';
import { isExtensionContextInvalidatedError, isExtensionContextValid } from './extension-context';
import { createMcpWsRelay } from '../mcp/ws-relay';
import type { IpcMcpResponseMessage, McpConfigPayload, McpErrorPayload } from '../mcp/protocol';

const ENCRYPTED_API_KEY_PREFIX = '__rpenc__:';
const IPC_NONCE_BYTES = 32;
// The page waits longer for a ready message than the host waits for the
// authentication proof, so the host never keeps a candidate port that the
// page has already abandoned.
const IPC_AUTH_TIMEOUT_MS = 3_000;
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
          const migrated = await encryptSecretsStable(JSON.stringify(initialKeys));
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
  userDataLoadFailed?: boolean;
  secretsLoadFailed?: boolean;
}

export interface StorageIpcHost {
  dispose: () => void;
}

export function installStorageIpcHost(options: StorageIpcHostOptions): StorageIpcHost {
  const { ipcNonce, userDataKey, secretKeysKey } = options;
  let userDataLoadFailed = options.userDataLoadFailed === true;
  let secretsLoadFailed = options.secretsLoadFailed === true;
  let authenticatedPort: MessagePort | null = null;
  let disposed = false;
  let extensionContextLost = false;
  const pendingCandidates = new Set<MessagePort>();
  const candidateTimers = new Map<MessagePort, ReturnType<typeof setTimeout>>();

  // Extension context invalidation is checked only at existing event points
  // (port authentication, incoming messages, and storage writes) instead of
  // adding a background poll.
  const checkExtensionContext = (notify: boolean): boolean => {
    if (extensionContextLost) {
      return true;
    }
    if (isExtensionContextValid()) {
      return false;
    }
    extensionContextLost = true;
    if (notify && authenticatedPort !== null) {
      authenticatedPort.postMessage({ type: 'rp-extension-context-invalidated' });
    }
    return true;
  };

  const mcpRelay = createMcpWsRelay({
    onStatus: (status, error) => {
      if (authenticatedPort !== null) {
        authenticatedPort.postMessage({ type: 'rp-mcp-status', status, error });
      }
    },
    onRequest: request => {
      if (authenticatedPort !== null) {
        authenticatedPort.postMessage(request);
      }
    },
  });

  const dropCandidate = (port: MessagePort) => {
    pendingCandidates.delete(port);
    const timer = candidateTimers.get(port);
    if (timer !== undefined) {
      clearTimeout(timer);
      candidateTimers.delete(port);
    }
    port.close();
  };

  const handleAuthenticatedMessage = async (port: MessagePort, portEvent: MessageEvent) => {
    const data = portEvent.data as Record<string, unknown> | null | undefined;
    if (data === null || data === undefined || typeof data !== 'object') {
      return;
    }
    const requestId = data.requestId;
    const type = data.type;
    const isSaveRequest = type === 'rp-save-user-data' || type === 'rp-save-secret-keys';
    if (!isSaveRequest) {
      checkExtensionContext(true);
    }

    if (type === 'rp-save-user-data') {
      const allowOverwrite = data.allowOverwrite === true;
      if (userDataLoadFailed && !allowOverwrite) {
        port.postMessage({
          type: 'rp-user-data-saved',
          requestId,
          ok: false,
          error: 'User data failed to load at startup; refusing to overwrite stored user data',
        });
        return;
      }
      const userData = data.userData;
      let ok = true;
      let errorMessage: string | undefined;
      if (checkExtensionContext(false)) {
        ok = false;
        errorMessage = 'Extension context invalidated';
      } else {
        try {
          await chrome.storage.local.set({ [userDataKey]: userData });
          if (allowOverwrite) {
            userDataLoadFailed = false;
          }
        } catch (error) {
          ok = false;
          errorMessage = error instanceof Error ? error.message : String(error);
          if (isExtensionContextInvalidatedError(error)) {
            extensionContextLost = true;
          } else if (!checkExtensionContext(false)) {
            console.warn('refined-prun: Failed to save user data to storage', error);
          }
        }
      }
      port.postMessage({
        type: 'rp-user-data-saved',
        requestId,
        ok,
        error: errorMessage,
        contextInvalidated: extensionContextLost,
      });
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
      if (checkExtensionContext(false)) {
        ok = false;
        errorMessage = 'Extension context invalidated';
      } else {
        try {
          await withSecretsWriteLock(async () => {
            if (isEmpty) {
              await chrome.storage.local.remove(secretKeysKey);
              return;
            }
            // encryptSecretsStable re-encrypts when the stored device secret
            // rotates underneath us (a normal and an incognito window do not
            // share the Web Lock scope), so the ciphertext always matches the
            // device secret that is actually in storage.
            const encrypted = await encryptSecretsStable(JSON.stringify(sanitized));
            await chrome.storage.local.set({ [secretKeysKey]: encrypted });
          });
          if (allowOverwrite) {
            secretsLoadFailed = false;
          }
        } catch (error) {
          ok = false;
          errorMessage = error instanceof Error ? error.message : String(error);
          if (isExtensionContextInvalidatedError(error)) {
            extensionContextLost = true;
          } else if (!checkExtensionContext(false)) {
            console.warn('refined-prun: Failed to save secret keys to storage', error);
          }
        }
      }
      port.postMessage({
        type: 'rp-secret-keys-saved',
        requestId,
        ok,
        error: errorMessage,
        contextInvalidated: extensionContextLost,
      });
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
      return;
    }

    if (type === 'rp-mcp-config') {
      const mcpConfig: McpConfigPayload = {
        enabled: data.enabled === true,
        port: typeof data.port === 'number' ? data.port : 0,
        token: typeof data.token === 'string' ? data.token : '',
        extensionVersion: typeof data.extensionVersion === 'string' ? data.extensionVersion : '',
        companyCode: typeof data.companyCode === 'string' ? data.companyCode : undefined,
        companyName: typeof data.companyName === 'string' ? data.companyName : undefined,
        allowWrite: data.allowWrite === true,
      };
      mcpRelay.updateConfig(mcpConfig);
      return;
    }

    if (type === 'rp-mcp-response') {
      const id = data.id;
      if (typeof id !== 'string') {
        return;
      }
      const rawError = data.error;
      let errorPayload: McpErrorPayload | undefined;
      if (
        rawError !== null &&
        typeof rawError === 'object' &&
        typeof (rawError as { code?: unknown }).code === 'string' &&
        typeof (rawError as { message?: unknown }).message === 'string'
      ) {
        errorPayload = {
          code: (rawError as { code: string }).code,
          message: (rawError as { message: string }).message,
          details: (rawError as { details?: unknown }).details,
        };
      }
      const response: IpcMcpResponseMessage = {
        type: 'rp-mcp-response',
        id,
        ok: data.ok === true,
        result: data.result,
        error: errorPayload,
      };
      mcpRelay.sendResponse(response);
      return;
    }

    if (type === 'rp-mcp-reconnect') {
      mcpRelay.reconnect();
    }
  };

  const onWindowMessage = (e: MessageEvent) => {
    if (disposed) {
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
    // Capture phase + stopImmediatePropagation keeps the transferred port
    // away from every other listener on this window. Allow re-authentication
    // via challenge-response so a page whose handshake timer fired before
    // rp-ipc-ready arrived can recover; unauthenticated callers still fail
    // the HMAC proof and cannot displace the active port.
    e.stopImmediatePropagation();
    const candidatePort = e.ports[0];
    const challenge = generateIpcNonce();
    pendingCandidates.add(candidatePort);
    const timer = setTimeout(() => {
      dropCandidate(candidatePort);
    }, IPC_AUTH_TIMEOUT_MS);
    candidateTimers.set(candidatePort, timer);
    candidatePort.onmessage = (authEvent: MessageEvent) => {
      if (disposed) {
        dropCandidate(candidatePort);
        return;
      }
      const authData = authEvent.data as { type?: unknown; proof?: unknown } | null | undefined;
      if (
        authData === null ||
        authData === undefined ||
        typeof authData !== 'object' ||
        authData.type !== 'rp-ipc-auth-proof' ||
        typeof authData.proof !== 'string'
      ) {
        dropCandidate(candidatePort);
        return;
      }
      const proof = authData.proof;
      void (async () => {
        let expectedProof: string;
        try {
          expectedProof = await computeIpcAuthProof(ipcNonce, challenge);
        } catch {
          dropCandidate(candidatePort);
          return;
        }
        if (!constantTimeEqual(expectedProof, proof)) {
          dropCandidate(candidatePort);
          return;
        }
        if (disposed || !pendingCandidates.has(candidatePort)) {
          dropCandidate(candidatePort);
          return;
        }
        const timer = candidateTimers.get(candidatePort);
        if (timer !== undefined) {
          clearTimeout(timer);
          candidateTimers.delete(candidatePort);
        }
        pendingCandidates.delete(candidatePort);
        if (authenticatedPort !== null) {
          authenticatedPort.close();
        }
        authenticatedPort = candidatePort;
        candidatePort.onmessage = (portEvent: MessageEvent) => {
          void handleAuthenticatedMessage(candidatePort, portEvent);
        };
        checkExtensionContext(false);
        candidatePort.postMessage({ type: 'rp-ipc-ready' });
        if (extensionContextLost) {
          candidatePort.postMessage({ type: 'rp-extension-context-invalidated' });
        }
        const mcpStatus = mcpRelay.getStatus();
        candidatePort.postMessage({
          type: 'rp-mcp-status',
          status: mcpStatus.status,
          error: mcpStatus.error,
        });
      })();
    };
    candidatePort.postMessage({ type: 'rp-ipc-challenge', challenge });
  };

  window.addEventListener('message', onWindowMessage, true);

  return {
    dispose: () => {
      disposed = true;
      mcpRelay.dispose();
      window.removeEventListener('message', onWindowMessage, true);
      for (const candidate of [...pendingCandidates]) {
        dropCandidate(candidate);
      }
      if (authenticatedPort !== null) {
        authenticatedPort.close();
        authenticatedPort = null;
      }
    },
  };
}
