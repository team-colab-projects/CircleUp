import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { status } from '@grpc/grpc-js';
import { ClientGrpc, RpcException } from '@nestjs/microservices';
import { of, throwError } from 'rxjs';
import { PrismaClient } from '../generated/prisma';
import { hashPassword } from '../src/auth/password';
import { LoginService } from '../src/auth/login/login.service';
import { VerificationService } from '../src/auth/email-verification/verification.service';

const hash = (token: string) => createHash('sha256').update(token).digest('hex');
const makeToken = () => randomBytes(32).toString('base64url');
const USER_ID = '11111111-1111-4111-8111-111111111111';

function rpcCode(error: unknown, expected: number): boolean {
  return error instanceof RpcException && (error.getError() as { code: number }).code === expected;
}

function makeNotifications(send: (req: { email: string; verificationUrl: string }) => ReturnType<typeof of>) {
  return {
    getService: () => ({ sendVerificationEmail: send }),
  } as unknown as ClientGrpc;
}

test('request uses EMAIL_VERIFICATION_URL with HTTPS production URL and retires prior tokens only after send succeeds', async () => {
  const prevUrl = process.env.EMAIL_VERIFICATION_URL;
  process.env.EMAIL_VERIFICATION_URL = 'https://app.example.invalid/verify-email';
  try {
    let createdData: Record<string, unknown> | undefined;
    let retiredPrior = false;
    let capturedUrl = '';

    const db = {
      $disconnect: async () => undefined,
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
        fn({
          $queryRaw: async () => [{ id: USER_ID }],
          verificationToken: {
            findFirst: async () => null,
            create: async ({ data }: { data: Record<string, unknown> }) => {
              createdData = data;
              return { id: 'tok-new' };
            },
          },
        }),
      verificationToken: {
        updateMany: async ({ where }: { where: { userId?: string; id?: { not?: string }; usedAt?: null } }) => {
          retiredPrior = where.userId === USER_ID && where.id?.not === 'tok-new' && where.usedAt === null;
          return { count: 1 };
        },
      },
    } as unknown as PrismaClient;

    const service = new VerificationService(
      db,
      makeNotifications(req => {
        capturedUrl = req.verificationUrl;
        return of({ sent: true });
      }),
      { retryDelayMs: 0 },
    );

    const res = await service.request('User@Example.com');
    assert.deepEqual(res, { accepted: true });
    assert.ok(capturedUrl.startsWith('https://app.example.invalid/verify-email?token='));
    const rawToken = new URL(capturedUrl).searchParams.get('token');
    assert.ok(rawToken);
    assert.equal(createdData?.tokenHash, hash(rawToken));
    assert.equal(retiredPrior, true);
  } finally {
    if (prevUrl === undefined) delete process.env.EMAIL_VERIFICATION_URL;
    else process.env.EMAIL_VERIFICATION_URL = prevUrl;
  }
});

