import { Inject, Injectable, OnModuleDestroy } from '@nestjs/common';
import {
  DEFAULT_PAGE_SIZE,
  GrpcAppError,
  isUuid,
  MAX_PAGE_SIZE,
  type ActorContext,
} from '@circleup/common';
import { Prisma, PrismaClient } from '../../generated/prisma';
import { renderNotificationTemplate } from './notification-templates';

export type NotificationChannelValue = 'PUSH' | 'EMAIL' | 'SMS';

const ChannelProto = {
  UNSPECIFIED: 0,
  PUSH: 1,
  EMAIL: 2,
  SMS: 3,
} as const;

function parseChannel(value: unknown, requestId: string): NotificationChannelValue {
  if (value === ChannelProto.PUSH || value === 'CHANNEL_PUSH' || value === 'PUSH' || value === undefined || value === null || value === 0) {
    return 'PUSH';
  }
  if (value === ChannelProto.EMAIL || value === 'CHANNEL_EMAIL' || value === 'EMAIL') return 'EMAIL';
  if (value === ChannelProto.SMS || value === 'CHANNEL_SMS' || value === 'SMS') return 'SMS';
  throw GrpcAppError.invalidArgument('Invalid notification channel.', requestId);
}

function parseUuid(value: unknown, fieldName: string, requestId: string): string {
  if (typeof value !== 'string' || !isUuid(value.trim())) {
    throw GrpcAppError.invalidArgument(`${fieldName} must be a valid UUID.`, requestId);
  }
  return value.trim().toLowerCase();
}

function parseNonEmpty(value: unknown, fieldName: string, maxLen: number, requestId: string): string {
  if (typeof value !== 'string') {
    throw GrpcAppError.invalidArgument(`${fieldName} is required.`, requestId);
  }
  const trimmed = value.trim();
  if (trimmed.length < 1 || trimmed.length > maxLen) {
    throw GrpcAppError.invalidArgument(`${fieldName} must be between 1 and ${maxLen} characters.`, requestId);
  }
  return trimmed;
}

function toProtoTimestamp(date: Date): { seconds: number; nanos: number } {
  const ms = date.getTime();
  return {
    seconds: Math.floor(ms / 1000),
    nanos: (ms % 1000) * 1_000_000,
  };
}

function parsePageLimit(input: unknown, requestId: string): number {
  if (input === undefined || input === null || input === 0) return DEFAULT_PAGE_SIZE;
  if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > MAX_PAGE_SIZE) {
    throw GrpcAppError.invalidArgument(`Page limit must be an integer between 1 and ${MAX_PAGE_SIZE}.`, requestId);
  }
  return input;
}

interface InboxCursor {
  createdAt: Date;
  id: string;
}

function encodeCursor(cursor: InboxCursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt.toISOString(), id: cursor.id }), 'utf8').toString('base64url');
}

function decodeCursor(raw: unknown, requestId: string): InboxCursor | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw GrpcAppError.invalidArgument('Invalid pagination cursor.', requestId);
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { c?: unknown; id?: unknown };
    if (typeof parsed.c !== 'string' || typeof parsed.id !== 'string' || !isUuid(parsed.id)) {
      throw GrpcAppError.invalidArgument('Invalid pagination cursor.', requestId);
    }
    const createdAt = new Date(parsed.c);
    if (!Number.isFinite(createdAt.getTime())) {
      throw GrpcAppError.invalidArgument('Invalid pagination cursor.', requestId);
    }
    return { createdAt, id: parsed.id.toLowerCase() };
  } catch (error) {
    if (error instanceof GrpcAppError) throw error;
    throw GrpcAppError.invalidArgument('Invalid pagination cursor.', requestId);
  }
}

export interface EnqueueOptions {
  payload?: Record<string, unknown>;
}

@Injectable()
export class NotificationsService implements OnModuleDestroy {
  constructor(@Inject(PrismaClient) private readonly db: PrismaClient) {}

  async onModuleDestroy(): Promise<void> {
    await this.db.$disconnect();
  }

