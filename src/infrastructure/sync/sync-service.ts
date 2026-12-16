import type { AuthSession } from '@src/infrastructure/org-api/types';
import { createOrgConfigSyncProvider, type OrgSyncClientDeps } from './providers/org-provider';
import { createS3ConfigSyncProvider, type S3ProviderDeps } from './providers/s3-provider';
import { ConfigSyncError, ConfigSyncProvider } from './types';

export const S3_CORS_EXAMPLE_JSON = JSON.stringify(
  [
    {
      AllowedOrigins: ['https://apex.prosperousuniverse.com'],
      AllowedMethods: ['HEAD', 'GET', 'PUT', 'DELETE'],
      AllowedHeaders: ['authorization', 'content-type', 'x-amz-*'],
      ExposeHeaders: [
        'etag',
        'last-modified',
        'content-length',
        'x-amz-meta-extension-version',
        'x-amz-meta-raw-size',
        'x-amz-meta-sha256',
      ],
      MaxAgeSeconds: 3600,
    },
  ],
  null,
  2,
);

export function validateOrgIdentity(
  session: AuthSession | null,
  currentUsername: string | undefined,
  currentCompanyCode: string | undefined,
): AuthSession {
  if (session === null) {
    throw new ConfigSyncError('AUTH_REQUIRED', '请先在 XIT ORG 登录琉璃组织账号');
  }
  if (
    currentUsername === undefined ||
    currentUsername.length === 0 ||
    currentCompanyCode === undefined ||
    currentCompanyCode.length === 0
  ) {
    throw new ConfigSyncError(
      'IDENTITY_MISMATCH',
      '尚未读取到当前 PrUn 账号信息，请等待游戏加载完成',
    );
  }
  if (
    session.user.prunUsername !== currentUsername ||
    session.user.companyCode !== currentCompanyCode
  ) {
    throw new ConfigSyncError(
      'IDENTITY_MISMATCH',
      `当前 PrUn 账号（${currentUsername} / ${currentCompanyCode}）与琉璃云已登录账号（${session.user.prunUsername} / ${session.user.companyCode}）不一致，已阻止同步以防覆盖他人配置`,
    );
  }
  return session;
}

export function assertUploadAllowed(isReadOnly: boolean): void {
  if (isReadOnly) {
    throw new ConfigSyncError(
      'READ_ONLY_MODE',
      '当前处于存储只读降级模式，已禁止上传以免用异常或空白数据覆盖云端备份（可从云端拉取恢复）',
    );
  }
}

export function isSignificantlySmaller(localRawBytes: number, cloudRawBytes?: number): boolean {
  if (cloudRawBytes === undefined || cloudRawBytes < 20_480) {
    return false;
  }
  return localRawBytes < cloudRawBytes * 0.5;
}

export function formatSyncBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return '-';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatSyncError(error: unknown): string {
  if (error instanceof ConfigSyncError) {
    return error.message;
  }
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

export function createSyncProvider(
  settings: UserData.CloudSyncSettings,
  deps: { org?: OrgSyncClientDeps; s3: S3ProviderDeps },
): ConfigSyncProvider {
  if (settings.provider === 'S3') {
    return createS3ConfigSyncProvider(settings.s3, deps.s3);
  }
  return createOrgConfigSyncProvider(deps.org);
}
