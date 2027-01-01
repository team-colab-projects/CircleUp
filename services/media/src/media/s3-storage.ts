import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const GET_EXPIRES_SECONDS = 600;
const GET_CACHE_WINDOW_MS = 120_000; // Reuse signed URL for 2 min inside 10 min validity (480s minimum remaining)
const PUT_EXPIRES_SECONDS = 600;
const MAX_CACHE_ENTRIES = 4096;
const VARIANT_SUFFIXES = ['', '.thumb', '.thumb.webp', '.preview.webp'] as const;

interface CachedUrl {
  url: string;
  expiresAt: number;
}

function throughGateway(url: string, gateway: string | undefined, key: string): string {
  if (!gateway) return url;
  const parsed = new URL(url);
  return `${gateway.replace(/\/+$/, '')}/api/v1/album-storage/${key}${parsed.search}`;
}

function buildS3Client(endpoint: string | undefined): S3Client {
  return new S3Client({
    region: process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1',
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    // Match storage.py: avoid default SDK v3 checksum query params that break Floci/MinIO presigned PUTs.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    maxAttempts: 2,
  });
}

export class S3Storage {
  private readonly clients = new Map<string, S3Client>();
  private readonly signedGetCache = new Map<string, CachedUrl>();

  private bucket(): string {
    const bucket = process.env.MEDIA_BUCKET;
    if (!bucket) throw new Error('MEDIA_BUCKET is required');
    return bucket;
  }

  private internalEndpoint(): string | undefined {
    return process.env.S3_ENDPOINT?.trim() || undefined;
  }

  private publicEndpoint(): string | undefined {
    return process.env.S3_PUBLIC_ENDPOINT?.trim() || this.internalEndpoint();
  }

  private client(endpoint: string | undefined): S3Client {
    const cacheKey = endpoint ?? '__default__';
    let existing = this.clients.get(cacheKey);
    if (!existing) {
      existing = buildS3Client(endpoint);
      this.clients.set(cacheKey, existing);
    }
    return existing;
  }

  private setCachedUrl(cacheKey: string, url: string, now: number) {
    if (this.signedGetCache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.signedGetCache.keys().next().value;
      if (oldestKey !== undefined) this.signedGetCache.delete(oldestKey);
    }
    this.signedGetCache.set(cacheKey, {
      url,
      expiresAt: now + GET_CACHE_WINDOW_MS,
    });
  }

  async signPut(key: string, size: number, contentType: string): Promise<string> {
    const bucket = this.bucket();
    const internalEndpoint = this.internalEndpoint();
    const publicEndpoint = this.publicEndpoint();
    const direct = Boolean(process.env.S3_PUBLIC_ENDPOINT?.trim());
    const gateway = direct ? undefined : process.env.MEDIA_GATEWAY_URL?.trim() || undefined;
    const endpoint = gateway ? internalEndpoint : publicEndpoint;

    const command = new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      ContentType: contentType,
      ContentLength: size,
    });
    const signed = await getSignedUrl(this.client(endpoint), command, {
      expiresIn: PUT_EXPIRES_SECONDS,
    });
    return throughGateway(signed, gateway, key);
  }

  async signGet(objectKey: string): Promise<string> {
    const bucket = this.bucket();
    const internalEndpoint = this.internalEndpoint();
    const publicEndpoint = this.publicEndpoint();
    const gateway = process.env.MEDIA_GATEWAY_URL?.trim() || undefined;
    const endpoint = gateway ? internalEndpoint : publicEndpoint;
    const cacheKey = `${endpoint ?? ''}|${bucket}|${gateway ?? ''}|${objectKey}`;
    const now = Date.now();
    const cached = this.signedGetCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      // Refresh LRU insertion order.
      this.signedGetCache.delete(cacheKey);
      this.signedGetCache.set(cacheKey, cached);
      return cached.url;
    }
    if (cached) {
      this.signedGetCache.delete(cacheKey);
    }

    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: objectKey,
    });
    const signed = await getSignedUrl(this.client(endpoint), command, {
      expiresIn: GET_EXPIRES_SECONDS,
    });
    const url = throughGateway(signed, gateway, objectKey);
    this.setCachedUrl(cacheKey, url, now);
    return url;
  }

  async signGetMany(objectKeys: readonly string[]): Promise<string[]> {
    if (!objectKeys.length) return [];
    return Promise.all(objectKeys.map(key => this.signGet(key)));
  }

  async deleteWithVariants(baseKey: string): Promise<void> {
    const bucket = this.bucket();
    const client = this.client(this.internalEndpoint());
    const keys = VARIANT_SUFFIXES.map(suffix => ({ Key: baseKey + suffix }));
    try {
      await client.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: keys, Quiet: true },
        }),
      );
    } catch {
      // Some S3-compatible emulators don't implement batch DeleteObjects cleanly; fall back to individual deletes.
      await Promise.all(
        keys.map(({ Key }) =>
          client.send(new DeleteObjectCommand({ Bucket: bucket, Key })),
        ),
      );
    }
    // Evict any cached presigned URLs for the deleted keys.
    for (const { Key } of keys) {
      for (const cacheKey of this.signedGetCache.keys()) {
        if (cacheKey.endsWith(`|${Key}`)) {
          this.signedGetCache.delete(cacheKey);
        }
      }
    }
  }

  async deleteKeys(objectKeys: readonly string[]): Promise<void> {
    const bucket = this.bucket();
    const client = this.client(this.internalEndpoint());
    await Promise.all(
      objectKeys.map(Key =>
        client.send(new DeleteObjectCommand({ Bucket: bucket, Key })).catch(() => undefined),
      ),
    );
    for (const Key of objectKeys) {
      for (const cacheKey of this.signedGetCache.keys()) {
        if (cacheKey.endsWith(`|${Key}`)) {
          this.signedGetCache.delete(cacheKey);
        }
      }
    }
  }

  destroy(): void {
    for (const client of this.clients.values()) {
      client.destroy();
    }
    this.clients.clear();
    this.signedGetCache.clear();
  }
}

export const s3Storage = new S3Storage();
