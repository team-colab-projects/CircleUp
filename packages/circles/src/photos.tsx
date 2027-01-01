import { Code, ConnectError } from '@connectrpc/connect';
import { useEffect, useRef, useState } from 'react';
import type { Album, ListAlbumsResponse, ListPhotosResponse, Photo as MediaPhoto } from '@circleup/generated/web/media/v1/media_pb';
import { useCachedValue } from './cache';
import { albumsKey, photosKey } from './prefetch';
import { useCircle, useAction, type UploadFile } from './ui';
import { safeLink } from './api';

type TransferStatus = 'queued' | 'uploading' | 'confirming' | 'done' | 'error' | 'cancelled';

type Transfer = {
  id: number;
  file: UploadFile;
  albumId: string;
  progress: number;
  status: TransferStatus;
  controller?: AbortController;
  uploadId?: string;
  uploadUrl?: string;
  uploaded?: boolean;
  assetId?: string;
  error?: string;
  started?: number;
};

const MAX_PARALLEL_UPLOADS = 4;
const validUrl = (value: string) => (value ? safeLink(value) : '');
const normalize = (photo: MediaPhoto) => ({
  ...photo,
  url: validUrl(photo.url),
  thumbnail: validUrl(photo.thumbnail),
  previewUrl: validUrl(photo.previewUrl),
});

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (error instanceof Error && (error.name === 'AbortError' || error.message === 'Upload cancelled.'))
  );
}

