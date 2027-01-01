import type { IncomingMessage, ServerResponse } from 'node:http';
import { isIP } from 'node:net';

export interface AuthRateLimitPolicy {
  bucket: string;
  max: number;
  windowMs: number;
  message: string;
}

export interface AuthRateLimitOptions {
  enabled?: boolean;
  trustProxy?: boolean;
  maxEntries?: number;
  now?: () => number;
  policies?: Readonly<Record<string, AuthRateLimitPolicy>>;
}

interface CounterEntry {
  count: number;
  resetAt: number;
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function buildDefaultAuthRateLimitPolicies(): Readonly<Record<string, AuthRateLimitPolicy>> {
  const registerPolicy: AuthRateLimitPolicy = {
    bucket: 'register',
    max: readPositiveIntEnv('RATE_LIMIT_REGISTER_MAX', 10),
    windowMs: readPositiveIntEnv('RATE_LIMIT_REGISTER_WINDOW_MS', 15 * 60_000),
    message: 'Too many registration attempts. Please try again later.',
  };
  const loginPolicy: AuthRateLimitPolicy = {
    bucket: 'login',
    max: readPositiveIntEnv('RATE_LIMIT_LOGIN_MAX', 20),
    windowMs: readPositiveIntEnv('RATE_LIMIT_LOGIN_WINDOW_MS', 5 * 60_000),
    message: 'Too many sign-in attempts. Please wait a few minutes and try again.',
  };
  const emailRequestPolicy: AuthRateLimitPolicy = {
    bucket: 'email_request',
    max: readPositiveIntEnv('RATE_LIMIT_EMAIL_REQUEST_MAX', 10),
    windowMs: readPositiveIntEnv('RATE_LIMIT_EMAIL_REQUEST_WINDOW_MS', 10 * 60_000),
    message: 'Too many email requests. Please try again later.',
  };
  const tokenAttemptPolicy: AuthRateLimitPolicy = {
    bucket: 'token_attempt',
    max: readPositiveIntEnv('RATE_LIMIT_TOKEN_ATTEMPT_MAX', 20),
    windowMs: readPositiveIntEnv('RATE_LIMIT_TOKEN_ATTEMPT_WINDOW_MS', 10 * 60_000),
    message: 'Too many verification or reset attempts. Please try again later.',
  };

  return {
    '/identity.v1.IdentityService/RegisterUser': registerPolicy,
    '/identity.v1.LoginService/Login': loginPolicy,
    '/gateway.v1.BrowserSessionService/SignIn': loginPolicy,
    '/identity.v1.EmailVerificationService/RequestVerification': emailRequestPolicy,
    '/identity.v1.EmailVerificationService/RequestPasswordReset': emailRequestPolicy,
    '/identity.v1.EmailVerificationService/VerifyEmail': tokenAttemptPolicy,
    '/identity.v1.EmailVerificationService/ResetPassword': tokenAttemptPolicy,
  };
}

function normalizeIp(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  return trimmed.startsWith('::ffff:') ? trimmed.slice(7) : trimmed;
}

function isTrustedProxyAddress(ip: string): boolean {
  if (!ip) return false;
  if (ip === '127.0.0.1' || ip === '::1') return true;
  if (ip.startsWith('10.') || ip.startsWith('192.168.')) return true;
  if (ip.startsWith('172.')) {
    const second = Number(ip.split('.')[1]);
    return Number.isInteger(second) && second >= 16 && second <= 31;
  }
  return false;
}

function firstSingleHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/**
 * Extracts client IP safely. Proxy forwarding headers are trusted only when the
 * immediate peer is loopback or an RFC1918 private network (e.g. Docker/Nginx),
 * reading X-Real-IP or the rightmost X-Forwarded-For entry appended by the proxy.
 */
export function resolveClientIp(req: IncomingMessage, trustProxy = true): string {
  const peer = normalizeIp(req.socket?.remoteAddress);
  if (trustProxy && isTrustedProxyAddress(peer)) {
    const realIp = normalizeIp(firstSingleHeader(req.headers['x-real-ip']));
    if (realIp && isIP(realIp) !== 0) {
      return realIp;
    }
    const forwarded = firstSingleHeader(req.headers['x-forwarded-for']);
    if (forwarded) {
      const parts = forwarded.split(',').map(part => normalizeIp(part)).filter(Boolean);
      for (let i = parts.length - 1; i >= 0; i--) {
        if (isIP(parts[i]) !== 0) {
          return parts[i];
        }
      }
    }
  }
  return peer || 'unknown';
}

function normalizePath(url: string | undefined): string {
  if (!url) return '';
  const queryIndex = url.indexOf('?');
  return queryIndex === -1 ? url : url.slice(0, queryIndex);
}

/**
 * Express/Node HTTP middleware enforcing per-IP sliding/fixed-window rate limits
 * strictly on public authentication, registration, verification, and reset RPCs.
 * Returns HTTP 429 with Retry-After and Connect/gRPC-Web error headers when exceeded.
 */
export function createAuthRateLimitMiddleware(options: AuthRateLimitOptions = {}) {
  const enabled = options.enabled ?? process.env.AUTH_RATE_LIMIT_ENABLED !== 'false';
  const trustProxy = options.trustProxy ?? process.env.RATE_LIMIT_TRUST_PROXY !== 'false';
  const maxEntries = Math.max(100, options.maxEntries ?? 10_000);
  const nowFn = options.now ?? (() => Date.now());
  const policies = options.policies ?? buildDefaultAuthRateLimitPolicies();
  const counters = new Map<string, CounterEntry>();

  function pruneExpired(now: number): void {
    for (const [key, entry] of counters) {
      if (entry.resetAt <= now) {
        counters.delete(key);
      }
    }
    while (counters.size >= maxEntries) {
      const oldestKey = counters.keys().next().value;
      if (oldestKey === undefined) break;
      counters.delete(oldestKey);
    }
  }

  return function authRateLimitMiddleware(req: IncomingMessage, res: ServerResponse, next: () => void): void {
    if (!enabled || req.method === 'OPTIONS') {
      next();
      return;
    }

    const path = normalizePath(req.url);
    const policy = policies[path];
    if (!policy) {
      next();
      return;
    }

    const now = nowFn();
    const key = `${policy.bucket}:${resolveClientIp(req, trustProxy)}`;
    let entry = counters.get(key);
    if (!entry || entry.resetAt <= now) {
      if (counters.size >= maxEntries) {
        pruneExpired(now);
      }
      entry = { count: 0, resetAt: now + policy.windowMs };
      counters.set(key, entry);
    }

    entry.count += 1;
    const remaining = Math.max(0, policy.max - entry.count);
    const resetUnixSeconds = Math.ceil(entry.resetAt / 1000);

    res.setHeader('X-RateLimit-Limit', String(policy.max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetUnixSeconds));

    if (entry.count > policy.max) {
      const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.statusCode = 429;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Retry-After', String(retryAfterSeconds));
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('grpc-status', '8');
      res.setHeader('grpc-message', encodeURIComponent(policy.message));
      res.end(JSON.stringify({ statusCode: 429, error: 'Too Many Requests', message: policy.message }));
      return;
    }

    next();
  };
}
