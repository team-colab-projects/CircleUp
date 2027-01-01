import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ClientGrpc, RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import { Observable } from 'rxjs';
import { PrismaClient } from '../../../generated/prisma';
import {
  EMAIL_ADDRESS_PATTERN,
  EMAIL_REQUEST_COOLDOWN_MS,
  EMAIL_TOKEN_LIFETIME_MS,
  EMAIL_TOKEN_PATTERN,
  buildActionLink,
  deliverEmailLinkWithRetry,
  generateEmailToken,
  hashEmailToken,
  type EmailLinkDeliveryOptions,
} from './email-link-delivery';

export const VERIFICATION_EMAIL_GRPC = 'VERIFICATION_EMAIL_GRPC';

interface VerificationEmailClient {
  sendVerificationEmail(request: { email: string; verificationUrl: string }, options: { deadline: Date }): Observable<{ sent: boolean }>;
}

@Injectable()
export class VerificationService implements OnModuleDestroy {
  private readonly logger = new Logger(VerificationService.name);
  constructor(
    @Inject(PrismaClient) private readonly db: PrismaClient,
    @Inject(VERIFICATION_EMAIL_GRPC) private readonly notifications: ClientGrpc,
    @Optional() @Inject('EMAIL_DELIVERY_OPTIONS') private readonly deliveryOptions?: EmailLinkDeliveryOptions,
  ) {}

  async onModuleDestroy() { await this.db.$disconnect(); }

  async request(email: unknown) {
    if (typeof email !== 'string' || email.length > 254 || !EMAIL_ADDRESS_PATTERN.test(email.trim())) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'Enter a valid email address.' });
    }
    const normalized = email.trim().toLowerCase();
    const token = generateEmailToken();
    const issued = await this.db.$transaction(async tx => {
      // Serialize requests for the same pending account, including concurrent resends.
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE email = ${normalized} AND status = 'PENDING' FOR UPDATE`;
      const user = rows[0];
      if (!user) return null;
      const now = new Date();
      const recent = await tx.verificationToken.findFirst({ where: { userId: user.id, purpose: 'EMAIL', usedAt: null, createdAt: { gt: new Date(now.getTime() - EMAIL_REQUEST_COOLDOWN_MS) } } });
      if (recent) return null;
      const created = await tx.verificationToken.create({ data: { userId: user.id, tokenHash: hashEmailToken(token), purpose: 'EMAIL', expiresAt: new Date(now.getTime() + EMAIL_TOKEN_LIFETIME_MS) }, select: { id: true } });
      return { id: created.id, userId: user.id };
    });

    if (issued) {
      let delivered = false;
      try {
        const verificationUrl = buildActionLink(process.env.EMAIL_VERIFICATION_URL, 'http://localhost:3001/verify-email', token);
        const client = this.notifications.getService<VerificationEmailClient>('VerificationEmailService');
        delivered = await deliverEmailLinkWithRetry(
          deadline => client.sendVerificationEmail({ email: normalized, verificationUrl }, { deadline }),
          this.logger,
          'Verification email',
          this.deliveryOptions,
        );
      } catch {
        this.logger.warn('Verification email could not be delivered');
      }

      if (delivered) {
        // Retire prior unused links only after the replacement email has been accepted for delivery.
        await this.db.verificationToken.updateMany({
          where: { userId: issued.userId, purpose: 'EMAIL', usedAt: null, id: { not: issued.id } },
          data: { usedAt: new Date() },
        });
      } else {
        // Invalidate the undelivered token so immediate manual retries do not hit the 60s cooldown.
        await this.db.verificationToken.updateMany({
          where: { id: issued.id, usedAt: null },
          data: { usedAt: new Date() },
        });
      }
    }
    // The same response for unknown, active, throttled and pending addresses avoids enumeration.
    return { accepted: true };
  }

  async verify(token: unknown) {
    if (typeof token !== 'string' || !EMAIL_TOKEN_PATTERN.test(token)) throw this.invalidToken();
    return this.db.$transaction(async tx => {
      const now = new Date();
      const record = await tx.verificationToken.findUnique({ where: { tokenHash: hashEmailToken(token) } });
      if (!record || record.purpose !== 'EMAIL' || record.usedAt || record.expiresAt <= now) throw this.invalidToken();
      // Lock order matches issuance: user first, then verification token.
      const users = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE id = ${record.userId}::uuid AND status = 'PENDING' FOR UPDATE`;
      if (!users.length) throw this.invalidToken();
      const consumedAt = new Date();
      const consumed = await tx.verificationToken.updateMany({ where: { id: record.id, usedAt: null, expiresAt: { gt: consumedAt } }, data: { usedAt: consumedAt } });
      if (consumed.count !== 1) throw this.invalidToken();
      const user = await tx.user.update({ where: { id: record.userId }, data: { status: 'ACTIVE' }, select: { id: true, status: true } });
      return { userId: user.id, accountStatus: user.status };
    });
  }

  private invalidToken() { return new RpcException({ code: status.INVALID_ARGUMENT, message: 'This verification link is invalid or expired. Request a new link.' }); }
}
