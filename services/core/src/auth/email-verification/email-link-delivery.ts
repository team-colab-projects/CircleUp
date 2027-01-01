import { Logger } from '@nestjs/common';
import { status } from '@grpc/grpc-js';
import { createHash, randomBytes } from 'node:crypto';
import { firstValueFrom, type Observable } from 'rxjs';
import { extractGrpcErrorCode } from '@circleup/common';

export const EMAIL_TOKEN_LIFETIME_MS = 30 * 60_000;
export const EMAIL_REQUEST_COOLDOWN_MS = 60_000;
export const EMAIL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const EMAIL_ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const NON_RETRYABLE_DELIVERY_CODES = new Set<number>([
  status.FAILED_PRECONDITION,
  status.INVALID_ARGUMENT,
  status.PERMISSION_DENIED,
  status.UNAUTHENTICATED,
]);

export interface EmailLinkDeliveryOptions {
  maxAttempts?: number;
  retryDelayMs?: number;
  deadlineMs?: number;
}

export function hashEmailToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateEmailToken(): string {
  return randomBytes(32).toString('base64url');
}

export function buildActionLink(envValue: string | undefined, fallbackUrl: string, token: string): string {
  const link = new URL(envValue?.trim() || fallbackUrl);
  if (link.protocol !== 'http:' && link.protocol !== 'https:') {
    throw new Error('Invalid action link protocol.');
  }
  link.searchParams.set('token', token);
  return link.toString();
}

function isRetryableDeliveryFailure(error: unknown): boolean {
  if (error instanceof Error && error.message === 'Email was not sent') {
    return true;
  }
  const code = extractGrpcErrorCode(error);
  return !NON_RETRYABLE_DELIVERY_CODES.has(code);
}

/**
 * Sends a single verification/reset email over gRPC with bounded retry for transient
 * transport or SMTP failures while failing fast on configuration/validation errors.
 */
export async function deliverEmailLinkWithRetry(
  sendAttempt: (deadline: Date) => Observable<{ sent: boolean }>,
  logger: Logger,
  label: string,
  options: EmailLinkDeliveryOptions = {},
): Promise<boolean> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 2);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 200);
  const deadlineMs = Math.max(100, options.deadlineMs ?? 12_000);

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await firstValueFrom(sendAttempt(new Date(Date.now() + deadlineMs)));
      if (!result.sent) {
        throw new Error('Email was not sent');
      }
      return true;
    } catch (error) {
      if (attempt < maxAttempts && isRetryableDeliveryFailure(error)) {
        logger.warn(`${label} delivery attempt ${attempt} failed; retrying once`);
        if (retryDelayMs > 0) {
          await new Promise(resolve => setTimeout(resolve, retryDelayMs));
        }
        continue;
      }
      logger.warn(`${label} could not be delivered`);
      return false;
    }
  }
  return false;
}
