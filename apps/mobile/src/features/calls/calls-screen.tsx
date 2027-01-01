import Feather from '@expo/vector-icons/Feather';
import {
  AudioSession,
  LiveKitRoom,
  VideoTrack,
  isTrackReference,
  useConnectionState,
  useLocalParticipant,
  useParticipants,
  useSpeakingParticipants,
  useTracks,
} from '@livekit/react-native';
import { ConnectionState, Track } from 'livekit-client';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  useWindowDimensions,
  Linking,
  PermissionsAndroid,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { requestRecordingPermissionsAsync } from 'expo-audio';
import * as ImagePicker from 'expo-image-picker';
import { ConnectError } from '@connectrpc/connect';
import {
  CallStatus,
  CallType,
  type CallSummary,
  type LiveKitConnection,
} from '@circleup/generated/web/calls/v1/calls_pb';
import { callsClient, groupsClient } from '../auth/grpc';
import { avatarColorFor, DiscordAvatar, DiscordIconButton } from '../../components/discord-ui';
import { mobileColors, sharedStyles as styles } from '../mobile-styles';

function requireConnection(connection?: LiveKitConnection): LiveKitConnection {
  if (!connection?.serverUrl || !connection.accessToken) {
    throw new Error('The call server did not return LiveKit connection details.');
  }
  return connection;
}

const audioCapture = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

function resolveLiveKitUrl(serverUrl?: string): string {
  if (!serverUrl) return '';
  // If backend returned localhost/127.0.0.1, rewrite to the gateway host IP so physical phones can reach LiveKit on LAN.
  const grpcUrl = process.env.EXPO_PUBLIC_GRPC_URL?.trim() ?? '';
  const match = grpcUrl.match(/^https?:\/\/([^/:]+)/i);
  const gatewayHost = match?.[1];
  if (gatewayHost && /^wss?:\/\/(localhost|127\.0\.0\.1)(?::|\/|$)/i.test(serverUrl)) {
    return serverUrl.replace(/^(wss?:\/\/)(localhost|127\.0\.0\.1)/i, `$1${gatewayHost}`);
  }
  return serverUrl;
}

function typeLabel(type: CallType): string {
  return type === CallType.VIDEO ? 'Video' : 'Voice';
}

type PermissionStateLabel = 'prompt' | 'granted' | 'denied';

export interface MobileVoiceMember {
  userId: string;
  displayName: string;
  isSelf: boolean;
  speaking: boolean;
  muted?: boolean;
  cameraOn?: boolean;
}

export interface MobileIncomingCall {
  callId: string;
  groupId: string;
  groupName?: string;
  peerId?: string;
  callerLabel: string;
  type: CallType;
}

interface ActiveCallView {
  callId: string;
  type: CallType;
  hostId?: string;
  startedAtMs: number;
  participants: CallSummary['participants'];
  status?: CallStatus;
}

