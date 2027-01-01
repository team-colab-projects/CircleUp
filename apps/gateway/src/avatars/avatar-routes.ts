import type { IncomingMessage, ServerResponse } from 'node:http';
import { Metadata } from '@grpc/grpc-js';
import type { ClientGrpc } from '@nestjs/microservices';
import { firstValueFrom, timeout, type Observable } from 'rxjs';
import { applyActorMetadata, isUuid, stripInternalHeaders } from '@circleup/common';
import { authenticateRequest, readCookieValue, resolveRequestId } from '@circleup/common/auth';
import { getJwtConfig } from '@circleup/config';
import { ACCESS_COOKIE_NAME } from '../auth/auth-guard';

const AVATAR_PREFIX = '/api/v1/avatars/';
const MAX_AVATAR_BYTES = 512 * 1024;
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);

interface IdentityAvatarClient {
  uploadAvatar(
    req: { groupId: string; contentType: string; data: Buffer },
    md: Metadata,
  ): Observable<{ avatarKey?: string }>;
  deleteAvatar(
    req: { groupId: string },
    md: Metadata,
  ): Observable<{ deleted?: boolean }>;
  getAvatar(
    req: { avatarId: string },
  ): Observable<{ contentType?: string; data?: Uint8Array | Buffer }>;
}

function sendJson(res: ServerResponse, statusCode: number, body: Record<string, unknown>) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(body));
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function applyCors(req: IncomingMessage, res: ServerResponse, allowedOrigins: ReadonlySet<string>) {
  const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
}

function buildAuthMetadata(req: IncomingMessage, origin: string | undefined, allowedOrigins: ReadonlySet<string>) {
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
  const jwt = getJwtConfig({ requireSecret: true });
  const actor = authenticateRequest(
    headers,
    {
      secret: jwt.secret,
      issuer: jwt.issuer,
      audience: jwt.audience,
      clockToleranceSeconds: jwt.clockToleranceSeconds,
    },
    { requestId, fallbackCookieToken },
  ).actor;
  const md = new Metadata();
  applyActorMetadata(md, actor);
  return md;
}

export function createAvatarMiddleware(core: ClientGrpc, allowedOrigins: ReadonlySet<string>) {
  return (req: IncomingMessage, res: ServerResponse, next: () => void) => {
    const pathname = req.url?.split('?')[0] ?? '';
    if (!pathname.startsWith(AVATAR_PREFIX)) return next();

    applyCors(req, res, allowedOrigins);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.end();
      return;
    }

    const identity = core.getService<IdentityAvatarClient>('IdentityService');
    const rest = pathname.slice(AVATAR_PREFIX.length);

    if (req.method === 'GET' && isUuid(rest)) {
      const avatarId = rest.toLowerCase();
      if (req.headers['if-none-match'] === `"${avatarId}"`) {
        res.statusCode = 304;
        res.end();
        return;
      }
      void firstValueFrom(identity.getAvatar({ avatarId }).pipe(timeout(8_000)))
        .then(result => {
          const mime = result.contentType ?? '';
          const bytes = result.data ? Buffer.from(result.data) : Buffer.alloc(0);
          if (!ALLOWED_MIME.has(mime) || !bytes.length) {
            res.statusCode = 404;
            res.end();
            return;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', mime);
          res.setHeader('Content-Length', String(bytes.length));
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          res.setHeader('ETag', `"${avatarId}"`);
          res.end(bytes);
        })
        .catch(() => {
          res.statusCode = 404;
          res.end();
        });
      return;
    }

    let groupId = '';
    if (rest === 'me') {
      groupId = '';
    } else if (rest.startsWith('group/')) {
      const candidate = rest.slice('group/'.length);
      if (!isUuid(candidate)) {
        sendJson(res, 400, { error: 'Invalid group ID.' });
        return;
      }
      groupId = candidate.toLowerCase();
    } else {
      sendJson(res, 404, { error: 'Not found.' });
      return;
    }

    const origin = typeof req.headers.origin === 'string' ? req.headers.origin : undefined;
    let md: Metadata;
    try {
      md = buildAuthMetadata(req, origin, allowedOrigins);
    } catch {
      sendJson(res, 401, { error: 'Authentication required.' });
      return;
    }

    if (req.method === 'DELETE') {
      void firstValueFrom(identity.deleteAvatar({ groupId }, md).pipe(timeout(10_000)))
        .then(() => sendJson(res, 200, { deleted: true }))
        .catch(err => {
          const code = (err as { code?: number })?.code;
          sendJson(res, code === 7 ? 403 : 400, { error: 'Could not remove icon.' });
        });
      return;
    }

    if (req.method === 'PUT') {
      const contentType = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (!ALLOWED_MIME.has(contentType)) {
        sendJson(res, 400, { error: 'Choose a JPEG, PNG, or WebP image.' });
        return;
      }
      void readRawBody(req, MAX_AVATAR_BYTES)
        .then(data => {
          if (!data.length) {
            sendJson(res, 400, { error: 'Empty image payload.' });
            return;
          }
          return firstValueFrom(
            identity.uploadAvatar({ groupId, contentType, data }, md).pipe(timeout(15_000)),
          ).then(result => {
            sendJson(res, 200, { avatarKey: result.avatarKey ?? '' });
          });
        })
        .catch(err => {
          if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
            sendJson(res, 413, { error: 'Image must be 512 KB or smaller.' });
            return;
          }
          const code = (err as { code?: number })?.code;
          const details = (err as { details?: string })?.details;
          sendJson(res, code === 7 ? 403 : 400, { error: details || 'Could not upload icon.' });
        });
      return;
    }

    res.statusCode = 405;
    res.end();
  };
}
