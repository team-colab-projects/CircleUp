import { avatarUrlFor } from '@circleup/circles';

const MAX_UPLOAD_BYTES = 512 * 1024;

function gatewayBase(): string {
  return (process.env.EXPO_PUBLIC_GRPC_URL ?? 'http://localhost:3000').trim().replace(/\/+$/, '');
}

export function mobileAvatarUrl(key?: string): string | undefined {
  return avatarUrlFor(gatewayBase(), key);
}

export async function uploadMobileSharedIcon(
  uri: string,
  accessToken: string,
  options: { groupId?: string; mimeType?: string } = {},
): Promise<string> {
  const blob = await (await fetch(uri)).blob();
  const rawMime = (options.mimeType || blob.type || 'image/jpeg').split(';')[0]!.trim().toLowerCase();
  const mime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime;
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
    throw new Error('Choose a JPEG, PNG, or WebP image.');
  }
  if (!blob.size || blob.size > MAX_UPLOAD_BYTES) {
    throw new Error('Image must be 512 KB or smaller. Choose a smaller or cropped photo.');
  }
  const path = options.groupId
    ? `/api/v1/avatars/group/${encodeURIComponent(options.groupId)}`
    : '/api/v1/avatars/me';
  const res = await fetch(`${gatewayBase()}${path}`, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': mime,
    },
    body: blob,
  });
  const payload = (await res.json().catch(() => ({}))) as { avatarKey?: string; error?: string };
  if (!res.ok || !payload.avatarKey) {
    throw new Error(payload.error || 'Could not upload icon.');
  }
  return payload.avatarKey;
}

export async function deleteMobileSharedIcon(
  accessToken: string,
  groupId?: string,
): Promise<void> {
  const path = groupId
    ? `/api/v1/avatars/group/${encodeURIComponent(groupId)}`
    : '/api/v1/avatars/me';
  const res = await fetch(`${gatewayBase()}${path}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) {
    const payload = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(payload.error || 'Could not remove icon.');
  }
}
