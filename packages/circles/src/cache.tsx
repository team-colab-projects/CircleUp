import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import {
  QueryClient,
  QueryClientProvider,
  dehydrate,
  hydrate,
  useQueryClient,
  type DehydratedState,
} from '@tanstack/react-query';
import { clearPhotoBatchCache } from './photo-batch';

export type CacheStorage = {
  read: (user: string) => Promise<string | null> | string | null;
  write: (user: string, data: string) => Promise<void> | void;
  remove: (user: string) => Promise<void> | void;
};

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const STALE_TIME_MS = 30_000;
const MAX_ENTRIES = 120;
const PERSIST_DEBOUNCE_MS = 250;

export function encodeCacheValue(value: unknown): string {
  return JSON.stringify(value, function (key, v) {
    const raw = (this as Record<string, unknown>)[key];
    if (raw instanceof Date) return { $circleupDate: raw.toISOString() };
    if (typeof v === 'bigint') return { $circleupBigint: String(v) };
    return v;
  });
}

export function decodeCacheValue<T = unknown>(raw: string): T {
  return JSON.parse(raw, (_, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.length === 1 && typeof v.$circleupBigint === 'string') {
        return BigInt(v.$circleupBigint);
      }
      if (keys.length === 1 && typeof v.$circleupDate === 'string') {
        return new Date(v.$circleupDate);
      }
    }
    return v;
  }) as T;
}

function isAuthError(error: unknown): boolean {
  const code = ConnectError.from(error).code;
  return code === Code.PermissionDenied || code === Code.Unauthenticated;
}

function parseKey(key: string): readonly unknown[] {
  try {
    const parsed = JSON.parse(key);
    return Array.isArray(parsed) ? parsed : [key];
  } catch {
    return [key];
  }
}

export const cacheKey = (...parts: string[]) => JSON.stringify(parts);

export function scopedQueryKey(user: string, key: string): readonly unknown[] {
  return ['circleup', user, ...parseKey(key)];
}

export class CircleCache {
  readonly queryClient: QueryClient;
  private timer?: ReturnType<typeof setTimeout>;
  private queue: Promise<void> = Promise.resolve();
  private active = true;
  private hydrated = false;
  private readonly listeners = new Set<() => void>();

