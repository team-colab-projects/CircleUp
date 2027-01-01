import { useCallback, useEffect, useRef, useState } from 'react';
import { Code, ConnectError } from '@connectrpc/connect';
import type { ChatEntry } from '@circleup/generated/web/groups/v1/groups_pb';
import { cacheKey, useCachedValue } from './cache';

export type ChatPage = { messages: ChatEntry[]; more: boolean };

export interface ChatRealtimeConfig {
  baseUrl?: string;
  token?: string;
  fetcher?: typeof globalThis.fetch;
}

interface StreamChatEvent {
  kind: 'group' | 'direct';
  action: 'saved' | 'updated' | 'deleted';
  conversationId: string;
  messageId: string;
  at: string;
}

export function mergeLatest(previous: ChatPage | undefined, incoming: ChatPage): ChatPage {
  if (!previous || !incoming.more) return incoming;
  const oldest = incoming.messages[0];
  if (!oldest) return incoming;
  const ids = new Set(incoming.messages.map(row => row.messageId));
  const boundary = previous.messages.findIndex(row => row.messageId === oldest.messageId);
  const older =
    boundary >= 0
      ? previous.messages.slice(0, boundary)
      : previous.messages.filter(row => row.createdAt < oldest.createdAt);
  return {
    messages: [...older.filter(row => !ids.has(row.messageId)), ...incoming.messages],
    more: older.length ? previous.more : incoming.more,
  };
}

export function mergeAfter(previous: ChatPage | undefined, delta: ChatEntry[]): ChatPage {
  if (!previous) return { messages: delta, more: false };
  if (!delta.length) return previous;
  const byId = new Map(previous.messages.map(row => [row.messageId, row]));
  const merged = [...previous.messages];
  for (const row of delta) {
    if (byId.has(row.messageId)) {
      const idx = merged.findIndex(item => item.messageId === row.messageId);
      if (idx >= 0) merged[idx] = row;
    } else {
      merged.push(row);
    }
  }
  return { messages: merged, more: previous.more };
}

function parseSseFrames(buffer: string): { frames: StreamChatEvent[]; rest: string } {
  const blocks = buffer.split(/\r?\n\r?\n/);
  const rest = blocks.pop() ?? '';
  const frames: StreamChatEvent[] = [];
  for (const block of blocks) {
    let data = '';
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('data:')) {
        data += line.slice(5).trim();
      }
    }
    if (!data) continue;
    try {
      const parsed = JSON.parse(data) as StreamChatEvent;
      if (parsed?.kind && parsed?.action && parsed?.messageId) {
        frames.push(parsed);
      }
    } catch {
      // Ignore malformed SSE event payload.
    }
  }
  return { frames, rest };
}

