// Bridge between the page script and the content script for privileged
// storage and encrypted-at-rest API key operations.
//
// The page script never holds plaintext API keys in long-lived memory.
// At startup it consumes the one-time per-session `ipcNonce` from the
// removed `#refined-prun-config` element and establishes a private
// `MessageChannel` with the content script:
//   1. `window.postMessage({ type: 'rp-ipc-connect' }, origin, [port2])`
//      transfers the port without putting the nonce or any secrets on
//      `window`.
//   2. The content script answers on that port with a random challenge and
//      the page replies with `HMAC-SHA-256(nonce, challenge)`. The nonce
//      itself never travels over the port, so a listener that manages to
//      observe the port only learns a challenge-bound MAC and cannot use
//      it to authenticate a port of its own.
//   3. All subsequent privileged calls (`rp-decrypt-api-key`,
//      `rp-save-secret-keys`, `rp-save-user-data`) travel exclusively
//      over the authenticated `MessagePort`.
//
// A failed handshake is never cached: the attempt is dropped and the next
// request starts a fresh handshake, so a content script that installed
// late (or a port that was lost) can no longer disable storage saves for
// the rest of the page session.
//
// Threat boundary: `window.postMessage` is the only standard MV3 channel
// for transferring a `MessagePort` between MAIN and ISOLATED worlds. The
// content script intercepts `rp-ipc-connect` in capture phase at
// `document_start` with `stopImmediatePropagation()` so passive page
// `message` listeners never see the transferred port, but the extension
// UI and the translation fetches themselves execute in the MAIN world.
// The same-origin page can also read the injected `#refined-prun-config`
// element while it exists, so the nonce it carries is readable by page
// scripts; closing that hole requires moving the privileged operations
// into an extension-origin context (see the note in crypto-secrets.ts).

import { consumeIpcNonce } from '@src/infrastructure/shell/config';
import { computeIpcAuthProof } from './ipc-auth';

const ENCRYPTED_API_KEY_PREFIX = '__rpenc__:';
const DEFAULT_TIMEOUT_MS = 5_000;
// The page gives up on a handshake later than the content script drops a
// candidate port, so the content script never keeps a port bound that the
// page has already abandoned.
const DEFAULT_READY_TIMEOUT_MS = 5_000;
const HANDSHAKE_ATTEMPTS = 2;

export function isEncryptedApiKeyValue(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(ENCRYPTED_API_KEY_PREFIX);
}

export interface StorageSaveResult {
  ok: boolean;
  error?: string;
  contextInvalidated?: boolean;
}

export interface SaveSecretKeysOptions {
  clear?: boolean;
  allowOverwrite?: boolean;
}

export interface SaveUserDataGatewayOptions {
  allowOverwrite?: boolean;
}

export interface ApiKeyGateway {
  resolveApiKey: (wrapped: string, timeoutMs?: number) => Promise<string>;
  postSaveSecretKeys: (
    secretKeys: Record<string, string>,
    timeoutMs?: number,
    options?: SaveSecretKeysOptions,
  ) => Promise<StorageSaveResult>;
  postSaveUserData: (
    userData: unknown,
    timeoutMs?: number,
    options?: SaveUserDataGatewayOptions,
  ) => Promise<StorageSaveResult>;
  postMessage: (payload: Record<string, unknown>) => Promise<boolean>;
  onMessage: (handler: (data: Record<string, unknown>) => void) => () => void;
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
    return {
      ok: false,
      error,
      ...(reply.contextInvalidated === true ? { contextInvalidated: true } : {}),
    };
  }
  return { ok: true };
}

