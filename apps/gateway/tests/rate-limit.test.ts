import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import {
  createAuthRateLimitMiddleware,
  resolveClientIp,
} from '../src/auth/rate-limit';

function makeReq(
  url: string,
  options: { method?: string; remoteAddress?: string; headers?: Record<string, string> } = {},
): IncomingMessage {
  return {
    url,
    method: options.method ?? 'POST',
    headers: options.headers ?? {},
    socket: { remoteAddress: options.remoteAddress ?? '172.18.0.1' },
  } as unknown as IncomingMessage;
}

function makeRes() {
  const headers = new Map<string, string>();
  let body = '';
  const res = {
    statusCode: 200,
    setHeader(name: string, value: string | number) {
      headers.set(name.toLowerCase(), String(value));
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
    },
  } as unknown as ServerResponse;
  return { res, headers, getBody: () => body };
}

test('resolveClientIp trusts proxy headers only from loopback/private peer and uses rightmost X-Forwarded-For', () => {
  const proxied = makeReq('/identity.v1.IdentityService/RegisterUser', {
    remoteAddress: '::ffff:127.0.0.1',
    headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.42' },
  });
  assert.equal(resolveClientIp(proxied, true), '198.51.100.42');

  const withRealIp = makeReq('/identity.v1.IdentityService/RegisterUser', {
    remoteAddress: '172.20.0.1',
    headers: { 'x-real-ip': '198.51.100.77', 'x-forwarded-for': '203.0.113.9' },
  });
  assert.equal(resolveClientIp(withRealIp, true), '198.51.100.77');

  const directSpoofed = makeReq('/identity.v1.IdentityService/RegisterUser', {
    remoteAddress: '203.0.113.55',
    headers: { 'x-real-ip': '198.51.100.77', 'x-forwarded-for': '198.51.100.42' },
  });
  assert.equal(resolveClientIp(directSpoofed, true), '203.0.113.55');
});

test('auth rate limiter enforces HTTP 429 on registration, login, verification, and reset paths', () => {
  let clock = 1_700_000_000_000;
  const middleware = createAuthRateLimitMiddleware({
    enabled: true,
    now: () => clock,
    policies: {
      '/identity.v1.IdentityService/RegisterUser': {
        bucket: 'register',
        max: 2,
        windowMs: 60_000,
        message: 'Too many registration attempts.',
      },
      '/identity.v1.LoginService/Login': {
        bucket: 'login',
        max: 2,
        windowMs: 60_000,
        message: 'Too many sign-in attempts.',
      },
      '/gateway.v1.BrowserSessionService/SignIn': {
        bucket: 'login',
        max: 2,
        windowMs: 60_000,
        message: 'Too many sign-in attempts.',
      },
      '/identity.v1.EmailVerificationService/RequestVerification': {
        bucket: 'email_request',
        max: 2,
        windowMs: 60_000,
        message: 'Too many email requests.',
      },
      '/identity.v1.EmailVerificationService/RequestPasswordReset': {
        bucket: 'email_request',
        max: 2,
        windowMs: 60_000,
        message: 'Too many email requests.',
      },
      '/identity.v1.EmailVerificationService/VerifyEmail': {
        bucket: 'token_attempt',
        max: 2,
        windowMs: 60_000,
        message: 'Too many token attempts.',
      },
      '/identity.v1.EmailVerificationService/ResetPassword': {
        bucket: 'token_attempt',
        max: 2,
        windowMs: 60_000,
        message: 'Too many token attempts.',
      },
    },
  });

  const run = (path: string, ip: string, method = 'POST') => {
    let calledNext = false;
    const { res, headers, getBody } = makeRes();
    middleware(
      makeReq(path, { method, remoteAddress: '127.0.0.1', headers: { 'x-real-ip': ip } }),
      res,
      () => {
        calledNext = true;
      },
    );
    return { calledNext, statusCode: res.statusCode, headers, body: getBody() };
  };

  // Registration: 2 allowed, 3rd returns HTTP 429 with Retry-After and grpc-message
  assert.equal(run('/identity.v1.IdentityService/RegisterUser', '198.51.100.1').calledNext, true);
  assert.equal(run('/identity.v1.IdentityService/RegisterUser', '198.51.100.1').calledNext, true);
  const blockedReg = run('/identity.v1.IdentityService/RegisterUser', '198.51.100.1');
  assert.equal(blockedReg.calledNext, false);
  assert.equal(blockedReg.statusCode, 429);
  assert.equal(blockedReg.headers.get('grpc-status'), '8');
  assert.equal(decodeURIComponent(blockedReg.headers.get('grpc-message') ?? ''), 'Too many registration attempts.');
  assert.equal(blockedReg.headers.get('retry-after'), '60');
  assert.equal(blockedReg.headers.get('x-ratelimit-remaining'), '0');

  // Separate client IP is unaffected
  assert.equal(run('/identity.v1.IdentityService/RegisterUser', '198.51.100.2').calledNext, true);

  // Login and BrowserSessionService/SignIn share the login bucket
  assert.equal(run('/identity.v1.LoginService/Login', '198.51.100.3').calledNext, true);
  assert.equal(run('/gateway.v1.BrowserSessionService/SignIn', '198.51.100.3').calledNext, true);
  assert.equal(run('/gateway.v1.BrowserSessionService/SignIn', '198.51.100.3').statusCode, 429);

  // Verification / Password reset request & attempt paths are protected
  assert.equal(run('/identity.v1.EmailVerificationService/RequestVerification', '198.51.100.4').calledNext, true);
  assert.equal(run('/identity.v1.EmailVerificationService/RequestPasswordReset', '198.51.100.4').calledNext, true);
  assert.equal(run('/identity.v1.EmailVerificationService/RequestPasswordReset', '198.51.100.4').statusCode, 429);

  assert.equal(run('/identity.v1.EmailVerificationService/VerifyEmail', '198.51.100.5').calledNext, true);
  assert.equal(run('/identity.v1.EmailVerificationService/ResetPassword', '198.51.100.5').calledNext, true);
  assert.equal(run('/identity.v1.EmailVerificationService/ResetPassword', '198.51.100.5').statusCode, 429);

  // OPTIONS preflight and general API / health traffic are unaffected
  assert.equal(run('/identity.v1.IdentityService/RegisterUser', '198.51.100.1', 'OPTIONS').calledNext, true);
  assert.equal(run('/groups.v1.GroupsService/GetGroup', '198.51.100.1').calledNext, true);
  assert.equal(run('/api/v1/health', '198.51.100.1', 'GET').calledNext, true);

  // Window resets after expiry
  clock += 60_001;
  assert.equal(run('/identity.v1.IdentityService/RegisterUser', '198.51.100.1').calledNext, true);
});
