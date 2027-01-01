import { Controller } from '@nestjs/common';
import { GrpcMethod, RpcException } from '@nestjs/microservices';
import { Metadata, status } from '@grpc/grpc-js';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { actor, check, db, directConversation, member, mutate, uuid, Tx } from './support';
import { MediaVariants } from './media-variants';
import { s3Storage } from './s3-storage';
import { StorageSigner } from './storage-signer';
import { accepts, ALLOWED_MEDIA_TYPES, IMAGE_TYPES, manages } from './domain';

const MAX_BATCH_PHOTOS = 50;
const worker = resolve(__dirname, '../../worker/storage.py');
const windows = process.platform === 'win32';
const local = resolve(__dirname, '../../.venv', windows ? 'Scripts/python.exe' : 'bin/python');
const python = process.env.MEDIA_PYTHON || (existsSync(local) ? local : windows ? 'python' : 'python3');
const processors = Array.from({ length: 3 }, () => new StorageSigner(python, worker));
let processorIndex = 0;

function mapStorageError(op: string, error: unknown): never {
  const { code, stderr = (error instanceof Error ? error.message : ''), killed } = error as {
    code?: string | number;
    stderr?: string;
    killed?: boolean;
  };
  const message = code === 'ENOENT' || /Python was not found/i.test(stderr)
    ? 'Media worker requires Python. Check MEDIA_PYTHON.'
    : /ModuleNotFoundError|ImportError/.test(stderr)
      ? 'Install the media worker dependencies from worker/requirements.txt.'
      : /NoSuchBucket|KeyError: .MEDIA_BUCKET/.test(stderr)
        ? 'Photo storage bucket is missing. Check MEDIA_BUCKET.'
        : /NoCredentialsError|AccessDenied|SignatureDoesNotMatch|InvalidAccessKeyId/.test(stderr)
          ? 'Photo storage authentication failed. Check the media service configuration.'
          : killed || /EndpointConnectionError|ConnectTimeoutError/.test(stderr)
            ? 'Photo storage is unavailable. Check the storage endpoint.'
            : /UnidentifiedImageError|Unexpected upload|Invalid photo|DecompressionBombError/.test(stderr)
              ? 'Choose a valid JPEG, PNG or WebP photo and try again.'
              : 'Photo storage could not finish this operation.';
  console.error('[media]', op, code, stderr.split('\n').filter(Boolean).pop()?.match(/^[a-zA-Z0-9_.]+/)?.[0]);
  throw new RpcException({ code: status.FAILED_PRECONDITION, message });
}

export async function object<T>(op: string, key: string, args: object = {}): Promise<T> {
  try {
    if (op === 'put') {
      const { size, mime } = args as { size: number; mime: string };
      return await s3Storage.signPut(key, size, mime) as T;
    }
    if (op === 'get') {
      return await s3Storage.signGet(key) as T;
    }
    if (op === 'get_many') {
      const { keys } = args as { keys: string[] };
      return await s3Storage.signGetMany(keys) as T;
    }
    if (op === 'delete') {
      await s3Storage.deleteWithVariants(key);
      return true as T;
    }
    return await processors[processorIndex++ % processors.length]!.call<T>({ op, key, ...args });
  } catch (error) {
    mapStorageError(op, error);
  }
}

const quota = BigInt(process.env.GROUP_MEDIA_BYTES ?? '1073741824');

