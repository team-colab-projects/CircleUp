import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createDomainEvent, assertDomainEvent, type ActorContext, type EventPayload, type EventPublisher } from '@circleup/common';
import { getEventBusConfig } from '@circleup/config';
import { PrismaClient, type Prisma } from '../../generated/prisma';
import { EVENT_PUBLISHER } from '../events/events.module';

export async function enqueueChatNotification(
  tx: Prisma.TransactionClient,
  payload: EventPayload<'chat.message.saved'>,
  actor: ActorContext,
) {
  const event = createDomainEvent('chat.message.saved', payload, { requestId: actor.requestId });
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
  }

  private async flush() {
    const rows = await this.db.chatNotificationEvent.findMany({ orderBy: { createdAt: 'asc' }, take: 50 });
    for (const row of rows) {
      await this.publisher.publish(assertDomainEvent(row.body));
      await this.db.chatNotificationEvent.deleteMany({ where: { id: row.id } });
    }
  }
}