test('request retries transient SMTP timeout / unavailable failure and succeeds on second attempt', async () => {
  let attempts = 0;
  let invalidatedUndelivered = false;
  let retiredPrior = false;

  const db = {
    $disconnect: async () => undefined,
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        $queryRaw: async () => [{ id: USER_ID }],
        verificationToken: {
          findFirst: async () => null,
          create: async () => ({ id: 'tok-retry' }),
        },
      }),
    verificationToken: {
      updateMany: async ({ where }: { where: { id?: string | { not?: string } } }) => {
        if (where.id === 'tok-retry') invalidatedUndelivered = true;
        if (typeof where.id === 'object' && where.id?.not === 'tok-retry') retiredPrior = true;
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;

  const service = new VerificationService(
    db,
    makeNotifications(() => {
      attempts += 1;
      if (attempts === 1) {
        return throwError(() => ({ code: status.DEADLINE_EXCEEDED, message: 'SMTP timeout' }));
      }
      return of({ sent: true });
    }),
    { maxAttempts: 2, retryDelayMs: 0 },
  );

  assert.deepEqual(await service.request('user@example.com'), { accepted: true });
  assert.equal(attempts, 2);
  assert.equal(invalidatedUndelivered, false);
  assert.equal(retiredPrior, true);
});

test('request fails fast when SMTP is unconfigured (FAILED_PRECONDITION) and preserves recovery path without retiring prior tokens', async () => {
  let attempts = 0;
  let invalidatedId = '';
  let retiredPrior = false;

  const db = {
    $disconnect: async () => undefined,
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        $queryRaw: async () => [{ id: USER_ID }],
        verificationToken: {
          findFirst: async () => null,
          create: async () => ({ id: 'tok-unconfigured' }),
        },
      }),
    verificationToken: {
      updateMany: async ({ where }: { where: { id?: string | { not?: string } } }) => {
        if (typeof where.id === 'string') invalidatedId = where.id;
        if (typeof where.id === 'object') retiredPrior = true;
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;

  const service = new VerificationService(
    db,
    makeNotifications(() => {
      attempts += 1;
      return throwError(() => ({ code: status.FAILED_PRECONDITION, message: 'SMTP is not configured.' }));
    }),
    { maxAttempts: 2, retryDelayMs: 0 },
  );

  assert.deepEqual(await service.request('user@example.com'), { accepted: true });
  assert.equal(attempts, 1);
  assert.equal(invalidatedId, 'tok-unconfigured');
  assert.equal(retiredPrior, false);
});

test('request retries SMTP UNAVAILABLE failure and invalidates only failed token so resend is not cooldown-blocked', async () => {
  let attempts = 0;
  let activeTokenExists = false;

  const db = {
    $disconnect: async () => undefined,
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        $queryRaw: async () => [{ id: USER_ID }],
        verificationToken: {
          findFirst: async () => (activeTokenExists ? { id: 'tok-active' } : null),
          create: async () => {
            activeTokenExists = true;
            return { id: 'tok-fail-all' };
          },
        },
      }),
    verificationToken: {
      updateMany: async ({ where }: { where: { id?: string } }) => {
        if (where.id === 'tok-fail-all') activeTokenExists = false;
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;

  let smtpAvailable = false;
  const service = new VerificationService(
    db,
    makeNotifications(() => {
      attempts += 1;
      if (!smtpAvailable) {
        return throwError(() => ({ code: status.UNAVAILABLE, message: 'SMTP unavailable' }));
      }
      return of({ sent: true });
    }),
    { maxAttempts: 2, retryDelayMs: 0 },
  );

  // Initial send fails both attempts; token is invalidated so user can resend immediately once SMTP recovers
  assert.deepEqual(await service.request('user@example.com'), { accepted: true });
  assert.equal(attempts, 2);
  assert.equal(activeTokenExists, false);

  smtpAvailable = true;
  assert.deepEqual(await service.request('user@example.com'), { accepted: true });
  assert.equal(attempts, 3);
  assert.equal(activeTokenExists, true);

  // Now that a link was actually delivered, per-account 60s cooldown blocks another immediate send
  assert.deepEqual(await service.request('user@example.com'), { accepted: true });
  assert.equal(attempts, 3);
});

test('verify activates PENDING account, enforces single use, and rejects expired or wrong-purpose tokens', async () => {
  const validToken = makeToken();
  const expiredToken = makeToken();
  const resetToken = makeToken();
  let used = false;
  let userStatus = 'PENDING';

  const db = {
    $disconnect: async () => undefined,
    $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
      fn({
        $queryRaw: async () => (userStatus === 'PENDING' ? [{ id: USER_ID }] : []),
        verificationToken: {
          findUnique: async ({ where }: { where: { tokenHash: string } }) => {
            if (where.tokenHash === hash(validToken)) {
              return {
                id: 'tok-ok',
                userId: USER_ID,
                purpose: 'EMAIL',
                usedAt: used ? new Date() : null,
                expiresAt: new Date(Date.now() + 60_000),
              };
            }
            if (where.tokenHash === hash(expiredToken)) {
              return {
                id: 'tok-exp',
                userId: USER_ID,
                purpose: 'EMAIL',
                usedAt: null,
                expiresAt: new Date(Date.now() - 1000),
              };
            }
            if (where.tokenHash === hash(resetToken)) {
              return {
                id: 'tok-reset',
                userId: USER_ID,
                purpose: 'PASSWORD_RESET',
                usedAt: null,
                expiresAt: new Date(Date.now() + 60_000),
              };
            }
            return null;
          },
          updateMany: async () => {
            used = true;
            return { count: 1 };
          },
        },
        user: {
          update: async () => {
            userStatus = 'ACTIVE';
            return { id: USER_ID, status: 'ACTIVE' };
          },
        },
      }),
  } as unknown as PrismaClient;

  const service = new VerificationService(db, makeNotifications(() => of({ sent: true })), { retryDelayMs: 0 });
  await assert.rejects(service.verify(expiredToken), error => rpcCode(error, status.INVALID_ARGUMENT));
  await assert.rejects(service.verify(resetToken), error => rpcCode(error, status.INVALID_ARGUMENT));

  const verified = await service.verify(validToken);
  assert.deepEqual(verified, { userId: USER_ID, accountStatus: 'ACTIVE' });
  await assert.rejects(service.verify(validToken), error => rpcCode(error, status.INVALID_ARGUMENT));
});

test('login blocks PENDING accounts and allows verified ACTIVE accounts', async () => {
  const prevSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'test-jwt-signing-secret-minimum-32-bytes';
  try {
    const password = 'valid-user-password';
    const passwordHash = await hashPassword(password);
    let accountStatus = 'PENDING';

    const db = {
      $disconnect: async () => undefined,
      user: {
        findUnique: async () => ({ id: USER_ID, passwordHash }),
      },
      $transaction: async <T>(fn: (tx: unknown) => Promise<T>) =>
        fn({
          $queryRaw: async () => (accountStatus === 'ACTIVE' ? [{ id: USER_ID, role: 'USER' }] : []),
          userSession: { create: async () => ({ id: 'sess-1' }) },
        }),
    } as unknown as PrismaClient;

    const loginService = new LoginService(db);
    await assert.rejects(
      loginService.login({ email: 'user@example.com', password }),
      error => rpcCode(error, status.UNAUTHENTICATED),
    );

    accountStatus = 'ACTIVE';
    const tokens = await loginService.login({ email: 'user@example.com', password });
    assert.equal(typeof tokens.accessToken, 'string');
    assert.equal(typeof tokens.refreshToken, 'string');
  } finally {
    if (prevSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = prevSecret;
  }
});
