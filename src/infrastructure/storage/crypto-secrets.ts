// AES-GCM helpers for encrypting the secret-keys blob in chrome.storage.local.
//
// v2 blobs derive a per-blob AES-256-GCM key via HKDF-SHA-256 from a
// randomly generated 256-bit device secret (persisted in chrome.storage.local
// under DEVICE_SECRET_STORAGE_KEY) and a fresh 16-byte random salt stored
// alongside the ciphertext: { v: 2, s: <base64(salt)>, ct: <base64(iv|ct)> }.
//
// Threat boundary: without a remote KMS or user master password, persistent
// key material lives in chrome.storage.local alongside the ciphertext. v2
// eliminates deterministic offline decryption from a leaked rp-secret-keys
// blob combined with the public chrome.runtime.id and fixed salt (v1 was
// fully deterministic), but it does not defend against an attacker who
// dumps all of chrome.storage.local: that dump contains both the device
// secret and the ciphertext it protects. Resisting a full storage dump
// would require key material that never lands in the same storage area,
// which is not available without a remote KMS or a user master password.
//
// Legacy v1 blobs ({ v: 1, ct: <base64(iv|ct)> }) derived their key via
// PBKDF2 over chrome.runtime.id + a fixed salt. Decryption of v1 remains
// supported so existing profiles migrate transparently to v2 on startup.

const LEGACY_VERSION = 1;
const LEGACY_PBKDF2_ITERATIONS = 100_000;
const LEGACY_SALT = 'refined-prun-translation-secrets-v1';

const CURRENT_VERSION = 2;
const DEVICE_SECRET_STORAGE_KEY = 'rp-secret-kdf-key';
const DEVICE_SECRET_LOCK_NAME = 'refined-prun:secret-kdf-init';
const DEVICE_SECRET_LOCK_TIMEOUT_MS = 5_000;
const DEVICE_SECRET_VERSION = 1;
const DEVICE_SECRET_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const HKDF_INFO = 'refined-prun-translation-secrets-v2';

const deviceSecretCache = new WeakMap<object, Uint8Array>();
const deviceSecretInFlight = new WeakMap<object, Promise<Uint8Array | null>>();

let cachedLegacyKey: CryptoKey | null = null;
let cachedLegacyKeyFor: string | null = null;

interface DeviceSecretEnvelope {
  v: number;
  k: string;
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) {
    s += String.fromCharCode(bytes[i] as number);
  }
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    out[i] = s.charCodeAt(i);
  }
  return out;
}

function isDeviceSecretEnvelope(value: unknown): value is DeviceSecretEnvelope {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const v = (value as { v?: unknown }).v;
  const k = (value as { k?: unknown }).k;
  return v === DEVICE_SECRET_VERSION && typeof k === 'string' && k.length > 0;
}

async function withOriginLock<T>(
  name: string,
  fn: () => Promise<T>,
  timeoutMs: number = DEVICE_SECRET_LOCK_TIMEOUT_MS,
): Promise<T> {
  const locks =
    typeof navigator !== 'undefined' ? (navigator.locks as LockManager | undefined) : undefined;
  if (locks !== undefined && typeof locks.request === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await locks.request(name, { signal: controller.signal }, async () => {
        clearTimeout(timer);
        return await fn();
      });
    } finally {
      clearTimeout(timer);
    }
  }
  return await fn();
}

async function readExistingDeviceSecret(
  storage: chrome.storage.StorageArea,
): Promise<Uint8Array | null> {
  const stored = await storage.get(DEVICE_SECRET_STORAGE_KEY);
  const envelope = stored[DEVICE_SECRET_STORAGE_KEY];
  if (!isDeviceSecretEnvelope(envelope)) {
    return null;
  }
  try {
    const decoded = base64ToBytes(envelope.k);
    if (decoded.length === DEVICE_SECRET_BYTES) {
      return decoded;
    }
  } catch {
    // Malformed envelope falls through to regenerate or fail closed.
  }
  return null;
}

async function loadDeviceSecret(createIfMissing: boolean): Promise<Uint8Array | null> {
  const storage = chrome.storage.local;
  const cached = deviceSecretCache.get(storage);

  if (!createIfMissing) {
    try {
      // Always read the secret that is stored right now. A cached copy can
      // be stale when another window (an incognito window does not share
      // the Web Lock scope with a regular one) replaced it.
      const existing = await readExistingDeviceSecret(storage);
      if (existing !== null) {
        deviceSecretCache.set(storage, existing);
        return existing;
      }
      return null;
    } catch {
      // Transient storage failure: fall back to the last known good value
      // instead of pretending the device secret does not exist.
      return cached ?? null;
    }
  }

  const inFlight = deviceSecretInFlight.get(storage);
  if (inFlight !== undefined) {
    return await inFlight;
  }

  const task = withOriginLock(DEVICE_SECRET_LOCK_NAME, async () => {
    const existing = await readExistingDeviceSecret(storage);
    if (existing !== null) {
      deviceSecretCache.set(storage, existing);
      return existing;
    }
    const secret = crypto.getRandomValues(new Uint8Array(DEVICE_SECRET_BYTES));
    await storage.set({
      [DEVICE_SECRET_STORAGE_KEY]: {
        v: DEVICE_SECRET_VERSION,
        k: bytesToBase64(secret),
      },
    });
    // Another window may have written its own secret in the meantime.
    // Adopt whatever is actually stored so both windows derive the same
    // key instead of ending up with ciphertext that cannot be decrypted.
    let winner: Uint8Array | null = null;
    try {
      winner = await readExistingDeviceSecret(storage);
    } catch {
      winner = null;
    }
    const chosen = winner ?? secret;
    deviceSecretCache.set(storage, chosen);
    return chosen;
  });

  deviceSecretInFlight.set(storage, task);
  try {
    return await task;
  } finally {
    deviceSecretInFlight.delete(storage);
  }
}

