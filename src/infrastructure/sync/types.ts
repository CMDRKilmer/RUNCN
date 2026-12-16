export type ConfigSyncErrorCode =
  | 'AUTH_REQUIRED'
  | 'IDENTITY_MISMATCH'
  | 'READ_ONLY_MODE'
  | 'INVALID_CONFIG'
  | 'NOT_FOUND'
  | 'PAYLOAD_TOO_LARGE'
  | 'CORS_OR_NETWORK'
  | 'INTEGRITY_MISMATCH'
  | 'INVALID_PAYLOAD'
  | 'HTTP_ERROR';

export class ConfigSyncError extends Error {
  constructor(
    public readonly code: ConfigSyncErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = 'ConfigSyncError';
  }
}

export interface CloudConfigMeta {
  exists: boolean;
  updatedAt?: string;
  extensionVersion?: string;
  rawSizeBytes?: number;
  compressedBytes?: number;
  sha256?: string;
}

export interface PackedConfigBundle {
  bytes: Uint8Array;
  rawSizeBytes: number;
  compressedBytes: number;
  sha256: string;
  extensionVersion: string;
}

export interface CloudConfigDownload {
  bytes: Uint8Array;
  meta: CloudConfigMeta;
}

export interface ConfigSyncProvider {
  readonly id: UserData.CloudSyncProviderId;
  getMeta(): Promise<CloudConfigMeta>;
  upload(bundle: PackedConfigBundle): Promise<CloudConfigMeta>;
  download(): Promise<CloudConfigDownload>;
  remove(): Promise<void>;
}
