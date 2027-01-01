import * as SecureStore from 'expo-secure-store';

const key = (user: string) => 'circleup.cache.v2.' + user;
// Keep chunks safely below Android Keystore's ~2048-byte limit while minimizing IPC round-trips.
const CHUNK_SIZE = 1400;
const MAX_CHUNKS = 256; // ~358 KB cap
const MAX_BYTES = CHUNK_SIZE * MAX_CHUNKS;

function pruneForBudget(data: string): string | null {
  if (data.length <= MAX_BYTES) return data;
  try {
    const parsed = JSON.parse(data) as { version?: number; state?: { queries?: Array<{ state?: { dataUpdatedAt?: number } }> } };
    const queries = parsed.state?.queries;
    if (!Array.isArray(queries) || !queries.length) return null;
    queries.sort((a, b) => (b.state?.dataUpdatedAt ?? 0) - (a.state?.dataUpdatedAt ?? 0));
    while (queries.length > 0) {
      const candidate = JSON.stringify(parsed);
      if (candidate.length <= MAX_BYTES) return candidate;
      queries.pop();
    }
    return null;
  } catch {
    return null;
  }
}

export const mobileCircleStorage = {
  async read(user: string) {
    const base = key(user);
    const meta = await SecureStore.getItemAsync(base);
    if (!meta || meta.startsWith('writing:')) return null;
    const count = Number(meta);
    if (!Number.isInteger(count) || count < 1 || count > MAX_CHUNKS) return null;
    const chunks = await Promise.all(
      Array.from({ length: count }, (_, i) => SecureStore.getItemAsync(`${base}.${i}`)),
    );
    return chunks.some(v => v === null) ? null : chunks.join('');
  },
  async write(user: string, data: string) {
    const fitted = pruneForBudget(data);
    if (!fitted) return;
    const base = key(user);
    const chunks = Array.from(fitted.matchAll(new RegExp(`[\\s\\S]{1,${CHUNK_SIZE}}`, 'gu')), m => m[0]);
    if (!chunks.length || chunks.length > MAX_CHUNKS) return;
    const oldMeta = await SecureStore.getItemAsync(base);
    const old = Number(oldMeta?.replace('writing:', '') || 0);
    await SecureStore.setItemAsync(base, 'writing:' + Math.max(old, chunks.length));
    for (let i = 0; i < chunks.length; i++) {
      await SecureStore.setItemAsync(`${base}.${i}`, chunks[i]!);
    }
    for (let i = chunks.length; i < Math.min(old, MAX_CHUNKS); i++) {
      await SecureStore.deleteItemAsync(`${base}.${i}`);
    }
    await SecureStore.setItemAsync(base, String(chunks.length));
  },
  async remove(user: string) {
    const base = key(user);
    const oldMeta = await SecureStore.getItemAsync(base);
    const count = Number(oldMeta?.replace('writing:', '') || 0);
    await SecureStore.deleteItemAsync(base);
    await Promise.all(
      Array.from({ length: Math.min(count || 0, MAX_CHUNKS) }, (_, i) =>
        SecureStore.deleteItemAsync(`${base}.${i}`),
      ),
    );
  },
};