async function usage(tx: Tx, groupId: string) {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${groupId},1))::text`;
  const stored = await tx.mediaAsset.aggregate({ where: { groupId }, _sum: { sizeBytes: true } });
  const pending = await tx.storageQuotaReservation.aggregate({
    where: { groupId, status: 'RESERVED', expiresAt: { gt: new Date() } },
    _sum: { sizeBytes: true },
  });
  return (stored._sum.sizeBytes ?? 0n) + (pending._sum.sizeBytes ?? 0n);
}

interface PhotoRow {
  id: string;
  albumId: string | null;
  uploaderId: string;
  objectKey: string;
  thumbnailKey: string | null;
  previewKey: string | null;
  contentType: string;
  processingStatus: string;
  album?: { coverId: string | null } | null;
}

function previewKeyFor(row: PhotoRow): string | undefined {
  if (row.previewKey) return row.previewKey;
  if (row.thumbnailKey?.endsWith('.thumb.webp')) return row.objectKey + '.preview.webp';
  return undefined;
}

async function signPhotoList(rows: PhotoRow[], options: { userId?: string; role?: string; includeGroupMeta: boolean }) {
  if (!rows.length) return [];
  const keys = [
    ...new Set(
      rows.flatMap(row => {
        const preview = previewKeyFor(row);
        return [
          row.objectKey,
          ...(row.thumbnailKey ? [row.thumbnailKey] : []),
          ...(preview ? [preview] : []),
        ];
      }),
    ),
  ];
  const signedUrls = keys.length ? await object<string[]>('get_many', '', { keys }) : [];
  const urlsByKey = new Map(keys.map((key, index) => [key, signedUrls[index] ?? '']));
  return rows.map(row => {
    const preview = previewKeyFor(row);
    const isImage = IMAGE_TYPES.includes(row.contentType);
    const thumbnail = row.thumbnailKey
      ? urlsByKey.get(row.thumbnailKey) ?? ''
      : isImage
        ? ''
        : urlsByKey.get(row.objectKey) ?? '';
    return {
      assetId: row.id,
      ...(options.includeGroupMeta
        ? {
            albumId: row.albumId ?? '',
            isCover: row.album?.coverId === row.id,
            canDelete: row.uploaderId === options.userId || manages(options.role ?? ''),
          }
        : {}),
      contentType: row.contentType,
      url: urlsByKey.get(row.objectKey) ?? '',
      thumbnail,
      previewUrl: preview ? urlsByKey.get(preview) ?? '' : '',
      processingStatus: row.processingStatus,
    };
  });
}

@Controller()
export class MediaController {
  private variants = new MediaVariants(
    key => object<number>('variants', key),
    keys => s3Storage.deleteKeys(keys),
    usage,
    quota,
  );

  @GrpcMethod('MediaService', 'CreateUpload')
  async create(
    r: { groupId: string; filename: string; sizeBytes: unknown; contentType: string; albumId?: string; peerId?: string },
    md: Metadata,
  ) {
    const uploaderId = actor(md);
    const directPeerId = r.peerId == null ? undefined : uuid(r.peerId);
    check(
      !directPeerId || (!r.groupId && !r.albumId && IMAGE_TYPES.includes(r.contentType)),
      'Direct messages only support photo attachments',
    );
    const groupId = directPeerId ? await directConversation(md, directPeerId) : uuid(r.groupId);
    if (!directPeerId) await member(md, groupId);
    check(r.filename?.trim() && r.filename.length <= 255 && /^\d{1,10}$/.test(String(r.sizeBytes)), 'Invalid file');
    const sizeBytes = BigInt(String(r.sizeBytes));
    const row = await mutate(md, 'upload', r, async tx => {
      check(accepts(r.contentType, sizeBytes, await usage(tx, groupId), quota), 'Invalid file or quota exceeded');
      if (r.albumId) check(await tx.album.findFirst({ where: { id: uuid(r.albumId), groupId } }), 'Invalid album');
      const expiresAt = new Date(Date.now() + 600000);
      const session = await tx.uploadSession.create({
        data: {
          groupId,
          uploaderId,
          directPeerId,
          objectKey: 'staging/' + randomUUID(),
          expectedBytes: sizeBytes,
          expiresAt,
          filename: r.filename,
          mime: r.contentType,
          albumId: r.albumId,
          reservation: { create: { groupId, sizeBytes, expiresAt } },
        },
      });
      return { uploadId: session.id, key: session.objectKey };
    });
    const session = await db.uploadSession.findUnique({ where: { id: row.uploadId } });
    check(session?.status === 'PENDING' && session.expiresAt > new Date(), 'Upload expired or used');
    return {
      uploadId: row.uploadId,
      uploadUrl: await object<string>('put', row.key, { size: Number(sizeBytes), mime: r.contentType }),
    };
  }

  @GrpcMethod('MediaService', 'CompleteUpload')
  async complete(r: { uploadId: string }, md: Metadata) {
    const id = uuid(r.uploadId);
    const uploaderId = actor(md);
    const s = await db.uploadSession.findFirst({ where: { id, uploaderId } });
    check(s, 'Missing session', status.NOT_FOUND);
    if (s.directPeerId) {
      check(await directConversation(md, s.directPeerId) === s.groupId, 'Conversation access changed', status.PERMISSION_DENIED);
    } else await member(md, s.groupId);
    if (s.assetId) return { assetId: s.assetId };
    check(s.status === 'PENDING' && s.expiresAt > new Date(), 'Expired');
    const objectKey = 'photos/' + randomUUID();
    const bytes = await object<number>('process', s.objectKey, {
      target: objectKey,
      size: Number(s.expectedBytes),
      mime: s.mime,
    });
    const isImage = IMAGE_TYPES.includes(s.mime);
    try {
      const result = await mutate(md, 'complete', r, async tx => {
        const used = await usage(tx, s.groupId);
        check(used - s.expectedBytes + BigInt(bytes) <= quota, 'Group quota exceeded');
        const lock = await tx.uploadSession.updateMany({
          where: { id, status: 'PENDING', expiresAt: { gt: new Date() } },
          data: { status: 'COMPLETED' },
        });
        check(lock.count === 1, 'Session already used');
        const asset = await tx.mediaAsset.create({
          data: {
            groupId: s.groupId,
            uploaderId,
            directPeerId: s.directPeerId,
            objectKey,
            thumbnailKey: null,
            previewKey: null,
            processingStatus: isImage ? 'PENDING' : 'NOT_APPLICABLE',
            albumId: s.albumId,
            filename: s.filename,
            contentType: s.mime,
            sizeBytes: BigInt(bytes),
            variantBytes: 0n,
          },
        });
        await tx.uploadSession.update({ where: { id }, data: { assetId: asset.id } });
        await tx.storageQuotaReservation.update({ where: { uploadId: id }, data: { status: 'CONSUMED' } });
        return { assetId: asset.id, objectKey };
      });
      if (result.objectKey !== objectKey) await object('delete', objectKey).catch(() => undefined);
      if (isImage) {
        void this.variants.enqueue(result.assetId).catch(err => {
          console.warn('[media] variant enqueue deferred:', result.assetId, err instanceof Error ? err.message : String(err));
        });
      }
      return { assetId: result.assetId };
    } catch (error) {
      await object('delete', objectKey).catch(() => undefined);
      throw error;
    }
  }

  @GrpcMethod('MediaService', 'CreateAlbum')
  async album(r: { groupId: string; name: string }, md: Metadata) {
    const groupId = uuid(r.groupId);
    check(manages(await member(md, groupId)), 'Group admin required', status.PERMISSION_DENIED);
    check(r.name?.trim() && r.name.length <= 100, 'Invalid name');
    return mutate(md, 'album', r, async tx => ({
      albumId: (await tx.album.create({ data: { groupId, name: r.name.trim(), creatorId: actor(md) } })).id,
    }));
  }

  @GrpcMethod('MediaService', 'SetCover')
  async cover(r: { albumId: string; assetId: string }, md: Metadata) {
    const albumId = uuid(r.albumId);
    const id = uuid(r.assetId);
    const asset = await db.mediaAsset.findFirst({ where: { albumId, id } });
    check(asset, 'Photo not in album');
    check(manages(await member(md, asset.groupId)), 'Group admin required', status.PERMISSION_DENIED);
    return mutate(md, 'cover', r, async tx => {
      await tx.album.update({ where: { id: albumId }, data: { coverId: id } });
      return { albumId };
    });
  }

  @GrpcMethod('MediaService', 'ListPhotos')
  async list(r: { groupId: string; albumId?: string; cursor?: string }, md: Metadata) {
    const groupId = uuid(r.groupId);
    const role = await member(md, groupId);
    const userId = actor(md);
    const scope = {
      groupId,
      directPeerId: null,
      contentType: { in: ALLOWED_MEDIA_TYPES },
      albumId: r.albumId ? uuid(r.albumId) : undefined,
    };
    const cursor = r.cursor
      ? await db.mediaAsset.findFirst({ where: { ...scope, id: uuid(r.cursor) }, select: { id: true, createdAt: true } })
      : undefined;
    if (r.cursor) check(cursor, 'Invalid photo cursor');
    const rows = await db.mediaAsset.findMany({
      where: {
        ...scope,
        ...(cursor
          ? { OR: [{ createdAt: { lt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { lt: cursor.id } }] }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 31,
      include: { album: true },
    });
    const page = rows.slice(0, 30);
    const photos = await signPhotoList(page, { userId, role, includeGroupMeta: true });
    return { photos, cursor: rows.length > 30 ? page[29]!.id : '' };
  }

  @GrpcMethod('MediaService', 'ListAlbums')
  async listAlbums(r: { groupId: string; cursor?: string }, md: Metadata) {
    const groupId = uuid(r.groupId);
    await member(md, groupId);
    const rows = await db.album.findMany({
      where: { groupId, ...(r.cursor ? { id: { gt: uuid(r.cursor) } } : {}) },
      orderBy: { id: 'asc' },
      take: 51,
      select: { id: true, name: true, _count: { select: { assets: { where: { contentType: { in: ALLOWED_MEDIA_TYPES } } } } } },
    });
    const page = rows.slice(0, 50);
    return {
      albums: page.map(row => ({ albumId: row.id, name: row.name, photoCount: row._count.assets })),
      cursor: rows.length > 50 ? page[49]!.id : '',
    };
  }

  @GrpcMethod('MediaService', 'GetDirectPhoto')
  async getDirectPhoto(r: { peerId: string; assetId: string }, md: Metadata) {
    const me = actor(md);
    const peer = uuid(r.peerId);
    const conversation = await directConversation(md, peer);
    const photo = await db.mediaAsset.findFirst({
      where: {
        id: uuid(r.assetId),
        groupId: conversation,
        contentType: { in: IMAGE_TYPES },
        OR: [
          { uploaderId: me, directPeerId: peer },
          { uploaderId: peer, directPeerId: me },
        ],
      },
    });
    check(photo, 'Photo unavailable in this conversation', status.NOT_FOUND);
    const [signed] = await signPhotoList([photo], { includeGroupMeta: false });
    return { photo: signed };
  }

  @GrpcMethod('MediaService', 'BatchGetDirectPhotos')
  async batchGetDirectPhotos(r: { peerId: string; assetIds?: string[] }, md: Metadata) {
    const me = actor(md);
    const peer = uuid(r.peerId);
    const conversation = await directConversation(md, peer);
    const ids = [...new Set((r.assetIds ?? []).map(id => uuid(id)))].slice(0, MAX_BATCH_PHOTOS);
    if (!ids.length) return { photos: [] };
    const rows = await db.mediaAsset.findMany({
      where: {
        id: { in: ids },
        groupId: conversation,
        contentType: { in: IMAGE_TYPES },
        OR: [
          { uploaderId: me, directPeerId: peer },
          { uploaderId: peer, directPeerId: me },
        ],
      },
    });
    return { photos: await signPhotoList(rows, { includeGroupMeta: false }) };
  }

  @GrpcMethod('MediaService', 'GetGroupPhoto')
  async getGroupPhoto(r: { groupId: string; assetId: string }, md: Metadata) {
    const groupId = uuid(r.groupId);
    const role = await member(md, groupId);
    const photo = await db.mediaAsset.findFirst({
      where: { id: uuid(r.assetId), groupId, directPeerId: null, contentType: { in: ALLOWED_MEDIA_TYPES } },
      include: { album: true },
    });
    check(photo, 'Photo unavailable in this group', status.NOT_FOUND);
    const [signed] = await signPhotoList([photo], { userId: actor(md), role, includeGroupMeta: true });
    return { photo: signed };
  }

  @GrpcMethod('MediaService', 'BatchGetGroupPhotos')
  async batchGetGroupPhotos(r: { groupId: string; assetIds?: string[] }, md: Metadata) {
    const groupId = uuid(r.groupId);
    const role = await member(md, groupId);
    const ids = [...new Set((r.assetIds ?? []).map(id => uuid(id)))].slice(0, MAX_BATCH_PHOTOS);
    if (!ids.length) return { photos: [] };
    const rows = await db.mediaAsset.findMany({
      where: { id: { in: ids }, groupId, directPeerId: null, contentType: { in: ALLOWED_MEDIA_TYPES } },
      include: { album: true },
    });
    return { photos: await signPhotoList(rows, { userId: actor(md), role, includeGroupMeta: true }) };
  }

  @GrpcMethod('MediaService', 'DeletePhoto')
  async remove(r: { assetId: string }, md: Metadata) {
    const id = uuid(r.assetId);
    const result = await mutate(md, 'delete', r, async tx => {
      const asset = await tx.mediaAsset.findFirst({ where: { id, directPeerId: null } });
      check(asset, 'Photo unavailable', status.NOT_FOUND);
      const role = await member(md, asset.groupId);
      check(asset.uploaderId === actor(md) || manages(role), 'Permission denied', status.PERMISSION_DENIED);
      await tx.album.updateMany({ where: { coverId: id }, data: { coverId: null } });
      await tx.mediaAsset.delete({ where: { id } });
      await tx.$executeRaw`INSERT INTO pending_photo_delete (object_key) VALUES (${asset.objectKey})`;
      return { assetId: id };
    });
    void this.drainDeletes().catch(() => console.error('Photo cleanup deferred'));
    return result;
  }

  private cleanup?: NodeJS.Timeout;
  private busy = false;

  onModuleInit() {
    this.variants.start();
    this.cleanup = setInterval(() => void this.drainDeletes().catch(() => console.error('Photo cleanup deferred')), 30000);
  }

  async onModuleDestroy() {
    clearInterval(this.cleanup);
    await this.variants.stop();
    processors.forEach(processor => processor.stop());
    s3Storage.destroy();
  }

  private async drainDeletes() {
    if (this.busy) return;
    this.busy = true;
    try {
      const rows = await db.$queryRaw<{ object_key: string }[]>`SELECT object_key FROM pending_photo_delete ORDER BY attempted_at LIMIT 10`;
      for (const { object_key: key } of rows) {
        await db.$executeRaw`UPDATE pending_photo_delete SET attempted_at=now() WHERE object_key=${key}`;
        await object('delete', key);
        await db.$executeRaw`DELETE FROM pending_photo_delete WHERE object_key=${key}`;
      }
    } finally {
      this.busy = false;
    }
  }
}
