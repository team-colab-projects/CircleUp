import { useEffect, useRef, useState } from 'react';
import { Modal, SafeAreaView, StyleSheet, Text, View } from 'react-native';
import { CallStatus, type CallType } from '@circleup/generated/web/calls/v1/calls_pb';
import { DiscordIconButton } from '../../components/discord-ui';
import { callsClient } from '../auth/grpc';
import { mobileColors } from '../mobile-styles';
import { CallsScreen, type MobileIncomingCall } from './calls-screen';
import { IncomingCallModal } from './incoming-call-modal';

export type DirectCallTarget = { peerId: string; peerName: string; type: CallType; callId?: string };

export function DirectCallLayer({
  accessToken, userId, friends, enabled, groupCallActive, target, pushedIncoming, onConfirm, onOpen, onClose,
}: {
  accessToken: string;
  userId: string;
  friends: ReadonlyArray<{ userId: string; displayName: string }>;
  enabled: boolean;
  groupCallActive: boolean;
  target?: DirectCallTarget;
  pushedIncoming?: MobileIncomingCall;
  onConfirm: (call: MobileIncomingCall) => Promise<boolean>;
  onOpen: (call: DirectCallTarget) => void;
  onClose: () => void;
}) {
  const [incoming, setIncoming] = useState<MobileIncomingCall>();
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);

  const callFriends = useRef(friends);
  callFriends.current = friends;
  const hasFriends = friends.length > 0;

  useEffect(() => {
    if (!enabled || !userId || target || groupCallActive || !hasFriends) {
      setIncoming(undefined);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const result = await callsClient.listCalls({ directOnly: true, page: { limit: 25 } }, {
          headers: { Authorization: `Bearer ${accessToken}` }, signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const call = result.calls.find(item => item.status === CallStatus.PENDING && item.directRecipientId === userId &&
          !dismissed.includes(item.callId) && callFriends.current.some(friend => friend.userId === item.createdById));
        const caller = call && callFriends.current.find(friend => friend.userId === call.createdById);
        setIncoming(call && caller ? {
          callId: call.callId, groupId: '', peerId: caller.userId, callerLabel: caller.displayName, type: call.type,
        } : undefined);
      } catch {
        if (!controller.signal.aborted) setIncoming(undefined);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void poll(), 3000);
      }
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [accessToken, userId, hasFriends, enabled, target, groupCallActive, dismissed]);

  function hide(call: MobileIncomingCall) {
    setDismissed(previous => [...previous.slice(-31), call.callId]);
    setIncoming(undefined);
  }

  if (target) {
    const canClose = !active && !busy;
    return (
      <Modal visible presentationStyle="fullScreen" onRequestClose={() => { if (canClose) onClose(); }}>
        <SafeAreaView style={s.safe}>
          {canClose && <View style={s.header}>
            <DiscordIconButton name="arrow-left" label="Back to the conversation" onPress={onClose} />
            <Text style={s.back}>Back to conversation</Text>
          </View>}
          <CallsScreen key={target.peerId} accessToken={accessToken} peerId={target.peerId}
            groupName={target.peerName} currentUserId={userId} featureEnabled={enabled}
            onActiveChange={setActive} onBusyChange={setBusy}
            autoStartCallType={target.callId ? undefined : target.type}
            autoJoinCallId={target.callId} autoJoinCallType={target.type} />
        </SafeAreaView>
      </Modal>
    );
  }

  const offered = pushedIncoming && !dismissed.includes(pushedIncoming.callId) ? pushedIncoming : incoming;
  return <IncomingCallModal call={enabled && !groupCallActive ? offered : undefined}
    onAccept={async call => {
      if (!call.peerId) return;
      hide(call);
      if (!await onConfirm(call)) return;
      onOpen({ peerId: call.peerId, peerName: call.callerLabel, type: call.type, callId: call.callId });
    }}
    onDecline={call => {
      hide(call);
      void callsClient.endCall({ callId: call.callId }, {
        headers: { Authorization: `Bearer ${accessToken}` },
      }).catch(() => undefined);
    }} />;
}

const s = StyleSheet.create({
  safe: { flex: 1, backgroundColor: mobileColors.rail },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 8 },
  back: { color: mobileColors.body, fontWeight: '600' },
});
