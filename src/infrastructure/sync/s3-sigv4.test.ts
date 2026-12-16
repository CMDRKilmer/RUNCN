import { describe, expect, it } from 'vitest';
import { buildS3ObjectUrl, encodeRfc3986, signS3Request } from './s3-sigv4';
import { ConfigSyncError } from './types';

describe('s3-sigv4', () => {
  it('matches the official AWS S3 Signature V4 GET object test vector', async () => {
    // Reference vector from AWS S3 SigV4 Authorization Header documentation:
    // GET /test.txt on examplebucket.s3.amazonaws.com (us-east-1, 20130524T000000Z).
    const url = new URL('https://examplebucket.s3.amazonaws.com/test.txt');
    const headers = await signS3Request({
      method: 'GET',
      url,
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      headers: {
        range: 'bytes=0-9',
      },
      now: new Date('2013-05-24T00:00:00Z'),
    });

    expect(headers['x-amz-date']).toBe('20130524T000000Z');
    expect(headers['x-amz-content-sha256']).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect(headers['authorization']).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
    // Browser fetch manages Host automatically; it must not appear in returned headers.
    expect(headers['host']).toBeUndefined();
  });

  it('matches the official AWS S3 Signature V4 PUT object test vector', async () => {
    // Reference vector from AWS S3 SigV4 PUT Object documentation.
    const url = new URL('https://examplebucket.s3.amazonaws.com/test$file.text');
    const payload = new TextEncoder().encode('Welcome to Amazon S3.');
    const headers = await signS3Request({
      method: 'PUT',
      url,
      region: 'us-east-1',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      headers: {
        date: 'Fri, 24 May 2013 00:00:00 GMT',
        'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      },
      payload,
      now: new Date('2013-05-24T00:00:00Z'),
    });

    expect(headers['x-amz-content-sha256']).toBe(
      '44ce7dd67c959e0d3524ffac1771dfbba87d2b6b4b4e99e42034a8b803f8b072',
    );
    expect(headers['authorization']).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=date;host;x-amz-content-sha256;x-amz-date;x-amz-storage-class, Signature=98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
    );
  });

  it('builds path-style and virtual-hosted-style URLs and validates inputs', () => {
    const pathStyle = buildS3ObjectUrl({
      endpoint: 'https://abc123.r2.cloudflarestorage.com/',
      bucket: 'my-bucket',
      objectKey: '/refined-prun/user data (1).json.gz',
      forcePathStyle: true,
    });
    expect(pathStyle.toString()).toBe(
      'https://abc123.r2.cloudflarestorage.com/my-bucket/refined-prun/user%20data%20%281%29.json.gz',
    );

    const vhost = buildS3ObjectUrl({
      endpoint: 'https://s3.ap-northeast-1.amazonaws.com',
      bucket: 'my-bucket',
      objectKey: 'refined-prun/user-data.json.gz',
      forcePathStyle: false,
    });
    expect(vhost.toString()).toBe(
      'https://my-bucket.s3.ap-northeast-1.amazonaws.com/refined-prun/user-data.json.gz',
    );

    expect(encodeRfc3986("a!b'c(d)e*f")).toBe('a%21b%27c%28d%29e%2Af');

    expect(() =>
      buildS3ObjectUrl({
        endpoint: 'ftp://example.com',
        bucket: 'b',
        objectKey: 'k',
        forcePathStyle: true,
      }),
    ).toThrowError(ConfigSyncError);

    expect(() =>
      buildS3ObjectUrl({
        endpoint: 'https://user:pass@example.com',
        bucket: 'b',
        objectKey: 'k',
        forcePathStyle: true,
      }),
    ).toThrowError(ConfigSyncError);
  });
});
