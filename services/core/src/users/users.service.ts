import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { type ActorContext, GrpcAppError, hasRole, isUuid } from '@circleup/common';
import { PrismaClient } from '../../generated/prisma';
import { ActiveAccountService } from '../auth/active-account.service';

export interface GrpcTimestamp {
  seconds: number;
  nanos: number;
}

export interface GetUserResponse {
  userId: string;
  displayName: string;
  accountStatus: string;
  avatarKey: string;
  avatarColor: string;
}

export interface GetMeResponse {
  userId: string;
  email: string;
  displayName: string;
  avatarKey?: string;
  avatarColor?: string;
  accountStatus: string;
  accountRole: string;
  dateOfBirth: string;
  regionId?: string;
  organizationId?: string;
  createdAt: GrpcTimestamp;
}

export interface UpdateProfileResponse {
  userId: string;
  displayName: string;
  avatarKey?: string;
  avatarColor?: string;
  updatedAt: GrpcTimestamp;
}

const AVATAR_KEY_PATTERN = /^[A-Za-z0-9/_\-.]{1,256}$/;
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;
const MAX_AVATAR_BYTES = 512 * 1024;
const ALLOWED_AVATAR_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

function detectImageMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes.length >= 12 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp';
  }
  return undefined;
}

function validateAvatarColor(value: unknown, requestId: string): string {
  if (typeof value !== 'string') {
    throw GrpcAppError.invalidArgument('Avatar color must be a #RRGGBB hex string.', requestId);
  }
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (!HEX_COLOR_PATTERN.test(trimmed)) {
    throw GrpcAppError.invalidArgument('Avatar color must be a #RRGGBB hex string.', requestId);
  }
  return trimmed.toUpperCase();
}

function toGrpcTimestamp(date: Date): GrpcTimestamp {
  const ms = date.getTime();
  return {
    seconds: Math.floor(ms / 1000),
    nanos: (ms % 1000) * 1_000_000,
  };
}

function validateDisplayName(value: unknown, requestId: string): string {
  if (typeof value !== 'string') {
    throw GrpcAppError.invalidArgument('Display name must contain 1–80 characters.', requestId);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80) {
    throw GrpcAppError.invalidArgument('Display name must contain 1–80 characters.', requestId);
  }
  return trimmed;
}

