import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GrpcAppError, GrpcStatusCode, type ActorContext } from '@circleup/common';
import { PrismaClient } from '../generated/prisma';
import { DevicePlatformProto, DeviceTokensService, maskDeviceToken } from '../src/push/device-tokens.service';
import type { FcmTransportPort } from '../src/push/fcm-transport';
import { PushDeliveryWorker } from '../src/push/push-delivery.worker';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000002';
const TOKEN_ID = '00000000-0000-4000-8000-000000000100';
const REQUEST_ID = '00000000-0000-4000-8000-000000000999';
const RAW_TOKEN = 'fcm-device-token-1234567890abcdef';

const actor: ActorContext = { userId: USER_ID, roles: ['USER'], requestId: REQUEST_ID };

function appErrorCode(error: unknown, code: number): boolean {
  return error instanceof GrpcAppError && error.code === code;
}

test('maskDeviceToken never leaks the full raw token', () => {
  assert.equal(maskDeviceToken(RAW_TOKEN), 'fcm-...cdef');
  assert.equal(maskDeviceToken('short'), '****');
});

test('DeviceTokensService validates, registers, masks listings, and enforces ownership on revoke', async () => {
  const now = new Date('2026-12-23T04:00:00.000Z');
  let revoked = false;
  const db = {
    deviceToken: {
      upsert: async ({ create }: { create: { platform: string } }) => ({ id: TOKEN_ID, platform: create.platform }),
      findMany: async () => [{ id: TOKEN_ID, userId: USER_ID, token: RAW_TOKEN, platform: 'ANDROID', revokedAt: null, createdAt: now, updatedAt: now }],
      findUnique: async ({ where }: { where: { id?: string; token?: string } }) =>
        where.id === TOKEN_ID
          ? { id: TOKEN_ID, userId: USER_ID, revokedAt: null }
          : { id: 'other', userId: OTHER_USER_ID, revokedAt: null },
      updateMany: async () => {
        revoked = true;
        return { count: 1 };
      },
    },
  } as unknown as PrismaClient;

  const service = new DeviceTokensService(db);

  await assert.rejects(
    service.registerDeviceToken({ token: 'tiny', platform: DevicePlatformProto.ANDROID }, actor),
    error => appErrorCode(error, GrpcStatusCode.INVALID_ARGUMENT),
  );
  for (const token of ['ExponentPushToken[not-an-fcm-token]', 'a'.repeat(64)]) {
    await assert.rejects(
      service.registerDeviceToken({ token, platform: DevicePlatformProto.IOS }, actor),
      error => appErrorCode(error, GrpcStatusCode.INVALID_ARGUMENT),
    );
  }
  await assert.rejects(
    service.registerDeviceToken({ token: RAW_TOKEN, platform: DevicePlatformProto.WEB, expectedUserId: OTHER_USER_ID }, actor),
    error => appErrorCode(error, GrpcStatusCode.PERMISSION_DENIED),
  );
  await assert.rejects(
    service.registerDeviceToken({ token: RAW_TOKEN, platform: DevicePlatformProto.UNSPECIFIED }, actor),
    error => appErrorCode(error, GrpcStatusCode.INVALID_ARGUMENT),
  );

  const registered = await service.registerDeviceToken({ token: RAW_TOKEN, platform: DevicePlatformProto.ANDROID }, actor);
  assert.deepEqual(registered, { deviceTokenId: TOKEN_ID, platform: DevicePlatformProto.ANDROID });

  const list = await service.listDeviceTokens(actor);
  assert.equal(list.tokens.length, 1);
  assert.equal(list.tokens[0].tokenPreview, 'fcm-...cdef');
  assert.equal(JSON.stringify(list).includes(RAW_TOKEN), false);

  await assert.rejects(
    service.revokeDeviceToken({ deviceTokenId: '00000000-0000-4000-8000-000000000199' }, actor),
    error => appErrorCode(error, GrpcStatusCode.PERMISSION_DENIED),
  );

  assert.deepEqual(await service.revokeDeviceToken({ deviceTokenId: TOKEN_ID }, actor), { revoked: true });
  assert.equal(revoked, true);
});

test('delivery retries only the transiently failed device and revokes unregistered tokens', async () => {
  const devices = [TOKEN_ID, OTHER_USER_ID, REQUEST_ID];
  const deliveries = devices.map(id => ({ id, destinationRef: id, status: 'PENDING', attempts: 0, nextAttemptAt: new Date() }));
  const notification = {
    id: USER_ID, userId: USER_ID, templateKey: 'chat.message.saved', payload: { peerId: OTHER_USER_ID },
  };
  const revoked: string[] = [];
  const sent: string[] = [];
  const tx = {
    $queryRaw: async (_query: TemplateStringsArray, deviceId?: string) => deviceId
      ? [{ token: deviceId, platform: 'ANDROID' }]
      : deliveries.filter(row => row.status === 'PENDING' && row.nextAttemptAt <= new Date()).slice(0, 1),
    notificationPreference: { findUnique: async () => null },
    deviceToken: { update: async ({ where }: { where: { id: string } }) => revoked.push(where.id) },
    notificationDelivery: {
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => ({
        ...deliveries.find(row => row.id === where.id), notification,
      }),
      update: async ({ where, data }: { where: { id: string }; data: object }) =>
        Object.assign(deliveries.find(row => row.id === where.id)!, data),
    },
  };
  const db = { $transaction: async (run: (client: typeof tx) => Promise<unknown>) => run(tx) } as unknown as PrismaClient;
  const fakeTransport: FcmTransportPort = {
    async send({ token, data }) {
      assert.equal(data.peerId, OTHER_USER_ID);
      sent.push(token);
      if (token === OTHER_USER_ID && sent.filter(item => item === token).length === 1) return { ok: false, errorCode: 'UNAVAILABLE' };
      if (token === REQUEST_ID) return { ok: false, errorCode: 'UNREGISTERED' };
      return { ok: true, messageId: 'fcm-msg-1' };
    },
  };

  const worker = new PushDeliveryWorker(db, fakeTransport);
  for (const _ of devices) assert.equal(await worker.deliverNext(), true);
  assert.deepEqual(deliveries.map(row => row.status), ['SENT', 'PENDING', 'FAILED']);
  assert.equal(await worker.deliverNext(), false);
  deliveries[1].nextAttemptAt = new Date(0);
  assert.equal(await worker.deliverNext(), true);
  assert.equal(await worker.deliverNext(), false);
  assert.deepEqual(sent, [...devices, OTHER_USER_ID]);
  assert.deepEqual(revoked, [REQUEST_ID]);
});
