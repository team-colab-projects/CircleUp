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
