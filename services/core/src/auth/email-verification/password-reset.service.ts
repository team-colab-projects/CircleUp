import { Inject, Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ClientGrpc, RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import { Observable } from 'rxjs';
import { PrismaClient } from '../../../generated/prisma';
import { hashPassword, isValidPassword } from '../password';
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
import { VERIFICATION_EMAIL_GRPC } from './verification.service';

interface PasswordResetEmailClient {
  sendPasswordResetEmail(
    request: { email: string; resetUrl: string },
    options: { deadline: Date },
  ): Observable<{ sent: boolean }>;
}

/**
 * Handles forgot-password requests and single-use password reset token consumption.
 * Mirrors email verification anti-enumeration, cooldown, and lock-ordering guarantees,
 * and revokes all active refresh sessions when a password reset completes.
 */
@Injectable()
export class PasswordResetService implements OnModuleDestroy {
  private readonly logger = new Logger(PasswordResetService.name);

  constructor(
    @Inject(PrismaClient) private readonly db: PrismaClient,
    @Inject(VERIFICATION_EMAIL_GRPC) private readonly notifications: ClientGrpc,
    @Optional() @Inject('EMAIL_DELIVERY_OPTIONS') private readonly deliveryOptions?: EmailLinkDeliveryOptions,
  ) {}

  async onModuleDestroy() {
    await this.db.$disconnect();
  }

  async requestReset(email: unknown): Promise<{ accepted: boolean }> {
    if (typeof email !== 'string' || email.length > 254 || !EMAIL_ADDRESS_PATTERN.test(email.trim())) {
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'Enter a valid email address.' });
    }
    const normalized = email.trim().toLowerCase();
    const token = generateEmailToken();

    const issued = await this.db.$transaction(async tx => {
      // Serialize concurrent reset requests for the same active account.
      const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE email = ${normalized} AND status = 'ACTIVE' FOR UPDATE`;
      const user = rows[0];
      if (!user) return null;

      const now = new Date();
      const recent = await tx.verificationToken.findFirst({
        where: {
          userId: user.id,
          purpose: 'PASSWORD_RESET',
          usedAt: null,
          createdAt: { gt: new Date(now.getTime() - EMAIL_REQUEST_COOLDOWN_MS) },
        },
        select: { id: true },
      });
      if (recent) return null;

      const created = await tx.verificationToken.create({
        data: {
          userId: user.id,
          tokenHash: hashEmailToken(token),
          purpose: 'PASSWORD_RESET',
          expiresAt: new Date(now.getTime() + EMAIL_TOKEN_LIFETIME_MS),
        },
        select: { id: true },
      });
      return { id: created.id, userId: user.id };
    });

    if (issued) {
      let delivered = false;
      try {
        const resetUrl = buildActionLink(process.env.PASSWORD_RESET_URL, 'http://localhost:3001/reset-password', token);
        const client = this.notifications.getService<PasswordResetEmailClient>('VerificationEmailService');
        delivered = await deliverEmailLinkWithRetry(
          deadline => client.sendPasswordResetEmail({ email: normalized, resetUrl }, { deadline }),
          this.logger,
          'Password reset email',
          this.deliveryOptions,
        );
      } catch {
        this.logger.warn('Password reset email could not be delivered');
      }

      if (delivered) {
        await this.db.verificationToken.updateMany({
          where: { userId: issued.userId, purpose: 'PASSWORD_RESET', usedAt: null, id: { not: issued.id } },
          data: { usedAt: new Date() },
        });
      } else {
        await this.db.verificationToken.updateMany({
          where: { id: issued.id, usedAt: null },
          data: { usedAt: new Date() },
        });
      }
    }

    // Identical response for unknown, non-active, throttled, and active accounts avoids enumeration.
    return { accepted: true };
  }

  async resetPassword(token: unknown, newPassword: unknown): Promise<{ reset: boolean }> {
    if (typeof token !== 'string' || !EMAIL_TOKEN_PATTERN.test(token)) {
      throw this.invalidToken();
    }
    if (!isValidPassword(newPassword)) {
      throw new RpcException({
        code: status.INVALID_ARGUMENT,
        message: 'Password must contain at least 6 characters and at most 256 bytes.',
      });
    }

    // Compute scrypt hash outside the transaction to avoid holding row locks during CPU work.
    const passwordHash = await hashPassword(newPassword);

    return this.db.$transaction(async tx => {
      const now = new Date();
      const record = await tx.verificationToken.findUnique({
        where: { tokenHash: hashEmailToken(token) },
      });
      if (!record || record.purpose !== 'PASSWORD_RESET' || record.usedAt || record.expiresAt <= now) {
        throw this.invalidToken();
      }

      // Lock ordering matches issuance and session operations: User first, then tokens/sessions.
      const users = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "User" WHERE id = ${record.userId}::uuid AND status = 'ACTIVE' FOR UPDATE`;
      if (!users.length) {
        throw this.invalidToken();
      }

      const consumedAt = new Date();
      const consumed = await tx.verificationToken.updateMany({
        where: { id: record.id, purpose: 'PASSWORD_RESET', usedAt: null, expiresAt: { gt: consumedAt } },
        data: { usedAt: consumedAt },
      });
      if (consumed.count !== 1) {
        throw this.invalidToken();
      }

      await tx.verificationToken.updateMany({
        where: { userId: record.userId, purpose: 'PASSWORD_RESET', usedAt: null },
        data: { usedAt: consumedAt },
      });
      await tx.user.update({
        where: { id: record.userId },
        data: { passwordHash },
        select: { id: true },
      });
      // Revoke all active refresh sessions so compromised sessions cannot survive a reset.
      await tx.userSession.updateMany({
        where: { userId: record.userId, revokedAt: null },
        data: { revokedAt: consumedAt },
      });

      return { reset: true };
    });
  }

  private invalidToken(): RpcException {
    return new RpcException({
      code: status.INVALID_ARGUMENT,
      message: 'This password reset link is invalid or expired. Request a new link.',
    });
  }
}