export function Photos({ active = true }: { active?: boolean }) {
  const { api, ui, group: { groupId, myRole }, demo } = useCircle();
  const { Box, Button, Label, Field, Photo } = ui;
  const { run, pending, status } = useAction(ui, 'Updating album…');
  const [albumId, setAlbumId] = useState('');
  const currentAlbum = useRef('');
  const { value: cachedPhotos, cache } = useCachedValue<ListPhotosResponse>(photosKey(groupId, albumId));
  const { value: cachedAlbums } = useCachedValue<ListAlbumsResponse>(albumsKey(groupId));
  const [rows, setRows] = useState<MediaPhoto[]>(() => cachedPhotos?.photos.map(normalize) ?? []);
  const [albums, setAlbums] = useState<Pick<Album, 'albumId' | 'name' | 'photoCount'>[]>(cachedAlbums?.albums ?? []);
  const [albumName, setAlbumName] = useState('');
  const [showAlbums, setShowAlbums] = useState(false);
  const [focus, setFocus] = useState('');
  const [photoCursor, setPhotoCursor] = useState(cachedPhotos?.cursor ?? '');
  const [albumCursor, setAlbumCursor] = useState(cachedAlbums?.cursor ?? '');
  const [loaded, setLoaded] = useState(Boolean(cachedPhotos));
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const nextTransfer = useRef(0);
  const files = useRef<UploadFile[]>([]);
  const activeControllers = useRef(new Set<AbortController>());
  useEffect(
    () => () => {
      activeControllers.current.forEach(controller => controller.abort());
      activeControllers.current.clear();
      files.current.forEach(file => file.release?.());
    },
    [],
  );

  const admin = myRole === 1 || myRole === 2;
  const album = albums.find(item => item.albumId === albumId);
  const sortedRows = [...rows].sort((a, b) => Number(b.isCover) - Number(a.isCover));
  const selectedIndex = sortedRows.findIndex(photo => photo.assetId === focus);
  const selected = selectedIndex >= 0 ? sortedRows[selectedIndex] : undefined;
  const prevPhoto = selectedIndex > 0 ? sortedRows[selectedIndex - 1] : undefined;
  const nextPhoto = selectedIndex >= 0 && selectedIndex < sortedRows.length - 1 ? sortedRows[selectedIndex + 1] : undefined;
  const hasPendingVariants = rows.some(
    photo =>
      photo.contentType.startsWith('image/') &&
      !photo.previewUrl &&
      photo.processingStatus !== 'FAILED' &&
      photo.processingStatus !== 'NOT_APPLICABLE',
  );

  function applyPhotos(result: ListPhotosResponse) {
    setRows(result.photos.map(normalize));
    setPhotoCursor(result.cursor);
    setLoaded(true);
  }

  async function loadPhotos(id = currentAlbum.current, cursor = '') {
    const key = photosKey(groupId, id);
    const request = () => api.media.listPhotos({ groupId, albumId: id || undefined, cursor }, api.read);
    let result: ListPhotosResponse;
    try {
      result = !cursor && cache ? await cache.fetch(key, request) : await request();
    } catch (error) {
      const code = ConnectError.from(error).code;
      if (currentAlbum.current === id && (code === Code.PermissionDenied || code === Code.Unauthenticated)) {
        setRows([]);
        setFocus('');
        setLoaded(false);
        cache?.remove(key);
      }
      throw error;
    }
    if (currentAlbum.current !== id) return;
    if (cursor) {
      const previous = cache?.read<ListPhotosResponse>(key)?.photos ?? rows;
      const merged = {
        ...result,
        photos: [...new Map([...previous, ...result.photos].map(photo => [photo.assetId, photo])).values()],
      };
      cache?.put(key, merged);
      applyPhotos(merged);
    } else {
      applyPhotos(result);
    }
  }

  function switchAlbum(id: string) {
    currentAlbum.current = id;
    setAlbumId(id);
    setFocus('');
    const snapshot = cache?.read<ListPhotosResponse>(photosKey(groupId, id));
    if (snapshot) applyPhotos(snapshot);
    else {
      setRows([]);
      setPhotoCursor('');
      setLoaded(false);
    }
    void loadPhotos(id).catch(() => {});
  }

  async function loadAlbums(cursor = '') {
    const key = albumsKey(groupId);
    const request = () => api.media.listAlbums({ groupId, cursor }, api.read);
    const result = !cursor && cache ? await cache.fetch(key, request) : await request();
    const previous = cursor ? (cache?.read<ListAlbumsResponse>(key)?.albums ?? albums) : [];
    const choices = new Map(previous.map(item => [item.albumId, item]));
    for (const item of result.albums) choices.set(item.albumId, item);
    setAlbums([...choices.values()].sort((a, b) => a.name.localeCompare(b.name)));
    setAlbumCursor(result.cursor);
  }

  useEffect(() => {
    if (cachedPhotos) applyPhotos(cachedPhotos);
  }, [cachedPhotos]);
  useEffect(() => {
    if (cachedAlbums) {
      setAlbums(cachedAlbums.albums);
      setAlbumCursor(cachedAlbums.cursor);
    }
  }, [cachedAlbums]);
  useEffect(() => {
    if (!demo) {
      if (cachedPhotos) void Promise.all([loadPhotos(), loadAlbums()]).catch(() => {});
      else void run(async () => { await Promise.all([loadPhotos(), loadAlbums()]); });
    }
  }, [cache]);
  useEffect(() => {
    if (demo || !active || pending) return;
    const timer = setInterval(
      () => {
        void loadPhotos().catch(() => {});
      },
      hasPendingVariants ? 3000 : 90000,
    );
    return () => clearInterval(timer);
  }, [active, pending, albumId, cache, hasPendingVariants]);

  function updateTransfer(item: Transfer, patch: Partial<Transfer>) {
    Object.assign(item, patch);
    setTransfers(previous => previous.map(row => (row.id === item.id ? { ...item } : row)));
  }

  function cancelTransfer(item: Transfer) {
    if (item.status === 'confirming' || item.status === 'done') return;
    item.controller?.abort();
    if (item.controller) activeControllers.current.delete(item.controller);
    updateTransfer(item, { status: 'cancelled', controller: undefined, error: undefined });
  }

  function dismissTransfer(item: Transfer) {
    cancelTransfer(item);
    item.file.release?.();
    setTransfers(previous => previous.filter(row => row.id !== item.id));
  }

  async function transfer(item: Transfer) {
    if (item.status === 'cancelled') return;
    const controller = new AbortController();
    activeControllers.current.add(controller);
    updateTransfer(item, { error: undefined, status: item.uploaded ? 'confirming' : 'uploading', controller });
    try {
      if (!item.uploaded) {
        if (!item.uploadId || !item.started || Date.now() - item.started > 540_000) {
          const request = {
            groupId,
            filename: item.file.name,
            sizeBytes: BigInt(item.file.size),
            contentType: item.file.mime,
            albumId: item.albumId || undefined,
          };
          const result = await api.write('upload' + item.id, request, options =>
            api.media.createUpload(request, options),
          );
          if (controller.signal.aborted) {
            updateTransfer(item, { status: 'cancelled', controller: undefined });
            return;
          }
          updateTransfer(item, {
            uploadId: result.uploadId,
            uploadUrl: result.uploadUrl,
            started: Date.now(),
          });
        }
        await item.file.put(
          safeLink(item.uploadUrl!),
          progress => updateTransfer(item, { progress }),
          controller.signal,
        );
        if (controller.signal.aborted) {
          updateTransfer(item, { status: 'cancelled', controller: undefined });
          return;
        }
        updateTransfer(item, { uploaded: true, progress: 1, status: 'confirming' });
      }
      const request = { uploadId: item.uploadId! };
      const done = await api.write('finish' + item.id, request, options =>
        api.media.completeUpload(request, options),
      );
      updateTransfer(item, { assetId: done.assetId, status: 'done', controller: undefined });
    } catch (reason) {
      if (controller.signal.aborted || isAbortError(reason)) {
        updateTransfer(item, { status: 'cancelled', controller: undefined, error: undefined });
        return;
      }
      updateTransfer(item, {
        status: 'error',
        controller: undefined,
        error: reason instanceof Error ? reason.message : 'Upload failed.',
      });
    } finally {
      activeControllers.current.delete(controller);
    }
  }

  async function upload(camera: boolean) {
    let picked: UploadFile[] = [];
    try {
      picked = ui.pickMany
        ? await ui.pickMany(camera)
        : [await ui.pick(camera)].filter((file): file is UploadFile => Boolean(file));
    } catch (reason) {
      throw reason;
    }
    if (!picked.length) return;
    files.current.push(...picked);
    const batch = picked.map(file => {
      const image = ['image/png', 'image/webp', 'image/jpeg'].includes(file.mime);
      const video = ['video/mp4', 'video/webm', 'video/quicktime'].includes(file.mime);
      const invalid = (!image && !video) || !file.size || file.size > (image ? 10 : 50) * 1024 * 1024;
      const item: Transfer = {
        id: ++nextTransfer.current,
        file,
        albumId,
        progress: 0,
        status: invalid ? 'error' : 'queued',
        ...(invalid ? { error: 'Invalid file type or size.' } : {}),
      };
      return item;
    });
    setTransfers(previous => [
      ...previous.filter(row => {
        if (row.status !== 'done') return true;
        if (!row.assetId) return false;
        const match = rows.find(photo => photo.assetId === row.assetId);
        return !match || (!match.contentType.startsWith('video/') && !match.previewUrl && match.processingStatus !== 'FAILED');
      }),
      ...batch,
    ]);
    const queue = batch.filter(row => row.status === 'queued');
    void Promise.all(
      Array.from({ length: Math.min(MAX_PARALLEL_UPLOADS, queue.length) }, async () => {
        for (;;) {
          const item = queue.shift();
          if (!item) return;
          if (item.status === 'cancelled') continue;
          await transfer(item);
        }
      }),
    ).then(() => {
      void Promise.all([loadPhotos(), loadAlbums()]).catch(() => undefined);
    });
  }

  function retryTransfer(item: Transfer) {
    updateTransfer(item, { status: 'queued', error: undefined, ...(item.uploaded ? {} : { progress: 0 }) });
    void transfer(item).then(() => {
      void Promise.all([loadPhotos(), loadAlbums()]).catch(() => undefined);
    });
  }

  function openPhoto(photo: MediaPhoto) {
    setFocus(photo.assetId);
    const index = rows.findIndex(row => row.assetId === photo.assetId);
    for (const adjacent of [rows[index - 1], rows[index + 1]]) {
      if (adjacent?.previewUrl) ui.preload?.(adjacent.previewUrl);
    }
  }

  async function createAlbum() {
    const request = { groupId, name: albumName.trim() };
    const created = await api.write('album', request, options => api.media.createAlbum(request, options));
    setAlbums(previous => [...previous, { albumId: created.albumId, name: request.name, photoCount: 0 }]);
    setAlbumName('');
    switchAlbum(created.albumId);
    return 'Album created.';
  }

  if (demo) return <Label kind="muted">Open a circle to view and upload its photos.</Label>;

  const visibleTransfers = transfers.filter(item => {
    if (item.albumId !== albumId) return false;
    if (item.status !== 'done' || !item.assetId) return true;
    const match = rows.find(row => row.assetId === item.assetId);
    if (!match) return true;
    if (match.contentType.startsWith('video/')) return false;
    return !match.previewUrl && match.processingStatus !== 'FAILED';
  });

  return (
    <>
      <Box kind="between">
        <Box kind="body">
          <Label kind="title">{album?.name || 'Group album'}</Label>
          <Label kind="muted">
            {album
              ? `${album.photoCount} ${album.photoCount === 1 ? 'item' : 'items'}`
              : 'Photos and videos saved to this circle’s album'}
          </Label>
        </Box>
        <Button label={showAlbums ? 'Hide albums' : 'Albums'} selected={showAlbums} on={() => setShowAlbums(!showAlbums)} />
      </Box>
      {(!loaded || pending) && status}
      {!loaded && !pending && <Label kind="muted">Loading album.</Label>}
      {showAlbums && (
        <Box kind="card">
          <Label kind="heading">Albums</Label>
          <Box kind="row">
            <Button label="All photos" selected={!albumId} disabled={pending} on={() => switchAlbum('')} />
            {albums.map(item => (
              <Button
                key={item.albumId}
                label={`${item.name} (${item.photoCount})`}
                selected={albumId === item.albumId}
                disabled={pending}
                on={() => switchAlbum(item.albumId)}
              />
            ))}
            {!!albumCursor && <Button label="More albums" disabled={pending} on={() => run(() => loadAlbums(albumCursor))} />}
          </Box>
          {admin ? (
            <Box kind="row">
              <Field name="Album name" value={albumName} set={setAlbumName} />
              <Button label="Create album" disabled={pending || !albumName.trim()} on={() => run(createAlbum)} />
            </Box>
          ) : (
            !albums.length && <Label kind="muted">No albums yet.</Label>
          )}
        </Box>
      )}
      <Box kind="row">
        <Button primary label="Add to album" on={() => void upload(false).catch(() => {})} />
        <Button label="Camera" on={() => void upload(true).catch(() => {})} />
        {!!albumId && !showAlbums && <Button label="All photos" disabled={pending} on={() => switchAlbum('')} />}
        <Button
          label="Refresh"
          disabled={pending}
          on={() => run(async () => { await Promise.all([loadPhotos(albumId), loadAlbums()]); })}
        />
      </Box>
      {visibleTransfers.map(item => (
        <Box kind="row" key={item.id}>
          {item.file.previewUri && <Photo url={item.file.previewUri} label="Local photo preview" on={() => {}} />}
          <Label>
            {item.file.name}:{' '}
            {item.status === 'error'
              ? item.error
              : item.status === 'cancelled'
                ? 'Cancelled'
                : item.status === 'done'
                  ? 'Preparing preview'
                  : item.status === 'confirming'
                    ? 'Confirming upload'
                    : item.status === 'queued'
                      ? 'Queued'
                      : `${Math.round(item.progress * 100)}%`}
          </Label>
          {(item.status === 'queued' || item.status === 'uploading') && (
            <Button label="Cancel" on={() => cancelTransfer(item)} />
          )}
          {(item.status === 'error' || item.status === 'cancelled') && (
            <>
              <Button label="Retry" on={() => retryTransfer(item)} />
              <Button label="Dismiss" on={() => dismissTransfer(item)} />
            </>
          )}
        </Box>
      ))}
      {selected && (() => {
        const mediaContent = (
          <>
            <Photo
              full
              url={
                selected.contentType.startsWith('video/')
                  ? selected.url
                  : selected.previewUrl ||
                    selected.thumbnail ||
                    transfers.find(item => item.assetId === selected.assetId)?.file.previewUri ||
                    (selected.processingStatus === 'FAILED' ? selected.url : '')
              }
              placeholder={
                selected.thumbnail || transfers.find(item => item.assetId === selected.assetId)?.file.previewUri
              }
              contentType={selected.contentType}
              label="Close preview"
              on={() => setFocus('')}
            />
            {selected.processingStatus === 'FAILED' && (
              <Label kind="muted">Preview generation failed. You can still view or download the original.</Label>
            )}
          </>
        );
        const mediaActions = (
          <>
            <Button label="Original" on={() => ui.download?.(selected.url)} />
            {admin && !!selected.albumId && !selected.isCover && !selected.contentType.startsWith('video/') && (
              <Button
                label="Set album cover"
                disabled={pending}
                on={() =>
                  run(async () => {
                    const request = { albumId: selected.albumId, assetId: selected.assetId };
                    await api.write('cover', request, options => api.media.setCover(request, options));
                    await loadPhotos(albumId);
                    return 'Cover saved.';
                  })
                }
              />
            )}
            {selected.canDelete && (
              <Button
                danger
                label="Delete media"
                disabled={pending}
                on={() =>
                  run(async () => {
                    if (!(await ui.confirm('Permanently delete this item for everyone?'))) return;
                    const request = { assetId: selected.assetId };
                    await api.write('delete', request, options => api.media.deletePhoto(request, options));
                    setFocus('');
                    await Promise.all([loadPhotos(albumId), loadAlbums()]);
                    return 'Item deleted.';
                  })
                }
              />
            )}
          </>
        );
        if (ui.Lightbox) {
          return (
            <ui.Lightbox
              open
              onClose={() => setFocus('')}
              onPrev={prevPhoto ? () => openPhoto(prevPhoto) : undefined}
              onNext={nextPhoto ? () => openPhoto(nextPhoto) : undefined}
              actions={mediaActions}
            >
              {mediaContent}
            </ui.Lightbox>
          );
        }
        return (
          <Box kind="card">
            {mediaContent}
            <Box kind="row">{mediaActions}</Box>
          </Box>
        );
      })()}
      <Box kind="gallery">
        {sortedRows.map(photo => (
            <Photo
              key={photo.assetId}
              url={
                photo.thumbnail ||
                transfers.find(item => item.assetId === photo.assetId)?.file.previewUri ||
                (photo.processingStatus === 'FAILED' ? photo.url : '')
              }
              contentType={photo.contentType}
              label={
                photo.isCover
                  ? 'Album cover · open'
                  : photo.contentType.startsWith('video/')
                    ? 'Open video'
                    : 'Open photo'
              }
              on={() => openPhoto(photo)}
            />
          ))}
      </Box>
      {!rows.length && loaded && !pending && (
        <Box kind="card">
          <Label kind="heading">{albumId ? 'This album is empty' : 'No photos yet'}</Label>
          <Label kind="muted">Add a photo from your library or take one with the camera.</Label>
        </Box>
      )}
      {!!photoCursor && (
        <Button label="More photos" disabled={pending} on={() => run(() => loadPhotos(albumId, photoCursor))} />
      )}
    </>
  );
}
