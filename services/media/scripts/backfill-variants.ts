import 'dotenv/config';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { db } from '../src/media/support';
import { IMAGE_TYPES } from '../src/media/domain';
import { MAX_VARIANT_ATTEMPTS, MediaVariants } from '../src/media/media-variants';
import { s3Storage } from '../src/media/s3-storage';
import { StorageSigner } from '../src/media/storage-signer';
import { existsSync } from 'node:fs';

interface Checkpoint {
  createdAt: string;
  id: string;
  processed: number;
  failed: number;
  skipped: number;
}

const args = new Map(
  process.argv.slice(2).map(arg => {
    const [k, v] = arg.replace(/^--/, '').split('=');
    return [k, v ?? 'true'];
  }),
);
const batchSize = Math.max(1, Math.min(500, Number(args.get('batch') ?? 100)));
const concurrency = Math.max(1, Math.min(8, Number(args.get('concurrency') ?? 3)));
const checkpointPath = resolve(args.get('checkpoint') ?? '.media-backfill-checkpoint.json');
const reset = args.get('reset') === 'true';
const quota = BigInt(process.env.GROUP_MEDIA_BYTES ?? '1073741824');

const workerScript = resolve(__dirname, '../worker/storage.py');
const isWin = process.platform === 'win32';
const localPy = resolve(__dirname, '../.venv', isWin ? 'Scripts/python.exe' : 'bin/python');
const python = process.env.MEDIA_PYTHON || (existsSync(localPy) ? localPy : isWin ? 'python' : 'python3');
const processors = Array.from({ length: concurrency }, () => new StorageSigner(python, workerScript));
let idx = 0;

async function readCheckpoint(): Promise<Checkpoint | undefined> {
  if (reset) return undefined;
  try {
    return JSON.parse(await readFile(checkpointPath, 'utf8')) as Checkpoint;
  } catch {
    return undefined;
  }
}

async function saveCheckpoint(cp: Checkpoint) {
  await writeFile(checkpointPath, JSON.stringify(cp, null, 2));
}

async function usage(tx: Parameters<Parameters<typeof db.$transaction>[0]>[0], groupId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${groupId},1))::text`;
  const stored = await tx.mediaAsset.aggregate({ where: { groupId }, _sum: { sizeBytes: true } });
  const pending = await tx.storageQuotaReservation.aggregate({
    where: { groupId, status: 'RESERVED', expiresAt: { gt: new Date() } },
    _sum: { sizeBytes: true },
  });
  return (stored._sum.sizeBytes ?? 0n) + (pending._sum.sizeBytes ?? 0n);
}

async function main() {
  const cp: Checkpoint = (await readCheckpoint()) ?? {
    createdAt: '1970-01-01T00:00:00.000Z',
    id: '00000000-0000-0000-0000-000000000000',
    processed: 0,
    failed: 0,
    skipped: 0,
  };
  const manager = new MediaVariants(
    key => processors[idx++ % processors.length]!.call<number>({ op: 'variants', key }),
    keys => s3Storage.deleteKeys(keys),
    usage,
    quota,
  );

  try {
    for (;;) {
      const cursorDate = new Date(cp.createdAt);
      const rows = await db.mediaAsset.findMany({
        where: {
          contentType: { in: IMAGE_TYPES },
          processingStatus: { in: ['PENDING', 'FAILED'] },
          processingAttempts: { lt: MAX_VARIANT_ATTEMPTS },
          OR: [
            { createdAt: { gt: cursorDate } },
            { createdAt: cursorDate, id: { gt: cp.id } },
          ],
        },
        select: { id: true, createdAt: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: batchSize,
      });
      if (!rows.length) break;

      const queue = [...rows];
      await Promise.all(
        Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
          for (;;) {
            const row = queue.shift();
            if (!row) return;
            try {
              const result = await manager.processAsset(row.id);
              if (result === 'ready') cp.processed += 1;
              else cp.skipped += 1;
            } catch (error) {
              cp.failed += 1;
              console.warn('[backfill] failed', row.id, error instanceof Error ? error.message : String(error));
            }
          }
        }),
      );

      const last = rows[rows.length - 1]!;
      cp.createdAt = last.createdAt.toISOString();
      cp.id = last.id;
      await saveCheckpoint(cp);
      console.log(`[backfill] cursor=${cp.createdAt}/${cp.id} ready=${cp.processed} skipped=${cp.skipped} failed=${cp.failed}`);
    }
    console.log('[backfill] complete', cp);
  } finally {
    processors.forEach(p => p.stop());
    s3Storage.destroy();
    await db.$disconnect();
  }
}

void main();