async function deriveV2Key(deviceSecret: Uint8Array, salt: Uint8Array): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    deviceSecret as BufferSource,
    'HKDF',
    false,
    ['deriveKey'],
  );
  return await crypto.subtle.deriveKey(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: salt as BufferSource,
      info: new TextEncoder().encode(HKDF_INFO) as BufferSource,
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function getLegacyV1Key(extensionId: string): Promise<CryptoKey> {
  if (cachedLegacyKey !== null && cachedLegacyKeyFor === extensionId) {
    return cachedLegacyKey;
  }
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(extensionId), 'PBKDF2', false, [
    'deriveKey',
  ]);
  const key = await crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: enc.encode(LEGACY_SALT),
      iterations: LEGACY_PBKDF2_ITERATIONS,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['decrypt'],
  );
  cachedLegacyKey = key;
  cachedLegacyKeyFor = extensionId;
  return key;
}

export interface EncryptedSecretBlob {
  v: number;
  ct: string;
  s?: string;
}

export async function encryptSecrets(plaintext: string): Promise<EncryptedSecretBlob> {
  // Prefer the device secret that is currently stored: encrypting with a
  // stale cached secret would produce ciphertext that the stored secret
  // cannot decrypt.
  const deviceSecret = (await loadDeviceSecret(false)) ?? (await loadDeviceSecret(true));
  if (deviceSecret === null) {
    throw new Error('refined-prun: Failed to initialize device secret');
  }
  const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const key = await deriveV2Key(deviceSecret, salt);
  const enc = new TextEncoder();
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      enc.encode(plaintext) as BufferSource,
    ),
  );
  const combined = new Uint8Array(iv.length + ciphertext.length);
  combined.set(iv, 0);
  combined.set(ciphertext, iv.length);
  return {
    v: CURRENT_VERSION,
    s: bytesToBase64(salt),
    ct: bytesToBase64(combined),
  };
}

export async function decryptSecrets(
  blob: EncryptedSecretBlob,
  legacyExtensionId?: string,
): Promise<string | null> {
  try {
    let key: CryptoKey;
    if (blob.v === CURRENT_VERSION) {
      if (typeof blob.s !== 'string' || blob.s.length === 0) {
        return null;
      }
      const deviceSecret = await loadDeviceSecret(false);
      if (deviceSecret === null) {
        return null;
      }
      const salt = base64ToBytes(blob.s);
      if (salt.length === 0) {
        return null;
      }
      key = await deriveV2Key(deviceSecret, salt);
    } else if (blob.v === LEGACY_VERSION) {
      if (typeof legacyExtensionId !== 'string' || legacyExtensionId.length === 0) {
        return null;
      }
      key = await getLegacyV1Key(legacyExtensionId);
    } else {
      return null;
    }

    const combined = base64ToBytes(blob.ct);
    if (combined.length <= IV_BYTES) {
      return null;
    }
    const iv = combined.slice(0, IV_BYTES);
    const ciphertext = combined.slice(IV_BYTES);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ciphertext as BufferSource,
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    // Wrong key, corrupted blob, or version mismatch. Callers fall
    // back to treating the slot as empty.
    return null;
  }
}

// Decrypts a v2 blob with the device secret that is stored right now,
// ignoring the in-memory cache. Used to check that a freshly written
// ciphertext still matches the device secret that is actually in storage.
export async function decryptSecretsWithStoredDeviceSecret(
  blob: EncryptedSecretBlob,
): Promise<string | null> {
  if (blob.v !== CURRENT_VERSION) {
    return null;
  }
  if (typeof blob.s !== 'string' || blob.s.length === 0) {
    return null;
  }
  let deviceSecret: Uint8Array | null;
  try {
    deviceSecret = await readExistingDeviceSecret(chrome.storage.local);
  } catch {
    return null;
  }
  if (deviceSecret === null) {
    return null;
  }
  try {
    const salt = base64ToBytes(blob.s);
    if (salt.length === 0) {
      return null;
    }
    const key = await deriveV2Key(deviceSecret, salt);
    const combined = base64ToBytes(blob.ct);
    if (combined.length <= IV_BYTES) {
      return null;
    }
    const iv = combined.slice(0, IV_BYTES);
    const ciphertext = combined.slice(IV_BYTES);
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource },
      key,
      ciphertext as BufferSource,
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}

// Encrypts with the device secret that is stored right now. A regular and
// an incognito window share chrome.storage.local but not the Web Lock
// scope, so the device secret can be rotated by another window between
// reading it and writing the ciphertext. The result would be ciphertext
// that the stored secret cannot decrypt, which silently drops the user's
// API keys, so the ciphertext is verified and re-created when needed.
export async function encryptSecretsStable(
  plaintext: string,
  attempts: number = 3,
): Promise<EncryptedSecretBlob> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const blob = await encryptSecrets(plaintext);
    if ((await decryptSecretsWithStoredDeviceSecret(blob)) !== null) {
      return blob;
    }
  }
  throw new Error('refined-prun: Failed to verify encrypted secrets against stored device secret');
}

export function needsSecretMigration(blob: EncryptedSecretBlob): boolean {
  return blob.v === LEGACY_VERSION;
}

export function isEncryptedSecretBlob(value: unknown): value is EncryptedSecretBlob {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const v = (value as { v?: unknown }).v;
  const ct = (value as { ct?: unknown }).ct;
  if (typeof ct !== 'string') {
    return false;
  }
  if (v === LEGACY_VERSION) {
    return true;
  }
  if (v === CURRENT_VERSION) {
    const s = (value as { s?: unknown }).s;
    return typeof s === 'string' && s.length > 0;
  }
  return false;
}
