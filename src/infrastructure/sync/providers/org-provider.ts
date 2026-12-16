import {
  HttpError,
  request,
  requestBinary,
  type BinaryResponse,
  type RequestOptions,
} from '@src/infrastructure/org-api/client';
import {
  CloudConfigDownload,
  CloudConfigMeta,
  ConfigSyncError,
  ConfigSyncProvider,
  PackedConfigBundle,
} from '../types';

const CONFIG_PATH = '/user-config';
const CONFIG_META_PATH = '/user-config/meta';
const META_TIMEOUT_MS = 15_000;
const TRANSFER_TIMEOUT_MS = 30_000;

export interface OrgSyncClientDeps {
  requestJson?: <T>(path: string, options?: RequestOptions) => Promise<T>;
  requestBin?: (path: string, options?: RequestOptions) => Promise<BinaryResponse>;
}

function parseOptionalInt(value: string | null): number | undefined {
  if (value === null || value.length === 0) {
    return undefined;
  }
  const num = Number.parseInt(value, 10);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function normalizeOrgError(error: unknown): never {
  if (error instanceof ConfigSyncError) {
    throw error;
  }
  if (error instanceof HttpError) {
    if (error.status === 401) {
      throw new ConfigSyncError(
        'AUTH_REQUIRED',
        '琉璃云登录态已过期，请前往 XIT ORG 重新登录',
        401,
      );
    }
    if (error.status === 404) {
      throw new ConfigSyncError('NOT_FOUND', '云端暂无已保存的配置', 404);
    }
    if (error.status === 413) {
      throw new ConfigSyncError('PAYLOAD_TOO_LARGE', '配置体积超出琉璃云单用户上限，无法上传', 413);
    }
    const detail = error.message.length > 0 ? error.message : `HTTP ${error.status}`;
    throw new ConfigSyncError(
      'HTTP_ERROR',
      `琉璃云同步失败（${error.status}）：${detail}`,
      error.status,
    );
  }
  if (error instanceof DOMException && error.name === 'AbortError') {
    throw new ConfigSyncError('CORS_OR_NETWORK', '琉璃云请求超时，请稍后重试');
  }
  if (error instanceof TypeError) {
    throw new ConfigSyncError('CORS_OR_NETWORK', '无法连接琉璃云服务器，请检查网络');
  }
  const message = error instanceof Error ? error.message : String(error);
  throw new ConfigSyncError('HTTP_ERROR', `琉璃云同步失败：${message}`);
}

export function createOrgConfigSyncProvider(deps: OrgSyncClientDeps = {}): ConfigSyncProvider {
  const requestJson = deps.requestJson ?? request;
  const requestBin = deps.requestBin ?? requestBinary;

  return {
    id: 'ORG',

    async getMeta(): Promise<CloudConfigMeta> {
      try {
        const res = await requestJson<CloudConfigMeta>(CONFIG_META_PATH, {
          method: 'GET',
          timeoutMs: META_TIMEOUT_MS,
          silentUnauthorized: true,
        });
        if (res.exists !== true) {
          return { exists: false };
        }
        return {
          exists: true,
          updatedAt: res.updatedAt,
          extensionVersion: res.extensionVersion,
          rawSizeBytes: res.rawSizeBytes,
          compressedBytes: res.compressedBytes,
          sha256: res.sha256,
        };
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          return { exists: false };
        }
        normalizeOrgError(error);
      }
    },

    async upload(bundle: PackedConfigBundle): Promise<CloudConfigMeta> {
      try {
        const res = await requestJson<CloudConfigMeta | undefined>(CONFIG_PATH, {
          method: 'PUT',
          body: bundle.bytes,
          rawBody: true,
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Extension-Version': bundle.extensionVersion,
            'X-Raw-Size': String(bundle.rawSizeBytes),
            'X-Content-SHA256': bundle.sha256,
          },
          timeoutMs: TRANSFER_TIMEOUT_MS,
          silentUnauthorized: true,
        });
        if (res !== undefined && res.exists === true) {
          return res;
        }
        return {
          exists: true,
          updatedAt: new Date().toISOString(),
          extensionVersion: bundle.extensionVersion,
          rawSizeBytes: bundle.rawSizeBytes,
          compressedBytes: bundle.compressedBytes,
          sha256: bundle.sha256,
        };
      } catch (error) {
        normalizeOrgError(error);
      }
    },

    async download(): Promise<CloudConfigDownload> {
      try {
        const res = await requestBin(CONFIG_PATH, {
          method: 'GET',
          timeoutMs: TRANSFER_TIMEOUT_MS,
          silentUnauthorized: true,
        });
        const meta: CloudConfigMeta = {
          exists: true,
          updatedAt: res.headers.get('x-updated-at') ?? undefined,
          extensionVersion: res.headers.get('x-extension-version') ?? undefined,
          rawSizeBytes: parseOptionalInt(res.headers.get('x-raw-size')),
          compressedBytes: res.bytes.byteLength,
          sha256: res.headers.get('x-content-sha256') ?? undefined,
        };
        return {
          bytes: res.bytes,
          meta,
        };
      } catch (error) {
        normalizeOrgError(error);
      }
    },

    async remove(): Promise<void> {
      try {
        await requestJson<void>(CONFIG_PATH, {
          method: 'DELETE',
          timeoutMs: META_TIMEOUT_MS,
          silentUnauthorized: true,
        });
      } catch (error) {
        if (error instanceof HttpError && error.status === 404) {
          return;
        }
        normalizeOrgError(error);
      }
    },
  };
}
