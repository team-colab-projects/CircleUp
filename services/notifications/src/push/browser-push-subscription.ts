import { GrpcAppError } from '@circleup/common';

export function isBrowserPushEndpoint(endpoint: string): boolean {
  if (endpoint.length > 2048 || !/^[\x21-\x7e]+$/.test(endpoint)) return false;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash ||
        url.href !== endpoint || url.pathname === '/') return false;
    const { hostname } = url;
    return hostname === 'fcm.googleapis.com' ||
      hostname === 'updates.push.services.mozilla.com' ||
      hostname === 'web.push.apple.com' ||
      hostname.endsWith('.notify.windows.com');
  } catch {
    return false;
  }
}

export function parseBrowserPushSubscription(value: unknown, requestId: string) {
  const raw = value as Record<string, unknown> | undefined;
  const { endpoint, p256dh, auth } = raw ?? {};
  if (typeof endpoint !== 'string' || !isBrowserPushEndpoint(endpoint)) {
    throw GrpcAppError.invalidArgument('A supported browser push endpoint is required.', requestId);
  }
  if (typeof p256dh !== 'string' || !/^[\w-]{87}$/.test(p256dh) || Buffer.from(p256dh, 'base64url')[0] !== 4 ||
      typeof auth !== 'string' || !/^[\w-]{22}$/.test(auth)) {
    throw GrpcAppError.invalidArgument('Valid browser push subscription keys are required.', requestId);
  }
  return { endpoint, p256dh, auth };
}
