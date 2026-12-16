import { buildS3ObjectUrl, signS3Request } from '../s3-sigv4';
import {
  CloudConfigDownload,
  CloudConfigMeta,
  ConfigSyncError,
  ConfigSyncProvider,
  PackedConfigBundle,
} from '../types';

const META_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 30_000;

export interface S3ProviderDeps {
  resolveSecret: (wrapped: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

function parseOptionalInt(value: string | null): number | undefined {
  if (value === null || value.length === 0) {
    return undefined;
  }
  const num = Number.parseInt(value, 10);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function parseLastModified(value: string | null): string | undefined {
  if (value === null || value.length === 0) {
    return undefined;
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    return value;
  }
  return new Date(parsed).toISOString();
}

function extractS3XmlError(bodyText: string): string | undefined {
  const codeMatch = /<Code>([^<]{1,80})<\/Code>/.exec(bodyText);
  const messageMatch = /<Message>([^<]{1,200})<\/Message>/.exec(bodyText);
  const code = codeMatch?.at(1)?.trim();
  const message = messageMatch?.at(1)?.trim();
  if (code !== undefined && message !== undefined) {
    return `${code}: ${message}`;
  }
  return code ?? message;
}

function parseS3MetaFromHeaders(
  headers: Headers,
  fallbackCompressedBytes?: number,
): CloudConfigMeta {
  return {
    exists: true,
    updatedAt: parseLastModified(headers.get('last-modified')),
    extensionVersion: headers.get('x-amz-meta-extension-version') ?? undefined,
    rawSizeBytes: parseOptionalInt(headers.get('x-amz-meta-raw-size')),
    compressedBytes: parseOptionalInt(headers.get('content-length')) ?? fallbackCompressedBytes,
    sha256: headers.get('x-amz-meta-sha256') ?? undefined,
  };
}

function toArrayBufferBody(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, {
      ...init,
      mode: 'cors',
      credentials: 'omit',
      signal: controller.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ConfigSyncError('CORS_OR_NETWORK', 'S3 请求超时，请检查 Endpoint 与网络连接');
    }
    if (error instanceof TypeError) {
      throw new ConfigSyncError(
        'CORS_OR_NETWORK',
        'S3 请求被浏览器拦截或网络失败，请检查 Endpoint、HTTPS 证书以及存储桶 CORS 是否放行 https://apex.prosperousuniverse.com',
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new ConfigSyncError('CORS_OR_NETWORK', `S3 网络请求失败：${message}`);
  } finally {
    clearTimeout(timer);
  }
}

async function throwS3HttpError(res: Response): Promise<never> {
  let detail = res.statusText;
  try {
    const text = await res.text();
    const xmlDetail = extractS3XmlError(text);
    if (xmlDetail !== undefined) {
      detail = xmlDetail;
    }
  } catch {
    // Response body is empty or unreadable (e.g. HEAD).
  }
  if (res.status === 401 || res.status === 403) {
    throw new ConfigSyncError(
      'AUTH_REQUIRED',
      `S3 鉴权失败（${res.status}）：请检查 Access Key、Secret Key、Region 与桶读写权限${detail.length > 0 ? `（${detail}）` : ''}`,
      res.status,
    );
  }
  if (res.status === 404) {
    throw new ConfigSyncError('NOT_FOUND', 'S3 存储桶中暂无已保存的配置', 404);
  }
  if (res.status === 413) {
    throw new ConfigSyncError('PAYLOAD_TOO_LARGE', '配置体积超出 S3 对象限制', 413);
  }
  throw new ConfigSyncError(
    'HTTP_ERROR',
    `S3 请求失败（${res.status}）${detail.length > 0 ? `：${detail}` : ''}`,
    res.status,
  );
}

export function createS3ConfigSyncProvider(
  config: UserData.CloudSyncS3Config,
  deps: S3ProviderDeps,
): ConfigSyncProvider {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const resolveSecret = deps.resolveSecret;
  const now = deps.now ?? (() => new Date());

  async function resolveCredentials(): Promise<{ url: URL; secretAccessKey: string }> {
    const url = buildS3ObjectUrl({
      endpoint: config.endpoint,
      bucket: config.bucket,
      objectKey: config.objectKey,
      forcePathStyle: config.forcePathStyle,
    });
    if (config.accessKeyId.trim().length === 0) {
      throw new ConfigSyncError('INVALID_CONFIG', '请填写 S3 Access Key ID');
    }
    if (config.secretAccessKey.length === 0) {
      throw new ConfigSyncError('INVALID_CONFIG', '请填写 S3 Secret Access Key');
    }
    const secretAccessKey = await resolveSecret(config.secretAccessKey);
    if (secretAccessKey.length === 0) {
      throw new ConfigSyncError(
        'AUTH_REQUIRED',
        '无法解密本地保存的 S3 Secret Access Key，请重新填写并保存',
      );
    }
    return { url, secretAccessKey };
  }

  return {
    id: 'S3',

    async getMeta(): Promise<CloudConfigMeta> {
      const { url, secretAccessKey } = await resolveCredentials();
      const headers = await signS3Request({
        method: 'HEAD',
        url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey,
        now: now(),
      });
      const res = await fetchWithTimeout(
        fetchImpl,
        url.toString(),
        { method: 'HEAD', headers },
        META_TIMEOUT_MS,
      );
      if (res.status === 404) {
        return { exists: false };
      }
      if (!res.ok) {
        await throwS3HttpError(res);
      }
      return parseS3MetaFromHeaders(res.headers);
    },

    async upload(bundle: PackedConfigBundle): Promise<CloudConfigMeta> {
      const { url, secretAccessKey } = await resolveCredentials();
      const requestDate = now();
      const extraHeaders: Record<string, string> = {
        'content-type': 'application/octet-stream',
        'x-amz-meta-extension-version': bundle.extensionVersion,
        'x-amz-meta-raw-size': String(bundle.rawSizeBytes),
        'x-amz-meta-sha256': bundle.sha256,
      };
      const headers = await signS3Request({
        method: 'PUT',
        url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey,
        headers: extraHeaders,
        payload: bundle.bytes,
        now: requestDate,
      });
      const res = await fetchWithTimeout(
        fetchImpl,
        url.toString(),
        {
          method: 'PUT',
          headers,
          body: toArrayBufferBody(bundle.bytes),
        },
        TRANSFER_TIMEOUT_MS,
      );
      if (!res.ok) {
        await throwS3HttpError(res);
      }
      return {
        exists: true,
        updatedAt: requestDate.toISOString(),
        extensionVersion: bundle.extensionVersion,
        rawSizeBytes: bundle.rawSizeBytes,
        compressedBytes: bundle.compressedBytes,
        sha256: bundle.sha256,
      };
    },

    async download(): Promise<CloudConfigDownload> {
      const { url, secretAccessKey } = await resolveCredentials();
      const headers = await signS3Request({
        method: 'GET',
        url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey,
        now: now(),
      });
      const res = await fetchWithTimeout(
        fetchImpl,
        url.toString(),
        { method: 'GET', headers },
        TRANSFER_TIMEOUT_MS,
      );
      if (!res.ok) {
        await throwS3HttpError(res);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      return {
        bytes,
        meta: parseS3MetaFromHeaders(res.headers, bytes.byteLength),
      };
    },

    async remove(): Promise<void> {
      const { url, secretAccessKey } = await resolveCredentials();
      const headers = await signS3Request({
        method: 'DELETE',
        url,
        region: config.region,
        accessKeyId: config.accessKeyId,
        secretAccessKey,
        now: now(),
      });
      const res = await fetchWithTimeout(
        fetchImpl,
        url.toString(),
        { method: 'DELETE', headers },
        META_TIMEOUT_MS,
      );
      if (res.status === 404) {
        return;
      }
      if (!res.ok) {
        await throwS3HttpError(res);
      }
    },
  };
}
