import assert from 'node:assert/strict';
import { test } from 'node:test';
import { status } from '@grpc/grpc-js';
import { RpcException } from '@nestjs/microservices';
import { PrismaClient, Prisma } from '../generated/prisma';
import type { DomainEvent, EventPublisher } from '@circleup/common';
import { AuthService } from '../src/auth/auth.service';

const REGION_ID = '11111111-1111-4111-8111-111111111110';
const OTHER_REGION_ID = '22222222-2222-4222-8222-222222222220';
const ORG_ID = '33333333-3333-4333-8333-333333333330';

const registration = {
  email: '  PERSON@Example.com ',
  password: 'a secure password',
  dateOfBirth: '1990-10-19',
  regionId: REGION_ID,
  displayName: 'Person',
};

function rpcCode(error: unknown, code: number) {
  return error instanceof RpcException && (error.getError() as { code: number }).code === code;
}

function makeDb(overrides: {
  region?: { id: string; active: boolean } | null;
  organization?: { id: string; regionId: string; active: boolean } | null;
  rules?: Array<{ scope: string; value: Prisma.JsonValue }>;
  onCreate?: (data: Record<string, unknown>) => unknown;
} = {}) {
  let createCalls = 0;
  const db = {
    region: {
      findUnique: async () => ('region' in overrides ? overrides.region : { id: REGION_ID, active: true }),
    },
    organization: {
      findUnique: async () => ('organization' in overrides ? overrides.organization : null),
    },
    ruleValue: {
      findMany: async () => overrides.rules ?? [],
    },
    user: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        createCalls += 1;
        if (overrides.onCreate) {
          return overrides.onCreate(data);
        }
        return { id: 'user-id', status: 'PENDING', profile: { displayName: 'Person' } };
      },
    },
  } as unknown as PrismaClient;
  return { db, getCreateCalls: () => createCalls };
}

