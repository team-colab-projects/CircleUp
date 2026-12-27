'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ConnectError } from '@connectrpc/connect';
import { Room, RoomEvent, Track, type RemoteParticipant } from 'livekit-client';
import {
  CallStatus,
  CallType,
  type CallSummary,
  type LiveKitConnection,
} from '@circleup/generated/web/calls/v1/calls_pb';
import { callsClient, groupsClient } from '../auth/grpc';

const AUDIO_CAPTURE = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

export type PermissionStateLabel = 'prompt' | 'granted' | 'denied' | 'unavailable';
export type VoiceConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting';

export interface VoiceChannelMember {
  userId: string;
  displayName: string;
  isSelf: boolean;
  speaking: boolean;
  muted?: boolean;
  cameraOn?: boolean;
}

export interface ActiveGroupVoiceCall {
  callId: string;
  groupId: string;
  groupName: string;
  isEventCall: boolean;
  peerId?: string;
  participants: CallSummary['participants'];
}

function shortError(reason: unknown): string {
  if (reason instanceof ConnectError) {
    const msg = reason.rawMessage?.trim();
    if (msg) return msg.length > 90 ? msg.slice(0, 87) + '…' : msg;
  }
  if (reason instanceof Error && reason.message.trim()) {
    const msg = reason.message.trim();
    return msg.length > 90 ? msg.slice(0, 87) + '…' : msg;
  }
  return 'Could not join call.';
}

function isGroupVoiceCall(call: CallSummary): boolean {
  return !call.eventId && !call.directRecipientId;
}

