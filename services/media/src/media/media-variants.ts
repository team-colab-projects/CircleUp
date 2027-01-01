import { Queue, Worker } from 'bullmq';
import { db, type Tx } from './support';
import { IMAGE_TYPES } from './domain';

export const MEDIA_VARIANTS_QUEUE = 'circleup-media-variants';
export const MAX_VARIANT_ATTEMPTS = 5;
const STALE_PROCESSING_MS = 5 * 60 * 1000;
const SCAN_BATCH_SIZE = 100;
const SCAN_INTERVAL_MS = 30_000;

interface ScanCursor {
  createdAt: Date;
  id: string;
}

function buildConnection() {
  const rawUrl = process.env.REDIS_URL?.trim();
  if (rawUrl) {
    const parsed = new URL(rawUrl);
    return {
      host: parsed.hostname,
      port: parsed.port ? Number(parsed.port) : 6379,
      ...(parsed.username ? { username: decodeURIComponent(parsed.username) } : {}),
      ...(parsed.password ? { password: decodeURIComponent(parsed.password) } : {}),
      db: Number(parsed.pathname.replace(/^\//, '') || 0),
      ...(parsed.protocol === 'rediss:' ? { tls: {} } : {}),
      maxRetriesPerRequest: null,
    };
  }
  return {
    host: process.env.REDIS_HOST?.trim() || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    ...(process.env.REDIS_USERNAME?.trim() ? { username: process.env.REDIS_USERNAME.trim() } : {}),
    ...(process.env.REDIS_PASSWORD?.trim() ? { password: process.env.REDIS_PASSWORD.trim() } : {}),
    db: Number(process.env.REDIS_DB || 0),
    ...(process.env.REDIS_TLS === 'true' || process.env.REDIS_TLS === '1' ? { tls: {} } : {}),
    maxRetriesPerRequest: null,
  };
}

function sanitizeError(error: unknown): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return raw.replace(/\s+/g, ' ').trim().slice(0, 240);
}

export class MediaVariants {
  private queue?: Queue<{ assetId: string }>;
  private worker?: Worker<{ assetId: string }>;
  private timer?: NodeJS.Timeout;
  private scanning = false;
  private cursor?: ScanCursor;

  constructor(
    private readonly generateVariants: (key: string) => Promise<number>,
    private readonly cleanupDerivatives: (keys: string[]) => Promise<unknown>,
    private readonly checkGroupUsage: (tx: Tx, groupId: string) => Promise<bigint>,
    private readonly groupQuotaBytes: bigint,
  ) {}

  start() {
    const connection = buildConnection();
    this.queue = new Queue<{ assetId: string }>(MEDIA_VARIANTS_QUEUE, { connection });
    this.queue.on('error', err => {
      console.warn('[media-variants] queue error:', sanitizeError(err));
    });

    this.worker = new Worker<{ assetId: string }>(
      MEDIA_VARIANTS_QUEUE,
      async job => {
        await this.processAsset(job.data.assetId);
      },
      { connection, concurrency: 3 },
    );
    this.worker.on('error', err => {
      console.warn('[media-variants] worker error:', sanitizeError(err));
    });
    this.worker.on('failed', (job, err) => {
      console.warn('[media-variants] job failed:', job?.id, sanitizeError(err));
    });

    this.timer = setInterval(() => void this.scan(), SCAN_INTERVAL_MS);
    void this.scan();
  }

  async processAsset(assetId: string): Promise<'skipped' | 'ready' | 'quota_exceeded'> {
    const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS);
    const existing = await db.mediaAsset.findUnique({ where: { id: assetId } });
    if (!existing) return 'skipped';
    if (!IMAGE_TYPES.includes(existing.contentType)) {
      if (existing.processingStatus !== 'NOT_APPLICABLE') {
        await db.mediaAsset.update({
          where: { id: assetId },
          data: { processingStatus: 'NOT_APPLICABLE', processedAt: new Date() },
        });
      }
      return 'skipped';
    }
    if (existing.processingStatus === 'READY' && existing.thumbnailKey?.endsWith('.thumb.webp') && existing.previewKey?.endsWith('.preview.webp')) {
      return 'skipped';
    }

    const claimed = await db.mediaAsset.updateMany({
      where: {
        id: assetId,
        OR: [
          { processingStatus: { in: ['PENDING', 'FAILED'] } },
          { processingStatus: 'PROCESSING', updatedAt: { lt: staleBefore } },
        ],
      },
      data: {
        processingStatus: 'PROCESSING',
        processingAttempts: { increment: 1 },
        processingError: null,
      },
    });
    if (!claimed.count) return 'skipped';

    const thumbKey = `${existing.objectKey}.thumb.webp`;
    const previewKey = `${existing.objectKey}.preview.webp`;

    let bytes: number;
    try {
      bytes = await this.generateVariants(existing.objectKey);
    } catch (error) {
      await db.mediaAsset.updateMany({
        where: { id: assetId },
        data: {
          processingStatus: 'FAILED',
          processingError: sanitizeError(error),
        },
      });
      throw error;
    }

    const variantBytes = BigInt(bytes);
    const outcome = await db.$transaction(async tx => {
      const current = await tx.mediaAsset.findUnique({ where: { id: assetId } });
      if (!current) return 'deleted' as const;

      const delta = variantBytes - current.variantBytes;
      if (delta > 0n) {
        const used = await this.checkGroupUsage(tx, current.groupId);
        if (used + delta > this.groupQuotaBytes) {
          await tx.mediaAsset.update({
            where: { id: assetId },
            data: {
              processingStatus: 'FAILED',
              processingError: 'Group storage quota exceeded for derivatives.',
            },
          });
          return 'quota_exceeded' as const;
        }
      }

      await tx.mediaAsset.update({
        where: { id: assetId },
        data: {
          thumbnailKey: thumbKey,
          previewKey,
          variantBytes,
          sizeBytes: delta === 0n ? current.sizeBytes : { increment: delta },
          processingStatus: 'READY',
          processingError: null,
          processedAt: new Date(),
        },
      });
      return 'ready' as const;
    });

    if (outcome === 'deleted' || outcome === 'quota_exceeded') {
      await this.cleanupDerivatives([thumbKey, previewKey]).catch(() => undefined);
      return outcome === 'deleted' ? 'skipped' : 'quota_exceeded';
    }
    return 'ready';
  }

  async enqueue(assetId: string) {
    if (!this.queue) return;
    const jobId = `variant-${assetId}`;
    const existing = await this.queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'failed' || state === 'completed') {
        await existing.remove().catch(() => undefined);
      } else {
        // Already queued, delayed, or active; do not duplicate.
        return;
      }
    }
    await this.queue.add(
      'generate',
      { assetId },
      {
        jobId,
        attempts: MAX_VARIANT_ATTEMPTS,
        backoff: { type: 'exponential', delay: 2000 },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 200 },
      },
    );
  }

  async scan() {
    if (this.scanning || !this.queue) return;
    this.scanning = true;
    try {
      const staleBefore = new Date(Date.now() - STALE_PROCESSING_MS);
      const cursor = this.cursor;
      const rows = await db.mediaAsset.findMany({
        where: {
          contentType: { in: IMAGE_TYPES },
          processingAttempts: { lt: MAX_VARIANT_ATTEMPTS },
          OR: [
            { processingStatus: 'PENDING' },
            { processingStatus: 'FAILED' },
            { processingStatus: 'PROCESSING', updatedAt: { lt: staleBefore } },
          ],
          ...(cursor
            ? {
                AND: [
                  {
                    OR: [
                      { createdAt: { gt: cursor.createdAt } },
                      { createdAt: cursor.createdAt, id: { gt: cursor.id } },
                    ],
                  },
                ],
              }
            : {}),
        },
        select: { id: true, createdAt: true },
        take: SCAN_BATCH_SIZE,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });

      if (!rows.length) {
        // Reached the end of backlog; reset cursor to catch newly failed/stale items on next pass.
        this.cursor = undefined;
        return;
      }

      const last = rows[rows.length - 1]!;
      this.cursor = rows.length === SCAN_BATCH_SIZE ? { createdAt: last.createdAt, id: last.id } : undefined;
      await Promise.all(
        rows.map(row =>
          this.enqueue(row.id).catch(err =>
            console.warn('[media-variants] enqueue error:', row.id, sanitizeError(err)),
          ),
        ),
      );
    } catch (err) {
      console.warn('[media-variants] scan error:', sanitizeError(err));
    } finally {
      this.scanning = false;
    }
  }

  async stop() {
    clearInterval(this.timer);
    await this.worker?.close();
    await this.queue?.close();
  }
}