function validateAvatarKey(value: unknown, requestId: string): string {
  if (typeof value !== 'string') {
    throw GrpcAppError.invalidArgument('Invalid avatar key.', requestId);
  }
  const trimmed = value.trim();
  if (
    !AVATAR_KEY_PATTERN.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.includes('..') ||
    trimmed.includes('//')
  ) {
    throw GrpcAppError.invalidArgument('Invalid avatar key.', requestId);
  }
  return trimmed;
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(PrismaClient) private readonly db: PrismaClient,
    @Inject(ActiveAccountService) private readonly activeAccount: ActiveAccountService,
  ) {}

  async getUser(input: { userId?: unknown }, actor: ActorContext): Promise<GetUserResponse> {
    if (!isUuid(input.userId)) {
      throw GrpcAppError.invalidArgument('A valid userId is required.', actor.requestId);
    }
    const targetUserId = input.userId.toLowerCase();

    await this.activeAccount.assertActive(actor.userId, { requestId: actor.requestId });

    const isSelf = targetUserId === actor.userId;
    const isPrivileged = hasRole(actor, 'ADMIN', 'MODERATOR');
    if (!isSelf && !isPrivileged) {
      throw GrpcAppError.permissionDenied('You do not have permission to view this user.', actor.requestId);
    }

    const user = await this.db.user.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        status: true,
        profile: { select: { displayName: true, avatarKey: true, avatarColor: true } },
      },
    });
    if (!user) {
      throw GrpcAppError.notFound('User not found.', actor.requestId);
    }

    return {
      userId: user.id,
      displayName: user.profile?.displayName ?? '',
      accountStatus: user.status,
      avatarKey: user.profile?.avatarKey ?? '',
      avatarColor: user.profile?.avatarColor ?? '',
    };
  }

  async getMe(actor: ActorContext): Promise<GetMeResponse> {
    await this.activeAccount.assertActive(actor.userId, { requestId: actor.requestId });

    const user = await this.db.user.findUnique({
      where: { id: actor.userId },
      select: {
        id: true,
        email: true,
        status: true,
        role: true,
        dateOfBirth: true,
        regionId: true,
        organizationId: true,
        createdAt: true,
        profile: { select: { displayName: true, avatarKey: true, avatarColor: true } },
      },
    });
    if (!user) {
      throw GrpcAppError.unauthenticated('Your session has expired. Sign in again.', actor.requestId);
    }

    return {
      userId: user.id,
      email: user.email,
      displayName: user.profile?.displayName ?? '',
      ...(user.profile?.avatarKey ? { avatarKey: user.profile.avatarKey } : {}),
      ...(user.profile?.avatarColor ? { avatarColor: user.profile.avatarColor } : {}),
      accountStatus: user.status,
      accountRole: user.role,
      dateOfBirth: user.dateOfBirth.toISOString().slice(0, 10),
      ...(user.regionId ? { regionId: user.regionId } : {}),
      ...(user.organizationId ? { organizationId: user.organizationId } : {}),
      createdAt: toGrpcTimestamp(user.createdAt),
    };
  }

  async updateProfile(
    input: { displayName?: unknown; avatarKey?: unknown; clearAvatar?: unknown; avatarColor?: unknown },
    actor: ActorContext,
  ): Promise<UpdateProfileResponse> {
    const clearAvatar = input.clearAvatar === true;
    const hasDisplayName = input.displayName !== undefined;
    const hasAvatarKey = input.avatarKey !== undefined;
    const hasAvatarColor = input.avatarColor !== undefined;

    if (!hasDisplayName && !hasAvatarKey && !clearAvatar && !hasAvatarColor) {
      throw GrpcAppError.invalidArgument('Provide at least one profile field to update.', actor.requestId);
    }
    if (clearAvatar && hasAvatarKey) {
      throw GrpcAppError.invalidArgument('Cannot set avatarKey and clearAvatar at the same time.', actor.requestId);
    }

    const displayName = hasDisplayName ? validateDisplayName(input.displayName, actor.requestId) : undefined;
    const avatarKey = hasAvatarKey ? validateAvatarKey(input.avatarKey, actor.requestId) : undefined;
    const avatarColor = hasAvatarColor ? validateAvatarColor(input.avatarColor, actor.requestId) : undefined;

    await this.activeAccount.assertActive(actor.userId, { requestId: actor.requestId });

    const profile = await this.db.userProfile.upsert({
      where: { userId: actor.userId },
      update: {
        ...(displayName !== undefined ? { displayName } : {}),
        ...(clearAvatar ? { avatarKey: null } : avatarKey !== undefined ? { avatarKey } : {}),
        ...(avatarColor !== undefined ? { avatarColor: avatarColor || null } : {}),
      },
      create: {
        userId: actor.userId,
        displayName: displayName ?? 'CircleUp user',
        avatarKey: clearAvatar ? null : avatarKey ?? null,
        avatarColor: avatarColor || null,
      },
      select: {
        userId: true,
        displayName: true,
        avatarKey: true,
        avatarColor: true,
        updatedAt: true,
      },
    });

    return {
      userId: profile.userId,
      displayName: profile.displayName,
      ...(profile.avatarKey ? { avatarKey: profile.avatarKey } : {}),
      ...(profile.avatarColor ? { avatarColor: profile.avatarColor } : {}),
      updatedAt: toGrpcTimestamp(profile.updatedAt),
    };
  }

  async uploadAvatar(
    input: { groupId?: unknown; contentType?: unknown; data?: unknown },
    actor: ActorContext,
  ): Promise<{ avatarKey: string }> {
    await this.activeAccount.assertActive(actor.userId, { requestId: actor.requestId });
    const rawGroupId = typeof input.groupId === 'string' ? input.groupId.trim() : '';
    const groupId = rawGroupId ? rawGroupId.toLowerCase() : '';
    if (groupId && !isUuid(groupId)) {
      throw GrpcAppError.invalidArgument('Invalid groupId.', actor.requestId);
    }

    const rawBytes = input.data;
    const data = Buffer.isBuffer(rawBytes)
      ? rawBytes
      : rawBytes instanceof Uint8Array
        ? Buffer.from(rawBytes)
        : Buffer.alloc(0);
    if (!data.length || data.length > MAX_AVATAR_BYTES) {
      throw GrpcAppError.invalidArgument('Image must be 512 KB or smaller.', actor.requestId);
    }

    const detected = detectImageMime(data);
    const declared = typeof input.contentType === 'string' ? input.contentType.split(';')[0]!.trim().toLowerCase() : '';
    if (!detected || !ALLOWED_AVATAR_TYPES.has(detected) || (declared && declared !== detected)) {
      throw GrpcAppError.invalidArgument('Choose a valid JPEG, PNG, or WebP image.', actor.requestId);
    }

    const newKey = randomUUID();
    if (groupId) {
      const oldKey = await this.db.$transaction(async tx => {
        const membership = await tx.groupMembership.findUnique({
          where: { groupId_userId: { groupId, userId: actor.userId } },
          select: { id: true, group: { select: { status: true, iconKey: true } } },
        });
        if (!membership || membership.group.status !== 'ACTIVE') {
          throw GrpcAppError.permissionDenied('Only active group members can update the group icon.', actor.requestId);
        }
        await tx.avatarAsset.create({
          data: { id: newKey, contentType: detected, data: new Uint8Array(data) },
        });
        await tx.group.update({
          where: { id: groupId },
          data: { iconKey: newKey },
        });
        return membership.group.iconKey;
      });
      if (oldKey && isUuid(oldKey)) {
        await this.db.avatarAsset.deleteMany({ where: { id: oldKey } }).catch(() => undefined);
      }
      return { avatarKey: newKey };
    }

    const oldKey = await this.db.$transaction(async tx => {
      const existing = await tx.userProfile.findUnique({
        where: { userId: actor.userId },
        select: { avatarKey: true },
      });
      await tx.avatarAsset.create({
        data: { id: newKey, contentType: detected, data: new Uint8Array(data) },
      });
      await tx.userProfile.upsert({
        where: { userId: actor.userId },
        update: { avatarKey: newKey },
        create: { userId: actor.userId, displayName: 'CircleUp user', avatarKey: newKey },
      });
      return existing?.avatarKey ?? null;
    });
    if (oldKey && isUuid(oldKey)) {
      await this.db.avatarAsset.deleteMany({ where: { id: oldKey } }).catch(() => undefined);
    }
    return { avatarKey: newKey };
  }

  async deleteAvatar(
    input: { groupId?: unknown },
    actor: ActorContext,
  ): Promise<{ deleted: boolean }> {
    await this.activeAccount.assertActive(actor.userId, { requestId: actor.requestId });
    const rawGroupId = typeof input.groupId === 'string' ? input.groupId.trim() : '';
    const groupId = rawGroupId ? rawGroupId.toLowerCase() : '';
    if (groupId && !isUuid(groupId)) {
      throw GrpcAppError.invalidArgument('Invalid groupId.', actor.requestId);
    }

    if (groupId) {
      const oldKey = await this.db.$transaction(async tx => {
        const membership = await tx.groupMembership.findUnique({
          where: { groupId_userId: { groupId, userId: actor.userId } },
          select: { id: true, group: { select: { status: true, iconKey: true } } },
        });
        if (!membership || membership.group.status !== 'ACTIVE') {
          throw GrpcAppError.permissionDenied('Only active group members can remove the group icon.', actor.requestId);
        }
        await tx.group.update({ where: { id: groupId }, data: { iconKey: null } });
        return membership.group.iconKey;
      });
      if (oldKey && isUuid(oldKey)) {
        await this.db.avatarAsset.deleteMany({ where: { id: oldKey } }).catch(() => undefined);
      }
      return { deleted: true };
    }

    const oldKey = await this.db.$transaction(async tx => {
      const existing = await tx.userProfile.findUnique({
        where: { userId: actor.userId },
        select: { avatarKey: true },
      });
      if (existing) {
        await tx.userProfile.update({ where: { userId: actor.userId }, data: { avatarKey: null } });
      }
      return existing?.avatarKey ?? null;
    });
    if (oldKey && isUuid(oldKey)) {
      await this.db.avatarAsset.deleteMany({ where: { id: oldKey } }).catch(() => undefined);
    }
    return { deleted: true };
  }

  async getAvatar(input: { avatarId?: unknown }): Promise<{ contentType: string; data: Uint8Array }> {
    const rawId = typeof input.avatarId === 'string' ? input.avatarId.trim().toLowerCase() : '';
    if (!isUuid(rawId)) {
      throw GrpcAppError.notFound('Avatar not found.');
    }
    const asset = await this.db.avatarAsset.findUnique({
      where: { id: rawId },
      select: { contentType: true, data: true },
    });
    if (!asset || !ALLOWED_AVATAR_TYPES.has(asset.contentType)) {
      throw GrpcAppError.notFound('Avatar not found.');
    }
    return {
      contentType: asset.contentType,
      data: asset.data,
    };
  }
}
