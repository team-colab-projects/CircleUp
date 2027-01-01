'use client';

import { randomUuid } from '../../lib/random-uuid';
import { MessageActions } from '../social/message-actions';
import { useEffect, useRef, useState } from 'react';
import {
  previewMessageBody,
  useChat,
} from '@circleup/circles';
import { gatewayBaseUrl, transport } from '../auth/grpc';
import { webAvatarUrl } from '../../lib/avatar-upload';
import {
  ALLOWED_CHAT_IMAGE_TYPES,
  ChatPhotoAttachment,
  uploadChatPhotoDraft,
  type PendingPhotoDraft,
} from '../social/chat-media';
import mediaStyles from '../social/chat-media.module.css';
import styles from './group-chat-panel.module.css';
import socialStyles from '../social/social.module.css';

export function GroupChatPanel({
  groupId,
  groupName,
  myAvatarDataUrl,
  myAvatarColor,
  onPressProfile,
}: {
  groupId: string;
  groupName: string;
  myAvatarDataUrl?: string;
  myAvatarColor?: string;
  onPressProfile?: (target: { userId: string; displayName: string; isMe: boolean }) => void;
}) {
  if (!groupId) return <div className={styles.emptyState}>Choose a circle to open chat.</div>;
  return (
    <Conversation
      key={groupId}
      groupId={groupId}
      groupName={groupName}
      myAvatarDataUrl={myAvatarDataUrl}
      myAvatarColor={myAvatarColor}
      onPressProfile={onPressProfile}
    />
  );
}

