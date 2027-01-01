import Redis from 'ioredis';
import { getEventBusConfig } from '@circleup/config';

export const CHAT_EVENTS_CHANNEL = 'circleup:chat-events';

export type ChatEventAction = 'saved' | 'updated' | 'deleted';

export interface ChatRealtimeEvent {
  kind: 'group' | 'direct';
  action: ChatEventAction;
  conversationId: string; // groupId for group chat, canonical pairKey ("min:max") for direct chat
  messageId: string;
  at: string;
}

let publisher: Redis | undefined;
let lastErrorLogAt = 0;

function getPublisher(): Redis | undefined {
  if (!getEventBusConfig().enabled) return undefined;
  if (!publisher) {
    const cfg = getEventBusConfig().redis;
    publisher = new Redis({
      host: cfg.host,
      port: cfg.port,
      ...(cfg.username ? { username: cfg.username } : {}),
      ...(cfg.password ? { password: cfg.password } : {}),
      db: cfg.db,
      ...(cfg.tls ? { tls: {} } : {}),
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: true,
    });
    publisher.on('error', err => {
      const now = Date.now();
      if (now - lastErrorLogAt > 30_000) {
        lastErrorLogAt = now;
        console.warn('[chat-events] redis publisher error:', err.message);
      }
    });
  }
  return publisher;
}

export function publishChatEvent(event: Omit<ChatRealtimeEvent, 'at'>): void {
  try {
    const client = getPublisher();
    if (!client) return;
    const payload: ChatRealtimeEvent = { ...event, at: new Date().toISOString() };
    void (async () => {
      if (client.status === 'wait') {
        await client.connect().catch(() => undefined);
      }
      if (client.status === 'ready') {
        await client.publish(CHAT_EVENTS_CHANNEL, JSON.stringify(payload));
      }
    })().catch(() => undefined);
  } catch {
    // Real-time fanout must never fail a committed chat mutation.
  }
}

export async function closeChatEventPublisher(): Promise<void> {
  if (!publisher) return;
  const current = publisher;
  publisher = undefined;
  await current.quit().catch(() => current.disconnect());
}