  async enqueueNotification(
    input: Record<string, unknown>,
    actor: ActorContext,
    options: EnqueueOptions = {},
  ) {
    const userId = parseUuid(input.userId, 'userId', actor.requestId);
    const templateKey = parseNonEmpty(input.templateKey, 'templateKey', 120, actor.requestId);
    const deduplicationKey = parseNonEmpty(input.deduplicationKey, 'deduplicationKey', 256, actor.requestId);
    const channel = parseChannel(input.channel, actor.requestId);
    let payload = options.payload ?? {};
    if (templateKey === 'call.incoming') {
      const route = input.incomingCall as Record<string, unknown> | undefined;
      const callId = parseUuid(route?.callId, 'callId', actor.requestId);
      const conversationId = parseUuid(route?.conversationId, 'conversationId', actor.requestId);
      const expiresAt = Number(route?.expiresAtEpochSeconds);
      const now = Math.floor(Date.now() / 1000);
      if (!Number.isInteger(expiresAt) || expiresAt <= 0 || expiresAt > now + 60) {
        throw GrpcAppError.invalidArgument('Invalid incoming call expiry.', actor.requestId);
      }
      payload = { callId, conversationId, expiresAt: Math.min(expiresAt, now + 30) };
    }
    const { category } = renderNotificationTemplate(templateKey, payload);
    const existing = await this.db.notification.findUnique({ where: { deduplicationKey }, select: { id: true } });
    if (existing) return { notificationId: existing.id };

    let devices: { id: string }[] = [];
    if (channel === 'PUSH') {
      const preference = await this.db.notificationPreference.findUnique({
        where: { userId_channel_category: { userId, channel, category } },
      });
      if (preference?.enabled !== false) {
        devices = await this.db.deviceToken.findMany({
          where: { userId, revokedAt: null, OR: [
            { platform: 'WEB', webPushPublicKey: { not: null }, webPushAuthSecret: { not: null } },
            { platform: 'ANDROID' },
          ] }, select: { id: true },
        });
      }
    }

    try {
      // A nested write commits the inbox entry and its jobs together without an interactive transaction.
      // The delivery worker rechecks token ownership and preferences before sending.
      const nextAttemptAt = new Date();
      const deliveries = devices.map(device => ({
        channel: 'PUSH' as const,
        destinationRef: device.id,
        nextAttemptAt,
      }));
      const notification = await this.db.notification.create({
        data: {
          userId, templateKey, payload: payload as Prisma.InputJsonValue, deduplicationKey,
          ...(deliveries.length ? { deliveries: { createMany: { data: deliveries } } } : {}),
        },
        select: { id: true },
      });
      return { notificationId: notification.id };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const duplicate = await this.db.notification.findUnique({
          where: { deduplicationKey },
          select: { id: true },
        });
        if (duplicate) return { notificationId: duplicate.id };
      }
      throw error;
    }
  }

  async listNotifications(input: Record<string, unknown>, actor: ActorContext) {
    const page = (input.page && typeof input.page === 'object' ? input.page : {}) as { limit?: unknown; cursor?: unknown };
    const limit = parsePageLimit(page.limit, actor.requestId);
    const cursor = decodeCursor(page.cursor, actor.requestId);

    const rows = await this.db.notification.findMany({
      where: {
        userId: actor.userId,
        ...(cursor
          ? {
              OR: [
                { createdAt: { lt: cursor.createdAt } },
                { createdAt: cursor.createdAt, id: { lt: cursor.id } },
              ],
            }
          : {}),
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const unreadCount = await this.db.notification.count({
      where: { userId: actor.userId, readAt: null },
    });

    const hasMore = rows.length > limit;
    const items = hasMore ? rows.slice(0, limit) : rows;
    const last = items[items.length - 1];

    return {
      notificationIds: items.map(row => row.id),
      items: items.map(row => {
        const rendered = renderNotificationTemplate(row.templateKey, row.payload);
        return {
          id: row.id,
          userId: row.userId,
          templateKey: row.templateKey,
          title: rendered.title,
          body: rendered.body,
          category: rendered.category,
          payloadJson: JSON.stringify(row.payload ?? {}),
          deduplicationKey: row.deduplicationKey,
          read: row.readAt !== null,
          ...(row.readAt ? { readAt: toProtoTimestamp(row.readAt) } : {}),
          createdAt: toProtoTimestamp(row.createdAt),
        };
      }),
      unreadCount,
      page: {
        nextCursor: hasMore && last ? encodeCursor({ createdAt: last.createdAt, id: last.id }) : '',
      },
    };
  }

  async markNotificationRead(input: Record<string, unknown>, actor: ActorContext) {
    const notificationId = parseUuid(input.notificationId, 'notificationId', actor.requestId);
    const existing = await this.db.notification.findUnique({
      where: { id: notificationId },
      select: { id: true, userId: true, readAt: true },
    });
    if (!existing) {
      throw GrpcAppError.notFound('Notification not found.', actor.requestId);
    }
    if (existing.userId !== actor.userId) {
      throw GrpcAppError.permissionDenied('You can only mark your own notifications as read.', actor.requestId);
    }

    if (existing.readAt) {
      return {
        notificationId: existing.id,
        readAt: toProtoTimestamp(existing.readAt),
      };
    }

    const now = new Date();
    await this.db.notification.update({
      where: { id: existing.id },
      data: { readAt: now },
    });

    return {
      notificationId: existing.id,
      readAt: toProtoTimestamp(now),
    };
  }

  async markAllNotificationsRead(actor: ActorContext) {
    const now = new Date();
    const result = await this.db.notification.updateMany({
      where: { userId: actor.userId, readAt: null },
      data: { readAt: now },
    });
    return { updatedCount: result.count };
  }

  async getUnreadCount(actor: ActorContext) {
    const unreadCount = await this.db.notification.count({
      where: { userId: actor.userId, readAt: null },
    });
    return { unreadCount };
  }
}
