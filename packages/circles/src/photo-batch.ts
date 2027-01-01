import type { Client } from '@connectrpc/connect';
import type { MediaService, Photo } from '@circleup/generated/web/media/v1/media_pb';

type Scope =
  | { kind: 'group'; id: string }
  | { kind: 'direct'; id: string };

interface Waiter {
  assetId: string;
  resolve: (photo: Photo | undefined) => void;
  reject: (error: unknown) => void;
}

interface BatchBucket {
  scope: Scope;
  waiters: Waiter[];
  timer?: ReturnType<typeof setTimeout>;
  client: Client<typeof MediaService>;
  headers?: Record<string, string>;
}

const buckets = new Map<string, BatchBucket>();
const cache = new Map<string, { photo: Photo; expiresAt: number }>();
const CACHE_TTL_MS = 100_000; // Inside presigned URL reuse window
const BATCH_WINDOW_MS = 16;

function bucketKey(scope: Scope, authKey: string): string {
  return `${scope.kind}:${scope.id}:${authKey}`;
}

function photoCacheKey(scope: Scope, assetId: string, authKey: string): string {
  return `${scope.kind}:${scope.id}:${authKey}:${assetId}`;
}

export function clearPhotoBatchCache() {
  cache.clear();
  for (const bucket of buckets.values()) {
    if (bucket.timer) clearTimeout(bucket.timer);
  }
  buckets.clear();
}

export function loadBatchedPhoto({
  client,
  scope,
  assetId,
  headers,
}: {
  client: Client<typeof MediaService>;
  scope: Scope;
  assetId: string;
  headers?: Record<string, string>;
}): Promise<Photo | undefined> {
  const authKey = headers?.Authorization ?? headers?.authorization ?? 'cookie';
  const entryKey = photoCacheKey(scope, assetId, authKey);
  const hit = cache.get(entryKey);
  if (hit && hit.expiresAt > Date.now()) {
    return Promise.resolve(hit.photo);
  }

  return new Promise<Photo | undefined>((resolve, reject) => {
    const key = bucketKey(scope, authKey);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { scope, waiters: [], client, headers };
      buckets.set(key, bucket);
    }
    bucket.waiters.push({ assetId, resolve, reject });
    if (!bucket.timer) {
      bucket.timer = setTimeout(() => {
        buckets.delete(key);
        void flushBucket(bucket!, authKey);
      }, BATCH_WINDOW_MS);
    }
  });
}

async function flushBucket(bucket: BatchBucket, authKey: string) {
  const uniqueIds = [...new Set(bucket.waiters.map(w => w.assetId))];
  const chunks: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += 50) {
    chunks.push(uniqueIds.slice(i, i + 50));
  }

  const byId = new Map<string, Photo>();
  try {
    const options = bucket.headers ? { headers: bucket.headers } : undefined;
    for (const chunk of chunks) {
      const response =
        bucket.scope.kind === 'direct'
          ? await bucket.client.batchGetDirectPhotos(
              { peerId: bucket.scope.id, assetIds: chunk },
              options,
            )
          : await bucket.client.batchGetGroupPhotos(
              { groupId: bucket.scope.id, assetIds: chunk },
              options,
            );
      for (const photo of response.photos) {
        byId.set(photo.assetId, photo);
        cache.set(photoCacheKey(bucket.scope, photo.assetId, authKey), {
          photo,
          expiresAt: Date.now() + CACHE_TTL_MS,
        });
      }
    }
    for (const waiter of bucket.waiters) {
      waiter.resolve(byId.get(waiter.assetId));
    }
  } catch (error) {
    for (const waiter of bucket.waiters) {
      waiter.reject(error);
    }
  }
}