  constructor(readonly user: string, readonly storage?: CacheStorage) {
    this.queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          staleTime: STALE_TIME_MS,
          gcTime: CACHE_TTL_MS,
          refetchOnWindowFocus: false,
          refetchOnReconnect: false,
          retry(failureCount, error) {
            const code = ConnectError.from(error).code;
            if (
              code === Code.PermissionDenied ||
              code === Code.Unauthenticated ||
              code === Code.InvalidArgument ||
              code === Code.NotFound
            ) {
              return false;
            }
            return failureCount < 1;
          },
        },
      },
    });
  }

  private fullKey(key: string): readonly unknown[] {
    return scopedQueryKey(this.user, key);
  }

  subscribe = (callback: () => void) => {
    this.listeners.add(callback);
    const unsubscribeQuery = this.queryClient.getQueryCache().subscribe(event => {
      if (
        event.type === 'added' ||
        event.type === 'removed' ||
        (event.type === 'updated' && event.action.type === 'success')
      ) {
        callback();
      }
    });
    return () => {
      this.listeners.delete(callback);
      unsubscribeQuery();
    };
  };

  private notify() {
    this.listeners.forEach(callback => callback());
  }

  read<T>(key: string): T | undefined {
    const queryKey = this.fullKey(key);
    const state = this.queryClient.getQueryState<T>(queryKey);
    if (!state || state.data === undefined) return undefined;
    if (Date.now() - state.dataUpdatedAt >= CACHE_TTL_MS) {
      this.queryClient.removeQueries({ queryKey, exact: true });
      return undefined;
    }
    return state.data;
  }

  put<T>(key: string, value: T) {
    if (!this.active) return;
    const queryKey = this.fullKey(key);
    const prior = this.queryClient.getQueryData<T>(queryKey);
    if (prior === value) return;
    if (prior !== undefined) {
      try {
        if (encodeCacheValue(prior) === encodeCacheValue(value)) return;
      } catch {}
    }
    this.queryClient.setQueryData<T>(queryKey, value);
    this.prune();
    this.persist();
  }

  remove(key: string) {
    const queryKey = this.fullKey(key);
    this.queryClient.removeQueries({ queryKey, exact: true });
    this.persist();
  }

  private prune() {
    const queries = this.queryClient.getQueryCache().getAll();
    if (queries.length <= MAX_ENTRIES) return;
    const sorted = [...queries].sort((a, b) => a.state.dataUpdatedAt - b.state.dataUpdatedAt);
    for (let i = 0; i < sorted.length - MAX_ENTRIES; i++) {
      this.queryClient.removeQueries({ queryKey: sorted[i]!.queryKey, exact: true });
    }
  }

  async hydrate() {
    if (this.hydrated || !this.storage || !this.active) return;
    this.hydrated = true;
    try {
      const raw = await this.storage.read(this.user);
      if (!raw || !this.active) return;
      const snapshot = decodeCacheValue<{ version: number; state: DehydratedState }>(raw);
      if (!snapshot || snapshot.version !== 2 || !snapshot.state?.queries) return;
      const cutoff = Date.now() - CACHE_TTL_MS;
      const freshQueries = snapshot.state.queries.filter(q => {
        const key = q.queryKey;
        return (
          Array.isArray(key) &&
          key[0] === 'circleup' &&
          key[1] === this.user &&
          q.state.status === 'success' &&
          q.state.data !== undefined &&
          (q.state.dataUpdatedAt ?? 0) > cutoff
        );
      });
      if (!freshQueries.length) return;
      hydrate(this.queryClient, { queries: freshQueries, mutations: [] });
      this.notify();
    } catch {
      // Corrupt or incompatible cache payload; ignore and rebuild fresh.
    }
  }

  persist() {
    if (!this.storage || !this.active) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.queue = this.queue
        .then(async () => {
          if (!this.active || !this.storage) return;
          const state = dehydrate(this.queryClient, {
            shouldDehydrateQuery: query =>
              query.state.status === 'success' &&
              query.state.data !== undefined &&
              Array.isArray(query.queryKey) &&
              query.queryKey[0] === 'circleup' &&
              query.queryKey[1] === this.user,
          });
          await this.storage.write(this.user, encodeCacheValue({ version: 2, state }));
        })
        .catch(() => undefined);
    }, PERSIST_DEBOUNCE_MS);
  }

  async fetch<T>(key: string, load: () => Promise<T>, options?: { staleTime?: number }): Promise<T> {
    const queryKey = this.fullKey(key);
    try {
      const data = await this.queryClient.fetchQuery<T>({
        queryKey,
        queryFn: load,
        staleTime: options?.staleTime ?? 0,
      });
      this.prune();
      this.persist();
      return data;
    } catch (error) {
      if (isAuthError(error)) {
        this.remove(key);
      }
      throw error;
    }
  }

  async clear() {
    this.active = false;
    clearTimeout(this.timer);
    await this.queryClient.cancelQueries();
    this.queryClient.clear();
    this.notify();
    await this.queue;
    await this.storage?.remove(this.user);
  }
}

const stores = new Map<string, CircleCache>();
const fallbackQueryClient = new QueryClient();
const Context = createContext<CircleCache | undefined>(undefined);

export function CacheProvider({
  user,
  storage,
  children,
}: {
  user: string;
  storage?: CacheStorage;
  children: ReactNode;
}) {
  const cache = useMemo(() => {
    if (!user) return undefined;
    let value = stores.get(user);
    if (!value) {
      value = new CircleCache(user, storage);
      stores.set(user, value);
    }
    return value;
  }, [user, storage]);

  useEffect(() => {
    if (cache) void cache.hydrate();
  }, [cache]);

  return (
    <QueryClientProvider client={cache?.queryClient ?? fallbackQueryClient}>
      <Context.Provider value={cache}>{children}</Context.Provider>
    </QueryClientProvider>
  );
}

export async function clearCircleCache() {
  clearPhotoBatchCache();
  const current = [...stores.values()];
  stores.clear();
  await Promise.all(current.map(store => store.clear().catch(() => undefined)));
}

export function useCircleCache() {
  return useContext(Context);
}

export function useCachedValue<T>(key: string) {
  const cache = useCircleCache();
  const value = useSyncExternalStore(
    cache?.subscribe ?? (() => () => undefined),
    () => cache?.read<T>(key),
    () => undefined,
  );
  return { value, cache };
}

export { useQueryClient };
