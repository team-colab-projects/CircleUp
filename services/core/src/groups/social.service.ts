import { Inject, Injectable, Logger } from '@nestjs/common';
import { GrpcAppError, type ActorContext } from '@circleup/common';
import { PrismaClient, Prisma } from '../../generated/prisma';
import { parseUuid } from './groups.types';
import { enqueueChatNotification } from './chat-notification-outbox';
import { publishChatEvent } from './chat-events';

type Input = Record<string, unknown>;
const DM_PAGE_SIZE = 50;

function pairKey(a: string, b: string): string {
  return a < b ? `${a}:${b}` : `${b}:${a}`;
}

@Injectable()
export class SocialService {
  private readonly logger = new Logger(SocialService.name);

  constructor(@Inject(PrismaClient) private readonly db: PrismaClient) {}

  private async blockedSet(tx: Prisma.TransactionClient, userId: string): Promise<Set<string>> {
    const rows = await tx.userBlock.findMany({
      where: { OR: [{ blockerId: userId }, { blockedUserId: userId }] },
      select: { blockerId: true, blockedUserId: true },
    });
    return new Set(rows.map(r => (r.blockerId === userId ? r.blockedUserId : r.blockerId)));
  }

  private async assertAcceptedFriend(tx: Prisma.TransactionClient, userId: string, peerId: string, requestId?: string) {
    if (userId === peerId) {
      throw GrpcAppError.invalidArgument('You cannot message yourself.', requestId);
    }
    const blocked = await this.blockedSet(tx, userId);
    if (blocked.has(peerId)) {
      throw GrpcAppError.permissionDenied('Direct messages are unavailable for this user.', requestId);
    }
    const rel = await tx.friendship.findFirst({
      where: {
        status: 'ACCEPTED',
        OR: [
          { requesterId: userId, addresseeId: peerId },
          { requesterId: peerId, addresseeId: userId },
        ],
      },
      select: { id: true },
    });
    if (!rel) {
      throw GrpcAppError.permissionDenied('Add this member as a friend to send direct messages.', requestId);
    }
    return rel.id;
  }

  async getDirectConversation(input: Input, actor: ActorContext) {
    const peerId = parseUuid(input.peerId, 'peerId', actor.requestId);
    return this.db.$transaction(async tx => ({
      conversationId: await this.assertAcceptedFriend(tx, actor.userId, peerId, actor.requestId),
    }));
  }

  async sendFriendRequest(input: Input, actor: ActorContext) {
    const rawUserId = typeof input.userId === 'string' ? input.userId.trim() : '';
    const rawEmail = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
    if (!rawUserId && !rawEmail) {
      throw GrpcAppError.invalidArgument('Provide a user ID or email address.', actor.requestId);
    }
    const targetId = rawUserId ? parseUuid(rawUserId, 'userId', actor.requestId) : undefined;

    return this.db.$transaction(async tx => {
      const target = await tx.user.findFirst({
        where: targetId ? { id: targetId } : { email: rawEmail },
        select: {
          id: true,
          status: true,
          profile: { select: { displayName: true } },
        },
      });
      if (!target || target.status === 'DELETED' || target.status === 'SUSPENDED') {
        throw GrpcAppError.notFound('User not found.', actor.requestId);
      }
      if (target.id === actor.userId) {
        throw GrpcAppError.invalidArgument('You cannot send a friend request to yourself.', actor.requestId);
      }
      const blocked = await this.blockedSet(tx, actor.userId);
      if (blocked.has(target.id)) {
        throw GrpcAppError.permissionDenied('Cannot send a friend request to this user.', actor.requestId);
      }

      const displayName = target.profile?.displayName || 'CircleUp user';
      const existing = await tx.friendship.findFirst({
        where: {
          OR: [
            { requesterId: actor.userId, addresseeId: target.id },
            { requesterId: target.id, addresseeId: actor.userId },
          ],
        },
      });

      if (existing) {
        if (existing.status === 'ACCEPTED') {
          return { requestId: existing.id, status: 'accepted', displayName };
        }
        if (existing.addresseeId === actor.userId) {
          const accepted = await tx.friendship.update({
            where: { id: existing.id },
            data: { status: 'ACCEPTED' },
          });
          return { requestId: accepted.id, status: 'accepted', displayName };
        }
        return { requestId: existing.id, status: 'pending', displayName };
      }

      const created = await tx.friendship.create({
        data: {
          requesterId: actor.userId,
          addresseeId: target.id,
          status: 'PENDING',
        },
      });
      return { requestId: created.id, status: 'pending', displayName };
    });
  }

