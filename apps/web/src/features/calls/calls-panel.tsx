'use client';

import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Track, type RemoteParticipant } from 'livekit-client';
import type { CallType } from '@circleup/generated/web/calls/v1/calls_pb';
import type { useGroupVoice } from './use-group-voice';
import styles from './calls-panel.module.css';

export interface IncomingCallEvent {
  callId: string;
  groupId: string;
  groupName?: string;
  peerId?: string;
  callerLabel: string;
  type: CallType;
}

type CallIcon =
  | 'mic'
  | 'micOff'
  | 'cam'
  | 'camOff'
  | 'phoneOff'
  | 'split'
  | 'frame'
  | 'maximize'
  | 'minimize'
  | 'share';

function MediaIcon({ name, size = 19 }: { name: CallIcon; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {name === 'mic' && (
        <>
          <rect x="9" y="2" width="6" height="12" rx="3" />
          <path d="M5 10a7 7 0 0 0 14 0M12 19v3M8 22h8" />
        </>
      )}
      {name === 'micOff' && (
        <>
          <path d="m2 2 20 20M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6" />
          <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .74-.12 1.46-.33 2.13M12 19v3M8 22h8" />
        </>
      )}
      {name === 'cam' && (
        <>
          <rect x="2" y="6" width="14" height="12" rx="2" />
          <path d="m22 8-6 4 6 4V8Z" />
        </>
      )}
      {name === 'camOff' && (
        <path d="m2 2 20 20M10.66 6H14a2 2 0 0 1 2 2v2.34l6-4v8l-3.44-2.3M16 16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h2" />
      )}
      {name === 'phoneOff' && (
        <path d="M3 17a2 2 0 0 1-2-2v-1c0-3 5-6 11-6s11 3 11 6v1a2 2 0 0 1-2 2h-3a2 2 0 0 1-2-2v-2a12 12 0 0 0-8 0v2a2 2 0 0 1-2 2Z" />
      )}
      {name === 'split' && <path d="M3 5h18v14H3zM13 5v14" />}
      {name === 'frame' && <path d="M3 5h18v14H3z" />}
      {name === 'maximize' && <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5" />}
      {name === 'minimize' && <path d="M3 8h5V3m13 5h-5V3M8 21v-5H3m13 5v-5h5" />}
      {name === 'share' && <path d="M2 4h20v13H2zM8 21h8m-4-4v4m0-7V7m-3 3 3-3 3 3" />}
    </svg>
  );
}

function CallControl({
  icon,
  label,
  pressed,
  disabled,
  tone,
  onClick,
}: {
  icon: CallIcon;
  label: string;
  pressed?: boolean;
  disabled?: boolean;
  tone?: 'muted' | 'leave';
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={tone ? [styles.control, styles[tone]].join(' ') : styles.control}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <MediaIcon name={icon} />
    </button>
  );
}

function ParticipantTile({
  name,
  self = false,
  muted = false,
  speaking = false,
  children,
}: {
  name: string;
  self?: boolean;
  muted?: boolean;
  speaking?: boolean;
  children?: ReactNode;
}) {
  const initials = name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join('').toUpperCase();
  return (
    <div className={styles.tileSlot}>
      <div
        className={speaking ? [styles.tile, styles.speaking].join(' ') : styles.tile}
        role="group"
        aria-label={[name, self && 'you', muted && 'muted', speaking && 'speaking']
          .filter(Boolean)
          .join(', ')}
      >
        <span className={styles.avatar} aria-hidden="true">{initials || '?'}</span>
        {children}
        <div className={styles.tileLabel}>
          {muted && <MediaIcon name="micOff" size={15} />}
          <strong title={name}>
            {name}
            {self ? ' (you)' : ''}
          </strong>
        </div>
      </div>
    </div>
  );
}

function RemoteVideoTile({ participant, name }: { participant: RemoteParticipant; name: string }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const screenAudioRef = useRef<HTMLAudioElement>(null);
  const screen = participant.getTrackPublication(Track.Source.ScreenShare);
  const camera = participant.getTrackPublication(Track.Source.Camera);
  const video =
    screen?.track && !screen.isMuted
      ? screen.track
      : camera?.isMuted
        ? undefined
        : camera?.track;
  const microphone = participant.getTrackPublication(Track.Source.Microphone)?.track;
  const screenAudio = participant.getTrackPublication(Track.Source.ScreenShareAudio)?.track;

  useEffect(() => {
    const element = videoRef.current;
    if (!video || !element) return;
    video.attach(element);
    return () => {
      video.detach(element);
    };
  }, [video]);

  useEffect(() => {
    const element = audioRef.current;
    if (!microphone || !element) return;
    microphone.attach(element);
    return () => {
      microphone.detach(element);
    };
  }, [microphone]);

  useEffect(() => {
    const element = screenAudioRef.current;
    if (!screenAudio || !element) return;
    screenAudio.attach(element);
    return () => {
      screenAudio.detach(element);
    };
  }, [screenAudio]);

  return (
    <ParticipantTile
      name={name}
      muted={!participant.isMicrophoneEnabled}
      speaking={participant.isSpeaking}
    >
      {video && <video ref={videoRef} autoPlay playsInline muted className={styles.video} />}
      <audio ref={audioRef} autoPlay />
      <audio ref={screenAudioRef} autoPlay />
    </ParticipantTile>
  );
}

export function CallsPanel({
  voice,
  groupName,
  currentUserId,
  chat,
  onRetry,
}: {
  voice: ReturnType<typeof useGroupVoice>;
  groupName: string;
  currentUserId?: string;
  chat: ReactNode;
  onRetry?: () => void;
}) {
  const [split, setSplit] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [fullscreenAvailable, setFullscreenAvailable] = useState(false);
  const stageRef = useRef<HTMLElement>(null);
  const screenVideoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    setFullscreenAvailable(Boolean(document.fullscreenEnabled));
    const syncFullscreen = () => setFullscreen(document.fullscreenElement === stageRef.current);
    document.addEventListener('fullscreenchange', syncFullscreen);
    return () => document.removeEventListener('fullscreenchange', syncFullscreen);
  }, []);

  useEffect(() => {
    const element = screenVideoRef.current;
    if (!voice.screenTrack || !element) return;
    voice.screenTrack.attach(element);
    return () => {
      voice.screenTrack?.detach(element);
    };
  }, [voice.screenTrack]);

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement === stageRef.current) {
        await document.exitFullscreen();
      } else {
        await stageRef.current?.requestFullscreen();
      }
    } catch {
      // Fullscreen unavailable in this browser.
    }
  }

  const title = voice.activeCall?.groupName || groupName || 'Group call';
  const isConnecting = voice.connectionState === 'connecting';
  const isReconnecting = voice.connectionState === 'reconnecting';
  const isConnected = voice.connectionState === 'connected';
  const fallbackParticipants = (voice.activeCall?.participants ?? []).filter(
    participant =>
      !isConnected &&
      !participant.leftAt &&
      participant.userId !== currentUserId &&
      !voice.remoteParticipants.some(remote => remote.identity === participant.userId),
  );
  const count = 1 + voice.remoteParticipants.length + fallbackParticipants.length;
  const columns = count <= 2 ? count : Math.ceil(Math.sqrt(count));
  const narrowColumns = count > 4 ? Math.ceil(count / 2) : Math.min(2, count);
  const gridStyle = {
    '--columns': columns,
    '--rows': Math.ceil(count / columns),
    '--narrow-columns': narrowColumns,
    '--narrow-rows': Math.ceil(count / narrowColumns),
  } as CSSProperties;
  const muted = !voice.micEnabled || voice.micPermission !== 'granted';
  const cameraOn = voice.camEnabled && voice.camPermission === 'granted';
  const statusText = isConnecting
    ? 'Connecting…'
    : isReconnecting
      ? 'Reconnecting…'
      : isConnected
        ? 'Connected'
        : 'Not connected';

  return (
    <div className={split ? [styles.workspace, styles.split].join(' ') : styles.workspace}>
      <section ref={stageRef} className={styles.stage} aria-label="Active call">
        <header className={styles.stageHeading}>
          <div className={styles.stageTitle}>
            <strong title={title}>{title}</strong>
            <small role="status">{statusText}</small>
          </div>
          <div className={styles.viewControls} role="group" aria-label="Call layout">
            {fullscreen ? (
              <CallControl
                icon="minimize"
                label="Exit fullscreen"
                onClick={() => void toggleFullscreen()}
              />
            ) : (
              <>
                <CallControl
                  icon="split"
                  label="Call with chat"
                  pressed={split}
                  onClick={() => setSplit(true)}
                />
                <CallControl
                  icon="frame"
                  label="Full call"
                  pressed={!split}
                  onClick={() => setSplit(false)}
                />
                {fullscreenAvailable && (
                  <CallControl
                    icon="maximize"
                    label="Enter fullscreen"
                    onClick={() => void toggleFullscreen()}
                  />
                )}
              </>
            )}
          </div>
        </header>

        {(voice.error || voice.joinError) && (
          <div className={styles.statusBanner} role="alert">
            <span>{voice.error || voice.joinError}</span>
            {!voice.activeCall && onRetry && (
              <button type="button" className={styles.bannerBtn} onClick={onRetry}>
                Retry
              </button>
            )}
          </div>
        )}

        {voice.micNotice && (
          <div className={styles.noticeBanner} role="status">
            <span>{voice.micNotice}</span>
            <button
              type="button"
              className={styles.bannerBtn}
              onClick={() => voice.retryMicPermission()}
            >
              Retry mic
            </button>
          </div>
        )}

        {voice.audioBlocked && (
          <div role="status">
            <button type="button" className={styles.enableAudio} onClick={() => voice.enableAudio()}>
              Tap to enable audio
            </button>
          </div>
        )}

        <div className={count === 2 ? [styles.media, styles.twoTiles].join(' ') : styles.media}>
          <div className={styles.grid} style={gridStyle}>
            <ParticipantTile
              name={(currentUserId && voice.memberNames[currentUserId]) || 'You'}
              self
              muted={muted}
              speaking={voice.localSpeaking}
            >
              {voice.screenTrack ? (
                <video ref={screenVideoRef} autoPlay playsInline muted className={styles.video} />
              ) : (
                <video
                  ref={voice.syncLocalVideo}
                  autoPlay
                  playsInline
                  muted
                  hidden={!voice.localHasVideo}
                  className={[styles.video, styles.mirrored].join(' ')}
                />
              )}
            </ParticipantTile>
            {voice.remoteParticipants.map(participant => (
              <RemoteVideoTile
                key={participant.sid}
                participant={participant}
                name={
                  voice.memberNames[participant.identity] ||
                  participant.name ||
                  participant.identity.slice(0, 8)
                }
              />
            ))}
            {fallbackParticipants.map(participant => (
              <ParticipantTile
                key={participant.participantId}
                name={voice.memberNames[participant.userId] || participant.userId.slice(0, 8)}
              />
            ))}
          </div>
        </div>

        <div className={styles.controls} role="group" aria-label="Call controls">
          <div className={styles.controlGroup}>
            <CallControl
              icon={muted ? 'micOff' : 'mic'}
              label={muted ? 'Unmute' : 'Mute'}
              tone="muted"
              pressed={muted}
              disabled={isConnecting && !voice.activeCall}
              onClick={() => void voice.toggleMic()}
            />
            <CallControl
              icon={cameraOn ? 'cam' : 'camOff'}
              label={cameraOn ? 'Turn camera off' : 'Turn camera on'}
              pressed={cameraOn}
              disabled={isConnecting && !voice.activeCall}
              onClick={() => void voice.toggleCamera()}
            />
            {isConnected && typeof navigator.mediaDevices?.getDisplayMedia === 'function' && (
              <CallControl
                icon="share"
                label={voice.screenTrack ? 'Stop sharing' : 'Share screen'}
                pressed={Boolean(voice.screenTrack)}
                onClick={() => void voice.toggleShare()}
              />
            )}
          </div>
          <CallControl
            icon="phoneOff"
            label="Leave"
            tone="leave"
            disabled={voice.busy && !voice.activeCall}
            onClick={() => void voice.leaveCall()}
          />
        </div>
      </section>
      <div className={styles.chat} hidden={!split}>
        {chat}
      </div>
    </div>
  );
}