function LiveKitStageContent({
  groupName,
  callType,
  timer,
  ringing,
  currentUserId,
  memberNames,
  fallbackParticipants,
  split,
  onSplitChange,
  pending,
  error,
  micEnabled,
  camEnabled,
  speakerOn,
  onToggleMic,
  onToggleCam,
  onToggleSpeaker,
  onHangUp,
  navigationButton,
  onRetryMic,
  onLiveMembersChange,
  permissionDenied,
  isGroupVoice,
}: {
  groupName: string;
  callType: CallType;
  timer: string;
  ringing?: boolean;
  currentUserId?: string;
  memberNames: Record<string, string>;
  fallbackParticipants: Array<{ id: string; name: string; isSelf: boolean }>;
  split: boolean;
  onSplitChange?: (split: boolean) => void;
  pending: boolean;
  error: string;
  micEnabled: boolean;
  camEnabled: boolean;
  speakerOn: boolean;
  onToggleMic: () => Promise<boolean>;
  onToggleCam: () => Promise<boolean>;
  onToggleSpeaker: () => void;
  onHangUp: () => void;
  navigationButton?: React.ReactNode;
  onRetryMic?: () => void;
  onLiveMembersChange?: (members: MobileVoiceMember[]) => void;
  permissionDenied: boolean;
  isGroupVoice: boolean;
}) {
  const { localParticipant } = useLocalParticipant();
  const connectionState = useConnectionState();
  const participants = useParticipants();
  const cameraTracks = useTracks([Track.Source.Camera], { onlySubscribed: false });

  useEffect(() => {
    if (!onLiveMembersChange) return;
    const mapped: MobileVoiceMember[] = participants.map(p => {
      const isSelf = Boolean(p.isLocal || (currentUserId && p.identity === currentUserId));
      const camPub = p.getTrackPublication(Track.Source.Camera);
      return {
        userId: p.identity || (isSelf ? currentUserId || 'self' : 'unknown'),
        displayName: memberNames[p.identity] || p.name || (isSelf ? 'You' : p.identity.slice(0, 8)),
        isSelf,
        speaking: p.isSpeaking,
        muted: isSelf ? !micEnabled : !p.isMicrophoneEnabled,
        cameraOn: isSelf ? camEnabled : Boolean(camPub && camPub.track && !camPub.isMuted),
      };
    });
    onLiveMembersChange(mapped);
  }, [camEnabled, currentUserId, memberNames, micEnabled, onLiveMembersChange, participants]);

  // Sync local mic/camera hardware with UI toggle buttons.
  const handleMicPress = async () => {
    const nextEnabled = await onToggleMic();
    try {
      await localParticipant.setMicrophoneEnabled(nextEnabled, audioCapture);
    } catch {
      // Permission or device error already surfaced by parent.
    }
  };

  const handleCamPress = async () => {
    const nextEnabled = await onToggleCam();
    try {
      await localParticipant.setCameraEnabled(nextEnabled);
    } catch {
      // Permission or device error already surfaced by parent.
    }
  };

  // Build participant tiles from LiveKit tracks + fallback DB participant list.
  const tiles = useMemo(() => {
    const byId = new Map<
      string,
      {
        id: string;
        name: string;
        isSelf: boolean;
        trackRef?: ReturnType<typeof useTracks>[number];
      }
    >();

    for (const p of fallbackParticipants) {
      byId.set(p.id, { id: p.id, name: p.name, isSelf: p.isSelf });
    }

    for (const ref of cameraTracks) {
      const id = ref.participant.identity;
      const isSelf = Boolean(ref.participant.isLocal || (currentUserId && id === currentUserId));
      const existing = byId.get(id);
      const name =
        existing?.name ||
        ref.participant.name ||
        memberNames[id] ||
        (isSelf ? 'You' : id.slice(0, 6));
      const hasVideo = isTrackReference(ref) && !ref.publication.isMuted;
      byId.set(id, {
        id,
        name,
        isSelf,
        trackRef: hasVideo ? ref : undefined,
      });
    }

    const list = Array.from(byId.values());
    if (!list.length) {
      list.push({
        id: currentUserId || 'self',
        name: (currentUserId && memberNames[currentUserId]) || 'You',
        isSelf: true,
      });
    }
    return list;
  }, [cameraTracks, currentUserId, fallbackParticipants, memberNames]);

  const speakers = useSpeakingParticipants();
  const { width, height } = useWindowDimensions();
  const portraitPair = !split && height > width && tiles.length === 2;
  const columns = split ? tiles.length : portraitPair ? 1 : width >= 700 ? 3 : 2;
  const rows = Array.from(
    { length: Math.ceil(tiles.length / columns) },
    (_, idx) => tiles.slice(idx * columns, (idx + 1) * columns),
  );

  const muted = !micEnabled;
  const controlButtons = (
    <View style={cs.controlsRow}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={muted ? 'Unmute' : 'Mute'}
        accessibilityState={{ selected: muted }}
        style={[cs.roundBtn, muted && cs.roundBtnActive]}
        onPress={() => void handleMicPress()}
      >
        <Feather
          name={muted ? 'mic-off' : 'mic'}
          size={20}
          color={muted ? mobileColors.rail : mobileColors.text}
        />
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={camEnabled ? 'Turn camera off' : 'Turn camera on'}
        accessibilityState={{ selected: camEnabled }}
        style={[cs.roundBtn, camEnabled && cs.roundBtnActive]}
        onPress={() => void handleCamPress()}
      >
        <Feather
          name={camEnabled ? 'video' : 'video-off'}
          size={20}
          color={camEnabled ? mobileColors.rail : mobileColors.text}
        />
      </Pressable>

      <Pressable
        accessibilityRole="button"
        accessibilityLabel={speakerOn ? 'Turn speaker off' : 'Turn speaker on'}
        accessibilityState={{ selected: speakerOn }}
        style={[cs.roundBtn, speakerOn && cs.roundBtnActive]}
        onPress={onToggleSpeaker}
      >
        <Feather
          name={speakerOn ? 'volume-2' : 'volume-1'}
          size={20}
          color={speakerOn ? mobileColors.rail : mobileColors.text}
        />
      </Pressable>

      <View style={cs.leaveSeparator} />

      <Pressable
        accessibilityRole="button"
        accessibilityLabel="Leave"
        disabled={pending}
        style={cs.hangUp}
        onPress={onHangUp}
      >
        <Feather name="phone-off" size={20} color="#FFFFFF" />
      </Pressable>

    </View>
  );

  const statusLabel = connectionState === ConnectionState.Disconnected
    ? 'Disconnected'
    : connectionState === ConnectionState.Connecting
      ? 'Connecting…'
      : connectionState === ConnectionState.Reconnecting
        ? 'Reconnecting…'
        : ringing ? 'Calling…' : isGroupVoice ? 'Connected' : timer;

  return (
    <View style={cs.stage}>
      <View style={cs.callTop}>
        {navigationButton}
        <View style={cs.callHeading}>
          <Text style={cs.callTitle} numberOfLines={1}>
            {groupName || `${typeLabel(callType)} call`}
          </Text>
          <View style={cs.callTime}>
            <View style={cs.liveDot} />
            <Text style={cs.timer}>{statusLabel}</Text>
          </View>
        </View>
        {onSplitChange && (
          <DiscordIconButton
            name={split ? 'maximize-2' : 'message-circle'}
            label={split ? 'Full call' : 'Open chat'}
            onPress={() => onSplitChange(!split)}
          />
        )}
      </View>

      {error ? (
        <View style={cs.stageError}>
          <Text accessibilityRole="alert" style={styles.errorText}>
            {error}
          </Text>
          {permissionDenied ? (
            <View style={cs.errorActions}>
              <Pressable accessibilityRole="button" style={cs.outlineButton} onPress={() => void Linking.openSettings()}>
                <Text style={cs.outlineText}>Open device settings</Text>
              </Pressable>
              {onRetryMic ? (
                <Pressable accessibilityRole="button" style={cs.outlineButton} onPress={onRetryMic}>
                  <Text style={cs.outlineText}>Retry mic</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      <ScrollView horizontal={split} style={cs.gridViewport} contentContainerStyle={cs.tileGrid}>
        {rows.map((row, rIdx) => (
          <View key={rIdx} style={[cs.tileRow, split && cs.compactRow]}>
            {row.map(tile => (
              <View key={tile.id} style={[cs.tileSlot, split && cs.compactTile]}>
                <View
                  style={[
                    cs.tile,
                    !tile.trackRef && { backgroundColor: avatarColorFor(tile.name) + '38' },
                    speakers.some(speaker => speaker.identity === tile.id) && cs.tileActive,
                  ]}
                >
                  {tile.trackRef && isTrackReference(tile.trackRef) ? (
                    <VideoTrack
                      trackRef={tile.trackRef}
                      objectFit="cover"
                      mirror={tile.isSelf}
                      style={StyleSheet.absoluteFillObject}
                    />
                  ) : (
                    <DiscordAvatar
                      name={tile.name}
                      size={split ? 32 : tiles.length <= 2 && height > width ? 88 : 52}
                    />
                  )}
                  <View style={[cs.tileNamePill, split && cs.compactName]}>
                    <Text style={cs.tileNameText} numberOfLines={1}>
                      {tile.name}
                      {tile.isSelf && tile.name !== 'You' ? ' (you)' : ''}
                    </Text>
                  </View>
                </View>
              </View>
            ))}
          </View>
        ))}
      </ScrollView>
      <View style={split ? cs.splitControls : cs.bottomSheet}>{controlButtons}</View>
    </View>
  );
}

const noDismissals: readonly string[] = [];

export function CallsScreen({
  accessToken,
  groupId = '',
  peerId,
  groupName,
  currentUserId,
  featureEnabled = true,
  split = false,
  onSplitChange,
  onActiveChange,
  onBusyChange,
  onIncomingCall,
  dismissed = noDismissals,
  onDismiss,
  navigationButton,
  onLeaveToChat,
  onJoinErrorChange,
  onLiveMembersChange,
  joinRequestId,
  autoJoinCallId,
  autoJoinCallType,
  autoStartCallType,
  onAutoJoinConsumed,
}: {
  accessToken: string;
  groupId?: string;
  peerId?: string;
  groupName: string;
  currentUserId?: string;
  featureEnabled?: boolean;
  split?: boolean;
  onSplitChange?: (split: boolean) => void;
  onActiveChange?: (active: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  dismissed?: readonly string[];
  onDismiss?: (id: string) => void;
  navigationButton?: React.ReactNode;
  onIncomingCall?: (call: MobileIncomingCall | undefined) => void;
  onLeaveToChat?: () => void;
  onJoinErrorChange?: (error: string) => void;
  onLiveMembersChange?: (members: MobileVoiceMember[]) => void;
  joinRequestId?: number;
  autoJoinCallId?: string;
  autoJoinCallType?: CallType;
  autoStartCallType?: CallType;
  onAutoJoinConsumed?: () => void;
}) {
  const [calls, setCalls] = useState<CallSummary[]>([]);
  const [activeCall, setActiveCall] = useState<ActiveCallView>();
  const activeCallId = activeCall?.callId;
  const [memberNames, setMemberNames] = useState<Record<string, string>>({});
  const [livekit, setLivekit] = useState<LiveKitConnection>();
  const [micEnabled, setMicEnabled] = useState(true);
  const [camEnabled, setCamEnabled] = useState(false);
  const [speakerOn, setSpeakerOn] = useState(false);
  const [micPermission, setMicPermission] = useState<PermissionStateLabel>('prompt');
  const [camPermission, setCamPermission] = useState<PermissionStateLabel>('prompt');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [now, setNow] = useState(() => Date.now());

  const authHeaders = { Authorization: `Bearer ${accessToken}` };

  const autoStarted = useRef(false);
  const autoJoined = useRef<string | undefined>(undefined);
  // LiveKit uses this callback as a connection dependency. Keep it stable across timer ticks.
  const handleRoomError = useCallback((err: Error) => {
    setError(err.message || 'Cannot reach the call server. Check your network and retry.');
  }, []);
  const joiningRef = useRef(false);
  const handledJoinRequestRef = useRef(0);
  useEffect(() => {
    onBusyChange?.(pending);
  }, [onBusyChange, pending]);

  useEffect(() => {
    onJoinErrorChange?.(error);
  }, [error, onJoinErrorChange]);

  useEffect(() => {
    if (peerId) setMemberNames({ [peerId]: groupName });
  }, [groupName, peerId]);

  useEffect(() => {
    onActiveChange?.(Boolean(activeCallId));
    return () => onActiveChange?.(false);
  }, [activeCallId, onActiveChange]);

  useEffect(() => {
    if (!activeCallId) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activeCallId]);

  // Manage LiveKit native AudioSession lifecycle during active call.
  useEffect(() => {
    if (!activeCallId) return;
    let started = false;
    void (async () => {
      try {
        await AudioSession.startAudioSession();
        started = true;
      } catch {
        // Ignore in JS-only environments without native audio module.
      }
    })();
    return () => {
      if (started) {
        void AudioSession.stopAudioSession().catch(() => undefined);
      }
    };
  }, [activeCallId]);

  useEffect(() => {
    if (!groupId) return;
    const controller = new AbortController();
    groupsClient
      .listMembers(
        { groupId, page: { limit: 100 } },
        { headers: { Authorization: `Bearer ${accessToken}` }, signal: controller.signal },
      )
      .then(res => {
        if (controller.signal.aborted) return;
        const map: Record<string, string> = {};
        for (const m of res.members) {
          map[m.userId] = m.displayName || m.userId.slice(0, 6);
        }
        setMemberNames(map);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [accessToken, groupId]);

  const requestCallPermissions = useCallback(async (wantVideo: boolean): Promise<boolean> => {
    try {
      let micOk = false;
      let camOk = !wantVideo;

      if (Platform.OS === 'android') {
        const toRequest = wantVideo
          ? [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO, PermissionsAndroid.PERMISSIONS.CAMERA]
          : [PermissionsAndroid.PERMISSIONS.RECORD_AUDIO];
        const results = await PermissionsAndroid.requestMultiple(toRequest);
        micOk = results[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO] === PermissionsAndroid.RESULTS.GRANTED;
        if (wantVideo) {
          camOk = results[PermissionsAndroid.PERMISSIONS.CAMERA] === PermissionsAndroid.RESULTS.GRANTED;
        }
      } else {
        const audioPerm = await requestRecordingPermissionsAsync();
        micOk = audioPerm.granted;
        if (wantVideo) {
          const cameraPerm = await ImagePicker.requestCameraPermissionsAsync();
          camOk = cameraPerm.granted;
        }
      }

      setMicPermission(micOk ? 'granted' : 'denied');
      if (wantVideo) {
        setCamPermission(camOk ? 'granted' : 'denied');
      }

      if (!micOk || (wantVideo && !camOk)) {
        setError(!micOk ? 'Enable microphone access in device settings.' : 'Enable camera access in device settings for video calls.');
        return false;
      }
      return true;
    } catch {
      setError('Unable to request audio/video permissions on this device.');
      return false;
    }
  }, []);

  const handleToggleMic = useCallback(async (): Promise<boolean> => {
    setError('');
    if (micPermission !== 'granted') {
      const ok = await requestCallPermissions(false);
      if (!ok) return false;
      setMicEnabled(true);
      return true;
    }
    const next = !micEnabled;
    setMicEnabled(next);
    return next;
  }, [micEnabled, micPermission, requestCallPermissions]);

  const handleToggleCam = useCallback(async (): Promise<boolean> => {
    setError('');
    if (camPermission !== 'granted') {
      const ok = await requestCallPermissions(true);
      if (!ok) return false;
      setCamEnabled(true);
      return true;
    }
    const next = !camEnabled;
    setCamEnabled(next);
    return next;
  }, [camEnabled, camPermission, requestCallPermissions]);

  const loadCalls = useCallback(async () => {
    if (!groupId && !peerId) {
      setCalls([]);
      return;
    }
    try {
      const headers = { Authorization: `Bearer ${accessToken}` };
      const res = await callsClient.listCalls({ groupId, peerId, page: { limit: 25 } }, { headers });
      setCalls(res.calls);

      if (activeCallId) {
        const latest = res.calls.find(c => c.callId === activeCallId);
        if (latest && (latest.status === CallStatus.ENDED || latest.status === CallStatus.CANCELLED)) {
          setActiveCall(undefined);
          setLivekit(undefined);
          if (peerId) setNotice('Call ended.');
        } else if (latest) {
          setActiveCall(prev =>
            prev
              ? {
                  ...prev,
                  hostId: latest.createdById,
                  status: latest.status,
                  participants: latest.participants.length ? latest.participants : prev.participants,
                }
              : prev,
          );
        }
      }

      const ringing = peerId
        ? res.calls.find(
            c =>
              c.status === CallStatus.PENDING &&
              c.directRecipientId === currentUserId &&
              c.callId !== activeCallId && !dismissed.includes(c.callId) &&
              (!currentUserId || c.createdById !== currentUserId),
          )
        : undefined;
      if (ringing && onIncomingCall) {
        onIncomingCall({
          callId: ringing.callId,
          groupId: ringing.groupId,
          groupName,
          peerId,
          callerLabel: memberNames[ringing.createdById] || ringing.createdById.slice(0, 8),
          type: ringing.type,
        });
      } else if (onIncomingCall) {
        onIncomingCall(undefined);
      }
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage);
    }
  }, [accessToken, activeCallId, currentUserId, dismissed, groupId, groupName, peerId, memberNames, onIncomingCall]);

  useEffect(() => {
    void loadCalls();
    const timer = setInterval(() => void loadCalls(), 10_000);
    return () => clearInterval(timer);
  }, [loadCalls]);

  const joinCallById = useCallback(
    async (callId: string, requestedType?: CallType) => {
      if (!callId || pending) return;
      setPending(true);
      setError('');
      setNotice('');
      try {
        const existing = calls.find(c => c.callId === callId);
        const preferredType = requestedType ?? existing?.type;
        const wantVideo = preferredType ? preferredType === CallType.VIDEO : camEnabled;
        const ok = await requestCallPermissions(wantVideo);
        if (!ok) {
          setPending(false);
          return;
        }

        const headers = { Authorization: `Bearer ${accessToken}` };
        const joined = await callsClient.joinCall({ callId }, { headers });
        const connection = requireConnection(joined.livekit);
        let detailCall: CallSummary | undefined;
        try {
          const detail = await callsClient.getCall({ callId }, { headers });
          detailCall = detail.call;
        } catch {
          // Fallback to joined status if GetCall fails.
        }
        const startedAtMs = detailCall?.createdAt
          ? Number(detailCall.createdAt.seconds) * 1000
          : Date.now();
        setActiveCall({
          callId,
          type: detailCall?.type ?? existing?.type ?? (wantVideo ? CallType.VIDEO : CallType.AUDIO),
          hostId: detailCall?.createdById ?? existing?.createdById,
          startedAtMs,
          status: joined.status,
          participants: detailCall?.participants ?? [],
        });
        setLivekit(connection);
        setMicEnabled(true);
        setCamEnabled(wantVideo);
        onIncomingCall?.(undefined);
        onSplitChange?.(false);
        await loadCalls();
      } catch (reason) {
        setError(ConnectError.from(reason).rawMessage);
      } finally {
        setPending(false);
      }
    },
    [accessToken, calls, camEnabled, loadCalls, onIncomingCall, onSplitChange, pending, requestCallPermissions],
  );

  useEffect(() => {
    if (!autoJoinCallId) {
      autoJoined.current = undefined;
      return;
    }
    if (pending || autoJoined.current === autoJoinCallId || activeCallId === autoJoinCallId) return;
    autoJoined.current = autoJoinCallId;
    void joinCallById(autoJoinCallId, autoJoinCallType);
    onAutoJoinConsumed?.();
  }, [activeCallId, pending, autoJoinCallId, autoJoinCallType, joinCallById, onAutoJoinConsumed]);

  const handleStartCall = useCallback(async (type: CallType, allowMutedOnDeny = false) => {
    if ((!groupId && !peerId) || joiningRef.current || !featureEnabled) return;
    const isGroupVoice = !peerId;
    const wantVideo = isGroupVoice ? false : type === CallType.VIDEO;
    joiningRef.current = true;
    setPending(true);
    setError('');
    setNotice('');
    try {
      const ok = await requestCallPermissions(wantVideo);
      if (!ok && !allowMutedOnDeny) {
        setPending(false);
        joiningRef.current = false;
        return;
      }

      const headers = { Authorization: 'Bearer ' + accessToken };
      const started = await callsClient.startCall({ groupId, peerId, type: isGroupVoice ? CallType.AUDIO : type }, { headers });
      const callId = started.callId;
      const joined = await callsClient.joinCall({ callId }, { headers });
      const joinedLivekit = requireConnection(joined.livekit);
      const joinedStatus = joined.status;

      let detailCall: CallSummary | undefined;
      try {
        const detail = await callsClient.getCall({ callId }, { headers });
        detailCall = detail.call;
      } catch {
        // Fallback to started/joined response if GetCall fails.
      }
      setActiveCall({
        callId,
        type: detailCall?.type ?? (isGroupVoice ? CallType.AUDIO : type),
        hostId: detailCall?.createdById ?? currentUserId,
        startedAtMs: Date.now(),
        status: joinedStatus,
        participants: detailCall?.participants ?? [],
      });
      setLivekit(joinedLivekit);
      setMicEnabled(ok);
      setCamEnabled(wantVideo);
      onIncomingCall?.(undefined);
      onSplitChange?.(false);
      await loadCalls();
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage || 'Could not join call.');
    } finally {
      joiningRef.current = false;
      setPending(false);
    }
  }, [accessToken, featureEnabled, groupId, peerId, currentUserId, loadCalls, onIncomingCall, onSplitChange, requestCallPermissions]);

  useEffect(() => {
    if (!peerId && joinRequestId && joinRequestId !== handledJoinRequestRef.current) {
      handledJoinRequestRef.current = joinRequestId;
      if (!activeCallId) {
        void handleStartCall(CallType.AUDIO, true);
      }
    }
  }, [activeCallId, handleStartCall, joinRequestId, peerId]);

  useEffect(() => {
    if (!autoStartCallType || autoStarted.current) return;
    autoStarted.current = true;
    void handleStartCall(autoStartCallType);
  }, [autoStartCallType, handleStartCall]);

  async function handleToggleSpeaker() {
    setError('');
    try {
      const outputs = await AudioSession.getAudioOutputs();
      const output = speakerOn
        ? ['default', 'bluetooth', 'headset', 'earpiece'].find(candidate => outputs.includes(candidate))
        : outputs.find(candidate => candidate === 'speaker' || candidate === 'force_speaker');
      if (!output) {
        setError('No alternate audio output is available. Connect headphones to change the route.');
        return;
      }
      await AudioSession.selectAudioOutput(output);
      setSpeakerOn(!speakerOn);
    } catch {
      setError('Unable to change the audio output. Try again.');
    }
  }

  async function handleLeave(endForEveryone = false) {
    if (!activeCall || pending) return;
    setPending(true);
    setError('');
    try {
      if (endForEveryone && peerId) {
        await callsClient.endCall({ callId: activeCall.callId }, { headers: authHeaders });
      } else {
        await callsClient.leaveCall({ callId: activeCall.callId }, { headers: authHeaders });
        onDismiss?.(activeCall.callId);
      }
      setActiveCall(undefined);
      setLivekit(undefined);
      setSpeakerOn(false);
      onLiveMembersChange?.([]);
      onSplitChange?.(false);
      if (peerId) setNotice(endForEveryone ? 'Call ended.' : 'Left the call.');
      await loadCalls();
      if (!peerId) onLeaveToChat?.();
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage);
    } finally {
      setPending(false);
    }
  }

  const fallbackParticipants = useMemo(() => {
    if (!activeCall) return [];
    const active = activeCall.participants.filter(p => !p.leftAt);
    const list = active.map(p => ({
      id: p.userId,
      name: memberNames[p.userId] || (p.userId === currentUserId ? 'You' : p.userId.slice(0, 6)),
      isSelf: Boolean(currentUserId && p.userId === currentUserId),
    }));
    if (!list.length) {
      list.push({
        id: currentUserId || 'self',
        name: (currentUserId && memberNames[currentUserId]) || 'You',
        isSelf: true,
      });
    }
    return list;
  }, [activeCall, currentUserId, memberNames]);

  const permissionDenied = micPermission === 'denied' || camPermission === 'denied';

  if (activeCall) {
    const elapsed = Math.max(0, Math.floor((now - activeCall.startedAtMs) / 1000));
    const timer = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`;
    const serverUrl = resolveLiveKitUrl(livekit?.serverUrl);
    const lkToken = livekit?.accessToken;

    return (
      <LiveKitRoom
        key={activeCall.callId}
        serverUrl={serverUrl || undefined}
        token={lkToken || undefined}
        connect={Boolean(serverUrl && lkToken)}
        options={{ audioCaptureDefaults: audioCapture }}
        audio={micEnabled ? audioCapture : false}
        video={camEnabled}
        onError={handleRoomError}
        onMediaDeviceFailure={() => setError('Unable to access camera or microphone.')}
      >
        <LiveKitStageContent
          groupName={groupName}
          callType={activeCall.type}
          timer={timer}
          ringing={Boolean(peerId && activeCall.status === CallStatus.PENDING)}
          currentUserId={currentUserId}
          memberNames={memberNames}
          fallbackParticipants={fallbackParticipants}
          split={split}
          onSplitChange={onSplitChange}
          pending={pending}
          error={error}
          micEnabled={micEnabled}
          camEnabled={camEnabled}
          speakerOn={speakerOn}
          onToggleMic={handleToggleMic}
          onToggleCam={handleToggleCam}
          onToggleSpeaker={() => void handleToggleSpeaker()}
          navigationButton={navigationButton}
          onHangUp={() => void handleLeave()}
          onRetryMic={() => void handleToggleMic()}
          onLiveMembersChange={!peerId ? onLiveMembersChange : undefined}
          permissionDenied={permissionDenied}
          isGroupVoice={!peerId}
        />
      </LiveKitRoom>
    );
  }

  // Group voice rooms join immediately without a pre-call lobby screen.
  if (!peerId) {
    return (
      <View style={cs.stage}>
        <View style={cs.callTop}>
          <View style={cs.callHeading}>
            <Text style={cs.callTitle} numberOfLines={1}>{groupName || 'Group call'}</Text>
            <Text style={cs.timer}>{pending ? 'Connecting…' : featureEnabled ? 'Not connected' : 'Calls disabled'}</Text>
          </View>
        </View>
        <View style={cs.joiningCenter}>
          {error ? (
            <View style={styles.errorBox}>
              <Text accessibilityRole="alert" style={styles.errorText}>{error}</Text>
              <View style={cs.errorActions}>
                <Pressable accessibilityRole="button" style={cs.primaryButton} onPress={() => void handleStartCall(CallType.AUDIO, true)}>
                  <Text style={cs.primaryText}>Retry</Text>
                </Pressable>
                {permissionDenied ? (
                  <Pressable accessibilityRole="button" style={cs.outlineButton} onPress={() => void Linking.openSettings()}>
                    <Text style={cs.outlineText}>Open device settings</Text>
                  </Pressable>
                ) : null}
              </View>
            </View>
          ) : (
            <Text style={cs.muted}>{pending ? 'Connecting…' : 'Tap Group call in the channel list to join.'}</Text>
          )}
        </View>
      </View>
    );
  }

  const activeRooms = calls.filter(call =>
    (call.status === CallStatus.ACTIVE || call.status === CallStatus.PENDING) && !dismissed.includes(call.callId),
  );

  return (
    <ScrollView contentContainerStyle={cs.lobby} keyboardShouldPersistTaps="handled">
      <Text accessibilityRole="header" style={cs.title}>{peerId ? 'Call ' + groupName : 'Calls'}</Text>
      {!groupId && !peerId ? <Text style={cs.muted}>Select a group to start a call.</Text> : null}
      {!featureEnabled ? <Text style={cs.muted}>Calls are disabled by policy.</Text> : null}
      {error ? (
        <View style={styles.errorBox}>
          <Text accessibilityRole="alert" style={styles.errorText}>{error}</Text>
          {permissionDenied ? (
            <Pressable accessibilityRole="button" style={cs.outlineButton} onPress={() => void Linking.openSettings()}>
              <Text style={cs.outlineText}>Open device settings</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {notice ? <Text accessibilityLiveRegion="polite" style={cs.muted}>{notice}</Text> : null}
      {featureEnabled && (groupId || peerId) && (!peerId || activeRooms.length === 0) ? (
        <View style={cs.startActions}>
          <Pressable accessibilityRole="button" disabled={pending}
            style={[cs.primaryButton, pending && styles.buttonDisabled]}
            onPress={() => void handleStartCall(CallType.AUDIO)}
          >
            <Text style={[cs.primaryText, cs.startText]}>{peerId ? 'Voice call' : 'Start group call'}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" disabled={pending}
            style={[cs.outlineButton, pending && styles.buttonDisabled]}
            onPress={() => void handleStartCall(CallType.VIDEO)}
          >
            <Text style={cs.outlineText}>Video call</Text>
          </Pressable>
        </View>
      ) : null}
      {activeRooms.map(call => (
        <View key={call.callId} style={cs.roomCard}>
          <View style={cs.roomDetails}>
            <Text style={cs.roomTitle}>{groupName || typeLabel(call.type) + ' call'}</Text>
            <Text style={cs.muted}>Started by {memberNames[call.createdById] || call.createdById.slice(0, 8)}</Text>
          </View>
          <View style={cs.roomActions}>
            <Pressable accessibilityRole="button" disabled={pending || !featureEnabled}
              style={[cs.primaryButton, (pending || !featureEnabled) && styles.buttonDisabled]}
              onPress={() => void joinCallById(call.callId)}
            >
              <Text style={cs.primaryText}>{peerId && call.createdById === currentUserId ? 'Open' : 'Answer'}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" disabled={pending}
              style={[cs.outlineButton, pending && styles.buttonDisabled]}
              onPress={() => {
                if (peerId) {
                  setPending(true);
                  void callsClient.endCall({ callId: call.callId }, { headers: authHeaders }).then(loadCalls)
                    .catch(reason => setError(ConnectError.from(reason).rawMessage))
                    .finally(() => setPending(false));
                } else {
                  onDismiss?.(call.callId);
                }
              }}
            >
              <Text style={cs.outlineText}>{peerId && call.createdById === currentUserId ? 'Cancel' : 'Decline'}</Text>
            </Pressable>
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

const cs = StyleSheet.create({
  stage: {
    flex: 1,
    minHeight: 0,
    backgroundColor: mobileColors.rail,
  },
  callTop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
  },
  callHeading: { flex: 1, minWidth: 0 },
  callTitle: { color: mobileColors.text, fontSize: 16, fontWeight: '700' },
  callTime: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  liveDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: mobileColors.live,
  },
  timer: {
    color: mobileColors.secondary,
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  stageError: {
    marginHorizontal: 12,
    marginBottom: 8,
    padding: 8,
    gap: 8,
    borderRadius: 8,
    backgroundColor: mobileColors.dangerSurface,
  },
  errorActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 6 },
  joiningCenter: { flex: 1, justifyContent: 'center', padding: 16, gap: 12 },
  leaveSeparator: { width: 1, height: 28, backgroundColor: mobileColors.divider, marginHorizontal: 4 },
  gridViewport: { flex: 1 },
  compactRow: { minHeight: 0 },
  compactTile: { minWidth: 126 },
  tileGrid: {
    flexGrow: 1,
    minHeight: 0,
    paddingHorizontal: 10,
    paddingBottom: 10,
    gap: 8,
  },
  tileRow: { flexGrow: 1, flexBasis: 'auto', minHeight: 144, flexDirection: 'row', gap: 8 },
  tileSlot: { flex: 1, minWidth: 0, minHeight: 0 },
  tile: {
    flex: 1,
    width: '100%',
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: 'transparent',
    borderRadius: 20,
    backgroundColor: mobileColors.surface,
    justifyContent: 'center',
    alignItems: 'center',
  },
  tileActive: { borderColor: mobileColors.live },
  compactName: { bottom: 2, left: 4, paddingVertical: 1 },
  tileNamePill: {
    position: 'absolute',
    left: 8,
    bottom: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 8,
    backgroundColor: 'rgba(0, 0, 0, 0.55)',
    maxWidth: '85%',
  },
  tileNameText: { color: mobileColors.text, fontSize: 12, fontWeight: '600' },
  bottomSheet: {
    backgroundColor: mobileColors.surface,
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    paddingTop: 14,
    paddingBottom: 22,
    paddingHorizontal: 8,
    alignItems: 'center',
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
  },
  splitControls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingBottom: 8,
  },
  roundBtn: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: mobileColors.input,
    justifyContent: 'center',
    alignItems: 'center',
  },
  roundBtnActive: { backgroundColor: mobileColors.text },
  hangUp: {
    width: 48,
    height: 48,
    borderRadius: 24,
    backgroundColor: mobileColors.dangerSolid,
    justifyContent: 'center',
    alignItems: 'center',
  },

  lobby: { padding: 12, gap: 12 },
  title: { color: mobileColors.text, fontSize: 22, fontWeight: '700' },
  muted: { color: mobileColors.mutedText, fontSize: 14 },
  startActions: { gap: 8 },
  primaryButton: {
    minHeight: 46,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: mobileColors.accent,
    alignItems: 'center',
    justifyContent: 'center',
  },
  outlineButton: {
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: mobileColors.divider,
    borderRadius: 10,
    backgroundColor: mobileColors.input,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryText: { color: mobileColors.accentInk },
  startText: { fontSize: 16 },
  outlineText: { color: mobileColors.link },
  roomCard: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
    padding: 14,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: mobileColors.divider,
    backgroundColor: mobileColors.surface,
  },
  roomDetails: { flexShrink: 1 },
  roomActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  roomTitle: { color: mobileColors.text, fontSize: 16 },
});