  async respondFriendRequest(input: Input, actor: ActorContext) {
    const requestId = parseUuid(input.requestId, 'requestId', actor.requestId);
    const accept = Boolean(input.accept);

    return this.db.$transaction(async tx => {
      const row = await tx.friendship.findUnique({
        where: { id: requestId },
        include: { requester: { select: { profile: { select: { displayName: true } } } } },
      });
      if (!row || row.addresseeId !== actor.userId || row.status !== 'PENDING') {
        throw GrpcAppError.notFound('Friend request not found.', actor.requestId);
      }
      const displayName = row.requester.profile?.displayName || 'CircleUp user';
      if (!accept) {
        await tx.friendship.delete({ where: { id: requestId } });
        return { requestId, status: 'declined', displayName };
      }
      const blocked = await this.blockedSet(tx, actor.userId);
      if (blocked.has(row.requesterId)) {
        throw GrpcAppError.permissionDenied('Cannot accept request from a blocked user.', actor.requestId);
      }
      await tx.friendship.update({ where: { id: requestId }, data: { status: 'ACCEPTED' } });
      return { requestId, status: 'accepted', displayName };
    });
  }

  async cancelFriendRequest(input: Input, actor: ActorContext) {
    const requestId = parseUuid(input.requestId, 'requestId', actor.requestId);
    return this.db.$transaction(async tx => {
      const row = await tx.friendship.findUnique({ where: { id: requestId } });
      if (!row || (row.requesterId !== actor.userId && row.addresseeId !== actor.userId)) {
        throw GrpcAppError.notFound('Friend request not found.', actor.requestId);
      }
      await tx.friendship.delete({ where: { id: requestId } });
      return { requestId, status: 'cancelled', displayName: '' };
    });
  }

  async listSocialOverview(actor: ActorContext) {
    const { friends, incoming, outgoing, pairKeys } = await this.db.$transaction(async tx => {
      const blocked = await this.blockedSet(tx, actor.userId);
      const rows = await tx.friendship.findMany({
        where: {
          OR: [{ requesterId: actor.userId }, { addresseeId: actor.userId }],
        },
        include: {
          requester: { select: { id: true, profile: { select: { displayName: true, avatarKey: true, avatarColor: true } } } },
          addressee: { select: { id: true, profile: { select: { displayName: true, avatarKey: true, avatarColor: true } } } },
        },
        orderBy: { updatedAt: 'desc' },
      });

      const friends: Array<{
        friendshipId: string;
        userId: string;
        displayName: string;
        status: string;
        lastMessage: string;
        lastMessageAt: string;
        lastSenderId: string;
        createdAt: string;
        avatarKey: string;
        avatarColor: string;
      }> = [];
      const incoming: typeof friends = [];
      const outgoing: typeof friends = [];
      const pairKeys: string[] = [];

      for (const row of rows) {
        const isRequester = row.requesterId === actor.userId;
        const peer = isRequester ? row.addressee : row.requester;
        if (blocked.has(peer.id)) continue;
        const entry = {
          friendshipId: row.id,
          userId: peer.id,
          displayName: peer.profile?.displayName || 'CircleUp user',
          status: row.status.toLowerCase(),
          lastMessage: '',
          lastMessageAt: '',
          lastSenderId: '',
          createdAt: row.createdAt.toISOString(),
          avatarKey: peer.profile?.avatarKey ?? '',
          avatarColor: peer.profile?.avatarColor ?? '',
        };
        if (row.status === 'ACCEPTED') {
          friends.push(entry);
          pairKeys.push(pairKey(actor.userId, peer.id));
        } else if (isRequester) {
          outgoing.push(entry);
        } else {
          incoming.push(entry);
        }
      }

      return { friends, incoming, outgoing, pairKeys };
    });

    try {
      if (pairKeys.length > 0) {
        const recent = await this.db.$queryRaw<Array<{
          pairKey: string; body: string; createdAt: Date; senderId: string;
        }>>`
          SELECT latest."pairKey", latest."body", latest."createdAt", latest."senderId"
          FROM unnest(ARRAY[${Prisma.join(pairKeys)}]::text[]) AS pairs("pairKey")
          CROSS JOIN LATERAL (
            SELECT "pairKey", "body", "createdAt", "senderId"
            FROM "DirectMessage"
            WHERE "pairKey" = pairs."pairKey" AND "deletedAt" IS NULL
            ORDER BY "sequence" DESC
            LIMIT 1
          ) AS latest
        `;
        const latestByPair = new Map(recent.map(m => [m.pairKey, m]));
        for (const f of friends) {
          const msg = latestByPair.get(pairKey(actor.userId, f.userId));
          if (msg) {
            f.lastMessage = msg.body;
            f.lastMessageAt = msg.createdAt.toISOString();
            f.lastSenderId = msg.senderId;
          }
        }
        friends.sort((a, b) => {
          const ta = a.lastMessageAt || a.createdAt;
          const tb = b.lastMessageAt || b.createdAt;
          return tb.localeCompare(ta);
        });
      }
    } catch {
      // A preview lookup failure must not hide the friendship or request lists.
      this.logger.warn(`Unable to load direct message previews for request ${actor.requestId}.`);
    }
    return { friends, incoming, outgoing };
  }

