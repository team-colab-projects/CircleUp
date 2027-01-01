import { GoogleAuth } from 'google-auth-library';
import type { PushSendResult } from './browser-push.transport';

export const FCM_TRANSPORT = Symbol('CIRCLEUP_FCM_TRANSPORT');

export interface FcmSendMessage {
  token: string;
  title: string;
  body: string;
  data: Record<string, string>;
  expiresAt?: number;
}

export class FcmHttpV1Transport {
  private readonly auth = new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/firebase.messaging'] });

  constructor(private readonly projectId: string) {}

  async send(message: FcmSendMessage): Promise<PushSendResult> {
    const accessToken = await this.auth.getAccessToken();
    if (!accessToken) throw new Error('Firebase application credentials are unavailable.');
    const now = Math.floor(Date.now() / 1000);
    const ttl = message.expiresAt === undefined ? 3600 : message.expiresAt - now;
    if (ttl <= 0) return { ok: false, errorCode: 'UNKNOWN' };
    const { token, title, body, data } = message;
    const url = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/messages:send`;
    const response = await fetch(url, {
      method: 'POST',
      signal: AbortSignal.timeout(8000),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${accessToken}`,
      },
      body: JSON.stringify({
        message: {
          token,
          data: { body: JSON.stringify(data), channelId: 'circleup-updates' },
          notification: { title, body },
          android: {
            ttl: `${ttl}s`, priority: 'HIGH',
            notification: { icon: 'notification_icon', tag: data.notificationId, channel_id: 'circleup-updates' },
          },
        },
      }),
    });

    if (response.ok) return { ok: true };

    const failure = await response.json().catch(() => null) as {
      error?: { details?: Array<{ errorCode?: string }> };
    } | null;
    if (failure?.error?.details?.some(detail => detail.errorCode === 'UNREGISTERED')) {
      return { ok: false, errorCode: 'UNREGISTERED' };
    }
    if (response.status === 400) {
      return { ok: false, errorCode: 'INVALID_ARGUMENT' };
    }
    if (response.status >= 500 || response.status === 429 || response.status === 408) {
      const retryAfter = response.headers.get('retry-after');
      const retryAfterMs = !retryAfter ? 0 : /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
      return {
        ok: false, errorCode: 'UNAVAILABLE',
        retryAfterMs: Math.max(response.status === 429 ? 60_000 : 0, retryAfterMs || 0),
      };
    }
    return { ok: false, errorCode: 'UNKNOWN' };
  }
}