export function useConversation(
  kind: 'group' | 'direct',
  id: string,
  fetchPage: (before: string, signal?: AbortSignal, after?: string) => Promise<ChatPage>,
  realtime?: ChatRealtimeConfig,
) {
  const key = cacheKey('chat', kind, id);
  const { value, cache } = useCachedValue<ChatPage>(key);
  const [local, setLocal] = useState<ChatPage>();
  const [loading, setLoading] = useState(true);
  const [paging, setPaging] = useState(false);
  const [problem, setProblem] = useState('');
  const [denied, setDenied] = useState(false);
  const snapshot = value ?? local;
  const current = useRef(snapshot);
  const lastReconcile = useRef(0);
  const generation = useRef(0);
  current.current = snapshot;

  const save = useCallback(
    (next: ChatPage) => {
      current.current = next;
      if (cache) cache.put(key, next);
      else setLocal(next);
    },
    [cache, key],
  );

  const handleError = useCallback(
    (error: unknown, fallback: string) => {
      const connectErr = ConnectError.from(error);
      if (connectErr.code === Code.PermissionDenied || connectErr.code === Code.Unauthenticated) {
        cache?.remove(key);
        setLocal(undefined);
        current.current = undefined;
        setDenied(true);
      }
      setProblem(connectErr.rawMessage || fallback);
    },
    [cache, key],
  );

  const load = useCallback(
    async (signal?: AbortSignal) => {
      const revision = generation.current;
      try {
        if (!id) return;
        let incoming = await fetchPage('', signal);
        if (signal?.aborted || revision !== generation.current) return;
        const prior = current.current;
        if (prior && prior.messages.length > incoming.messages.length && incoming.more && Date.now() - lastReconcile.current > 60_000) {
          let before = incoming.messages[0]?.messageId;
          while (incoming.more && before && incoming.messages.length < prior.messages.length) {
            const page = await fetchPage(before, signal);
            if (signal?.aborted || revision !== generation.current) return;
            incoming = { messages: [...page.messages, ...incoming.messages], more: page.more };
            before = page.messages[0]?.messageId;
          }
          lastReconcile.current = Date.now();
          save(incoming);
        } else {
          save(mergeLatest(prior, incoming));
        }
        setDenied(false);
        setProblem('');
      } catch (error) {
        if (signal?.aborted) return;
        handleError(error, 'Could not refresh chat. Reconnecting.');
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [id, fetchPage, save, handleError],
  );

  const catchUp = useCallback(
    async (signal?: AbortSignal) => {
      const revision = generation.current;
      const prior = current.current;
      const lastKnown = prior?.messages[prior.messages.length - 1]?.messageId;
      if (!lastKnown) {
        await load(signal);
        return;
      }
      try {
        let cursor = lastKnown;
        let collected: ChatEntry[] = [];
        for (let i = 0; i < 10; i += 1) {
          const page = await fetchPage('', signal, cursor);
          if (signal?.aborted || revision !== generation.current) return;
          if (!page.messages.length) break;
          collected = [...collected, ...page.messages];
          if (!page.more) break;
          cursor = page.messages[page.messages.length - 1]!.messageId;
        }
        if (collected.length) {
          save(mergeAfter(current.current, collected));
        }
        setDenied(false);
        setProblem('');
      } catch (error) {
        if (signal?.aborted) return;
        const code = ConnectError.from(error).code;
        if (code === Code.InvalidArgument) {
          // Last known cursor was removed or inaccessible; fall back to full latest-page sync.
          await load(signal);
        } else {
          handleError(error, 'Could not sync new messages. Reconnecting.');
        }
      }
    },
    [fetchPage, load, save, handleError],
  );

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    let streamConnected = false;
    let streamDisabled = false;
    let backoffMs = 1000;
    let hasConnectedOnce = false;

    const scheduleFallbackPoll = () => {
      clearTimeout(fallbackTimer);
      if (controller.signal.aborted || streamConnected) return;
      const interval = streamDisabled ? 10_000 : 15_000;
      fallbackTimer = setTimeout(() => {
        void load(controller.signal).finally(() => scheduleFallbackPoll());
      }, interval);
    };

    const connectStream = async () => {
      const baseUrl = realtime?.baseUrl?.replace(/\/+$/, '');
      const fetcher = realtime?.fetcher ?? globalThis.fetch;
      if (!baseUrl || typeof fetcher !== 'function') {
        streamDisabled = true;
        scheduleFallbackPoll();
        return;
      }

      const url = `${baseUrl}/api/v1/chat-events?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`;
      try {
        const response = await fetcher(url, {
          method: 'GET',
          headers: {
            Accept: 'text/event-stream',
            ...(realtime?.token ? { Authorization: `Bearer ${realtime.token}` } : {}),
          },
          credentials: realtime?.token ? 'omit' : 'include',
          signal: controller.signal,
        });

        if (response.status === 204 || response.status === 404) {
          // Server event bus disabled; rely on moderate fallback polling cleanly.
          streamDisabled = true;
          scheduleFallbackPoll();
          return;
        }
        if (response.status === 401 || response.status === 403) {
          setDenied(true);
          cache?.remove(key);
          setLocal(undefined);
          current.current = undefined;
          setProblem('Chat access unavailable.');
          return;
        }
        if (!response.ok || !response.body || typeof response.body.getReader !== 'function') {
          if (response.ok && (!response.body || typeof response.body.getReader !== 'function')) {
            streamDisabled = true;
            scheduleFallbackPoll();
            return;
          }
          throw new Error(`Stream HTTP ${response.status}`);
        }

        streamConnected = true;
        backoffMs = 1000;
        clearTimeout(fallbackTimer);

        if (hasConnectedOnce) {
          // Recover any changes missed while disconnected.
          void catchUp(controller.signal);
        }
        hasConnectedOnce = true;

        const reader = response.body.getReader();
        const decoder = typeof TextDecoder === 'function' ? new TextDecoder() : undefined;
        let buffer = '';
        for (;;) {
          const { value: chunk, done } = await reader.read();
          if (done || controller.signal.aborted) break;
          if (decoder) {
            try {
              buffer += decoder.decode(chunk, { stream: true });
            } catch {
              buffer += decoder.decode(chunk);
            }
          } else {
            buffer += String.fromCharCode(...chunk);
          }
          const parsed = parseSseFrames(buffer);
          buffer = parsed.rest;
          for (const event of parsed.frames) {
            if (event.action === 'deleted') {
              generation.current += 1;
              save({
                messages: (current.current?.messages ?? []).filter(row => row.messageId !== event.messageId),
                more: current.current?.more ?? false,
              });
            } else if (event.action === 'saved') {
              void catchUp(controller.signal);
            } else if (event.action === 'updated') {
              void load(controller.signal);
            }
          }
        }
      } catch {
        // Reconnect handled in finally below.
      } finally {
        streamConnected = false;
        if (!controller.signal.aborted && !streamDisabled) {
          scheduleFallbackPoll();
          const wait = backoffMs;
          backoffMs = Math.min(30_000, backoffMs * 2);
          reconnectTimer = setTimeout(() => {
            void connectStream();
          }, wait);
        }
      }
    };

    const onReconnectSignal = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void catchUp(controller.signal);
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', onReconnectSignal);
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onReconnectSignal);
      }
    }

    void load(controller.signal).then(() => {
      if (!controller.signal.aborted) void connectStream();
    });

    return () => {
      controller.abort();
      clearTimeout(fallbackTimer);
      clearTimeout(reconnectTimer);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', onReconnectSignal);
        if (typeof document !== 'undefined') {
          document.removeEventListener('visibilitychange', onReconnectSignal);
        }
      }
    };
  }, [id, kind, realtime?.baseUrl, realtime?.token, realtime?.fetcher, load, catchUp, save, cache, key]);

  const loadOlder = async () => {
    if (paging || !current.current?.more) return;
    const before = current.current.messages[0]?.messageId;
    if (!before) return;
    setPaging(true);
    try {
      const page = await fetchPage(before);
      const latest = current.current;
      if (!latest) return;
      const ids = new Set(latest.messages.map(row => row.messageId));
      save({
        messages: [...page.messages.filter(row => !ids.has(row.messageId)), ...latest.messages],
        more: page.more,
      });
    } catch (error) {
      handleError(error, 'Unable to load earlier messages.');
    } finally {
      setPaging(false);
    }
  };

  const patch = (update: (messages: ChatEntry[]) => ChatEntry[]) => {
    generation.current += 1;
    save({
      messages: update(current.current?.messages ?? []),
      more: current.current?.more ?? false,
    });
  };

  return {
    messages: snapshot?.messages ?? [],
    more: snapshot?.more ?? false,
    loading: !(value ?? local) && loading,
    paging,
    problem,
    denied,
    load,
    catchUp,
    loadOlder,
    patch,
  };
}
