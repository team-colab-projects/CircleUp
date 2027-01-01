import assert from 'node:assert/strict';
import { test } from 'node:test';
import webPush from 'web-push';
import { GrpcAppError, GrpcStatusCode, type ActorContext } from '@circleup/common';
import { PrismaClient } from '../generated/prisma';
import { DevicePlatformProto, DeviceTokensService, maskDeviceToken } from '../src/push/device-tokens.service';
import { BrowserPushTransport, type PushTransport } from '../src/push/browser-push.transport';
import { PushDeliveryWorker } from '../src/push/push-delivery.worker';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000002';
const TOKEN_ID = '00000000-0000-4000-8000-000000000100';
const REQUEST_ID = '00000000-0000-4000-8000-000000000999';
const RAW_TOKEN = 'https://updates.push.services.mozilla.com/wpush/v2/1234567890abcdef';
const subscription = {
  endpoint: RAW_TOKEN,
  p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64)]).toString('base64url'),
  auth: Buffer.alloc(16).toString('base64url'),
};

const actor: ActorContext = { userId: USER_ID, roles: ['USER'], requestId: REQUEST_ID };

function appErrorCode(error: unknown, code: number): boolean {
  return error instanceof GrpcAppError && error.code === code;
}

test('maskDeviceToken never leaks the full raw token', () => {
  assert.equal(maskDeviceToken(RAW_TOKEN), 'http...cdef');
  assert.equal(maskDeviceToken('short'), '****');
});

