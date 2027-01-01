import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { isUuid } from '@circleup/common';
import { PrismaClient } from '../../generated/prisma';
import { renderNotificationTemplate } from '../notifications/notification-templates';
import { PUSH_TRANSPORT, type PushSendResult, type PushTransport } from './browser-push.transport';
import { FCM_TRANSPORT, type FcmHttpV1Transport } from './fcm-transport';

const maxAttempts = 5;

@Injectable()
export class PushDeliveryWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PushDeliveryWorker.name);
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;

  constructor(
    @Inject(PrismaClient) private readonly db: PrismaClient,
    @Inject(PUSH_TRANSPORT) private readonly transport: PushTransport,
    @Inject(FCM_TRANSPORT) private readonly android: Pick<FcmHttpV1Transport, 'send'> | null = null,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      this.running ??= this.drain()
        .catch(() => this.logger.warn('Push delivery queue unavailable; will retry.'))
        .finally(() => { this.running = undefined; });
    }, 500);
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.timer = undefined;
    await this.running;
  }

  private async drain() {
    const due = await this.db.notificationDelivery.findFirst({
      where: { channel: 'PUSH', status: 'PENDING', nextAttemptAt: { lte: new Date() } },
      select: { id: true },
    });
    if (!due || !this.timer) return;
    const results = await Promise.allSettled(Array.from({ length: 4 }, async () => {
      for (let index = 0; index < 10; index++) {
        if (!this.timer || !await this.deliverNext()) break;
      }
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }

  async deliverNext() {
    return this.db.$transaction(async tx => {
      // Hold the claim until the outcome is committed. Other workers can still claim other devices.
      const [claim] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "NotificationDelivery"
        WHERE channel = 'PUSH' AND status = 'PENDING' AND "nextAttemptAt" <= CURRENT_TIMESTAMP
        ORDER BY "nextAttemptAt", id LIMIT 1 FOR UPDATE SKIP LOCKED
      `;
      if (!claim) return false;
      const delivery = await tx.notificationDelivery.findUniqueOrThrow({
        where: { id: claim.id }, include: { notification: true },
      });
      const { notification } = delivery;
      const { title, body, category } = renderNotificationTemplate(notification.templateKey, notification.payload);
      const payload = notification.payload as Record<string, unknown> | null;
      const expiresAt = typeof payload?.expiresAt === 'number' ? payload.expiresAt : undefined;
      const preference = await tx.notificationPreference.findUnique({
        where: { userId_channel_category: { userId: notification.userId, channel: 'PUSH', category } },
      });
      // Lock the registration during delivery so account switching/revocation cannot race the ownership check.
      const [device] = isUuid(delivery.destinationRef) ? await tx.$queryRaw<{
        platform: 'WEB' | 'ANDROID'; token: string; webPushPublicKey: string; webPushAuthSecret: string;
      }[]>`
        SELECT platform, token, "webPushPublicKey", "webPushAuthSecret" FROM "DeviceToken"
        WHERE id = ${delivery.destinationRef}::uuid AND "userId" = ${notification.userId}::uuid AND "revokedAt" IS NULL
          AND (platform = 'ANDROID' OR
            (platform = 'WEB' AND "webPushPublicKey" IS NOT NULL AND "webPushAuthSecret" IS NOT NULL))
        FOR UPDATE
      ` : [];
      const now = Date.now();
      if (!device || preference?.enabled === false || (expiresAt !== undefined && expiresAt * 1000 <= now)) {
        await tx.notificationDelivery.update({
          where: { id: delivery.id }, data: { status: 'FAILED', nextAttemptAt: null },
        });
        return true;
      }

      const data: Record<string, string> = {
        notificationId: notification.id, recipientId: notification.userId, templateKey: notification.templateKey,
      };
      for (const key of ['groupId', 'peerId', 'callId', 'conversationId']) {
        const value = payload?.[key];
        if (isUuid(value)) data[key] = value;
      }
      if (expiresAt !== undefined) data.expiresAt = String(expiresAt);
      const send = async (): Promise<PushSendResult> => {
        if (device.platform === 'ANDROID') {
          if (!this.android) return { ok: false, errorCode: 'UNAVAILABLE' };
          return this.android.send({ token: device.token, title, body, data, expiresAt });
        }
        return this.transport.send({
          subscription: { endpoint: device.token, keys: { p256dh: device.webPushPublicKey, auth: device.webPushAuthSecret } },
          title, body, data, expiresAt,
        });
      };
      const result = await send().catch((): PushSendResult => ({ ok: false, errorCode: 'UNAVAILABLE' }));
      const attempts = delivery.attempts + 1;
      const delay = Math.max(2000 * 2 ** (attempts - 1), result.retryAfterMs ?? 0) + Math.random() * 1000;
      const retryAt = Date.now() + delay;
      const retry = result.errorCode === 'UNAVAILABLE' && attempts < maxAttempts &&
        (expiresAt === undefined || retryAt < expiresAt * 1000);
      if (result.errorCode === 'UNREGISTERED') {
        await tx.deviceToken.update({ where: { id: delivery.destinationRef }, data: { revokedAt: new Date() } });
      }
      await tx.notificationDelivery.update({
        where: { id: delivery.id },
        data: {
          status: result.ok ? 'SENT' : retry ? 'PENDING' : 'FAILED',
          attempts, nextAttemptAt: retry ? new Date(retryAt) : null,
        },
      });
      if (!result.ok && !retry) {
        this.logger.warn(`Push delivery ${delivery.id} failed (${result.errorCode ?? 'unknown'}).`);
      }
      return true;
    }, { maxWait: 5000, timeout: 30_000 });
  }
}
