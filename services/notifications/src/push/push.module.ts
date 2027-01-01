import { Module } from '@nestjs/common';
import { optionalEnv } from '@circleup/config';
import { PrismaClient } from '../../generated/prisma';
import { DeviceTokensService } from './device-tokens.service';
import { PUSH_TRANSPORT, BrowserPushTransport, MockPushTransport, type PushTransport } from './browser-push.transport';
import { FCM_TRANSPORT, FcmHttpV1Transport } from './fcm-transport';
import { PushController } from './push.controller';
import { PushDeliveryWorker } from './push-delivery.worker';

@Module({
  controllers: [PushController],
  providers: [
    PrismaClient,
    DeviceTokensService,
    {
      provide: PUSH_TRANSPORT,
      useFactory: (): PushTransport => {
        const publicKey = optionalEnv('WEB_PUSH_VAPID_PUBLIC_KEY');
        const privateKey = optionalEnv('WEB_PUSH_VAPID_PRIVATE_KEY');
        const subject = optionalEnv('WEB_PUSH_VAPID_SUBJECT');
        if (publicKey && privateKey && subject) return new BrowserPushTransport({ subject, publicKey, privateKey });
        if (publicKey || privateKey || subject || !['development', 'test'].includes(process.env.NODE_ENV ?? 'development')) {
          throw new Error('WEB_PUSH_VAPID_PUBLIC_KEY, WEB_PUSH_VAPID_PRIVATE_KEY and WEB_PUSH_VAPID_SUBJECT are required.');
        }
        return new MockPushTransport();
      },
    },
    {
      provide: FCM_TRANSPORT,
      useFactory: () => {
        const project = optionalEnv('FCM_PROJECT_ID');
        return project ? new FcmHttpV1Transport(project) : null;
      },
    },
    PushDeliveryWorker,
  ],
})
export class PushModule {}
