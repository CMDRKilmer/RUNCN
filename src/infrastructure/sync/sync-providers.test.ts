import { describe, expect, it } from 'vitest';
import { HttpError } from '@src/infrastructure/org-api/client';
import type { AuthSession } from '@src/infrastructure/org-api/types';
import { packUserDataForSync } from './config-codec';
import { createOrgConfigSyncProvider } from './providers/org-provider';
import { createS3ConfigSyncProvider } from './providers/s3-provider';
import {
  assertUploadAllowed,
  formatSyncBytes,
  isSignificantlySmaller,
  validateOrgIdentity,
} from './sync-service';
import { ConfigSyncError } from './types';

describe('org-provider', () => {
  it('uploads raw gzip stream with metadata headers and downloads with header parsing', async () => {
    const bundle = await packUserDataForSync({ settings: { theme: 'default' } }, '26.12.16');
    let capturedPath = '';
    let capturedHeaders: Record<string, string> | undefined;
    let capturedBody: unknown;
    let capturedTimeout: number | undefined;

    const provider = createOrgConfigSyncProvider({
      requestJson: async <T>(
        path: string,
        options?: { headers?: Record<string, string>; body?: unknown; timeoutMs?: number },
      ) => {
        capturedPath = path;
        capturedHeaders = options?.headers;
        capturedBody = options?.body;
        capturedTimeout = options?.timeoutMs;
        return {
          exists: true,
          updatedAt: '2026-12-16T09:00:00.000Z',
          extensionVersion: '26.12.16',
          rawSizeBytes: bundle.rawSizeBytes,
          compressedBytes: bundle.compressedBytes,
          sha256: bundle.sha256,
        } as T;
      },
      requestBin: async () => ({
        bytes: bundle.bytes,
        status: 200,
        headers: new Headers({
          'x-updated-at': '2026-12-16T09:00:00.000Z',
          'x-extension-version': '26.12.16',
          'x-raw-size': String(bundle.rawSizeBytes),
          'x-content-sha256': bundle.sha256,
        }),
      }),
    });

    const meta = await provider.upload(bundle);
    expect(capturedPath).toBe('/user-config');
    expect(capturedTimeout).toBe(30_000);
    expect(capturedBody).toBeInstanceOf(Uint8Array);
    expect(capturedHeaders?.['Content-Type']).toBe('application/octet-stream');
    expect(capturedHeaders?.['X-Extension-Version']).toBe('26.12.16');
    expect(capturedHeaders?.['X-Raw-Size']).toBe(String(bundle.rawSizeBytes));
    expect(capturedHeaders?.['X-Content-SHA256']).toBe(bundle.sha256);
    expect(meta.exists).toBe(true);

    const downloaded = await provider.download();
    expect(downloaded.bytes).toEqual(bundle.bytes);
    expect(downloaded.meta.sha256).toBe(bundle.sha256);
    expect(downloaded.meta.rawSizeBytes).toBe(bundle.rawSizeBytes);
  });

  it('maps 404 meta cleanly and normalizes 401/413 HTTP errors', async () => {
    const notFoundProvider = createOrgConfigSyncProvider({
      requestJson: async () => {
        throw new HttpError(404, 'CONFIG_NOT_FOUND', 'Not found');
      },
    });
    expect(await notFoundProvider.getMeta()).toEqual({ exists: false });

    const unauthorizedProvider = createOrgConfigSyncProvider({
      requestJson: async () => {
        throw new HttpError(401, 'UNAUTHORIZED', 'Expired');
      },
    });
    await expect(unauthorizedProvider.getMeta()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      status: 401,
    } satisfies Partial<ConfigSyncError>);

    const tooLargeProvider = createOrgConfigSyncProvider({
      requestJson: async () => {
        throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Too large');
      },
    });
    const bundle = await packUserDataForSync({ settings: {} }, '26.12.16');
    await expect(tooLargeProvider.upload(bundle)).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
      status: 413,
    } satisfies Partial<ConfigSyncError>);
  });
});