test('DeviceTokensService validates, registers, masks listings, and enforces ownership on revoke', async () => {
  const now = new Date('2026-12-23T04:00:00.000Z');
  let revoked = false;
  const db = {
    deviceToken: {
      upsert: async ({ create }: { create: { platform: string } }) => ({ id: TOKEN_ID, platform: create.platform }),
      findMany: async () => [{ id: TOKEN_ID, userId: USER_ID, token: RAW_TOKEN, platform: 'WEB', revokedAt: null, createdAt: now, updatedAt: now }],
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
    service.registerDeviceToken({ webPushSubscription: subscription, platform: DevicePlatformProto.ANDROID }, actor),
    error => appErrorCode(error, GrpcStatusCode.INVALID_ARGUMENT),
  );
  for (const endpoint of ['https://127.0.0.1/private', 'https://web.push.apple.com.attacker.example/private', 'http://web.push.apple.com/private']) {
    await assert.rejects(
      service.registerDeviceToken({ webPushSubscription: { ...subscription, endpoint }, platform: DevicePlatformProto.WEB }, actor),
      error => appErrorCode(error, GrpcStatusCode.INVALID_ARGUMENT),
    );
  }
  await assert.rejects(
    service.registerDeviceToken({ webPushSubscription: subscription, platform: DevicePlatformProto.WEB, expectedUserId: OTHER_USER_ID }, actor),
    error => appErrorCode(error, GrpcStatusCode.PERMISSION_DENIED),
  );
  await assert.rejects(
    service.registerDeviceToken({ webPushSubscription: { ...subscription, auth: 'bad-key' }, platform: DevicePlatformProto.WEB }, actor),
    error => appErrorCode(error, GrpcStatusCode.INVALID_ARGUMENT),
  );

  const registered = await service.registerDeviceToken({ webPushSubscription: subscription, platform: DevicePlatformProto.WEB }, actor);
  assert.deepEqual(registered, { deviceTokenId: TOKEN_ID, platform: DevicePlatformProto.WEB });

  const list = await service.listDeviceTokens(actor);
  assert.equal(list.tokens.length, 1);
  assert.equal(list.tokens[0].tokenPreview, 'http...cdef');
  assert.equal(JSON.stringify(list).includes(RAW_TOKEN), false);

  await assert.rejects(
    service.revokeDeviceToken({ deviceTokenId: '00000000-0000-4000-8000-000000000199' }, actor),
    error => appErrorCode(error, GrpcStatusCode.PERMISSION_DENIED),
  );

  assert.deepEqual(await service.revokeDeviceToken({ deviceTokenId: TOKEN_ID }, actor), { revoked: true });
  assert.equal(revoked, true);
});

test('Android registration accepts device tokens', async ctx => {
  const previous = process.env.FCM_PROJECT_ID;
  process.env.FCM_PROJECT_ID = 'test-project';
  ctx.after(() => {
    if (previous === undefined) delete process.env.FCM_PROJECT_ID;
    else process.env.FCM_PROJECT_ID = previous;
  });
  const token = 'sample:' + 'a'.repeat(140);
  const service = new DeviceTokensService({ deviceToken: {
    upsert: async ({ create }: { create: Record<string, unknown> }) => {
      assert.equal(create.token, token);
      assert.equal(create.userId, USER_ID);
      assert.equal(create.webPushPublicKey, null);
      return { id: TOKEN_ID, platform: create.platform };
    },
  } } as unknown as PrismaClient);
  const result = await service.registerDeviceToken({ token, platform: DevicePlatformProto.ANDROID, expectedUserId: USER_ID }, actor);
  assert.equal(result.platform, DevicePlatformProto.ANDROID);
});

test('Android jobs send the chat preview and route through FCM only', async () => {
  const tx = {
    $queryRaw: async (_query: TemplateStringsArray, deviceId?: string) => deviceId
      ? [{ platform: 'ANDROID', token: 'device-token' }] : [{ id: TOKEN_ID }],
    notificationPreference: { findUnique: async () => null },
    notificationDelivery: {
      findUniqueOrThrow: async () => ({
        id: TOKEN_ID, destinationRef: TOKEN_ID, attempts: 0,
        notification: { id: REQUEST_ID, userId: USER_ID, templateKey: 'chat.message.saved',
          payload: { peerId: OTHER_USER_ID, senderName: 'Mithun', preview: 'Hello' } },
      }),
      update: async ({ data }: { data: { status: string } }) => assert.equal(data.status, 'SENT'),
    },
  };
  const db = { $transaction: (run: (client: typeof tx) => Promise<unknown>) => run(tx) } as unknown as PrismaClient;
  let delivered = false;
  const worker = new PushDeliveryWorker(db, { send: async () => assert.fail('unexpected browser push') }, {
    send: async message => {
      assert.equal(message.token, 'device-token');
      assert.equal(message.title, 'Mithun');
      assert.equal(message.body, 'Hello');
      assert.equal(message.data.peerId, OTHER_USER_ID);
      delivered = true;
      return { ok: true };
    },
  });
  assert.equal(await worker.deliverNext(), true);
  assert.equal(delivered, true);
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
      ? [{ token: deviceId, webPushPublicKey: subscription.p256dh, webPushAuthSecret: subscription.auth }]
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
  const fakeTransport: PushTransport = {
    async send({ subscription: { endpoint }, data }) {
      assert.equal(data.peerId, OTHER_USER_ID);
      sent.push(endpoint);
      if (endpoint === OTHER_USER_ID && sent.filter(item => item === endpoint).length === 1) return { ok: false, errorCode: 'UNAVAILABLE' };
      if (endpoint === REQUEST_ID) return { ok: false, errorCode: 'UNREGISTERED' };
      return { ok: true };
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

test('browser transport sends the service worker payload and handles provider expiry and backoff', async ctx => {
  const transport = new BrowserPushTransport({ subject: 'mailto:test@example.com', ...webPush.generateVAPIDKeys() });
  const message = {
    subscription: { endpoint: subscription.endpoint, keys: subscription },
    title: 'New message',
    body: 'Open CircleUp to read it.',
    data: { notificationId: TOKEN_ID },
    expiresAt: Math.floor(Date.now() / 1000) + 15,
  };
  const send = ctx.mock.method(webPush, 'sendNotification', async (_subscription, payload, options) => {
    assert.deepEqual(JSON.parse(String(payload)).data, {
      notificationId: TOKEN_ID, title: message.title, body: message.body,
    });
    assert.equal(options?.urgency, 'high');
    assert.ok(options?.TTL && options.TTL <= 15);
    return { statusCode: 201, headers: {}, body: '' };
  });
  assert.deepEqual(await transport.send(message), { ok: true });
  assert.deepEqual(await transport.send({ ...message, expiresAt: 1 }), { ok: false, errorCode: 'INVALID_ARGUMENT' });
  assert.equal(send.mock.callCount(), 1);
  send.mock.mockImplementationOnce(async () => {
    throw new webPush.WebPushError('expired', 410, {}, '', subscription.endpoint);
  });
  assert.deepEqual(await transport.send(message), { ok: false, errorCode: 'UNREGISTERED' });
  send.mock.mockImplementationOnce(async () => {
    throw new webPush.WebPushError('throttled', 429, { 'retry-after': '90' }, '', subscription.endpoint);
  });
  assert.deepEqual(await transport.send(message), { ok: false, errorCode: 'UNAVAILABLE', retryAfterMs: 90_000 });
});
