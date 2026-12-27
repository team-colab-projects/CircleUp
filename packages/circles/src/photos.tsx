import { useEffect, useState } from 'react';
import type { Album, Photo as MediaPhoto } from '@circleup/generated/web/media/v1/media_pb';
import { useCircle, useAction } from './ui';
import { safeLink } from './api';

export function Photos() {
  const { api, ui, group: { groupId, myRole }, demo } = useCircle();
  const { Box, Button, Label, Field, Photo } = ui;
  const [uploadStage, setUploadStage] = useState('');
  const { run, pending, status } = useAction(ui, uploadStage || 'Updating album…');
  const [rows, setRows] = useState<MediaPhoto[]>([]);
  const [albums, setAlbums] = useState<Pick<Album, 'albumId' | 'name' | 'photoCount'>[]>([]);
  const [albumId, setAlbumId] = useState('');
  const [albumName, setAlbumName] = useState('');
  const [showAlbums, setShowAlbums] = useState(false);
  const [focus, setFocus] = useState('');
  const [photoCursor, setPhotoCursor] = useState('');
  const [albumCursor, setAlbumCursor] = useState('');
  const [retry, setRetry] = useState<{ uploadId: string; albumId: string }>();
  const admin = myRole === 1 || myRole === 2;
  const album = albums.find(item => item.albumId === albumId);
  const selected = rows.find(photo => photo.assetId === focus);

  async function loadPhotos(id = '', cursor = '') {
    const result = await api.media.listPhotos({ groupId, albumId: id || undefined, cursor }, api.read);
    const photos = result.photos.map(photo => ({ ...photo, url: safeLink(photo.url), thumbnail: safeLink(photo.thumbnail) }));
    setRows(previous => cursor ? [...previous, ...photos] : photos);
    setPhotoCursor(result.cursor);
    setAlbumId(id);
    setFocus('');
  }

  async function loadAlbums(cursor = '') {
    const result = await api.media.listAlbums({ groupId, cursor }, api.read);
    setAlbums(previous => {
      const choices = new Map((cursor ? previous : []).map(item => [item.albumId, item]));
      for (const item of result.albums) choices.set(item.albumId, item);
      const current = previous.find(item => item.albumId === albumId);
      if (current && !choices.has(current.albumId)) choices.set(current.albumId, current);
      return [...choices.values()].sort((a, b) => a.name.localeCompare(b.name));
    });
    setAlbumCursor(result.cursor);
  }

  useEffect(() => {
    if (!demo) void run(async () => { await Promise.all([loadPhotos(), loadAlbums()]); });
  }, []);

  async function finish(upload: { uploadId: string; albumId: string }) {
    const request = { uploadId: upload.uploadId };
    setUploadStage('Processing upload…');
    try {
      await api.write('finish', request, options => api.media.completeUpload(request, options));
      setRetry(undefined);
      setUploadStage('Refreshing album…');
      await Promise.all([loadPhotos(upload.albumId), loadAlbums()]);
      return upload.albumId ? 'Added to album.' : 'Added to group photos.';
    } finally {
      setUploadStage('');
    }
  }

  async function upload(camera: boolean) {
    const file = await ui.pick(camera);
    if (!file) return;
    const image = ['image/png', 'image/webp', 'image/jpeg'].includes(file.mime);
    const media = ['video/mp4', 'video/webm', 'video/quicktime'].includes(file.mime);
    if ((!image && !media) || !file.size || file.size > (image ? 10 : 50) * 1024 * 1024) {
      throw new Error('Choose a JPEG, PNG or WebP up to 10 MB, or a video up to 50 MB.');
    }
    const request = { groupId, filename: file.name, sizeBytes: BigInt(file.size), contentType: file.mime, albumId: albumId || undefined };
    setUploadStage('Uploading file…');
    try {
      const result = await api.write('upload', request, options => api.media.createUpload(request, options));
      await file.put(safeLink(result.uploadUrl));
      const attempt = { uploadId: result.uploadId, albumId };
      setRetry(attempt);
      return await finish(attempt);
    } finally {
      setUploadStage('');
    }
  }

  async function createAlbum() {
    const request = { groupId, name: albumName.trim() };
    const created = await api.write('album', request, options => api.media.createAlbum(request, options));
    setAlbums(previous => [...previous, { albumId: created.albumId, name: request.name, photoCount: 0 }]);
    setAlbumName('');
    await loadPhotos(created.albumId);
    return 'Album created.';
  }

  if (demo) return <Label kind="muted">Open a circle to view and upload its photos.</Label>;

  return (
    <>
      <Box kind="between">
        <Box kind="body">
          <Label kind="title">{album?.name || 'Group album'}</Label>
          <Label kind="muted">{album ? `${album.photoCount} ${album.photoCount === 1 ? 'item' : 'items'}` : 'Photos and videos saved to this circle’s album'}</Label>
        </Box>
        <Button label={showAlbums ? 'Hide albums' : 'Albums'} selected={showAlbums}
          on={() => setShowAlbums(!showAlbums)} />
      </Box>
      {status}
      {showAlbums && <Box kind="card">
        <Label kind="heading">Albums</Label>
        <Box kind="row">
          <Button label="All photos" selected={!albumId} disabled={pending} on={() => run(() => loadPhotos())} />
          {albums.map(item => <Button key={item.albumId} label={`${item.name} (${item.photoCount})`}
            selected={albumId === item.albumId} disabled={pending} on={() => run(() => loadPhotos(item.albumId))} />)}
          {!!albumCursor && <Button label="More albums" disabled={pending} on={() => run(() => loadAlbums(albumCursor))} />}
        </Box>
        {admin ? <Box kind="row">
          <Field name="Album name" value={albumName} set={setAlbumName} />
          <Button label="Create album" disabled={pending || !albumName.trim()} on={() => run(createAlbum)} />
        </Box> : !albums.length && <Label kind="muted">No albums yet.</Label>}
      </Box>}
      <Box kind="row">
        <Button primary label="Add to album" disabled={pending || Boolean(retry)} on={() => run(() => upload(false))} />
        <Button label="Camera" disabled={pending || Boolean(retry)} on={() => run(() => upload(true))} />
        {!!albumId && !showAlbums && <Button label="All photos" disabled={pending} on={() => run(() => loadPhotos())} />}
        <Button label="Refresh" disabled={pending} on={() => run(async () => { await Promise.all([loadPhotos(albumId), loadAlbums()]); })} />
      </Box>
      {retry && !pending && <Box kind="row">
        <Button label="Retry processing" on={() => run(() => finish(retry))} />
        <Button label="Dismiss" on={() => setRetry(undefined)} />
      </Box>}
      {selected && <Box kind="card">
        <Photo full url={selected.url} contentType={selected.contentType} label="Close preview" on={() => setFocus('')} />
        <Box kind="row">
          {admin && !!selected.albumId && !selected.isCover && !selected.contentType.startsWith('video/') && (
            <Button label="Set album cover" disabled={pending} on={() => run(async () => {
              const request = { albumId: selected.albumId, assetId: selected.assetId };
              await api.write('cover', request, options => api.media.setCover(request, options));
              await loadPhotos(albumId);
              return 'Cover saved.';
            })} />
          )}
          {selected.canDelete && <Button danger label="Delete media" disabled={pending} on={() => run(async () => {
            if (!(await ui.confirm('Permanently delete this item for everyone?'))) return;
            const request = { assetId: selected.assetId };
            await api.write('delete', request, options => api.media.deletePhoto(request, options));
            await Promise.all([loadPhotos(albumId), loadAlbums()]);
            return 'Item deleted.';
          })} />}
        </Box>
      </Box>}
      <Box kind="gallery">
        {[...rows].sort((a, b) => Number(b.isCover) - Number(a.isCover)).map(photo => (
          <Photo key={photo.assetId} url={photo.thumbnail} contentType={photo.contentType}
            label={photo.isCover ? 'Album cover · open' : photo.contentType.startsWith('video/') ? 'Open video' : 'Open photo'}
            on={() => run(async () => {
              const { photo: fresh } = await api.media.getGroupPhoto({ groupId, assetId: photo.assetId }, api.read);
              if (fresh) setRows(previous => previous.map(item => item.assetId === photo.assetId
                ? { ...fresh, url: safeLink(fresh.url), thumbnail: safeLink(fresh.thumbnail) }
                : item));
              setFocus(photo.assetId);
            })} />
        ))}
      </Box>
      {!rows.length && !pending && <Box kind="card">
        <Label kind="heading">{albumId ? 'This album is empty' : 'No photos yet'}</Label>
        <Label kind="muted">Add a photo from your library or take one with the camera.</Label>
      </Box>}
      {!!photoCursor && <Button label="More photos" disabled={pending} on={() => run(() => loadPhotos(albumId, photoCursor))} />}
    </>
  );
}
