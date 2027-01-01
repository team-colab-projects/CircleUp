import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { GrpcAppError, isUuid, type ActorContext } from '@circleup/common';
import { PrismaClient } from '../../generated/prisma';
import { parseBrowserPushSubscription } from './browser-push-subscription';

export type DevicePlatformValue = 'ANDROID' | 'IOS' | 'WEB';

export const DevicePlatformProto = {
  UNSPECIFIED: 0,
  ANDROID: 1,
  IOS: 2,
  WEB: 3,
} as const;

export function parsePlatform(value: unknown, requestId: string): DevicePlatformValue {
  if (value === DevicePlatformProto.ANDROID || value === 'DEVICE_PLATFORM_ANDROID' || value === 'ANDROID') {
    return 'ANDROID';
  }
  if (value === DevicePlatformProto.IOS || value === 'DEVICE_PLATFORM_IOS' || value === 'IOS') {
    return 'IOS';
  }
  if (value === DevicePlatformProto.WEB || value === 'DEVICE_PLATFORM_WEB' || value === 'WEB') {
    return 'WEB';
  }
  throw GrpcAppError.invalidArgument('Device platform must be ANDROID, IOS, or WEB.', requestId);
}

export function toProtoPlatform(value: string): number {
  if (value === 'ANDROID') return DevicePlatformProto.ANDROID;
  if (value === 'IOS') return DevicePlatformProto.IOS;
  if (value === 'WEB') return DevicePlatformProto.WEB;
  return DevicePlatformProto.UNSPECIFIED;
}

export function maskDeviceToken(token: string): string {
  if (token.length <= 8) return '****';
  return `${token.slice(0, 4)}...${token.slice(-4)}`;
}

function toProtoTimestamp(date: Date): { seconds: number; nanos: number } {
  const ms = date.getTime();
  return {
    seconds: Math.floor(ms / 1000),
    nanos: (ms % 1000) * 1_000_000,
  };
}

@Injectable()
export class DeviceTokensService implements OnModuleDestroy {
  private readonly logger = new Logger(DeviceTokensService.name);

  constructor(@Inject(PrismaClient) private readonly db: PrismaClient) {}

  async onModuleDestroy(): Promise<void> {
    await this.db.$disconnect();
  }

  async registerDeviceToken(input: Record<string, unknown>, actor: ActorContext) {
    if (input.expectedUserId !== undefined && input.expectedUserId !== actor.userId) {
      throw GrpcAppError.permissionDenied('The signed-in account changed. Reload and try again.', actor.requestId);
    }
    const platform = parsePlatform(input.platform, actor.requestId);
    if (platform === 'IOS') throw GrpcAppError.invalidArgument('iOS push is unavailable.', actor.requestId);
    if (platform === 'ANDROID') {
      if (typeof input.token !== 'string' || !/^[A-Za-z0-9_:-]{32,4096}$/.test(input.token)) {
        throw GrpcAppError.invalidArgument('Invalid Android push token.', actor.requestId);
      }
      if (!process.env.FCM_PROJECT_ID?.trim()) {
        throw GrpcAppError.failedPrecondition('Android push is not configured.', actor.requestId);
      }
    }
    const { endpoint, p256dh, auth } = platform === 'WEB'
      ? parseBrowserPushSubscription(input.webPushSubscription, actor.requestId)
      : { endpoint: input.token as string, p256dh: null, auth: null };
    const subscription = { webPushPublicKey: p256dh, webPushAuthSecret: auth };

    const record = await this.db.deviceToken.upsert({
      where: { token: endpoint },
      create: {
        userId: actor.userId,
        token: endpoint,
        platform,
        revokedAt: null,
        ...subscription,
      },
      update: {
        userId: actor.userId,
        platform,
        revokedAt: null,
        ...subscription,
      },
      select: { id: true, platform: true },
    });

    this.logger.log(
      JSON.stringify({
        msg: 'device_token_registered',
        deviceTokenId: record.id,
        platform: record.platform,
        requestId: actor.requestId,
      }),
    );
    return {
      deviceTokenId: record.id,
      platform: toProtoPlatform(record.platform),
    };
  }

  async revokeDeviceToken(input: Record<string, unknown>, actor: ActorContext) {
    const deviceTokenId = typeof input.deviceTokenId === 'string' && input.deviceTokenId.trim()
      ? input.deviceTokenId.trim()
      : undefined;
    const rawToken = typeof input.token === 'string' && input.token.trim() ? input.token.trim() : undefined;

    if (!deviceTokenId && !rawToken) {
      throw GrpcAppError.invalidArgument('Either deviceTokenId or token is required.', actor.requestId);
    }
    if (deviceTokenId && !isUuid(deviceTokenId)) {
      throw GrpcAppError.invalidArgument('deviceTokenId must be a valid UUID.', actor.requestId);
    }

    const existing = await this.db.deviceToken.findUnique({
      where: deviceTokenId ? { id: deviceTokenId.toLowerCase() } : { token: rawToken! },
      select: { id: true, userId: true, revokedAt: true },
    });
    if (!existing) {
      return { revoked: false };
    }
    if (existing.userId !== actor.userId) {
      throw GrpcAppError.permissionDenied('You can only revoke your own device tokens.', actor.requestId);
    }
    if (existing.revokedAt) {
      return { revoked: false };
    }

    const result = await this.db.deviceToken.updateMany({
      where: { id: existing.id, userId: actor.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    this.logger.log(JSON.stringify({ msg: 'device_token_revoked', deviceTokenId: existing.id, requestId: actor.requestId }));
    return { revoked: result.count > 0 };
  }

  async listDeviceTokens(actor: ActorContext) {
    const rows = await this.db.deviceToken.findMany({
      where: { userId: actor.userId, revokedAt: null },
      orderBy: { updatedAt: 'desc' },
    });

    return {
      tokens: rows.map(row => ({
        id: row.id,
        userId: row.userId,
        platform: toProtoPlatform(row.platform),
        tokenPreview: maskDeviceToken(row.token),
        revoked: row.revokedAt !== null,
        createdAt: toProtoTimestamp(row.createdAt),
        updatedAt: toProtoTimestamp(row.updatedAt),
      })),
    };
  }

}
