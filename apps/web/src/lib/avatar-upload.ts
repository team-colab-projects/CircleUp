import { avatarUrlFor } from '@circleup/circles';
import { gatewayBaseUrl } from '../features/auth/grpc';

const MAX_DIMENSION = 256;
const MAX_UPLOAD_BYTES = 512 * 1024;

export function webAvatarUrl(key?: string): string | undefined {
  return avatarUrlFor(gatewayBaseUrl, key);
}

async function compressIconBlob(file: File): Promise<{ blob: Blob; contentType: string }> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode selected image.'));
      el.src = objectUrl;
    });

    const scale = Math.min(1, MAX_DIMENSION / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
    const width = Math.max(1, Math.round((img.naturalWidth || MAX_DIMENSION) * scale));
    const height = Math.max(1, Math.round((img.naturalHeight || MAX_DIMENSION) * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Image processing is unavailable in this browser.');
    ctx.drawImage(img, 0, 0, width, height);

    for (const quality of [0.85, 0.7, 0.55]) {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/webp', quality));
      if (blob && blob.size > 0 && blob.size <= MAX_UPLOAD_BYTES) {
        return { blob, contentType: 'image/webp' };
      }
      const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (jpeg && jpeg.size > 0 && jpeg.size <= MAX_UPLOAD_BYTES) {
        return { blob: jpeg, contentType: 'image/jpeg' };
      }
    }
    throw new Error('Image is too large even after compression. Choose a smaller photo.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export async function uploadSharedIcon(file: File, groupId?: string): Promise<string> {
  const { blob, contentType } = await compressIconBlob(file);
  const path = groupId ? `/api/v1/avatars/group/${encodeURIComponent(groupId)}` : '/api/v1/avatars/me';
  const res = await fetch(`${gatewayBaseUrl.replace(/\/+$/, '')}${path}`, {
    method: 'PUT',
    credentials: 'include',
    headers: { 'Content-Type': contentType },
    body: blob,
  });
  const payload = (await res.json().catch(() => ({}))) as { avatarKey?: string; error?: string };
  if (!res.ok || !payload.avatarKey) {
    throw new Error(payload.error || 'Could not upload icon.');
  }
  return payload.avatarKey;
}

export async function deleteSharedIcon(groupId?: string): Promise<void> {
  const path = groupId ? `/api/v1/avatars/group/${encodeURIComponent(groupId)}` : '/api/v1/avatars/me';
  const res = await fetch(`${gatewayBaseUrl.replace(/\/+$/, '')}${path}`, {
    method: 'DELETE',
    credentials: 'include',
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(payload.error || 'Could not remove icon.');
  }
}
