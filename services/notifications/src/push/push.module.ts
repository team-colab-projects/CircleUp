import { Module } from '@nestjs/common';
import { optionalEnv } from '@circleup/config';
import { PrismaClient } from '../../generated/prisma';
import { DeviceTokensService } from './device-tokens.service';
import { FCM_TRANSPORT, FcmHttpV1Transport, MockFcmTransport, type FcmTransportPort } from './fcm-transport';
import { PushController } from './push.controller';
import { PushDeliveryWorker } from './push-delivery.worker';

@Module({
  controllers: [PushController],
  providers: [
    PrismaClient,
    DeviceTokensService,
    {
      provide: FCM_TRANSPORT,
      useFactory: (): FcmTransportPort => {
        const projectId = optionalEnv('FCM_PROJECT_ID');
        if (projectId) return new FcmHttpV1Transport(projectId);
        if (!['development', 'test'].includes(process.env.NODE_ENV ?? 'development')) {
          throw new Error('FCM_PROJECT_ID and Firebase application credentials are required.');
        }
        return new MockFcmTransport();
      },
    },
    PushDeliveryWorker,
  ],
})
export class PushModule {}