export function createApiKeyGateway(
  nonce: string,
  readyTimeoutMs: number = DEFAULT_READY_TIMEOUT_MS,
): ApiKeyGateway {
  if (nonce.length === 0) {
    return {
      resolveApiKey: async wrapped => (isEncryptedApiKeyValue(wrapped) ? '' : wrapped),
      postSaveSecretKeys: async () => ({ ok: false, error: 'IPC channel is not initialized' }),
      postSaveUserData: async () => ({ ok: false, error: 'IPC channel is not initialized' }),
      postMessage: async () => false,
      onMessage: () => () => {},
      dispose: () => {},
    };
  }

  let nextRequestId = 0;
  let isReady = false;
  let disposed = false;
  let activePort: MessagePort | null = null;
  let readyPromise: Promise<boolean> | null = null;
  let cancelActiveHandshake: (() => void) | null = null;

  const pending = new Map<
    number,
    {
      resolve: (data: Record<string, unknown> | null) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const messageHandlers = new Set<(data: Record<string, unknown>) => void>();

  const failPending = () => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    pending.clear();
  };

  const handlePortMessage = async (
    port: MessagePort,
    settleAttempt: (ok: boolean) => void,
    e: MessageEvent,
  ) => {
    const data = e.data as Record<string, unknown> | null | undefined;
    if (data === null || data === undefined || typeof data !== 'object') {
      return;
    }
    if (data.type === 'rp-ipc-challenge') {
      const challenge = data.challenge;
      if (typeof challenge !== 'string' || challenge.length === 0) {
        return;
      }
      try {
        const proof = await computeIpcAuthProof(nonce, challenge);
        if (disposed || activePort !== port) {
          return;
        }
        // The nonce itself stays on the page side: only a proof bound to
        // this challenge ever crosses the port.
        port.postMessage({ type: 'rp-ipc-auth-proof', proof });
      } catch {
        // crypto.subtle is unavailable in insecure contexts. Failing the
        // handshake is preferable to sending the nonce in the clear.
      }
      return;
    }
    if (data.type === 'rp-ipc-ready') {
      // A ready that arrives after the handshake timeout still recovers the
      // channel if this port is still the active attempt.
      if (!disposed && activePort === port) {
        isReady = true;
      }
      settleAttempt(true);
      return;
    }
    if (activePort !== port) {
      return;
    }
    const requestId = data.requestId;
    if (typeof requestId === 'number') {
      const entry = pending.get(requestId);
      if (entry !== undefined) {
        pending.delete(requestId);
        clearTimeout(entry.timer);
        entry.resolve(data);
      }
      return;
    }
    for (const handler of messageHandlers) {
      try {
        handler(data);
      } catch (error) {
        console.error('refined-prun: Error in IPC message handler', error);
      }
    }
  };

  const startHandshake = (): Promise<boolean> => {
    if (disposed) {
      return Promise.resolve(false);
    }
    // Abandon the previous attempt: a port that never reached the content
    // script can never answer, and the content script drops stale
    // candidates on its own timeout.
    if (cancelActiveHandshake !== null) {
      cancelActiveHandshake();
      cancelActiveHandshake = null;
    }
    if (activePort !== null) {
      activePort.close();
      activePort = null;
    }
    isReady = false;
    const channel = new MessageChannel();
    const port = channel.port1;
    activePort = port;
    let settled = false;
    let resolveAttempt: ((ok: boolean) => void) | null = null;
    let attemptTimer: ReturnType<typeof setTimeout> | null = null;
    const settleAttempt = (ok: boolean) => {
      if (attemptTimer !== null) {
        clearTimeout(attemptTimer);
        attemptTimer = null;
      }
      if (settled) {
        return;
      }
      settled = true;
      if (!disposed && activePort === port) {
        isReady = ok;
      }
      const fn = resolveAttempt;
      resolveAttempt = null;
      if (fn !== null) {
        fn(ok);
      }
    };
    const promise = new Promise<boolean>(resolve => {
      resolveAttempt = resolve;
    });
    readyPromise = promise;
    cancelActiveHandshake = () => settleAttempt(false);
    attemptTimer = setTimeout(() => {
      settleAttempt(false);
    }, readyTimeoutMs);
    port.onmessage = (e: MessageEvent) => {
      void handlePortMessage(port, settleAttempt, e);
    };
    window.postMessage({ type: 'rp-ipc-connect' }, location.origin, [channel.port2]);
    return promise;
  };

  const ensureReady = async (): Promise<boolean> => {
    if (disposed) {
      return false;
    }
    for (let attempt = 0; attempt < HANDSHAKE_ATTEMPTS; attempt++) {
      if (isReady) {
        return true;
      }
      const attemptPromise = readyPromise ?? startHandshake();
      const ok = await attemptPromise;
      if (ok) {
        return true;
      }
      if (disposed) {
        return false;
      }
      // Only clear if another concurrent caller has not already started a
      // newer retry, so concurrent callers share the same retry attempt.
      if (readyPromise === attemptPromise) {
        readyPromise = null;
      }
    }
    return false;
  };

  const sendRequest = async (
    payload: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | null> => {
    if (disposed) {
      return null;
    }
    const ready = await ensureReady();
    if (!ready || disposed) {
      return null;
    }
    const port = activePort;
    if (port === null) {
      return null;
    }
    const requestId = ++nextRequestId;
    return await new Promise<Record<string, unknown> | null>(resolve => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve(null);
      }, timeoutMs);
      pending.set(requestId, { resolve, timer });
      // The port is already authenticated, so requests no longer carry the
      // session nonce.
      port.postMessage({
        ...payload,
        requestId,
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
    postSaveUserData: async (
      userData: unknown,
      timeoutMs: number = DEFAULT_TIMEOUT_MS,
      options?: SaveUserDataGatewayOptions,
    ) => {
      const reply = await sendRequest(
        {
          type: 'rp-save-user-data',
          userData,
          allowOverwrite: options?.allowOverwrite === true,
        },
        timeoutMs,
      );
      return toSaveResult(reply);
    },
    postMessage: async (payload: Record<string, unknown>) => {
      if (disposed) {
        return false;
      }
      const ready = await ensureReady();
      if (!ready || disposed) {
        return false;
      }
      const port = activePort;
      if (port === null) {
        return false;
      }
      try {
        port.postMessage(payload);
      } catch {
        return false;
      }
      return true;
    },
    onMessage: (handler: (data: Record<string, unknown>) => void) => {
      messageHandlers.add(handler);
      return () => {
        messageHandlers.delete(handler);
      };
    },
    dispose: () => {
      disposed = true;
      isReady = false;
      messageHandlers.clear();
      if (cancelActiveHandshake !== null) {
        cancelActiveHandshake();
        cancelActiveHandshake = null;
      }
      failPending();
      if (activePort !== null) {
        activePort.close();
        activePort = null;
      }
      readyPromise = null;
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
  options?: SaveUserDataGatewayOptions,
): Promise<StorageSaveResult> {
  return await defaultGateway.postSaveUserData(userData, timeoutMs, options);
}

export async function postIpcMessage(payload: Record<string, unknown>): Promise<boolean> {
  return await defaultGateway.postMessage(payload);
}

export function onIpcMessage(handler: (data: Record<string, unknown>) => void): () => void {
  return defaultGateway.onMessage(handler);
}
