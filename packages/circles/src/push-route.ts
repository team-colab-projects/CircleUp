import { CallStatus, type CallSummary } from '@circleup/generated/web/calls/v1/calls_pb';

export type PushRoute =
  | { kind: 'direct'; peerId: string }
  | { kind: 'group'; groupId: string }
  | { kind: 'call'; callId: string; conversationId: string; expiresAt: number };

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const isId = (value: unknown): value is string => typeof value === 'string' && uuid.test(value);

export function readPushRoute(raw: unknown, userId: string): PushRoute | undefined {
  if (!userId || !raw || typeof raw !== 'object') return;
  const data = raw as Record<string, unknown>;
  if (data.recipientId !== userId) return;
  if (data.templateKey === 'call.incoming' && isId(data.callId) && isId(data.conversationId)) {
    const expiresAt = Number(data.expiresAt);
    if (Number.isSafeInteger(expiresAt) && expiresAt > 0) {
      return { kind: 'call', callId: data.callId, conversationId: data.conversationId, expiresAt };
    }
  }
  if (data.templateKey === 'chat.message.saved') {
    if (isId(data.peerId)) return { kind: 'direct', peerId: data.peerId };
    if (isId(data.groupId)) return { kind: 'group', groupId: data.groupId };
  }
}

export function isRingingPush(
  call: CallSummary | undefined,
  route: Extract<PushRoute, { kind: 'call' }>,
  userId: string,
): call is CallSummary {
  if (route.expiresAt * 1000 <= Date.now() || call?.callId !== route.callId ||
      call.groupId !== route.conversationId || call.createdById === userId) return false;
  return call.directRecipientId
    ? call.directRecipientId === userId && call.status === CallStatus.PENDING
    : call.status === CallStatus.PENDING || call.status === CallStatus.ACTIVE;
}
