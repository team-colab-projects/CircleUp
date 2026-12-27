import { createClient } from '@connectrpc/connect';
import { createGrpcWebTransport } from '@connectrpc/connect-web';
import { IdentityService } from '@circleup/generated/web/identity/v1/identity_pb';
import { EmailVerificationService } from '@circleup/generated/web/identity/v1/verification_pb';
import { BrowserSessionService } from '@circleup/generated/web/gateway/v1/browser_session_pb';
import { NotificationsService } from '@circleup/generated/web/notifications/v1/notifications_pb';
import { AdminService } from '@circleup/generated/web/admin/v1/admin_pb';
import { ModerationQueueService } from '@circleup/generated/web/admin/v1/moderation_pb';
import { GroupsService } from '@circleup/generated/web/groups/v1/groups_pb';
import { RulesService } from '@circleup/generated/web/rules/v1/rules_pb';
import { LocationService } from '@circleup/generated/web/location/v1/location_pb';
import { CallsService } from '@circleup/generated/web/calls/v1/calls_pb';
import { GuardianService } from '@circleup/generated/web/guardian/v1/guardian_pb';
import { MediaService } from '@circleup/generated/web/media/v1/media_pb';

function isLocalHost(host: string): boolean {
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    /^192\.168\.\d+\.\d+$/.test(host) ||
    /^10\.\d+\.\d+\.\d+$/.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
  );
}

function resolveGrpcBaseUrl(): string {
  const configured = process.env.NEXT_PUBLIC_GRPC_URL ?? 'http://localhost:3000';
  if (typeof window === 'undefined') return configured;
  try {
    const target = new URL(configured);
    const pageHost = window.location.hostname;
    // Keep browser requests same-site on local/LAN dev so SameSite=Lax auth cookies are sent
    // whether the app is opened via localhost or the machine's LAN IP.
    if (pageHost && target.hostname !== pageHost && isLocalHost(target.hostname) && isLocalHost(pageHost)) {
      target.hostname = pageHost;
      return target.origin;
    }
    return configured;
  } catch {
    return configured;
  }
}

export const gatewayBaseUrl = resolveGrpcBaseUrl();

export const transport = createGrpcWebTransport({
  baseUrl: gatewayBaseUrl,
  fetch: (input, init) => globalThis.fetch(input, { ...init, credentials: 'include' }),
});
export const identityClient = createClient(IdentityService, transport);
export const verificationClient = createClient(EmailVerificationService, transport);
export const browserSessionClient = createClient(BrowserSessionService, transport);
export const notificationsClient = createClient(NotificationsService, transport);
export const reportClient = createClient(AdminService, transport);
export const blockClient = createClient(ModerationQueueService, transport);
export const groupsClient = createClient(GroupsService, transport);
export const rulesClient = createClient(RulesService, transport);
export const locationClient = createClient(LocationService, transport);
export const callsClient = createClient(CallsService, transport);
export const guardianClient = createClient(GuardianService, transport);
export const mediaClient = createClient(MediaService, transport);
