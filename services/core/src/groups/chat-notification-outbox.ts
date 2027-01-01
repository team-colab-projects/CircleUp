import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createDomainEvent, assertDomainEvent, type ActorContext, type EventPayload, type EventPublisher } from '@circleup/common';
import { getEventBusConfig } from '@circleup/config';
import { PrismaClient, type Prisma } from '../../generated/prisma';
import { EVENT_PUBLISHER } from '../events/events.module';
import { closeChatEventPublisher } from './chat-events';

export async function enqueueChatNotification(
  tx: Prisma.TransactionClient,
  payload: EventPayload<'chat.message.saved'>,
  actor: ActorContext,
) {
  if (!payload.recipientIds.length) return;
  const profile = await tx.userProfile.findUnique({ where: { userId: payload.senderId }, select: { displayName: true } });
  const group = payload.groupId
    ? await tx.group.findUnique({ where: { id: payload.groupId }, select: { name: true } })
    : null;
  function clip(value: string, limit: number) {
    const chars = Array.from(value.replace(/\s+/g, ' ').trim());
    return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : chars.join('');
  }
  const text = payload.preview?.replace(/^\[\[gif(?:-meta)?:[^\n]*\]\]\s*/i, '').trim();
  const event = createDomainEvent('chat.message.saved', {
    ...payload,
    senderName: clip(profile?.displayName || 'CircleUp member', 60) || 'CircleUp member',
    ...(group && { groupName: clip(group.name, 60) || 'Group chat' }),
    preview: clip(text || 'Attachment', 180),
  }, { requestId: actor.requestId });
  await tx.chatNotificationEvent.create({ data: { id: event.eventId, body: event } });
}

@Injectable()
export class ChatNotificationOutbox implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChatNotificationOutbox.name);
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;

  constructor(
    @Inject(PrismaClient) private readonly db: PrismaClient,
    @Inject(EVENT_PUBLISHER) private readonly publisher: EventPublisher,
  ) {}

  onModuleInit() {
    if (!getEventBusConfig().enabled) return;
    this.timer = setInterval(() => {
      this.running ??= this.flush()
        .catch(() => this.logger.warn('Chat notification outbox publish failed; will retry.'))
        .finally(() => { this.running = undefined; });
    }, 1000);
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.running;
    await closeChatEventPublisher();
  }

  private async flush() {
    const rows = await this.db.chatNotificationEvent.findMany({ orderBy: { createdAt: 'asc' }, take: 50 });
    for (const row of rows) {
      await this.publisher.publish(assertDomainEvent(row.body));
      await this.db.chatNotificationEvent.deleteMany({ where: { id: row.id } });
    }
  }
}
