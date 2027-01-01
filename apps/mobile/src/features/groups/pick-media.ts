import * as Picker from 'expo-image-picker';

export async function pickMedia(camera: boolean, photosOnly = false) {
  if (camera && !(await Picker.requestCameraPermissionsAsync()).granted) {
    throw new Error('Allow camera access or choose a file from your library.');
  }
  const launch = camera ? Picker.launchCameraAsync : Picker.launchImageLibraryAsync;
  const result = await launch({ mediaTypes: photosOnly ? ['images'] : ['images', 'videos'], quality: 0.92 });
  const asset = result.canceled ? undefined : result.assets[0];
  if (!asset) return;

  const body = await (await fetch(asset.uri)).blob();
  const isVideo = asset.type === 'video';
  const rawMime = asset.mimeType || body.type || (isVideo ? 'video/mp4' : 'image/jpeg');
  const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  return {
    uri: asset.uri,
    name: asset.fileName || (isVideo ? 'video.mp4' : 'photo.jpg'),
    size: body.size,
    mime,
    async put(url: string, signal?: AbortSignal) {
      const response = await fetch(url, {
        method: 'PUT', headers: { 'Content-Type': mime }, body, signal,
      }).catch(error => {
        if (signal?.aborted) throw error;
        throw new Error('Could not reach photo storage. Check your connection and try again.');
      });
      if (!response.ok) throw new Error('Upload failed. Please retry.');
    },
  };
}

export async function pickAlbumMedia(camera: boolean) {
  if (camera && !(await Picker.requestCameraPermissionsAsync()).granted) throw new Error('Allow camera access.');
  const launch = camera ? Picker.launchCameraAsync : Picker.launchImageLibraryAsync;
  const result = await launch({ mediaTypes: ['images', 'videos'], quality: 0.78, allowsMultipleSelection: !camera, selectionLimit: camera ? 1 : 20 });
  if (result.canceled) return [];
  return Promise.all(result.assets.map(async asset => {
    const mime = (asset.mimeType || (asset.type === 'video' ? 'video/mp4' : 'image/jpeg')).replace('image/jpg', 'image/jpeg');
    return { name: asset.fileName || (asset.type === 'video' ? 'video.mp4' : 'photo.jpg'), mime, size: asset.fileSize ?? (await (await fetch(asset.uri)).blob()).size, previewUri: asset.type === 'video' ? undefined : asset.uri,
      async put(url: string, progress?: (ratio: number) => void, signal?: AbortSignal) {
        if (signal?.aborted) throw Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' });
        const blob = await (await fetch(asset.uri)).blob();
        if (signal?.aborted) throw Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' });
        await new Promise<void>((resolve, reject) => {
          const xhr = new XMLHttpRequest();
          xhr.open('PUT', url);
          xhr.setRequestHeader('Content-Type', mime);
          xhr.timeout = 120000;
          const onAbort = () => xhr.abort();
          signal?.addEventListener('abort', onAbort, { once: true });
          const cleanup = () => signal?.removeEventListener('abort', onAbort);
          xhr.upload.onprogress = event => { if (event.lengthComputable) progress?.(event.loaded / event.total); };
          xhr.onload = () => {
            cleanup();
            if (xhr.status >= 200 && xhr.status < 300) resolve();
            else reject(new Error('Upload failed. Retry.'));
          };
          xhr.onabort = () => {
            cleanup();
            reject(Object.assign(new Error('Upload cancelled.'), { name: 'AbortError' }));
          };
          xhr.onerror = () => {
            cleanup();
            reject(new Error('Unable to reach storage. Retry.'));
          };
          xhr.ontimeout = xhr.onerror;
          xhr.send(blob);
        });
      },
    };
  }));
}
