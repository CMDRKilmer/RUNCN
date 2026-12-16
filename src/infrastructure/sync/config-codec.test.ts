import { describe, expect, it } from 'vitest';
import {
  estimateSanitizedRawBytes,
  gzipBytes,
  packUserDataForSync,
  unpackUserDataFromSync,
} from './config-codec';
import { ConfigSyncError } from './types';

describe('config-codec', () => {
  it('round-trips full userData (including balanceHistory) while stripping all secrets', async () => {
    const balanceRows: number[][] = [];
    for (let i = 0; i < 200; i++) {
      balanceRows.push([1_700_000_000_000 + i * 86_400_000, 100000 + i, 500000, 12000]);
    }

    const input = {
      settings: {
        theme: 'default',
        translation: {
          providerConfigs: {
            DEEPSEEK: {
              apiKey: 'sk-plain-secret',
              apiUrl: 'https://api.deepseek.com',
              apiModel: 'deepseek-chat',
            },
            OPENAI_LLM: { apiKey: '__rpenc__:{"v":1,"iv":"x","ct":"y"}', apiUrl: '', apiModel: '' },
          },
        },
        cloudSync: {
          provider: 'S3',
          s3: {
            endpoint: 'https://r2.example.com',
            region: 'auto',
            bucket: 'sync-bucket',
            objectKey: 'refined-prun/user-data.json.gz',
            forcePathStyle: true,
            accessKeyId: 'AKIA123',
            secretAccessKey: 's3-super-secret',
          },
        },
      },
      notes: [{ id: 'n1', name: '中文笔记', text: '包含 UTF-8 字符 🚀' }],
      balanceHistory: {
        v1: balanceRows,
        v2: [],
        v3: [],
      },
    };

    const bundle = await packUserDataForSync(input, '26.12.16');
    expect(bundle.bytes[0]).toBe(0x1f);
    expect(bundle.bytes[1]).toBe(0x8b);
    expect(bundle.compressedBytes).toBe(bundle.bytes.byteLength);
    expect(bundle.compressedBytes).toBeLessThan(bundle.rawSizeBytes);
    expect(bundle.rawSizeBytes).toBe(estimateSanitizedRawBytes(input));
    expect(bundle.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(bundle.extensionVersion).toBe('26.12.16');

    const unpacked = await unpackUserDataFromSync(bundle.bytes, bundle.sha256);
    const unpackedText = JSON.stringify(unpacked);
    expect(unpackedText).not.toContain('sk-plain-secret');
    expect(unpackedText).not.toContain('__rpenc__:');
    expect(unpackedText).not.toContain('s3-super-secret');
    expect(unpacked.notes).toEqual([{ id: 'n1', name: '中文笔记', text: '包含 UTF-8 字符 🚀' }]);
    expect((unpacked.balanceHistory as { v1: number[][] }).v1).toHaveLength(200);
  });

  it('rejects checksum mismatches, non-gzip blobs, and invalid envelopes', async () => {
    const bundle = await packUserDataForSync({ settings: {} }, '26.12.16');

    await expect(unpackUserDataFromSync(bundle.bytes, '0'.repeat(64))).rejects.toMatchObject({
      code: 'INTEGRITY_MISMATCH',
    } satisfies Partial<ConfigSyncError>);

    await expect(
      unpackUserDataFromSync(new TextEncoder().encode('{"type":"rp-user-data","data":{}}')),
    ).rejects.toMatchObject({
      code: 'INVALID_PAYLOAD',
    } satisfies Partial<ConfigSyncError>);

    const wrongTypeGz = await gzipBytes(
      new TextEncoder().encode(JSON.stringify({ type: 'other-app', data: {} })),
    );
    await expect(unpackUserDataFromSync(wrongTypeGz)).rejects.toMatchObject({
      code: 'INVALID_PAYLOAD',
    } satisfies Partial<ConfigSyncError>);

    const arrayDataGz = await gzipBytes(
      new TextEncoder().encode(JSON.stringify({ type: 'rp-user-data', data: [1, 2, 3] })),
    );
    await expect(unpackUserDataFromSync(arrayDataGz)).rejects.toMatchObject({
      code: 'INVALID_PAYLOAD',
    } satisfies Partial<ConfigSyncError>);
  });
});