function Conversation({
  groupId,
  groupName,
  myAvatarDataUrl,
  myAvatarColor,
  onPressProfile,
}: {
  groupId: string;
  groupName: string;
  myAvatarDataUrl?: string;
  myAvatarColor?: string;
  onPressProfile?: (target: { userId: string; displayName: string; isMe: boolean }) => void;
}) {
  const chat = useChat(transport, groupId, randomUuid, undefined, { baseUrl: gatewayBaseUrl });
  const log = useRef<HTMLDivElement>(null);
  const composer = useRef<HTMLTextAreaElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const follow = useRef(true);
  const anchor = useRef<HTMLDivElement | null>(null);
  const [unseen, setUnseen] = useState(false);
  const [attachment, setAttachment] = useState<PendingPhotoDraft>();
  const [uploading, setUploading] = useState(false);
  const [attachError, setAttachError] = useState('');

  const last = chat.messages.at(-1)?.messageId;
  const first = chat.messages[0]?.messageId;

  function bottom() {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
    follow.current = true;
    setUnseen(false);
  }
  useEffect(() => {
    if (last && follow.current) bottom();
    else if (last) setUnseen(true);
  }, [last]);
  useEffect(() => {
    if (anchor.current) anchor.current.scrollIntoView({ block: 'start' });
    anchor.current = null;
  }, [first]);
  useEffect(() => {
    if (chat.target) composer.current?.focus();
  }, [chat.target]);
  useEffect(() => {
    const node = composer.current;
    if (!node) return;
    node.style.height = 'auto';
    node.style.height = `${node.scrollHeight}px`;
  }, [chat.draft, attachment]);
  useEffect(() => {
    return () => {
      if (attachment) URL.revokeObjectURL(attachment.previewUrl);
    };
  }, [attachment]);

  function clearAttachment() {
    setAttachment(prev => {
      if (prev) URL.revokeObjectURL(prev.previewUrl);
      return undefined;
    });
    setAttachError('');
  }

  function handleFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const mime = file.type === 'image/jpg' ? 'image/jpeg' : file.type;
    if (!ALLOWED_CHAT_IMAGE_TYPES.includes(mime as (typeof ALLOWED_CHAT_IMAGE_TYPES)[number])) {
      setAttachError('Choose a JPEG, PNG, or WebP image.');
      return;
    }
    const maxBytes = 10 * 1024 * 1024;
    if (file.size > maxBytes) {
      setAttachError('Photos must be 10 MB or smaller.');
      return;
    }
    setAttachError('');
    setAttachment(prev => {
      if (prev) URL.revokeObjectURL(prev.previewUrl);
      return {
        file,
        previewUrl: URL.createObjectURL(file),
        key: randomUuid(),
      };
    });
    composer.current?.focus();
  }

  async function handleSubmit() {
    if (uploading || chat.busy) return;
    setAttachError('');
    if (!chat.target || chat.target.kind === 'reply') follow.current = true;

    if (chat.target?.kind === 'edit') {
      await chat.submit();
      return;
    }

    if (attachment) {
      setUploading(true);
      try {
        const photoId = await uploadChatPhotoDraft({
          draft: attachment,
          groupId,
          onProgress: next => setAttachment(next),
        });
        const ok = await chat.submit(undefined, {
          photoId,
          body: chat.draft.trim(),
        });
        if (ok) clearAttachment();
      } catch (reason) {
        setAttachError(reason instanceof Error ? reason.message : 'Unable to upload photo. Please retry.');
      } finally {
        setUploading(false);
      }
      return;
    }

    await chat.submit();
  }

  const busy = chat.busy || uploading;
  const canSend =
    !busy &&
    (chat.target?.kind === 'edit'
      ? Boolean(chat.draft.trim())
      : Boolean(chat.draft.trim() || attachment));

  return (
    <section className={styles.chatPanel} aria-label="Circle chat">
      <div
        className={styles.chatMessages}
        role="log"
        ref={log}
        onScroll={event => {
          const node = event.currentTarget;
          follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 72;
          if (follow.current) setUnseen(false);
        }}
      >
        {chat.more && (
          <button
            type="button"
            disabled={chat.loading}
            onClick={() => {
              anchor.current = log.current?.querySelector('[data-message]') ?? null;
              chat.loadOlder();
            }}
          >
            Load earlier messages
          </button>
        )}
        {!last && !chat.problem && (
          <div className={styles.emptyState}>
            <span className={styles.emptyIcon}>#</span>
            <h2>Welcome to #{groupName}</h2>
            <p>{chat.loading ? 'Loading messages…' : `This is the beginning of the #${groupName} channel.`}</p>
          </div>
        )}
        {chat.messages.map((m, idx) => {
          const older = chat.messages[idx - 1];
          const curDate = new Date(m.createdAt);
          const oldDate = older ? new Date(older.createdAt) : undefined;
          const showDay =
            !oldDate ||
            Number.isNaN(oldDate.valueOf()) ||
            curDate.toDateString() !== oldDate.toDateString();
          const burst =
            !showDay &&
            !m.replyTo &&
            Boolean(older) &&
            older!.authorId === m.authorId &&
            curDate.getTime() - oldDate!.getTime() < 5 * 60_000;

          return (
            <div key={m.messageId}>
              {showDay && !Number.isNaN(curDate.valueOf()) && (
                <div className={socialStyles.dayDivider}>
                  {curDate.toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}
                </div>
              )}
              <MessageActions
                className={`${styles.message} ${burst ? styles.burst : ''}`}
                disabled={busy}
                onReply={() => { chat.start('reply', m); composer.current?.focus(); }}
                onEdit={m.mine && !m.photoId ? () => { chat.start('edit', m); composer.current?.focus(); } : undefined}
                onDelete={m.canDelete ? () => {
                  if (window.confirm('Delete this message for everyone?')) void chat.submit(m);
                } : undefined}
              >
                {burst ? (
                  <time className={styles.gutterTime} dateTime={m.createdAt}>
                    {curDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                  </time>
                ) : (
                  <button
                    type="button"
                    className={styles.avatar}
                    style={{
                      border: 0,
                      cursor: onPressProfile ? 'pointer' : 'default',
                      ...((m.avatarColor || (m.mine && myAvatarColor)) ? { background: m.avatarColor || myAvatarColor } : {}),
                    }}
                    aria-label={onPressProfile ? `View ${m.author}'s profile` : undefined}
                    onClick={
                      onPressProfile
                        ? () => onPressProfile({ userId: m.authorId, displayName: m.author, isMe: m.mine })
                        : undefined
                    }
                  >
                    {(webAvatarUrl(m.avatarKey) || (m.mine ? myAvatarDataUrl : undefined)) ? (
                      <img src={webAvatarUrl(m.avatarKey) || myAvatarDataUrl} alt="" />
                    ) : (
                      m.author.slice(0, 1).toUpperCase()
                    )}
                  </button>
                )}
                <div>
                  {m.replyTo && <blockquote>{previewMessageBody(m.quote || 'Message unavailable')}</blockquote>}
                  {!burst && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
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
                      <time dateTime={m.createdAt}>
                        {curDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                      </time>
                    </div>
                  )}
                  {m.photoId && <ChatPhotoAttachment key={m.photoId} groupId={groupId} photoId={m.photoId} />}
                  {(!m.photoId || m.body !== 'Photo') ? (
                    <p>
                      {previewMessageBody(m.body)}
                      {m.edited && <small> (edited)</small>}
                    </p>
                  ) : null}
                </div>
              </MessageActions>
            </div>
          );
        })}
      </div>
      <div className={styles.composerWrap}>
        {unseen && <button type="button" onClick={bottom}>New messages ↓</button>}
        {(attachError || chat.error || chat.problem) && (
          <p role="alert" style={{ color: '#ffb4b6', fontSize: 13, marginBottom: 6 }}>
            {attachError || chat.error || chat.problem}
          </p>
        )}
        {chat.target && (
          <div className={styles.context}>
            <span>
              {chat.target.kind === 'reply'
                ? 'Replying to ' + chat.target.message.author
                : 'Editing message'}{' '}
              · {previewMessageBody(chat.target.message.body)}
            </span>
            <button type="button" disabled={busy} onClick={chat.cancel}>
              Cancel
            </button>
          </div>
        )}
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
              <small>
                Sending in #{groupName} · separate from Add to album
              </small>
            </div>
            <div className={mediaStyles.draftActions}>
              {attachError && !uploading && (
                <button type="button" className={mediaStyles.draftRetry} onClick={() => void handleSubmit()}>
                  Retry
                </button>
              )}
              <button
                type="button"
                className={mediaStyles.draftRemove}
                aria-label="Remove attachment"
                disabled={uploading}
                onClick={clearAttachment}
              >
                ✕
              </button>
            </div>
          </div>
        )}
        <form
          className={styles.composer}
          onSubmit={event => {
            event.preventDefault();
            void handleSubmit();
          }}
        >
          <input
            ref={fileInput}
            type="file"
            hidden
            accept={ALLOWED_CHAT_IMAGE_TYPES.join(',')}
            onChange={handleFileChange}
          />
          <button
            type="button"
            className={mediaStyles.attachBtn}
            aria-label="Attach photo to chat"
            title="Send photo in chat"
            disabled={busy || chat.target?.kind === 'edit'}
            onClick={() => fileInput.current?.click()}
          >
            +
          </button>
          <textarea
            ref={composer}
            rows={1}
            maxLength={2000}
            aria-label={attachment ? 'Optional caption' : 'Message'}
            readOnly={busy}
            placeholder={attachment ? 'Add a caption (optional)…' : 'Message #' + groupName}
            value={chat.draft}
            onChange={event => chat.setDraft(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                event.currentTarget.form?.requestSubmit();
              }
              if (event.key === 'Escape' && chat.target && !busy) chat.cancel();
            }}
          />
          <button
            type="submit"
            disabled={!canSend}
            className={styles.sendBtn}
            aria-label={chat.target?.kind === 'edit' ? 'Save' : 'Send'}
            title={uploading ? 'Sending…' : chat.target?.kind === 'edit' ? 'Save' : 'Send'}
          >
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none"
              stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              {chat.target?.kind === 'edit'
                ? <path d="m5 12 5 5L20 7" />
                : <path d="m4 4 16 8-16 8 3-8-3-8Zm3 8h13" />}
            </svg>
          </button>
        </form>
      </div>
    </section>
  );
}
