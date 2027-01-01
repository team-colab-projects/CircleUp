import { Logger } from '@nestjs/common';
import webPush from 'web-push';
import { isBrowserPushEndpoint } from './browser-push-subscription';

export const PUSH_TRANSPORT = Symbol('CIRCLEUP_PUSH_TRANSPORT');

export interface PushMessage {
  subscription: webPush.PushSubscription;
  title: string;
  body: string;
  data: Record<string, string>;
  expiresAt?: number;
}

export interface PushSendResult {
  ok: boolean;
  errorCode?: 'UNREGISTERED' | 'INVALID_ARGUMENT' | 'UNAVAILABLE' | 'UNKNOWN';
  retryAfterMs?: number;
}

export interface PushTransport {
  send(message: PushMessage): Promise<PushSendResult>;
}

export class MockPushTransport implements PushTransport {
  private readonly logger = new Logger(MockPushTransport.name);

  async send(message: PushMessage): Promise<PushSendResult> {
    this.logger.debug(`Mock accepted notification ${message.data.notificationId}.`);
    return { ok: true };
  }
}

export class BrowserPushTransport implements PushTransport {
  constructor(private readonly vapidDetails: NonNullable<webPush.RequestOptions['vapidDetails']>) {
    // Validate the configuration at startup, without logging key material.
    const { subject, publicKey, privateKey } = vapidDetails;
    webPush.getVapidHeaders('https://web.push.apple.com', subject, publicKey, privateKey, 'aes128gcm');
  }

  async send({ subscription, title, body, data, expiresAt }: PushMessage): Promise<PushSendResult> {
    const ttl = expiresAt === undefined ? 3600 : expiresAt - Math.floor(Date.now() / 1000);
    if (ttl <= 0 || !isBrowserPushEndpoint(subscription.endpoint)) {
      return { ok: false, errorCode: 'INVALID_ARGUMENT' };
    }
    try {
      await webPush.sendNotification(subscription, JSON.stringify({ data: { ...data, title, body } }), {
        vapidDetails: this.vapidDetails,
        TTL: ttl,
        urgency: expiresAt === undefined ? 'normal' : 'high',
        timeout: 8000,
      });
      return { ok: true };
    } catch (error) {
      if (!(error instanceof webPush.WebPushError)) throw error;
      const { statusCode, headers } = error;
      if (statusCode === 404 || statusCode === 410) return { ok: false, errorCode: 'UNREGISTERED' };
      if (statusCode === 400) return { ok: false, errorCode: 'INVALID_ARGUMENT' };
      if (statusCode === 408 || statusCode === 429 || statusCode >= 500) {
        const header = headers['retry-after'];
        const retryAfter = typeof header === 'string' ? header : '';
        const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
        return {
          ok: false,
          errorCode: 'UNAVAILABLE',
          retryAfterMs: Math.max(statusCode === 429 ? 60_000 : 0, delay || 0),
        };
      }
      return { ok: false, errorCode: 'UNKNOWN' };
    }
  }
}