describe('s3-provider', () => {
  const baseS3Config: UserData.CloudSyncS3Config = {
    endpoint: 'https://acct.r2.cloudflarestorage.com',
    region: 'auto',
    bucket: 'rprun-sync',
    objectKey: 'refined-prun/user-data.json.gz',
    forcePathStyle: true,
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: '__rpenc__:mock-wrapped',
  };

  it('signs HEAD/PUT/GET/DELETE requests, resolves wrapped secret, and parses metadata', async () => {
    const bundle = await packUserDataForSync({ settings: { theme: 'default' } }, '26.12.16');
    const calls: { url: string; method: string; headers: Record<string, string> }[] = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, method, headers });

      if (method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'last-modified': 'Wed, 16 Dec 2026 09:00:00 GMT',
            'content-length': String(bundle.compressedBytes),
            'x-amz-meta-extension-version': '26.12.16',
            'x-amz-meta-raw-size': String(bundle.rawSizeBytes),
            'x-amz-meta-sha256': bundle.sha256,
          },
        });
      }
      if (method === 'PUT') {
        return new Response(null, { status: 200 });
      }
      if (method === 'GET') {
        return new Response(new Uint8Array(bundle.bytes), {
          status: 200,
          headers: {
            'last-modified': 'Wed, 16 Dec 2026 09:00:00 GMT',
            'content-length': String(bundle.compressedBytes),
            'x-amz-meta-sha256': bundle.sha256,
          },
        });
      }
      return new Response(null, { status: 204 });
    };

    const provider = createS3ConfigSyncProvider(baseS3Config, {
      fetchImpl: mockFetch,
      resolveSecret: async wrapped =>
        wrapped === '__rpenc__:mock-wrapped' ? 'resolved-secret' : '',
      now: () => new Date('2026-12-16T09:00:00Z'),
    });

    const meta = await provider.getMeta();
    expect(meta.exists).toBe(true);
    expect(meta.updatedAt).toBe('2026-12-16T09:00:00.000Z');
    expect(meta.extensionVersion).toBe('26.12.16');
    expect(meta.sha256).toBe(bundle.sha256);

    const uploaded = await provider.upload(bundle);
    expect(uploaded.exists).toBe(true);
    expect(calls[1].method).toBe('PUT');
    expect(calls[1].headers['content-type']).toBe('application/octet-stream');
    expect(calls[1].headers['content-encoding']).toBeUndefined();
    expect(calls[1].headers['x-amz-meta-sha256']).toBe(bundle.sha256);
    expect(calls[1].headers['authorization']).toContain(
      'AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20261216/auto/s3/aws4_request',
    );

    const downloaded = await provider.download();
    expect(downloaded.bytes).toEqual(bundle.bytes);
    expect(downloaded.meta.sha256).toBe(bundle.sha256);

    await provider.remove();
    expect(calls[3].method).toBe('DELETE');
  });

  it('surfaces CORS/network failures, 403 XML errors, and unresolved local secrets clearly', async () => {
    const corsProvider = createS3ConfigSyncProvider(baseS3Config, {
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
      resolveSecret: async () => 'secret',
    });
    await expect(corsProvider.getMeta()).rejects.toMatchObject({
      code: 'CORS_OR_NETWORK',
    } satisfies Partial<ConfigSyncError>);

    const forbiddenProvider = createS3ConfigSyncProvider(baseS3Config, {
      fetchImpl: async () =>
        new Response(
          '<Error><Code>SignatureDoesNotMatch</Code><Message>The signature does not match</Message></Error>',
          { status: 403 },
        ),
      resolveSecret: async () => 'secret',
    });
    await expect(forbiddenProvider.getMeta()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      status: 403,
    } satisfies Partial<ConfigSyncError>);

    const badSecretProvider = createS3ConfigSyncProvider(baseS3Config, {
      resolveSecret: async () => '',
    });
    await expect(badSecretProvider.getMeta()).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
    } satisfies Partial<ConfigSyncError>);
  });
});

describe('sync-service guards and helpers', () => {
  const session: AuthSession = {
    accessToken: 'tok',
    refreshToken: 'ref',
    user: {
      id: 'u1',
      email: 'a@example.com',
      prunUsername: 'Alice',
      companyCode: 'ALC',
      displayName: 'Alice',
      role: 'COLLABORATOR',
      createdAt: '2026-01-01T00:00:00Z',
    },
  };

  it('validates ORG session identity and read-only upload guard', () => {
    expect(validateOrgIdentity(session, 'Alice', 'ALC')).toBe(session);
    expect(() => validateOrgIdentity(null, 'Alice', 'ALC')).toThrowError(ConfigSyncError);
    expect(() => validateOrgIdentity(session, 'Bob', 'ALC')).toThrowError(ConfigSyncError);
    expect(() => validateOrgIdentity(session, 'Alice', 'BOB')).toThrowError(ConfigSyncError);
    expect(() => assertUploadAllowed(true)).toThrowError(ConfigSyncError);
    expect(() => assertUploadAllowed(false)).not.toThrow();
  });

  it('detects significantly smaller local payloads and formats sizes', () => {
    expect(isSignificantlySmaller(5_000, 100_000)).toBe(true);
    expect(isSignificantlySmaller(80_000, 100_000)).toBe(false);
    expect(isSignificantlySmaller(1_000, 10_000)).toBe(false);
    expect(formatSyncBytes(512)).toBe('512 B');
    expect(formatSyncBytes(2048)).toBe('2.0 KB');
    expect(formatSyncBytes(2 * 1024 * 1024)).toBe('2.00 MB');
  });
});
