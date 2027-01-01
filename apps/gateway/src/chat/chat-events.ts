import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Metadata } from '@grpc/grpc-js';
import type { ClientGrpc } from '@nestjs/microservices';
import Redis from 'ioredis';
import { firstValueFrom, timeout, type Observable } from 'rxjs';
import { applyActorMetadata, isUuid, stripInternalHeaders } from '@circleup/common';
import { authenticateRequest, readCookieValue, resolveRequestId } from '@circleup/common/auth';
import { getEventBusConfig, getJwtConfig } from '@circleup/config';
import { ACCESS_COOKIE_NAME } from '../auth/auth-guard';

const CHAT_EVENTS_CHANNEL = 'circleup:chat-events';
const STREAM_PATH = '/api/v1/chat-events';
const KEEPALIVE_MS = 25_000;

interface ChatRealtimeEvent {
  kind: 'group' | 'direct';
  action: 'saved' | 'updated' | 'deleted';
  conversationId: string;
  messageId: string;
  at: string;
}

interface GroupsAuthClient {
  getMembership(req: { groupId: string; userId: string }, md: Metadata): Observable<{ membershipId?: string }>;
  getDirectConversation(req: { peerId: string }, md: Metadata): Observable<{ conversationId?: string }>;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

export function createChatEventsMiddleware(core: ClientGrpc, allowedOrigins: ReadonlySet<string>) {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  let subscriber: Redis | undefined;
  let started = false;
  let lastErrorLogAt = 0;

  function ensureSubscriber() {
    if (started || !getEventBusConfig().enabled) return;
    started = true;
    const cfg = getEventBusConfig().redis;
    subscriber = new Redis({
      host: cfg.host,
      port: cfg.port,
      ...(cfg.username ? { username: cfg.username } : {}),
      ...(cfg.password ? { password: cfg.password } : {}),
      db: cfg.db,
      ...(cfg.tls ? { tls: {} } : {}),
      maxRetriesPerRequest: null,
    });
    subscriber.on('error', err => {
      const now = Date.now();
      if (now - lastErrorLogAt > 30_000) {
        lastErrorLogAt = now;
        console.warn('[gateway chat-events] redis subscriber error:', err.message);
      }
    });
    subscriber.on('message', (channel, raw) => {
      if (channel !== CHAT_EVENTS_CHANNEL) return;
      try {
        const event = JSON.parse(raw) as ChatRealtimeEvent;
        if (event?.kind && event?.conversationId && event?.messageId && event?.action) {
          emitter.emit(`${event.kind}:${event.conversationId}`, event);
        }
      } catch {
        // Ignore malformed messages.
      }
    });
    void subscriber.subscribe(CHAT_EVENTS_CHANNEL).catch(() => undefined);
  }

  const close = async () => {
    if (subscriber) {
      const current = subscriber;
      subscriber = undefined;
      await current.quit().catch(() => current.disconnect());
    }
    emitter.removeAllListeners();
  };

  const middleware = (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const pathname = req.url?.split('?')[0];
    if (pathname !== STREAM_PATH) return next();
    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Accept, Cache-Control');
      res.end();
      return;
    }
    if (req.method !== 'GET') {
      res.statusCode = 405;
      res.end('Method Not Allowed');
      return;
    }

    void (async () => {

      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(', '));
      }
      const requestId = resolveRequestId(headers);
      stripInternalHeaders(headers);

      const allowCookie = Boolean(origin && allowedOrigins.has(origin));
      const fallbackCookieToken = allowCookie
        ? readCookieValue(headers.get('cookie'), ACCESS_COOKIE_NAME)
        : undefined;

      let actor;
      try {
        const jwt = getJwtConfig({ requireSecret: true });
        actor = authenticateRequest(
          headers,
          {
            secret: jwt.secret,
            issuer: jwt.issuer,
            audience: jwt.audience,
            clockToleranceSeconds: jwt.clockToleranceSeconds,
          },
          { requestId, fallbackCookieToken },
        ).actor;
      } catch {
        res.statusCode = 401;
        res.setHeader('Cache-Control', 'no-store');
        res.end('Unauthorized');
        return;
      }

      const url = new URL(req.url!, 'http://localhost');
      const kind = url.searchParams.get('kind');
      const id = (url.searchParams.get('id') ?? '').toLowerCase();
      if ((kind !== 'group' && kind !== 'direct') || !isUuid(id)) {
        res.statusCode = 400;
        res.end('Invalid conversation');
        return;
      }

      const md = new Metadata();
      md.set('x-request-id', requestId);
      const headerProxy = new Headers();
      applyActorMetadata(headerProxy, actor);
      headerProxy.forEach((value, key) => md.set(key, value));

      try {
        const groups = core.getService<GroupsAuthClient>('GroupsService');
        if (kind === 'group') {
          const membership = await firstValueFrom(
            groups.getMembership({ groupId: id, userId: actor.userId }, md).pipe(timeout(3000)),
          );
          if (!membership?.membershipId) {
            res.statusCode = 403;
            res.end('Forbidden');
            return;
          }
        } else {
          const conv = await firstValueFrom(
            groups.getDirectConversation({ peerId: id }, md).pipe(timeout(3000)),
          );
          if (!conv?.conversationId) {
            res.statusCode = 403;
            res.end('Forbidden');
            return;
          }
        }
      } catch {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }

      const busEnabled = getEventBusConfig().enabled;
      if (!busEnabled) {
        res.statusCode = 204;
        res.setHeader('Cache-Control', 'no-store');
        res.end();
        return;
      }

      ensureSubscriber();
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
      res.write(': connected\n\n');

      const channelKey = kind === 'group' ? `group:${id}` : `direct:${pairKey(actor.userId.toLowerCase(), id)}`;
      let sequence = 0;
      const listener = (event: ChatRealtimeEvent) => {
        if (res.writableEnded) return;
        sequence += 1;
        res.write(`id: ${sequence}\nevent: chat\ndata: ${JSON.stringify(event)}\n\n`);
      };
      emitter.on(channelKey, listener);

      const keepalive = setInterval(() => {
        if (!res.writableEnded) res.write(': keepalive\n\n');
      }, KEEPALIVE_MS);

      const cleanup = () => {
        clearInterval(keepalive);
        emitter.off(channelKey, listener);
      };
      req.once('close', cleanup);
      res.once('close', cleanup);
    })();
  };

  return { middleware, close };
}
