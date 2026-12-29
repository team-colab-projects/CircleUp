import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { Metadata, status } from '@grpc/grpc-js';
import { ClientGrpc } from '@nestjs/microservices';
import { firstValueFrom, Observable } from 'rxjs';
import { setTimeout } from 'node:timers/promises';
import { applyActorMetadata } from '@circleup/common';
import { grpcDeadlineMs, ringTimeoutSeconds } from '../config';
import { ActorContext, NOTIFICATIONS_GRPC } from './calls.types';

const CHANNEL_PUSH = 1;

export interface NotificationsCallsPort {
  notifyIncomingCall(
    recipientUserId: string, callId: string, actor: ActorContext, conversationId: string, createdAt: Date,
  ): Promise<void>;
}

interface NotificationsGrpcClient {
  enqueueNotification(
    request: {
      userId: string; templateKey: string; deduplicationKey: string; channel: number;
      incomingCall: { callId: string; conversationId: string; expiresAtEpochSeconds: number };
    },
    metadata: Metadata,
    options: { deadline: Date },
  ): Observable<{ notificationId: string }>;
}

@Injectable()
export class NotificationsClientService implements OnModuleInit, NotificationsCallsPort {
  private readonly logger = new Logger(NotificationsClientService.name);
  private client!: NotificationsGrpcClient;

  constructor(@Inject(NOTIFICATIONS_GRPC) private readonly notifications: ClientGrpc) {}

  onModuleInit(): void {
    this.client = this.notifications.getService<NotificationsGrpcClient>('NotificationsService');
  }

  async notifyIncomingCall(
    recipientUserId: string, callId: string, actor: ActorContext, conversationId: string, createdAt: Date,
  ): Promise<void> {
    const now = Math.floor(Date.now() / 1000);
    const expiresAtEpochSeconds = Math.min(now + 30, Math.floor(createdAt.getTime() / 1000) + ringTimeoutSeconds);
    if (expiresAtEpochSeconds <= now) return;
    const metadata = new Metadata();
    applyActorMetadata(metadata, actor);
    metadata.set('x-circleup-internal-calls', '1');
    const deadline = new Date(Math.min(Date.now() + grpcDeadlineMs, expiresAtEpochSeconds * 1000));
    const request = {
      userId: recipientUserId,
      templateKey: 'call.incoming',
      deduplicationKey: `call:${callId}:user:${recipientUserId}`,
      channel: CHANNEL_PUSH,
      incomingCall: { callId, conversationId, expiresAtEpochSeconds },
    };
    const enqueue = () => firstValueFrom(this.client.enqueueNotification(request, metadata, { deadline }));
    try {
      await enqueue().catch(async (error: { code?: number }) => {
        if (error?.code !== status.UNAVAILABLE || deadline.getTime() - Date.now() < 500) throw error;
        await setTimeout(250);
        await enqueue();
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'notification unavailable';
      this.logger.warn(
        JSON.stringify({ msg: 'call_notification_skipped', callId, recipientUserId, requestId: actor.requestId, error: message }),
      );
    }
  }
}