export function useGroupVoice({
  groupId,
  groupName,
  currentUserId,
  featureEnabled,
  onDisconnectedToChat,
}: {
  groupId: string;
  groupName: string;
  currentUserId?: string;
  featureEnabled: boolean;
  onDisconnectedToChat?: (groupId: string) => void;
}) {
  const [groupCallsByGroup, setGroupCallsByGroup] = useState<Record<string, CallSummary | null>>({});
  const [memberNames, setMemberNames] = useState<Record<string, string>>({});
  const [activeCall, setActiveCall] = useState<ActiveGroupVoiceCall>();
  const [connectionState, setConnectionState] = useState<VoiceConnectionState>('idle');
  const [audioBlocked, setAudioBlocked] = useState(false);
  const [screenTrack, setScreenTrack] = useState<Track>();
  const [localSpeaking, setLocalSpeaking] = useState(false);
  const [remoteParticipants, setRemoteParticipants] = useState<RemoteParticipant[]>([]);
  const [liveParticipantTick, setLiveParticipantTick] = useState(0);
  const [micEnabled, setMicEnabled] = useState(false);
  const [camEnabled, setCamEnabled] = useState(false);
  const [micPermission, setMicPermission] = useState<PermissionStateLabel>('prompt');
  const [camPermission, setCamPermission] = useState<PermissionStateLabel>('prompt');
  const [localHasVideo, setLocalHasVideo] = useState(false);
  const [joinError, setJoinError] = useState('');
  const [error, setError] = useState('');
  const [micNotice, setMicNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const localStreamRef = useRef<MediaStream | null>(null);
  const roomRef = useRef<Room | null>(null);
  const joiningRef = useRef(false);
  const activeCallRef = useRef<ActiveGroupVoiceCall | undefined>(undefined);
  activeCallRef.current = activeCall;
  const onDisconnectedRef = useRef(onDisconnectedToChat);
  onDisconnectedRef.current = onDisconnectedToChat;
  const localVideoRef = useRef<HTMLVideoElement | null>(null);

  const syncLocalVideo = useCallback((element: HTMLVideoElement | null) => {
    const previous = localVideoRef.current;
    if (previous && previous !== element) previous.srcObject = null;
    localVideoRef.current = element;
    if (element) element.srcObject = localStreamRef.current;
  }, []);

  const stopLocalMedia = useCallback(() => {
    if (localStreamRef.current) {
      for (const track of localStreamRef.current.getTracks()) track.stop();
      localStreamRef.current = null;
    }
    if (localVideoRef.current) localVideoRef.current.srcObject = null;
    setLocalHasVideo(false);
  }, []);

  const disconnectRoom = useCallback(async () => {
    const existing = roomRef.current;
    roomRef.current = null;
    if (existing) {
      existing.removeAllListeners();
      try {
        await existing.disconnect();
      } catch {
        // Ignore teardown errors.
      }
    }
    setAudioBlocked(false);
    setScreenTrack(undefined);
    setLocalSpeaking(false);
    setRemoteParticipants([]);
  }, []);

  useEffect(() => {
    return () => {
      stopLocalMedia();
      const room = roomRef.current;
      roomRef.current = null;
      if (room) {
        room.removeAllListeners();
        void room.disconnect().catch(() => undefined);
      }
    };
  }, [stopLocalMedia]);

  // Probe permission states when supported.
  useEffect(() => {
    if (typeof navigator === 'undefined' || !navigator.permissions) return;
    const probe = async (name: 'microphone' | 'camera', setter: (s: PermissionStateLabel) => void) => {
      try {
        const result = await navigator.permissions.query({ name: name as PermissionName });
        setter(result.state);
        result.onchange = () => setter(result.state);
      } catch {
        // Permissions API doesn't support querying this permission.
      }
    };
    void probe('microphone', setMicPermission);
    void probe('camera', setCamPermission);
  }, []);

  // Load member display names for the selected group (and active call's group if different).
  const fetchMemberNames = useCallback(async (targetGroupId: string, signal?: AbortSignal) => {
    if (!targetGroupId) return;
    try {
      const { members } = await groupsClient.listMembers(
        { groupId: targetGroupId, page: { limit: 100 } },
        { signal },
      );
      if (signal?.aborted) return;
      setMemberNames(prev => {
        const next = { ...prev };
        for (const member of members) {
          next[member.userId] = member.displayName || member.userId.slice(0, 8);
        }
        return next;
      });
    } catch {
      // Ignore transient name lookup failure.
    }
  }, []);

  useEffect(() => {
    if (!groupId) return;
    const controller = new AbortController();
    void fetchMemberNames(groupId, controller.signal);
    return () => controller.abort();
  }, [groupId, fetchMemberNames]);

  const refreshCalls = useCallback(
    async (targetGroupId = groupId, signal?: AbortSignal) => {
      if (!targetGroupId) return;
      try {
        const res = await callsClient.listCalls(
          { groupId: targetGroupId, page: { limit: 25 } },
          { signal },
        );
        if (signal?.aborted) return;
        const openVoice =
          res.calls.find(
            c => isGroupVoiceCall(c) && (c.status === CallStatus.ACTIVE || c.status === CallStatus.PENDING),
          ) ?? null;
        setGroupCallsByGroup(prev => ({ ...prev, [targetGroupId]: openVoice }));

        const current = activeCallRef.current;
        if (current && current.groupId === targetGroupId) {
          const refreshed = res.calls.find(c => c.callId === current.callId);
          if (refreshed) {
            if (refreshed.status === CallStatus.ENDED || refreshed.status === CallStatus.CANCELLED) {
              await disconnectRoom();
              stopLocalMedia();
              setActiveCall(undefined);
              setConnectionState('idle');
              onDisconnectedRef.current?.(targetGroupId);
            } else {
              setActiveCall(prev =>
                prev && prev.callId === refreshed.callId
                  ? { ...prev, participants: refreshed.participants }
                  : prev,
              );
            }
          }
        }
      } catch {
        // Keep last known occupancy list during transient errors.
      }
    },
    [disconnectRoom, groupId, stopLocalMedia],
  );

  // Poll occupancy for the active group and refresh on reconnect / tab visibility.
  useEffect(() => {
    if (!groupId) return;
    const controller = new AbortController();
    void refreshCalls(groupId, controller.signal);
    const timer = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        void refreshCalls(groupId, controller.signal);
      }
    }, 5000);
    const onRefresh = () => {
      if (document.visibilityState === 'visible') {
        void refreshCalls(groupId, controller.signal);
        void fetchMemberNames(groupId, controller.signal);
      }
    };
    const onOnline = () => {
      void refreshCalls(groupId, controller.signal);
    };
    document.addEventListener('visibilitychange', onRefresh);
    window.addEventListener('online', onOnline);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onRefresh);
      window.removeEventListener('online', onOnline);
    };
  }, [fetchMemberNames, groupId, refreshCalls]);

  const requestLocalMedia = useCallback(
    async (
      wantAudio: boolean,
      wantVideo: boolean,
      opts?: { allowListenOnlyOnDeny?: boolean },
    ): Promise<MediaStream | null> => {
      if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
        if (wantAudio) {
          setMicPermission('unavailable');
          if (opts?.allowListenOnlyOnDeny) {
            setMicNotice('Microphone unavailable in this browser. You joined muted to listen.');
          } else {
            setError('Your browser does not support microphone access (requires HTTPS or localhost).');
          }
        }
        if (wantVideo) {
          setCamPermission('unavailable');
          setError('Your browser does not support camera access (requires HTTPS or localhost).');
        }
        return null;
      }
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: wantAudio ? AUDIO_CAPTURE : false,
          video: wantVideo,
        });
        const prevTracks = localStreamRef.current?.getTracks() ?? [];
        const retained = prevTracks.filter(t => (t.kind === 'audio' ? !wantAudio : !wantVideo));
        for (const t of prevTracks) {
          if (!retained.includes(t)) t.stop();
        }
        const combined = new MediaStream([...retained, ...stream.getTracks()]);
        localStreamRef.current = combined;
        if (wantAudio) {
          setMicPermission('granted');
          setMicEnabled(true);
          setMicNotice('');
        }
        if (wantVideo) {
          setCamPermission('granted');
          setCamEnabled(true);
          setLocalHasVideo(true);
        }
        if (localVideoRef.current) localVideoRef.current.srcObject = combined;
        return combined;
      } catch (reason) {
        const err = reason instanceof DOMException ? reason : undefined;
        if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
          if (wantAudio) {
            setMicPermission('denied');
            setMicEnabled(false);
            const msg = 'Microphone access is blocked. Allow microphone in your browser site settings, then click Retry mic.';
            if (opts?.allowListenOnlyOnDeny) setMicNotice(msg);
            else setError(msg);
          }
          if (wantVideo) {
            setCamPermission('denied');
            setError('Camera access is blocked. Allow camera in your browser site settings and try again.');
          }
        } else if (err?.name === 'NotFoundError') {
          if (wantAudio && opts?.allowListenOnlyOnDeny) {
            setMicPermission('unavailable');
            setMicEnabled(false);
            setMicNotice('No microphone detected. You joined muted to listen.');
          } else {
            setError('No microphone or camera device found.');
          }
        } else {
          const msg = reason instanceof Error ? reason.message : 'Unable to access microphone/camera.';
          if (wantAudio && opts?.allowListenOnlyOnDeny) setMicNotice(msg);
          else setError(msg);
        }
        return null;
      }
    },
    [],
  );

  const connectLiveKit = useCallback(
    async (conn: LiveKitConnection | undefined, stream: MediaStream | null) => {
      if (!conn?.serverUrl || !conn.accessToken) {
        throw new Error('Voice server connection details are unavailable.');
      }
      await disconnectRoom();
      const room = new Room({ audioCaptureDefaults: AUDIO_CAPTURE });
      roomRef.current = room;

      const refreshLive = () => {
        setRemoteParticipants(
          Array.from(room.remoteParticipants.values()).filter(
            p => p.identity !== room.localParticipant.identity,
          ),
        );
        setLiveParticipantTick(t => t + 1);
      };

      room.on(RoomEvent.ParticipantConnected, refreshLive);
      room.on(RoomEvent.ParticipantDisconnected, refreshLive);
      room.on(RoomEvent.TrackSubscribed, refreshLive);
      room.on(RoomEvent.TrackUnsubscribed, refreshLive);
      room.on(RoomEvent.TrackMuted, refreshLive);
      room.on(RoomEvent.TrackUnmuted, refreshLive);
      room.on(RoomEvent.TrackPublished, refreshLive);
      room.on(RoomEvent.TrackUnpublished, refreshLive);
      room.on(RoomEvent.ActiveSpeakersChanged, () => {
        setLocalSpeaking(room.localParticipant.isSpeaking);
        refreshLive();
      });
      room.on(RoomEvent.AudioPlaybackStatusChanged, () => setAudioBlocked(!room.canPlaybackAudio));
      room.on(RoomEvent.Reconnecting, () => setConnectionState('reconnecting'));
      room.on(RoomEvent.Reconnected, () => {
        setConnectionState('connected');
        refreshLive();
        if (activeCallRef.current && !activeCallRef.current.peerId) {
          void refreshCalls(activeCallRef.current.groupId);
        }
      });
      room.on(RoomEvent.LocalTrackPublished, pub => {
        if (pub.source === Track.Source.ScreenShare) setScreenTrack(pub.track);
        refreshLive();
      });
      room.on(RoomEvent.LocalTrackUnpublished, pub => {
        if (pub.source === Track.Source.ScreenShare) setScreenTrack(undefined);
        refreshLive();
      });
      room.on(RoomEvent.Disconnected, () => {
        if (roomRef.current === room) {
          setConnectionState('idle');
          setAudioBlocked(false);
          setScreenTrack(undefined);
          setLocalSpeaking(false);
          setRemoteParticipants([]);
        }
      });

      try {
        await room.connect(conn.serverUrl, conn.accessToken);
        if (roomRef.current !== room) return;
        setConnectionState('connected');
        setAudioBlocked(!room.canPlaybackAudio);
        refreshLive();
        const audio = stream?.getAudioTracks()[0];
        if (audio) {
          await room.localParticipant.publishTrack(audio, { source: Track.Source.Microphone });
        }
      } catch (reason) {
        if (roomRef.current === room) {
          await disconnectRoom();
        }
        throw reason;
      }
    },
    [disconnectRoom, refreshCalls],
  );

  const leaveCall = useCallback(
    async (options?: { navigateToChat?: boolean }) => {
      const current = activeCallRef.current;
      if (!current || busy) return;
      setBusy(true);
      setError('');
      setJoinError('');
      setMicNotice('');
      try {
        // Close the local peer before the server removes it from the room.
        await disconnectRoom();
        stopLocalMedia();
        await callsClient.leaveCall({ callId: current.callId });
      } catch {
        // The server may already have closed the room.
      } finally {
        setActiveCall(undefined);
        setConnectionState('idle');
        setMicEnabled(false);
        setCamEnabled(false);
        setBusy(false);
        if (!current.peerId) await refreshCalls(current.groupId);
        if (options?.navigateToChat !== false) {
          onDisconnectedRef.current?.(current.groupId);
        }
      }
    },
    [busy, disconnectRoom, refreshCalls, stopLocalMedia],
  );

  const joinGroupVoice = useCallback(
    async (opts?: { groupId?: string; groupName?: string; eventCallId?: string; peerId?: string; type?: CallType }): Promise<'opened' | 'joined' | 'failed'> => {
      const peerId = opts?.peerId;
      const targetGroupId = peerId ? '' : opts?.groupId || groupId;
      const targetGroupName = opts?.groupName || groupName;
      if (!targetGroupId && !peerId) return 'failed';

      // Already connected to this exact room: just open the call view, keep connection and mute state.
      const current = activeCallRef.current;
      if (
        current &&
        current.groupId === targetGroupId && current.peerId === peerId &&
        (!opts?.eventCallId || current.callId === opts.eventCallId) &&
        (connectionState === 'connected' || connectionState === 'reconnecting')
      ) {
        return 'opened';
      }

      if (joiningRef.current) return 'opened';
      if (!featureEnabled) {
        setJoinError('Calls are disabled by policy.');
        return 'failed';
      }

      joiningRef.current = true;
      setBusy(true);
      setJoinError('');
      setError('');
      setMicNotice('');
      setConnectionState('connecting');

      let startedDirectCallId: string | undefined;
      try {
        // If connected to a different room, leave it cleanly first.
        if (current && (current.groupId !== targetGroupId || current.peerId !== peerId || (opts?.eventCallId && current.callId !== opts.eventCallId))) {
          await disconnectRoom();
          stopLocalMedia();
          try {
            await callsClient.leaveCall({ callId: current.callId });
          } catch {
            // The server may already have closed the previous room.
          }
          setActiveCall(undefined);
        }

        // Camera starts OFF; request mic permission and allow listen-only muted entry if denied/unavailable.
        const stream = await requestLocalMedia(true, false, { allowListenOnlyOnDeny: true });
        setCamEnabled(false);
        setLocalHasVideo(false);
        if (!stream) setMicEnabled(false);

        let callId = opts?.eventCallId;
        let livekit: LiveKitConnection | undefined;

        const startAndJoin = async () => {
          let targetCallId = callId;
          if (!targetCallId) {
            const started = await callsClient.startCall({
              groupId: targetGroupId,
              peerId,
              type: opts?.type ?? CallType.AUDIO,
            });
            targetCallId = started.callId;
            if (peerId) startedDirectCallId = targetCallId;
          }
          const joined = await callsClient.joinCall({ callId: targetCallId });
          return { callId: targetCallId, livekit: joined.livekit };
        };

        let result: { callId: string; livekit: LiveKitConnection | undefined };
        try {
          result = await startAndJoin();
        } catch (err) {
          // If the shared room closed between startCall and joinCall, retry once for group voice.
          if (!peerId && !opts?.eventCallId && err instanceof ConnectError) {
            callId = undefined;
            result = await startAndJoin();
          } else {
            throw err;
          }
        }

        livekit = result.livekit;
        let participants: CallSummary['participants'] = [];
        try {
          const detail = await callsClient.getCall({ callId: result.callId });
          participants = detail.call?.participants ?? [];
        } catch {
          // fallback
        }

        setActiveCall({
          callId: result.callId,
          groupId: targetGroupId,
          groupName: targetGroupName,
          isEventCall: !peerId && Boolean(opts?.eventCallId),
          peerId,
          participants,
        });

        await connectLiveKit(livekit, stream);
        if (!peerId) await Promise.all([refreshCalls(targetGroupId), fetchMemberNames(targetGroupId)]);
        return 'joined';
      } catch (reason) {
        if (startedDirectCallId) void callsClient.endCall({ callId: startedDirectCallId }).catch(() => undefined);
        const msg = shortError(reason);
        setJoinError(msg);
        setError(msg);
        await disconnectRoom();
        stopLocalMedia();
        setActiveCall(undefined);
        setConnectionState('idle');
        return 'failed';
      } finally {
        joiningRef.current = false;
        setBusy(false);
      }
    },
    [
      connectLiveKit,
      connectionState,
      disconnectRoom,
      featureEnabled,
      fetchMemberNames,
      groupId,
      groupName,
      refreshCalls,
      requestLocalMedia,
      stopLocalMedia,
    ],
  );

  useEffect(() => {
    if (!activeCall?.peerId) return;
    const callId = activeCall.callId;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const { call } = await callsClient.getCall({ callId }, { signal: controller.signal });
        if (controller.signal.aborted || activeCallRef.current?.callId !== callId) return;
        if (call?.status === CallStatus.ENDED || call?.status === CallStatus.CANCELLED) {
          await disconnectRoom();
          if (controller.signal.aborted || activeCallRef.current?.callId !== callId) return;
          stopLocalMedia();
          setActiveCall(undefined);
          setConnectionState('idle');
          onDisconnectedRef.current?.('');
          return;
        }
      } catch {
        // Retry on the next poll after a transient network failure.
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 3000);
    }
    void poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [activeCall?.callId, activeCall?.peerId, disconnectRoom, stopLocalMedia]);

  const toggleMic = useCallback(async () => {
    setError('');
    const stream = localStreamRef.current;
    const audioTracks = stream?.getAudioTracks() ?? [];
    if (audioTracks.length === 0) {
      const nextStream = await requestLocalMedia(true, false);
      if (!nextStream) return;
      const track = nextStream.getAudioTracks()[0];
      if (track && roomRef.current) {
        try {
          await roomRef.current.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
        } catch {
          setError('Unable to publish your microphone. Leave and rejoin to retry.');
        }
      }
      setLiveParticipantTick(t => t + 1);
      return;
    }

    const next = !micEnabled;
    for (const track of audioTracks) track.enabled = next;
    setMicEnabled(next);
    if (roomRef.current) {
      try {
        await roomRef.current.localParticipant.setMicrophoneEnabled(next);
      } catch {
        // ignore transient sync error
      }
    }
    setLiveParticipantTick(t => t + 1);
  }, [micEnabled, requestLocalMedia]);

  const toggleCamera = useCallback(async () => {
    setError('');
    const stream = localStreamRef.current;
    const videoTracks = stream?.getVideoTracks() ?? [];
    if (videoTracks.length === 0) {
      const nextStream = await requestLocalMedia(false, true);
      if (!nextStream) return;
      const track = nextStream.getVideoTracks()[0];
      if (track && roomRef.current) {
        try {
          await roomRef.current.localParticipant.publishTrack(track, { source: Track.Source.Camera });
        } catch {
          setError('Unable to publish your camera. Leave and rejoin to retry.');
        }
      }
      setLiveParticipantTick(t => t + 1);
      return;
    }

    const next = !camEnabled;
    for (const track of videoTracks) track.enabled = next;
    setCamEnabled(next);
    setLocalHasVideo(next);
    if (roomRef.current) {
      try {
        await roomRef.current.localParticipant.setCameraEnabled(next);
      } catch {
        // ignore transient sync error
      }
    }
    setLiveParticipantTick(t => t + 1);
  }, [camEnabled, requestLocalMedia]);

  const toggleShare = useCallback(async () => {
    try {
      await roomRef.current?.localParticipant.setScreenShareEnabled(!screenTrack);
    } catch {
      setError('Unable to share your screen. Check your browser permissions and try again.');
    }
  }, [screenTrack]);

  const enableAudio = useCallback(() => {
    void roomRef.current?.startAudio().then(() => setAudioBlocked(false)).catch(() => setAudioBlocked(true));
  }, []);

  const currentGroupCall = groupId ? groupCallsByGroup[groupId] ?? null : null;

  // Connected members list shown directly below "Group call" in the channel rail.
  const channelMembers = useMemo<VoiceChannelMember[]>(() => {
    void liveParticipantTick;
    if (!groupId) return [];
    const connectedHere = activeCall && activeCall.groupId === groupId && !activeCall.isEventCall;
    const byId = new Map<string, VoiceChannelMember>();

    if (connectedHere && connectionState === 'connected') {
      const selfId = currentUserId || roomRef.current?.localParticipant.identity || 'self';
      byId.set(selfId, {
        userId: selfId,
        displayName: (currentUserId && memberNames[currentUserId]) || 'You',
        isSelf: true,
        speaking: localSpeaking,
        muted: !micEnabled || micPermission !== 'granted',
        cameraOn: camEnabled && camPermission === 'granted',
      });
      for (const remote of remoteParticipants) {
        const id = remote.identity;
        const camPub = remote.getTrackPublication(Track.Source.Camera);
        byId.set(id, {
          userId: id,
          displayName: memberNames[id] || remote.name || id.slice(0, 8),
          isSelf: Boolean(currentUserId && id === currentUserId),
          speaking: remote.isSpeaking,
          muted: !remote.isMicrophoneEnabled,
          cameraOn: Boolean(camPub && camPub.track && !camPub.isMuted),
        });
      }
      return Array.from(byId.values());
    }

    // Not connected (or still connecting): show everyone who has joined the room according to the server.
    const joined = (currentGroupCall?.participants ?? []).filter(p => !p.leftAt);
    for (const p of joined) {
      byId.set(p.userId, {
        userId: p.userId,
        displayName: memberNames[p.userId] || p.userId.slice(0, 8),
        isSelf: Boolean(currentUserId && p.userId === currentUserId),
        speaking: false,
      });
    }
    return Array.from(byId.values());
  }, [
    activeCall,
    camEnabled,
    camPermission,
    connectionState,
    currentGroupCall,
    currentUserId,
    groupId,
    liveParticipantTick,
    localSpeaking,
    memberNames,
    micEnabled,
    micPermission,
    remoteParticipants,
  ]);

  return {
    activeCall,
    connectionState,
    channelMembers,
    memberNames,
    remoteParticipants,
    localSpeaking,
    localHasVideo,
    screenTrack,
    audioBlocked,
    micEnabled,
    camEnabled,
    micPermission,
    camPermission,
    micNotice,
    joinError,
    error,
    busy,
    clearJoinError: () => setJoinError(''),
    syncLocalVideo,
    joinGroupVoice,
    leaveCall,
    toggleMic,
    toggleCamera,
    toggleShare,
    retryMicPermission: () => void toggleMic(),
    enableAudio,
    refreshCalls,
  };
}
