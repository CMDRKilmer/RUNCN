// Bridge between the page script and the content script for privileged
// storage and encrypted-at-rest API key operations.
//
// The page script never holds plaintext API keys in long-lived memory.
// At startup it consumes the one-time per-session `ipcNonce` from the
// removed `#refined-prun-config` element and establishes a single
// private `MessageChannel` with the content script:
//   1. `window.postMessage({ type: 'rp-ipc-connect' }, origin, [port2])`
//      transfers the port without putting the nonce or any secrets on
//      `window`.
//   2. `port1.postMessage({ type: 'rp-ipc-auth', nonce })` authenticates
//      the port privately; the content script then removes its `window`
//      handshake listener.
//   3. All subsequent privileged calls (`rp-decrypt-api-key`,
//      `rp-save-secret-keys`, `rp-save-user-data`) travel exclusively
//      over the authenticated `MessagePort` with `nonce` attached, so
//      plaintext keys never appear on `window.postMessage`.
//
// Threat boundary: `window.postMessage` is the only standard MV3 channel
// for transferring a `MessagePort` between MAIN and ISOLATED worlds. The
// content script intercepts `rp-ipc-connect` in capture phase at
// `document_start` with `stopImmediatePropagation()` to block passive
// page `message` listeners, but active MAIN-world XSS is outside this
// boundary because the extension UI and translation fetches themselves
// execute in the MAIN world.

import { consumeIpcNonce } from '@src/infrastructure/shell/config';

const ENCRYPTED_API_KEY_PREFIX = '__rpenc__:';
const DEFAULT_TIMEOUT_MS = 5_000;

export function isEncryptedApiKeyValue(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_API_KEY_PREFIX);
}

export interface StorageSaveResult {
  ok: boolean;
  error?: string;
}

export interface SaveSecretKeysOptions {
  clear?: boolean;
  allowOverwrite?: boolean;
}

export interface ApiKeyGateway {
  resolveApiKey: (wrapped: string, timeoutMs?: number) => Promise<string>;
  postSaveSecretKeys: (
    secretKeys: Record<string, string>,
    timeoutMs?: number,
    options?: SaveSecretKeysOptions,
  ) => Promise<StorageSaveResult>;
  postSaveUserData: (userData: unknown, timeoutMs?: number) => Promise<StorageSaveResult>;
  dispose: () => void;
}

function toSaveResult(reply: Record<string, unknown> | null): StorageSaveResult {
  if (reply === null) {
    return { ok: false, error: 'Timed out waiting for storage save acknowledgement' };
  }
  if (reply.ok === false) {
    const error =
      typeof reply.error === 'string' && reply.error.length > 0
        ? reply.error
        : 'Unknown storage error';
    return { ok: false, error };
  }
  return { ok: true };
}

export function createApiKeyGateway(
  nonce: string,
  readyTimeoutMs: number = DEFAULT_TIMEOUT_MS,
): ApiKeyGateway {
  if (nonce.length === 0) {
    return {
      resolveApiKey: async wrapped => (isEncryptedApiKeyValue(wrapped) ? '' : wrapped),
      postSaveSecretKeys: async () => ({ ok: false, error: 'IPC channel is not initialized' }),
      postSaveUserData: async () => ({ ok: false, error: 'IPC channel is not initialized' }),
      dispose: () => {},
    };
  }

  const channel = new MessageChannel();
  let nextRequestId = 0;
  let isReady = false;
  let disposed = false;

  const pending = new Map<
    number,
    {
      resolve: (data: Record<string, unknown> | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  let resolveReady: ((ok: boolean) => void) | null = null;
  const readyPromise = new Promise<boolean>(resolve => {
    resolveReady = resolve;
  });

  const finishReady = (ok: boolean) => {
    if (!disposed) {
      isReady = ok;
    }
    if (resolveReady === null) {
      return;
    }
    const fn = resolveReady;
    resolveReady = null;
    clearTimeout(readyTimer);
    fn(ok);
  };

  const readyTimer = setTimeout(() => finishReady(false), readyTimeoutMs);

  channel.port1.onmessage = (e: MessageEvent) => {
    const data = e.data as Record<string, unknown> | null | undefined;
    if (data === null || data === undefined || typeof data !== 'object') {
      return;
    }
    if (data.type === 'rp-ipc-ready') {
      finishReady(true);
      return;
    }
    const requestId = data.requestId;
    if (typeof requestId !== 'number') {
      return;
    }
    const entry = pending.get(requestId);
    if (entry === undefined) {
      return;
    }
    pending.delete(requestId);
    clearTimeout(entry.timer);
    entry.resolve(data);
  };

  // Queue authentication on port1 before transferring port2 so the nonce
  // never appears in the broadcast window.postMessage payload.
  channel.port1.postMessage({ type: 'rp-ipc-auth', nonce });
  window.postMessage({ type: 'rp-ipc-connect' }, location.origin, [channel.port2]);

  const sendRequest = async (
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | null> => {
    if (disposed) {
      return null;
    }
    const ready = isReady ? true : await readyPromise;
    if (!ready || disposed) {
      return null;
    }
    const requestId = ++nextRequestId;
    return await new Promise<Record<string, unknown> | null>(resolve => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve(null);
      }, timeoutMs);
      pending.set(requestId, { resolve, timer });
      channel.port1.postMessage({
        ...payload,
        requestId,
        nonce,
      });
    });
  };

  return {
    resolveApiKey: async (wrapped: string, timeoutMs: number = DEFAULT_TIMEOUT_MS) => {
      if (!isEncryptedApiKeyValue(wrapped)) {
        return wrapped;
      }
      const reply = await sendRequest({ type: 'rp-decrypt-api-key', wrapped }, timeoutMs);
      return typeof reply?.plaintext === 'string' ? reply.plaintext : '';
    },
    postSaveSecretKeys: async (
      secretKeys: Record<string, string>,
      timeoutMs: number = DEFAULT_TIMEOUT_MS,
      options?: SaveSecretKeysOptions,
    ) => {
      const reply = await sendRequest(
        {
          type: 'rp-save-secret-keys',
          secretKeys,
          clear: options?.clear === true,
          allowOverwrite: options?.allowOverwrite === true,
        },
        timeoutMs,
      );
      return toSaveResult(reply);
    },
    postSaveUserData: async (userData: unknown, timeoutMs: number = DEFAULT_TIMEOUT_MS) => {
      const reply = await sendRequest({ type: 'rp-save-user-data', userData }, timeoutMs);
      return toSaveResult(reply);
    },
    dispose: () => {
      disposed = true;
      isReady = false;
      finishReady(false);
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.resolve(null);
      }
      pending.clear();
      channel.port1.close();
    },
  };
}

const defaultGateway = createApiKeyGateway(consumeIpcNonce());

export async function resolveApiKey(
  wrapped: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<string> {
  return await defaultGateway.resolveApiKey(wrapped, timeoutMs);
}

// Used by the settings UI to persist a freshly entered API key.
export async function postSaveSecretKeys(
  secretKeys: Record<string, string>,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
  options?: SaveSecretKeysOptions,
): Promise<StorageSaveResult> {
  return await defaultGateway.postSaveSecretKeys(secretKeys, timeoutMs, options);
}

export async function postSaveUserData(
  userData: unknown,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<StorageSaveResult> {
  return await defaultGateway.postSaveUserData(userData, timeoutMs);
}
