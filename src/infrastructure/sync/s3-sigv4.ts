// Pure WebCrypto AWS Signature Version 4 (SigV4) signer for S3-compatible
// object storage (AWS S3, Cloudflare R2, MinIO, OSS, COS, Backblaze B2).

import { ConfigSyncError } from './types';

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const SERVICE_NAME = 's3';
const ALGORITHM = 'AWS4-HMAC-SHA256';

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += (bytes[i] as number).toString(16).padStart(2, '0');
  }
  return out;
}

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const digest = await crypto.subtle.digest('SHA-256', toArrayBufferView(data));
  return toHex(new Uint8Array(digest));
}

async function hmacSha256(key: Uint8Array, message: string): Promise<Uint8Array> {
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    toArrayBufferView(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign(
    'HMAC',
    cryptoKey,
    toArrayBufferView(new TextEncoder().encode(message)),
  );
  return new Uint8Array(sig);
}

// RFC 3986 URI encoding required by AWS SigV4 (encodes ! ' ( ) * in addition to
// encodeURIComponent).
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodePathSegments(rawPath: string): string {
  const normalized = rawPath.replace(/^\/+/, '');
  if (normalized.length === 0) {
    return '';
  }
  return normalized
    .split('/')
    .map(x => encodeRfc3986(x))
    .join('/');
}

export interface S3EndpointParams {
  endpoint: string;
  bucket: string;
  objectKey: string;
  forcePathStyle: boolean;
}

export function buildS3ObjectUrl(params: S3EndpointParams): URL {
  const rawEndpoint = params.endpoint.trim();
  const bucket = params.bucket.trim();
  const objectKey = params.objectKey.trim().replace(/^\/+/, '');

  if (rawEndpoint.length === 0) {
    throw new ConfigSyncError('INVALID_CONFIG', '请填写 S3 Endpoint 地址');
  }
  if (bucket.length === 0) {
    throw new ConfigSyncError('INVALID_CONFIG', '请填写 S3 Bucket 名称');
  }
  if (objectKey.length === 0) {
    throw new ConfigSyncError('INVALID_CONFIG', '请填写 S3 对象路径（Key）');
  }

  let baseUrl: URL;
  try {
    baseUrl = new URL(rawEndpoint);
  } catch {
    throw new ConfigSyncError('INVALID_CONFIG', 'S3 Endpoint 不是有效的 URL');
  }
  if (baseUrl.protocol !== 'https:' && baseUrl.protocol !== 'http:') {
    throw new ConfigSyncError('INVALID_CONFIG', 'S3 Endpoint 必须使用 https:// 或 http://');
  }
  if (baseUrl.username.length > 0 || baseUrl.password.length > 0) {
    throw new ConfigSyncError('INVALID_CONFIG', 'S3 Endpoint 不得包含内嵌账号密码');
  }

  const basePath = baseUrl.pathname.replace(/\/+$/, '');
  const encodedKey = encodePathSegments(objectKey);

  const target = new URL(baseUrl.toString());
  target.search = '';
  target.hash = '';

  if (params.forcePathStyle) {
    const encodedBucket = encodeRfc3986(bucket);
    target.pathname = `${basePath}/${encodedBucket}/${encodedKey}`;
  } else {
    target.hostname = `${bucket}.${baseUrl.hostname}`;
    target.pathname = `${basePath}/${encodedKey}`;
  }
  return target;
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const year = date.getUTCFullYear().toString().padStart(4, '0');
  const month = (date.getUTCMonth() + 1).toString().padStart(2, '0');
  const day = date.getUTCDate().toString().padStart(2, '0');
  const hours = date.getUTCHours().toString().padStart(2, '0');
  const minutes = date.getUTCMinutes().toString().padStart(2, '0');
  const seconds = date.getUTCSeconds().toString().padStart(2, '0');
  const dateStamp = `${year}${month}${day}`;
  return {
    dateStamp,
    amzDate: `${dateStamp}T${hours}${minutes}${seconds}Z`,
  };
}

function buildCanonicalQueryString(url: URL): string {
  const pairs: [string, string][] = [];
  for (const [key, value] of url.searchParams.entries()) {
    pairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) {
      return a[0] < b[0] ? -1 : 1;
    }
    return a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
  });
  return pairs.map(x => `${x[0]}=${x[1]}`).join('&');
}

function buildCanonicalUri(pathname: string): string {
  if (pathname.length === 0 || pathname === '/') {
    return '/';
  }
  // URL.pathname is already percent-encoded by buildS3ObjectUrl, but normalize
  // any unencoded RFC 3986 reserved characters without double-encoding `%XX`.
  return pathname
    .split('/')
    .map(segment => {
      if (segment.length === 0) {
        return '';
      }
      try {
        return encodeRfc3986(decodeURIComponent(segment));
      } catch {
        return encodeRfc3986(segment);
      }
    })
    .join('/');
}

export interface SignS3RequestParams {
  method: 'HEAD' | 'GET' | 'PUT' | 'DELETE';
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  headers?: Record<string, string>;
  payload?: Uint8Array;
  now?: Date;
}

export async function signS3Request(params: SignS3RequestParams): Promise<Record<string, string>> {
  const trimmedRegion = params.region.trim();
  const region = trimmedRegion.length > 0 ? trimmedRegion : 'auto';
  const accessKeyId = params.accessKeyId.trim();
  const secretAccessKey = params.secretAccessKey;
  if (accessKeyId.length === 0 || secretAccessKey.length === 0) {
    throw new ConfigSyncError('INVALID_CONFIG', '请填写完整的 Access Key ID 与 Secret Access Key');
  }

  const now = params.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const payloadHash =
    params.payload !== undefined && params.payload.byteLength > 0
      ? await sha256Hex(params.payload)
      : EMPTY_SHA256;

  // Include host in canonical signing headers; omit host from the returned
  // fetch headers because browsers manage the Host header automatically.
  const signingHeaders: Record<string, string> = {
    host: params.url.host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const requestHeaders: Record<string, string> = {
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };

  if (params.headers !== undefined) {
    for (const key of Object.keys(params.headers)) {
      const value = params.headers[key];
      if (value === undefined) {
        continue;
      }
      const lower = key.toLowerCase();
      const trimmed = value.trim().replace(/\s+/g, ' ');
      signingHeaders[lower] = trimmed;
      if (lower !== 'host') {
        requestHeaders[lower] = trimmed;
      }
    }
  }

  const sortedHeaderKeys = Object.keys(signingHeaders).sort();
  const canonicalHeaders = sortedHeaderKeys.map(x => `${x}:${signingHeaders[x]}\n`).join('');
  const signedHeaders = sortedHeaderKeys.join(';');

  const canonicalRequest = [
    params.method,
    buildCanonicalUri(params.url.pathname),
    buildCanonicalQueryString(params.url),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/${SERVICE_NAME}/aws4_request`;
  const stringToSign = [
    ALGORITHM,
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join('\n');

  const enc = new TextEncoder();
  const kDate = await hmacSha256(enc.encode(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, SERVICE_NAME);
  const kSigning = await hmacSha256(kService, 'aws4_request');
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  requestHeaders['authorization'] =
    `${ALGORITHM} Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return requestHeaders;
}
