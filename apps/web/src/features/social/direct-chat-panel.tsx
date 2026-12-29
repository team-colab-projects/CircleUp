'use client';

import { randomUuid } from '../../lib/random-uuid';
import { MessageActions } from './message-actions';
import { groupInviteLink, groupInviteToken, previewMessageBody, retainUnchangedMessages } from '@circleup/circles';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectError } from '@connectrpc/connect';
import type { ChatEntry } from '@circleup/generated/web/groups/v1/groups_pb';
import { groupsClient } from '../auth/grpc';
import {
  ALLOWED_CHAT_IMAGE_TYPES,
  ChatPhotoAttachment,
  uploadChatPhotoDraft,
  type PendingPhotoDraft,
} from './chat-media';
import mediaStyles from './chat-media.module.css';
import chatStyles from '../groups/group-chat-panel.module.css';
import socialStyles from './social.module.css';

function getInitials(name: string): string {
  return (
    name
      .match(/[\p{L}\p{N}]+/gu)
      ?.slice(0, 2)
      .map(w => w[0])
      .join('')
      .toUpperCase() || 'C'
  );
}

export function DirectChatPanel({
  peerId,
  peerName,
  onMessageSent,
  onPressProfile,
}: {
  peerId: string;
  peerName: string;
  onMessageSent?: () => void;
  onPressProfile?: (target: { userId: string; displayName: string; isMe: boolean }) => void;
}) {
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [more, setMore] = useState(false);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [draft, setDraft] = useState('');
  const [target, setTarget] = useState<{ kind: 'reply' | 'edit'; message: ChatEntry }>();
  const [attachment, setAttachment] = useState<PendingPhotoDraft>();
  const [error, setError] = useState('');
  const logRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const retryRef = useRef<{ id: string; body: string; photoId?: string; replyTo?: string } | undefined>(undefined);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        let before = '';
        let hasMore = false;
        let all: ChatEntry[] = [];
        for (let i = 0; i < pages; i += 1) {
          const res = await groupsClient.listDirectMessages({ peerId, before }, { signal });
          all = [...res.messages, ...all];
          hasMore = res.more;
          if (!hasMore || !res.messages[0]) break;
          before = res.messages[0].messageId;
        }
        if (signal?.aborted) return;
        setMessages(previous => retainUnchangedMessages(previous, all));
        setMore(hasMore);
        setError('');
      } catch (reason) {
        if (!signal?.aborted) {
          setError(ConnectError.from(reason).rawMessage || 'Unable to load direct messages.');
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [peerId, pages],
  );

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      await load(controller.signal);
      if (!controller.signal.aborted) {
        timer = setTimeout(() => void tick(), 3000);
      }
    };
    void tick();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [load]);

  useEffect(() => {
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [messages.length]);

  useEffect(() => {
    return () => {
      if (attachment) URL.revokeObjectURL(attachment.previewUrl);
    };
  }, [attachment]);

  useEffect(() => {
    const node = composerRef.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight}px`;
  }, [draft, attachment]);

  function clearAttachment() {
    setAttachment(prev => {
      if (prev) URL.revokeObjectURL(prev.previewUrl);
      return undefined;
    });
    retryRef.current = undefined;
    setError('');
  }

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const mime = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
    if (!ALLOWED_CHAT_IMAGE_TYPES.includes(mime as (typeof ALLOWED_CHAT_IMAGE_TYPES)[number])) {
      setError('Choose a JPEG, PNG, or WebP image.');
      return;
    }
    const maxBytes = 10 * 1024 * 1024;
    if (file.size > maxBytes) {
      setError('Photos must be 10 MB or smaller.');
      return;
    }
    setError('');
    retryRef.current = undefined;
    setAttachment(prev => {
      if (prev) URL.revokeObjectURL(prev.previewUrl);
      return {
        file,
        previewUrl: URL.createObjectURL(file),
        key: randomUuid(),
      };
    });
    composerRef.current?.focus();
  }

  function beginAction(kind: 'reply' | 'edit', message: ChatEntry) {
    if (busy) return;
    setTarget({ kind, message });
    setError('');
    if (kind === 'edit') {
      clearAttachment();
      setDraft(message.body);
    } else if (target?.kind === 'edit') {
      setDraft('');
    }
    composerRef.current?.focus();
  }

  function cancelAction() {
    if (target?.kind === 'edit') setDraft('');
    setTarget(undefined);
    setError('');
  }

  async function deleteMessage(messageId: string) {
    setBusy(true);
    setError('');
    try {
      await groupsClient.deleteDirectMessage({ peerId, messageId });
      if (target?.message.messageId === messageId) cancelAction();
      await load();
      onMessageSent?.();
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage || 'Unable to delete message.');
    } finally {
      setBusy(false);
    }
  }

  async function send() {
    const rawDraft = draft.trim();
    if ((!rawDraft && !attachment) || busy || uploading) return;
    setBusy(true);
    setUploading(Boolean(attachment));
    setError('');
    try {
      if (target?.kind === 'edit') {
        await groupsClient.editDirectMessage({ peerId, messageId: target.message.messageId, body: rawDraft });
        setTarget(undefined);
        setDraft('');
        await load();
        onMessageSent?.();
        return;
      }
      let photoId: string | undefined;
      const body = rawDraft;

      if (attachment) {
        photoId = await uploadChatPhotoDraft({
          draft: attachment,
          peerId,
          onProgress: next => setAttachment(next),
        });
      }

      const replyTo = target?.message.messageId;
      if (!retryRef.current || retryRef.current.replyTo !== replyTo || retryRef.current.body !== body || retryRef.current.photoId !== photoId) {
        retryRef.current = { id: randomUuid(), body, photoId, replyTo };
      }
      await groupsClient.sendDirectMessage({
        peerId,
        messageId: retryRef.current.id,
        body,
        photoId,
        replyTo,
      });
      retryRef.current = undefined;
      setTarget(undefined);
      setDraft('');
      clearAttachment();
      await load();
      onMessageSent?.();
    } catch (reason) {
      setError(
        reason instanceof ConnectError
          ? reason.rawMessage || 'Unable to send message.'
          : reason instanceof Error
            ? reason.message
            : 'Unable to send message.',
      );
    } finally {
      setBusy(false);
      setUploading(false);
    }
  }

  const canSend = !busy && !uploading && Boolean(draft.trim() || attachment);

  return (
    <section className={chatStyles.chatPanel} aria-label={`Direct messages with ${peerName}`}>
      <div className={chatStyles.chatMessages} role="log" ref={logRef}>
        {more && (
          <button
            type="button"
            disabled={loading}
            onClick={() => {
              setLoading(true);
              setPages(n => n + 1);
            }}
          >
            {loading ? 'Loading earlier messages…' : 'Load earlier messages'}
          </button>
        )}
        {!messages.length && !loading && (
          <div className={chatStyles.emptyState}>
            <span className={chatStyles.emptyIcon}>{getInitials(peerName)}</span>
            <h2>{peerName}</h2>
            <p>This is the beginning of your direct message history with {peerName}.</p>
          </div>
        )}
        {messages.map((m, idx) => {
          const older = messages[idx - 1];
          const curDate = new Date(m.createdAt);
          const oldDate = older ? new Date(older.createdAt) : undefined;
          const showDay =
            !oldDate || Number.isNaN(oldDate.valueOf()) || curDate.toDateString() !== oldDate.toDateString();
          const burst =
            !showDay &&
            !m.replyTo &&
            Boolean(older) &&
            older!.authorId === m.authorId &&
            curDate.getTime() - oldDate!.getTime() < 5 * 60_000;
          const invite = groupInviteToken(m.body);

          return (
            <div key={m.messageId}>
              {showDay && !Number.isNaN(curDate.valueOf()) && (
                <div className={socialStyles.dayDivider}>
                  {curDate.toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}
                </div>
              )}
              <MessageActions
                className={`${chatStyles.message} ${burst ? chatStyles.burst : ''}`}
                disabled={busy}
                onReply={() => beginAction('reply', m)}
                onEdit={m.mine ? () => beginAction('edit', m) : undefined}
                onDelete={m.canDelete ? () => {
                  if (window.confirm('Delete this message for everyone?')) void deleteMessage(m.messageId);
                } : undefined}
              >
                {burst ? (
                  <time className={chatStyles.gutterTime} dateTime={m.createdAt}>
                    {curDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                  </time>
                ) : (
                  <button
                    type="button"
                    className={chatStyles.avatar}
                    style={{ border: 0, cursor: onPressProfile ? 'pointer' : 'default' }}
                    aria-label={onPressProfile ? `View ${m.author}'s profile` : undefined}
                    onClick={
                      onPressProfile
                        ? () => onPressProfile({ userId: m.authorId, displayName: m.author, isMe: m.mine })
                        : undefined
                    }
                  >
                    {getInitials(m.author)}
                  </button>
                )}
                <div>
                  {!burst && (
                    <div className={chatStyles.authorRow}>
                      <button
                        type="button"
                        style={{ padding: 0, color: 'var(--ink)', fontWeight: 700, fontSize: 15 }}
                        onClick={
                          onPressProfile
                            ? () => onPressProfile({ userId: m.authorId, displayName: m.author, isMe: m.mine })
                            : undefined
                        }
                      >
                        {m.author}
                      </button>
                      {m.mine && (
                        <span className={`${socialStyles.chip} ${socialStyles.chipAccent}`}>
                          You
                        </span>
                      )}
                      <time dateTime={m.createdAt}>
                        {curDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                      </time>
                    </div>
                  )}
                  {m.replyTo && <blockquote>{previewMessageBody(m.quote) || 'Message unavailable'}</blockquote>}
                  {m.photoId && <ChatPhotoAttachment key={m.photoId} peerId={peerId} photoId={m.photoId} />}
                  {(!m.photoId || m.body !== 'Photo') ? (
                    invite ? <a href={groupInviteLink('', invite)}>Join group from invite</a> : <p>{previewMessageBody(m.body)}</p>
                  ) : null}
                  {m.edited && <small>Edited</small>}
                </div>
              </MessageActions>
            </div>
          );
        })}
      </div>

      <div className={chatStyles.composerWrap}>
        {error && <p role="alert" style={{ color: '#ffb4b6', fontSize: 13, marginBottom: 6 }}>{error}</p>}
        {attachment && (
          <div className={mediaStyles.draftBar}>
            <img
              src={attachment.previewUrl}
              alt={attachment.file.name}
              className={mediaStyles.draftThumb}
            />
            <div className={mediaStyles.draftMeta}>
              <strong>
                {uploading
                  ? 'Sending photo…'
                  : attachment.file.name}
              </strong>
              <small>Private attachment in this direct message</small>
            </div>
            <div className={mediaStyles.draftActions}>
              {error && !uploading && (
                <button type="button" className={mediaStyles.draftRetry} onClick={() => void send()}>
                  Retry
                </button>
              )}
              <button
                type="button"
                className={mediaStyles.draftRemove}
                aria-label="Remove attachment"
                disabled={busy}
                onClick={clearAttachment}
              >
                ✕
              </button>
            </div>
          </div>
        )}
        {target && (
          <div className={chatStyles.context}>
            <span>
              {target.kind === 'edit' ? 'Editing message' : `Replying to ${target.message.author}`}
              {' · '}{previewMessageBody(target.message.body)}
            </span>
            <button type="button" disabled={busy} onClick={() => { cancelAction(); composerRef.current?.focus(); }}>Cancel</button>
          </div>
        )}
        <form
          className={chatStyles.composer}
          onSubmit={e => {
            e.preventDefault();
            void send();
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            hidden
            accept={ALLOWED_CHAT_IMAGE_TYPES.join(',')}
            onChange={handleFileChange}
          />
          <button
            type="button"
            className={mediaStyles.attachBtn}
            aria-label="Attach photo"
            title="Send photo in DM"
            disabled={busy || uploading || target?.kind === 'edit'}
            onClick={() => fileInputRef.current?.click()}
          >
            +
          </button>
          <textarea
            ref={composerRef}
            rows={1}
            maxLength={2000}
            aria-label={attachment ? 'Optional caption' : `Message ${peerName}`}
            placeholder={attachment ? 'Add a caption (optional)…' : `Message @${peerName}`}
            readOnly={busy || uploading}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
          />
          <button
            type="submit"
            disabled={!canSend}
            className={chatStyles.sendBtn}
            aria-label="Send"
            title={uploading ? 'Sending…' : 'Send'}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m4 4 16 8-16 8 3-8-3-8Zm3 8h13" />
            </svg>
          </button>
        </form>
      </div>
    </section>
  );
}
