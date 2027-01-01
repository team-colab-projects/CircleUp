const AVATAR_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function avatarUrlFor(baseUrl: string | undefined, key: string | undefined): string | undefined {
  if (!key) return undefined;
  const trimmed = key.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed) || /^data:image\//i.test(trimmed)) return trimmed;
  if (!AVATAR_ID_RE.test(trimmed)) return undefined;
  const base = (baseUrl ?? '').trim().replace(/\/+$/, '');
  return base ? `${base}/api/v1/avatars/${trimmed.toLowerCase()}` : `/api/v1/avatars/${trimmed.toLowerCase()}`;
}
