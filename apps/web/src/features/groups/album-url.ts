export function albumUrl(value: string) {
  const url = new URL(value);
  return url.pathname.startsWith('/api/v1/album-storage/')
    ? url.pathname + url.search
    : value;
}
