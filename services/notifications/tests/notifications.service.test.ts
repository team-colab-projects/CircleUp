import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDomainEvent, GrpcAppError, GrpcStatusCode, type ActorContext } from '@circleup/common';
import { PrismaClient } from '../generated/prisma';
import { NotificationEventsConsumer } from '../src/events/notification-events.consumer';
import { NotificationEventsRegistrar } from '../src/notifications/notification-events.registrar';
import { renderNotificationTemplate } from '../src/notifications/notification-templates';
import { NotificationsService } from '../src/notifications/notifications.service';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000002';
const NOTIF_ID = '00000000-0000-4000-8000-000000000100';
const GROUP_ID = '00000000-0000-4000-8000-000000000010';
const REQUEST_ID = '00000000-0000-4000-8000-000000000999';

const actor: ActorContext = { userId: USER_ID, roles: ['USER'], requestId: REQUEST_ID };

function appErrorCode(error: unknown, code: number): boolean {
  return error instanceof GrpcAppError && error.code === code;
}

test('call and chat notification templates use generic lock-screen copy', () => {
  const callNotif = renderNotificationTemplate('call.incoming', { callType: 'VIDEO' });
  assert.equal(callNotif.category, 'calls');
  assert.equal(callNotif.title, 'Incoming call');
  assert.equal(callNotif.body, 'Open CircleUp to answer.');
  const chat = renderNotificationTemplate('chat.message.saved', { message: 'Private contents' });
  assert.equal(chat.title, 'New message');
  assert.ok(!chat.body.includes('Private contents'));

  const unknown = renderNotificationTemplate('custom.event', { message: 'Hello world' });
  assert.equal(unknown.category, 'general');
  assert.equal(unknown.body, 'Hello world');
});

test('enqueueNotification stores call routing and deduplicates per-device jobs while respecting preferences', async () => {
  const deliveries: Array<{ notificationId: string; destinationRef: string }> = [];
  const payloads: unknown[] = [];
  let existingRecord: { id: string } | null = null;
  let enabled = true;
  const db = {
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(db),
    notification: {
      findUnique: async () => existingRecord,
      create: async ({ data }: { data: { payload: unknown } }) => {
        payloads.push(data.payload);
        existingRecord = { id: NOTIF_ID };
        return { id: NOTIF_ID };
      },
    },
    notificationPreference: { findUnique: async () => ({ enabled }) },
    deviceToken: { findMany: async () => [{ id: 'device-1' }, { id: 'device-2' }] },
    notificationDelivery: {
      createMany: async ({ data }: { data: typeof deliveries }) => {
        deliveries.push(...data);
      },
    },
  } as unknown as PrismaClient;

  const service = new NotificationsService(db);
  const expiresAt = Math.floor(Date.now() / 1000) + 15;
  const input = {
    userId: USER_ID, templateKey: 'call.incoming', deduplicationKey: 'call:1:user:1', channel: 'PUSH',
    incomingCall: { callId: NOTIF_ID, conversationId: GROUP_ID, expiresAtEpochSeconds: expiresAt },
  };
  await assert.rejects(service.enqueueNotification({ ...input, incomingCall: {} }, actor), /callId/);
  const first = await service.enqueueNotification(input, actor);
  assert.deepEqual(first, { notificationId: NOTIF_ID });
  assert.deepEqual(payloads, [{ callId: NOTIF_ID, conversationId: GROUP_ID, expiresAt }]);
  assert.deepEqual(deliveries.map(item => item.destinationRef), ['device-1', 'device-2']);

  const second = await service.enqueueNotification(input, actor);
  assert.deepEqual(second, { notificationId: NOTIF_ID });
  assert.equal(deliveries.length, 2);

  enabled = false;
  existingRecord = null;
  await service.enqueueNotification(
    { userId: USER_ID, templateKey: 'event.created', deduplicationKey: 'evt:1:user:1', channel: 'PUSH' },
    actor,
  );
  assert.equal(deliveries.length, 2);
});

test('listNotifications, markNotificationRead, markAllNotificationsRead, and getUnreadCount work with ownership checks', async () => {
  const now = new Date('2026-12-23T04:00:00.000Z');
  const db = {
    notification: {
      findMany: async () => [
        {
          id: NOTIF_ID,
          userId: USER_ID,
          templateKey: 'user.welcome',
          payload: {},
          deduplicationKey: 'welcome:1',
          readAt: null,
          createdAt: now,
        },
      ],
      count: async () => 1,
      findUnique: async ({ where }: { where: { id: string } }) =>
        where.id === NOTIF_ID ? { id: NOTIF_ID, userId: USER_ID, readAt: null } : { id: where.id, userId: OTHER_USER_ID, readAt: null },
      update: async () => ({ id: NOTIF_ID }),
      updateMany: async () => ({ count: 3 }),
    },
  } as unknown as PrismaClient;

  const service = new NotificationsService(db);

  const inbox = await service.listNotifications({ page: { limit: 10 } }, actor);
  assert.equal(inbox.unreadCount, 1);
  assert.equal(inbox.items[0].title, 'Welcome to CircleUp');
  assert.equal(inbox.items[0].read, false);

  await assert.rejects(
    service.markNotificationRead({ notificationId: '00000000-0000-4000-8000-000000000199' }, actor),
    error => appErrorCode(error, GrpcStatusCode.PERMISSION_DENIED),
  );

  const marked = await service.markNotificationRead({ notificationId: NOTIF_ID }, actor);
  assert.equal(marked.notificationId, NOTIF_ID);
  assert.ok(marked.readAt.seconds > 0);

  assert.deepEqual(await service.markAllNotificationsRead(actor), { updatedCount: 3 });
  assert.deepEqual(await service.getUnreadCount(actor), { unreadCount: 1 });
});

test('NotificationEventsRegistrar dispatches domain events into NotificationsService', async () => {
  const enqueued: Array<Record<string, unknown>> = [];
  const fakeService = {
    async enqueueNotification(input: Record<string, unknown>, _actor: ActorContext, options?: { payload: unknown }) {
      enqueued.push({ ...input, payload: options?.payload });
      return { notificationId: NOTIF_ID };
    },
  } as unknown as NotificationsService;

  const consumer = new NotificationEventsConsumer();
  new NotificationEventsRegistrar(consumer, fakeService).onModuleInit();

  await consumer.dispatch(createDomainEvent('user.created', { userId: USER_ID }, { requestId: REQUEST_ID }));
  await consumer.dispatch(createDomainEvent('group.member.joined', { groupId: GROUP_ID, userId: USER_ID }, { requestId: REQUEST_ID }));
  await consumer.dispatch(
    createDomainEvent(
      'notification.requested',
      { userId: USER_ID, templateKey: 'event.created', deduplicationKey: 'evt-99' },
      { requestId: REQUEST_ID },
    ),
  );
  await consumer.dispatch(createDomainEvent('chat.message.saved', {
    groupId: GROUP_ID, messageId: NOTIF_ID, senderId: USER_ID, recipientIds: [USER_ID, OTHER_USER_ID, OTHER_USER_ID],
  }, { requestId: REQUEST_ID }));

  assert.equal(enqueued.length, 4);
  assert.deepEqual(
    enqueued.map(e => e.templateKey),
    ['user.welcome', 'group.member.joined', 'event.created', 'chat.message.saved'],
  );
  assert.equal(enqueued[3].userId, OTHER_USER_ID);
  assert.deepEqual(enqueued[3].payload, { groupId: GROUP_ID });
});