test('registration accepts valid active region without organization, forces USER role and PENDING status, and hashes password', async () => {
  let stored: Record<string, unknown> | undefined;
  const { db, getCreateCalls } = makeDb({
    onCreate: data => {
      stored = data;
      return { id: 'user-id', status: 'PENDING', profile: { displayName: 'Person' } };
    },
  });
  const result = await new AuthService(db).register({ ...registration, role: 'ADMIN', status: 'ACTIVE' });
  assert.deepEqual(result, { userId: 'user-id', displayName: 'Person', accountStatus: 'PENDING' });
  assert.equal(getCreateCalls(), 1);
  assert.equal(stored?.email, 'person@example.com');
  assert.equal(stored?.regionId, REGION_ID);
  assert.equal(stored?.organizationId, undefined);
  assert.equal(stored?.status, 'PENDING');
  assert.equal(stored?.role, 'USER');
  assert.match(String(stored?.passwordHash), /^scrypt\$32768\$8\$3\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.notEqual(stored?.passwordHash, registration.password);
});

test('registration rejects nonexistent or inactive region without creating a user or profile', async () => {
  const missing = makeDb({ region: null });
  await assert.rejects(
    new AuthService(missing.db).register(registration),
    error => rpcCode(error, status.INVALID_ARGUMENT),
  );
  assert.equal(missing.getCreateCalls(), 0);

  const inactive = makeDb({ region: { id: REGION_ID, active: false } });
  await assert.rejects(
    new AuthService(inactive.db).register(registration),
    error => rpcCode(error, status.INVALID_ARGUMENT),
  );
  assert.equal(inactive.getCreateCalls(), 0);
});

test('registration accepts active organization belonging to the selected region', async () => {
  let stored: Record<string, unknown> | undefined;
  const { db, getCreateCalls } = makeDb({
    organization: { id: ORG_ID, regionId: REGION_ID, active: true },
    onCreate: data => {
      stored = data;
      return { id: 'user-id', status: 'PENDING', profile: { displayName: 'Person' } };
    },
  });
  const result = await new AuthService(db).register({ ...registration, organizationId: ORG_ID });
  assert.equal(result.accountStatus, 'PENDING');
  assert.equal(getCreateCalls(), 1);
  assert.equal(stored?.organizationId, ORG_ID);
  assert.equal(stored?.role, 'USER');
  assert.equal(stored?.status, 'PENDING');
});

test('registration rejects nonexistent, inactive, or cross-region organization without creating a user', async () => {
  const missingOrg = makeDb({ organization: null });
  await assert.rejects(
    new AuthService(missingOrg.db).register({ ...registration, organizationId: ORG_ID }),
    error => rpcCode(error, status.INVALID_ARGUMENT),
  );
  assert.equal(missingOrg.getCreateCalls(), 0);

  const inactiveOrg = makeDb({ organization: { id: ORG_ID, regionId: REGION_ID, active: false } });
  await assert.rejects(
    new AuthService(inactiveOrg.db).register({ ...registration, organizationId: ORG_ID }),
    error => rpcCode(error, status.INVALID_ARGUMENT),
  );
  assert.equal(inactiveOrg.getCreateCalls(), 0);

  const crossRegionOrg = makeDb({ organization: { id: ORG_ID, regionId: OTHER_REGION_ID, active: true } });
  await assert.rejects(
    new AuthService(crossRegionOrg.db).register({ ...registration, organizationId: ORG_ID }),
    error => rpcCode(error, status.INVALID_ARGUMENT),
  );
  assert.equal(crossRegionOrg.getCreateCalls(), 0);
});

test('invalid date and underage registration are rejected before creating an account', async () => {
  const { db, getCreateCalls } = makeDb();
  const service = new AuthService(db);
  await assert.rejects(service.register({ ...registration, dateOfBirth: '2020-02-30' }), error => rpcCode(error, status.INVALID_ARGUMENT));
  await assert.rejects(service.register({ ...registration, dateOfBirth: new Date().toISOString().slice(0, 10) }), error => rpcCode(error, status.INVALID_ARGUMENT));
  assert.equal(getCreateCalls(), 0);
});

test('duplicate email is translated to an already exists error', async () => {
  const { db } = makeDb({
    onCreate: () => {
      throw new Prisma.PrismaClientKnownRequestError('duplicate', { code: 'P2002', clientVersion: '6.19.0' });
    },
  });
  await assert.rejects(new AuthService(db).register(registration), error => rpcCode(error, status.ALREADY_EXISTS));
});

test('an unverified scoped rule cannot weaken the global age requirement', async () => {
  const { db, getCreateCalls } = makeDb({
    rules: [{ scope: 'GLOBAL', value: 18 }, { scope: 'REGION', value: 13 }],
  });
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - 15);
  await assert.rejects(new AuthService(db).register({ ...registration, dateOfBirth: date.toISOString().slice(0, 10) }), error => rpcCode(error, status.INVALID_ARGUMENT));
  assert.equal(getCreateCalls(), 0);
});

test('registration publishes user.created domain event and stays resilient if publisher fails', async () => {
  const userId = '11111111-1111-4111-8111-111111111111';
  const requestId = '22222222-2222-4222-8222-222222222222';
  const { db } = makeDb({
    onCreate: () => ({ id: userId, status: 'PENDING', profile: { displayName: 'Person' } }),
  });

  const published: DomainEvent[] = [];
  const okPublisher: EventPublisher = {
    publish: async event => {
      published.push(event as DomainEvent);
      return { eventId: event.eventId, eventName: event.name, queues: ['circleup-events.notifications'] };
    },
    publishBatch: async () => [],
    close: async () => undefined,
  };

  const result = await new AuthService(db, okPublisher).register(registration, requestId);
  assert.equal(result.userId, userId);
  assert.equal(published.length, 1);
  assert.equal(published[0].name, 'user.created');
  assert.equal(published[0].requestId, requestId);
  if (published[0].name === 'user.created') {
    assert.equal(published[0].payload.userId, userId);
  }

  const failingPublisher: EventPublisher = {
    publish: async () => {
      throw new Error('redis unavailable');
    },
    publishBatch: async () => [],
    close: async () => undefined,
  };
  const resilient = await new AuthService(db, failingPublisher).register(registration, requestId);
  assert.equal(resilient.userId, userId);
});