  async listDirectMessages(input: Input, actor: ActorContext) {
    const peerId = parseUuid(input.peerId, 'peerId', actor.requestId);
    const before = input.before ? parseUuid(input.before, 'before', actor.requestId) : undefined;
    const after = input.after ? parseUuid(input.after, 'after', actor.requestId) : undefined;
    if (before && after) {
      throw GrpcAppError.invalidArgument('Use either before or after cursor.', actor.requestId);
    }
    const key = pairKey(actor.userId, peerId);

    return this.db.$transaction(async tx => {
      await this.assertAcceptedFriend(tx, actor.userId, peerId, actor.requestId);
      const cursor = before
        ? await tx.directMessage.findFirst({ where: { pairKey: key, id: before } })
        : after
          ? await tx.directMessage.findFirst({ where: { pairKey: key, id: after } })
          : null;
      if ((before || after) && !cursor) {
        throw GrpcAppError.invalidArgument('Invalid history cursor.', actor.requestId);
      }
      const rows = after && cursor
        ? await tx.directMessage.findMany({
            where: { pairKey: key, deletedAt: null, sequence: { gt: cursor.sequence } },
            orderBy: { sequence: 'asc' },
            take: DM_PAGE_SIZE + 1,
            include: { sender: { select: { profile: { select: { displayName: true, avatarKey: true, avatarColor: true } } } } },
          })
        : await tx.directMessage.findMany({
            where: { pairKey: key, deletedAt: null, sequence: cursor ? { lt: cursor.sequence } : undefined },
            orderBy: { sequence: 'desc' },
            take: DM_PAGE_SIZE + 1,
            include: { sender: { select: { profile: { select: { displayName: true, avatarKey: true, avatarColor: true } } } } },
          });
      const page = after ? rows.slice(0, DM_PAGE_SIZE) : rows.slice(0, DM_PAGE_SIZE).reverse();
      const replyIds = page.flatMap(row => row.replyTo ? [row.replyTo] : []);
      const parents = replyIds.length ? await tx.directMessage.findMany({
        where: { pairKey: key, deletedAt: null, id: { in: replyIds } },
        select: { id: true, body: true },
      }) : [];
      const quotes = new Map(parents.map(row => [row.id, row.body]));
      return {
        more: rows.length > DM_PAGE_SIZE,
        messages: page.map(row => ({
          messageId: row.id,
          body: row.body,
          photoId: row.photoId ?? undefined,
          authorId: row.senderId,
          author: row.sender.profile?.displayName || 'CircleUp user',
          avatarKey: row.sender.profile?.avatarKey ?? '',
          avatarColor: row.sender.profile?.avatarColor ?? '',
          createdAt: row.createdAt.toISOString(),
          edited: Boolean(row.editedAt),
          mine: row.senderId === actor.userId,
          canDelete: row.senderId === actor.userId,
          replyTo: row.replyTo ?? '',
          quote: quotes.get(row.replyTo ?? '') ?? '',
        })),
      };
    }, { isolationLevel: 'RepeatableRead' });
  }

