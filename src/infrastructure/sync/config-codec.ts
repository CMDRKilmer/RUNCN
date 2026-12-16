import { stripSecretsForStorage } from '@src/infrastructure/storage/secret-fields';
import { ConfigSyncError, PackedConfigBundle } from './types';

export const SYNC_ENVELOPE_TYPE = 'rp-user-data';
const GZIP_MAGIC_0 = 0x1f;
const GZIP_MAGIC_1 = 0x8b;

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBufferView(bytes));
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += (view[i] as number).toString(16).padStart(2, '0');
  }
  return hex;
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalLength = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined && value.byteLength > 0) {
        chunks.push(value);
        totalLength += value.byteLength;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export async function gzipBytes(input: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([toArrayBufferView(input)])
    .stream()
    .pipeThrough(new CompressionStream('gzip'));
  return await readStreamBytes(stream);
}

export async function gunzipBytes(input: Uint8Array): Promise<Uint8Array> {
  if (input.byteLength < 2 || input[0] !== GZIP_MAGIC_0 || input[1] !== GZIP_MAGIC_1) {
    throw new ConfigSyncError('INVALID_PAYLOAD', '云端数据不是有效的 gzip 压缩包');
  }
  try {
    const stream = new Blob([toArrayBufferView(input)])
      .stream()
      .pipeThrough(new DecompressionStream('gzip'));
    return await readStreamBytes(stream);
  } catch {
    throw new ConfigSyncError('INVALID_PAYLOAD', '云端配置解压失败，数据可能已损坏');
  }
}

export function estimateSanitizedRawBytes(rawUserData: unknown): number {
  const sanitized = stripSecretsForStorage(rawUserData);
  const json = JSON.stringify({
    type: SYNC_ENVELOPE_TYPE,
    data: sanitized,
  });
  return new TextEncoder().encode(json).byteLength;
}

export async function packUserDataForSync(
  rawUserData: unknown,
  extensionVersion: string,
): Promise<PackedConfigBundle> {
  const sanitized = stripSecretsForStorage(rawUserData);
  const envelope = {
    type: SYNC_ENVELOPE_TYPE,
    data: sanitized,
  };
  const rawBytes = new TextEncoder().encode(JSON.stringify(envelope));
  const compressed = await gzipBytes(rawBytes);
  const sha256 = await sha256Hex(compressed);
  return {
    bytes: compressed,
    rawSizeBytes: rawBytes.byteLength,
    compressedBytes: compressed.byteLength,
    sha256,
    extensionVersion,
  };
}

export async function unpackUserDataFromSync(
  compressedBytes: Uint8Array,
  expectedSha256?: string,
): Promise<Record<string, unknown>> {
  if (expectedSha256 !== undefined && expectedSha256.length > 0) {
    const actualSha256 = await sha256Hex(compressedBytes);
    if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw new ConfigSyncError('INTEGRITY_MISMATCH', '云端配置校验和不一致，已中止恢复');
    }
  }
  const rawBytes = await gunzipBytes(compressedBytes);
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(rawBytes)) as unknown;
  } catch {
    throw new ConfigSyncError('INVALID_PAYLOAD', '云端配置 JSON 解析失败');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ConfigSyncError('INVALID_PAYLOAD', '云端配置格式无效');
  }
  const envelope = parsed as { type?: unknown; data?: unknown };
  if (envelope.type !== SYNC_ENVELOPE_TYPE) {
    throw new ConfigSyncError('INVALID_PAYLOAD', '云端配置类型标识不匹配');
  }
  if (
    envelope.data === null ||
    envelope.data === undefined ||
    typeof envelope.data !== 'object' ||
    Array.isArray(envelope.data)
  ) {
    throw new ConfigSyncError('INVALID_PAYLOAD', '云端配置内容为空或格式无效');
  }
  return envelope.data as Record<string, unknown>;
}