  async sendDirectMessage(input: Input, actor: ActorContext) {
    const peerId = parseUuid(input.peerId, 'peerId', actor.requestId);
    const messageId = parseUuid(input.messageId, 'messageId', actor.requestId);
    const photoId = input.photoId == null ? undefined : parseUuid(input.photoId, 'photoId', actor.requestId);
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    if ((!body && !photoId) || body.length > 2000 || body.includes('\0')) {
      throw GrpcAppError.invalidArgument('Enter 1–2000 characters.', actor.requestId);
    }
    const key = pairKey(actor.userId, peerId);

    const result = await this.db.$transaction(async tx => {
      await this.assertAcceptedFriend(tx, actor.userId, peerId, actor.requestId);
      const existing = await tx.directMessage.findUnique({ where: { id: messageId } });
      const replyTo = input.replyTo ? parseUuid(input.replyTo, 'replyTo', actor.requestId) : null;
      if (!existing && replyTo && !await tx.directMessage.findFirst({
        where: { id: replyTo, pairKey: key, deletedAt: null },
      })) {
        throw GrpcAppError.invalidArgument('The message you are replying to is unavailable.', actor.requestId);
      }
      const inserted = await tx.directMessage.createMany({
        data: [{ id: messageId, pairKey: key, senderId: actor.userId, recipientId: peerId, body: body || 'Photo', photoId, replyTo }],
        skipDuplicates: true,
      });
      const saved = await tx.directMessage.findUnique({ where: { id: messageId } });
      if (saved?.pairKey !== key || saved.senderId !== actor.userId || (saved.photoId ?? undefined) !== photoId || (saved.replyTo ?? null) !== replyTo) {
        throw GrpcAppError.invalidArgument('Message ID unavailable.', actor.requestId);
      }
      if (inserted.count) {
        await enqueueChatNotification(tx, { preview: saved.body, messageId, senderId: actor.userId, recipientIds: [peerId] }, actor);
      }
      return { messageId, emitted: inserted.count > 0 };
    });
    if (result.emitted) {
      publishChatEvent({ kind: 'direct', action: 'saved', conversationId: key, messageId });
    }
    return { messageId: result.messageId };
  }

  async updateDirectMessage(input: Input, actor: ActorContext, remove: boolean) {
    const peerId = parseUuid(input.peerId, 'peerId', actor.requestId);
    const messageId = parseUuid(input.messageId, 'messageId', actor.requestId);
    const body = typeof input.body === 'string' ? input.body.trim() : '';
    if (!remove && (!body || body.length > 2000 || body.includes('\0'))) {
      throw GrpcAppError.invalidArgument('Enter 1–2000 characters.', actor.requestId);
    }
    const key = pairKey(actor.userId, peerId);

    const emitted = await this.db.$transaction(async tx => {
      await this.assertAcceptedFriend(tx, actor.userId, peerId, actor.requestId);
      const where = { id: messageId, pairKey: key, senderId: actor.userId };
      const updated = await tx.directMessage.updateMany({
        where: { ...where, deletedAt: null },
        data: remove ? { deletedAt: new Date(), body: '' } : { body, editedAt: new Date() },
      });
      if (!updated.count && !(remove && await tx.directMessage.findFirst({ where }))) {
        throw GrpcAppError.permissionDenied('Message unavailable.', actor.requestId);
      }
      return updated.count > 0;
    });
    if (emitted) {
      publishChatEvent({ kind: 'direct', action: remove ? 'deleted' : 'updated', conversationId: key, messageId });
    }
    return {};
  }
}
