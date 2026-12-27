import { MessageActionSheet } from './message-action-sheet';
import Feather from '@expo/vector-icons/Feather';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Keyboard,
  FlatList,
  Image,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import { randomUUID } from 'expo-crypto';
import { ConnectError } from '@connectrpc/connect';
import { groupInviteToken, previewMessageBody, retainUnchangedMessages } from '@circleup/circles';
import type { ChatEntry } from '@circleup/generated/web/groups/v1/groups_pb';
import { groupsClient, mediaClient } from '../auth/grpc';
import { pickMedia } from '../groups/pick-media';
import { DirectPhoto } from './direct-photo';
import { DiscordAvatar, DiscordIconButton } from '../../components/discord-ui';
import { mobileColors as c } from '../mobile-styles';

type Attachment = {
  file: NonNullable<Awaited<ReturnType<typeof pickMedia>>>;
  key: string;
  uploadId?: string;
  uploaded?: boolean;
  assetId?: string;
};

interface DmRow {
  message: ChatEntry;
  day: string;
  time: string;
  showDay: boolean;
  burst: boolean;
}

function buildRows(messages: ChatEntry[]): DmRow[] {
  const rows: DmRow[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]!;
    const older = messages[i - 1];
    const currentDate = new Date(m.createdAt);
    const olderDate = older ? new Date(older.createdAt) : undefined;
    const showDay =
      !olderDate ||
      Number.isNaN(olderDate.valueOf()) ||
      currentDate.toDateString() !== olderDate.toDateString();
    const burst =
      !showDay &&
      Boolean(older) &&
      older!.authorId === m.authorId &&
      currentDate.getTime() - olderDate!.getTime() < 5 * 60_000;
    rows.push({
      message: m,
      day: Number.isNaN(currentDate.valueOf())
        ? ''
        : currentDate.toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' }),
      time: Number.isNaN(currentDate.valueOf())
        ? ''
        : currentDate.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }),
      showDay,
      burst,
    });
  }
  return rows;
}

export function DirectChat({
  peerId,
  peerName,
  accessToken,
  onMessageSent,
  onOpenInvite,
  onPressProfile,
}: {
  peerId: string;
  peerName: string;
  accessToken: string;
  onOpenInvite?: (message: string) => void;
  onMessageSent?: () => void;
  onPressProfile?: (target: { userId: string; displayName: string; isMe: boolean }) => void;
}) {
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [more, setMore] = useState(false);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState('');
  const [target, setTarget] = useState<{ kind: 'reply' | 'edit'; message: ChatEntry }>();
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [attachment, setAttachment] = useState<Attachment>();
  const [picking, setPicking] = useState(false);
  const [sendingPhoto, setSendingPhoto] = useState(false);
  const sending = useRef(false);
  const [inputHeight, setInputHeight] = useState(40);
  const input = useRef<TextInput>(null);
  const [menuMessage, setMenuMessage] = useState<ChatEntry>();
  const list = useRef<FlatList<DmRow>>(null);
  const retryRef = useRef<{ id: string; body: string; photoId?: string; replyTo?: string } | undefined>(undefined);

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const headers = { Authorization: `Bearer ${accessToken}` };
        let before = '';
        let hasMore = false;
        let all: ChatEntry[] = [];
        for (let i = 0; i < pages; i += 1) {
          const res = await groupsClient.listDirectMessages(
            { peerId, before },
            { headers, signal },
          );
          all = [...res.messages, ...all];
          hasMore = res.more;
          if (!hasMore || !res.messages[0]) break;
          before = res.messages[0].messageId;
        }
        if (signal?.aborted) return;
        setMessages(previous => retainUnchangedMessages(previous, all));
        setMore(hasMore);
        setLoadError('');
      } catch (reason) {
        if (!signal?.aborted) {
          setLoadError(ConnectError.from(reason).rawMessage || 'Unable to load direct messages.');
        }
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [accessToken, peerId, pages],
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

  async function attachPhoto() {
    if (picking || sending.current) return;
    setPicking(true);
    setError('');
    try {
      const file = await pickMedia(false, true);
      if (!file) return;
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mime) || file.size <= 0 || file.size > 10 * 1024 * 1024) {
        setError('Choose a JPEG, PNG or WebP up to 10 MB.');
        return;
      }
      setAttachment({ file, key: randomUUID() });
      retryRef.current = undefined;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Unable to open your photo library.');
    } finally {
      setPicking(false);
    }
  }

  function openActions(message: ChatEntry) {
    Keyboard.dismiss();
    setMenuMessage(message);
  }

  function beginAction(kind: 'reply' | 'edit', message: ChatEntry) {
    if (busy) return;
    setTarget({ kind, message });
    setError('');
    if (kind === 'edit') {
      setAttachment(undefined);
      setDraft(message.body);
    } else if (target?.kind === 'edit') {
      setDraft('');
    }
    input.current?.focus();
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
      await groupsClient.deleteDirectMessage({ peerId, messageId }, { headers: { Authorization: 'Bearer ' + accessToken } });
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
    const rawBody = draft.trim();
    if ((!rawBody && !attachment) || sending.current || picking) return;
    sending.current = true;
    setBusy(true);
    setSendingPhoto(Boolean(attachment));
    setError('');
    const headers = { Authorization: 'Bearer ' + accessToken };
    try {
      if (target?.kind === 'edit') {
        await groupsClient.editDirectMessage({ peerId, messageId: target.message.messageId, body: rawBody }, { headers: { Authorization: 'Bearer ' + accessToken } });
        setTarget(undefined);
        setDraft('');
        await load();
        onMessageSent?.();
        return;
      }
      const body = rawBody;
      let photoId = attachment?.assetId;
      if (attachment && !photoId) {
        const request = {
          peerId, filename: attachment.file.name,
          sizeBytes: BigInt(attachment.file.size), contentType: attachment.file.mime,
        };
        let uploadId = attachment.uploadId;
        if (!attachment.uploaded) {
          const upload = await mediaClient.createUpload(request, {
            headers: { ...headers, 'idempotency-key': attachment.key },
          });
          uploadId = upload.uploadId;
          await attachment.file.put(upload.uploadUrl);
          setAttachment({ ...attachment, uploadId, uploaded: true });
        }
        if (!uploadId) throw new Error('No photo upload is available. Select the photo again.');
        const result = await mediaClient.completeUpload({ uploadId }, {
          headers: { ...headers, 'idempotency-key': attachment.key },
          timeoutMs: 45000,
        });
        photoId = result.assetId;
        setAttachment({ ...attachment, uploadId, uploaded: true, assetId: photoId });
      }

      const replyTo = target?.message.messageId;
      if (!retryRef.current || retryRef.current.replyTo !== replyTo || retryRef.current.body !== body || retryRef.current.photoId !== photoId) {
        retryRef.current = { id: randomUUID(), body, photoId, replyTo };
      }
      await groupsClient.sendDirectMessage({ peerId, messageId: retryRef.current.id, body, photoId, replyTo }, { headers });
      retryRef.current = undefined;
      setTarget(undefined);
      setDraft('');
      setAttachment(undefined);
      setInputHeight(40);
      list.current?.scrollToOffset({ offset: 0, animated: true });
      await load();
      onMessageSent?.();
    } catch (reason) {
      setError(ConnectError.from(reason).rawMessage || 'Unable to send message.');
    } finally {
      sending.current = false;
      setBusy(false);
      setSendingPhoto(false);
    }
  }

  const rows = useMemo(() => buildRows(messages), [messages]);
  const canSend = !busy && !picking && Boolean(draft.trim() || attachment);

  return (
    <View style={s.root}>
      {!rows.length ? (
        <View style={s.empty}>
          {loading ? (
            <>
              <ActivityIndicator color={c.primary} />
              <Text style={s.emptySubtitle}>Loading messages…</Text>
            </>
          ) : (
            <>
              <DiscordAvatar name={peerName} size={68} online dotBorderColor={c.canvas} />
              <Text style={s.emptyTitle}>{peerName}</Text>
              <Text style={s.emptySubtitle}>
                This is the beginning of your direct message history with {peerName}.
              </Text>
            </>
          )}
        </View>
      ) : (
        <FlatList
          ref={list}
          inverted
          data={rows}
          keyExtractor={item => item.message.messageId}
          style={s.list}
          contentContainerStyle={s.listContent}
          keyboardShouldPersistTaps="handled"
          ListFooterComponent={
            more ? (
              <Pressable
                accessibilityRole="button"
                disabled={loading}
                onPress={() => {
                  setLoading(true);
                  setPages(n => n + 1);
                }}
                style={s.loadOlderBtn}
              >
                <Text style={s.loadOlderText}>
                  {loading ? 'Loading earlier messages…' : 'Load earlier messages'}
                </Text>
              </Pressable>
            ) : null
          }
          renderItem={({ item }) => {
            const { message: m, day, time, showDay, burst } = item;
            return (
              <View>
                {showDay && day ? (
                  <View style={s.dayWrap}>
                    <View style={s.dayLine} />
                    <Text style={s.dayLabel}>{day}</Text>
                    <View style={s.dayLine} />
                  </View>
                ) : null}
                <Pressable onLongPress={() => openActions(m)} delayLongPress={260}
                  style={({ pressed }) => [s.messageRow, burst && s.messageBurst, pressed && s.messagePressed]}>
                  {!burst ? (
                    <Pressable
                      accessibilityRole={onPressProfile ? 'button' : undefined}
                      onPress={
                        onPressProfile
                          ? () => onPressProfile({ userId: m.authorId, displayName: m.author, isMe: m.mine })
                          : undefined
                      }
                    >
                      <DiscordAvatar name={m.author} size={40} />
                    </Pressable>
                  ) : null}
                  <View style={s.details}>
                    {!burst ? (
                      <View style={s.authorRow}>
                        <Pressable
                          accessibilityRole={onPressProfile ? 'button' : undefined}
                          onPress={
                            onPressProfile
                              ? () => onPressProfile({ userId: m.authorId, displayName: m.author, isMe: m.mine })
                              : undefined
                          }
                        >
                          <Text style={s.author}>{m.author}</Text>
                        </Pressable>
                        {m.mine ? (
                          <View style={s.youBadge}>
                            <Text style={s.youBadgeText}>YOU</Text>
                          </View>
                        ) : null}
                        <Text style={s.timestamp}>{time}</Text>
                      </View>
                    ) : null}
                    {m.replyTo ? <Text style={s.timestamp} numberOfLines={1}>{previewMessageBody(m.quote) || 'Message unavailable'}</Text> : null}
                    {m.photoId ? <DirectPhoto key={m.photoId} peerId={peerId} photoId={m.photoId} accessToken={accessToken} /> : null}
                    {(() => {
                      if (onOpenInvite && groupInviteToken(m.body)) return (
                        <Pressable accessibilityRole="button" onPress={() => onOpenInvite(m.body)}>
                          <Text style={s.body}>Join group from invite</Text>
                        </Pressable>
                      );
                      if (!m.photoId || m.body !== 'Photo') return <Text style={s.body} selectable>{previewMessageBody(m.body)}</Text>;
                      return null;
                    })()}
                    {m.edited ? <Text style={s.timestamp}>Edited</Text> : null}
                  </View>
                  <Pressable accessibilityRole="button" accessibilityLabel="Message actions" hitSlop={8}
                    onPress={() => openActions(m)} style={({ pressed }) => [s.moreBtn, pressed && s.messagePressed]}>
                    <Feather name="more-vertical" size={16} color={c.secondary} accessible={false} />
                  </Pressable>
                </Pressable>
              </View>
            );
          }}
        />
      )}

      <View style={s.footer}>
        {error || loadError ? (
          <View style={s.errorBanner}>
            <Feather name="alert-circle" size={14} color={c.danger} />
            <Text accessibilityRole="alert" style={s.errorText}>
              {error || loadError}
            </Text>
          </View>
        ) : null}
        {target ? (
          <View style={s.attachment}>
            <Text style={s.attachmentName}>{target.kind === 'edit' ? 'Editing message' : `Replying to ${target.message.author}`}</Text>
            <DiscordIconButton name="x" label="Cancel message action" disabled={busy} onPress={cancelAction} />
          </View>
        ) : null}
        {attachment ? (
          <View style={s.attachment}>
            <Image accessible={false} source={{ uri: attachment.file.uri }} style={s.attachmentImage} />
            <Text accessibilityLiveRegion="polite" style={s.attachmentName} numberOfLines={1}>
              {sendingPhoto ? 'Sending photo…' : attachment.file.name}
            </Text>
            <DiscordIconButton name="x" label="Remove photo" disabled={busy} onPress={() => setAttachment(undefined)} />
          </View>
        ) : null}
        <View style={s.composer}>
          <DiscordIconButton name="image" label="Attach a photo" disabled={busy || picking || target?.kind === 'edit'} onPress={() => void attachPhoto()} />
          <TextInput
            ref={input}
            multiline
            maxLength={2000}
            style={[s.input, { height: inputHeight }]}
            placeholder={attachment ? 'Add a caption (optional)…' : `Message @${peerName}`}
            placeholderTextColor={c.secondary}
            accessibilityLabel={attachment ? 'Optional caption' : `Message ${peerName}`}
            editable={!busy}
            value={draft}
            onChangeText={setDraft}
            onContentSizeChange={({ nativeEvent }) =>
              setInputHeight(Math.max(40, Math.min(118, Math.ceil(nativeEvent.contentSize.height))))
            }
          />
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Send"
            disabled={!canSend}
            style={({ pressed }) => [
              s.sendBtn,
              !canSend && { opacity: 0.42 },
              pressed && canSend && { opacity: 0.85 },
            ]}
            onPress={() => void send()}
          >
            <Feather name="send" size={18} color="#FFFFFF" />
          </Pressable>
        </View>
      </View>

      <MessageActionSheet
        message={menuMessage}
        disabled={busy}
        canEdit={menuMessage?.mine}
        onClose={() => setMenuMessage(undefined)}
        onReply={message => beginAction('reply', message)}
        onEdit={message => beginAction('edit', message)}
        onDelete={message => void deleteMessage(message.messageId)}
      />
    </View>
  );
}

const s = StyleSheet.create({
  root: { flex: 1, backgroundColor: c.canvas },
  list: { flex: 1 },
  listContent: { paddingHorizontal: 14, paddingTop: 12, paddingBottom: 14 },
  empty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    gap: 10,
  },
  emptyTitle: { color: c.ink, fontSize: 22, fontWeight: '700', textAlign: 'center' },
  emptySubtitle: { color: c.secondary, fontSize: 14, lineHeight: 20, textAlign: 'center' },
  loadOlderBtn: {
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    marginVertical: 10,
    borderRadius: 16,
    backgroundColor: c.surface,
    borderWidth: 1,
    borderColor: c.divider,
  },
  loadOlderText: { color: c.link, fontSize: 13, fontWeight: '600' },
  dayWrap: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 16, marginBottom: 6 },
  dayLine: { flex: 1, height: 1, backgroundColor: c.divider },
  dayLabel: { color: c.secondary, fontSize: 12, fontWeight: '600' },
  messageRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 12,
    marginTop: 14,
    paddingHorizontal: 4,
  },
  messagePressed: { backgroundColor: c.hover },
  moreBtn: { width: 32, height: 32, borderRadius: 6, alignItems: 'center', justifyContent: 'center' },
  messageBurst: { marginTop: 2, paddingLeft: 56 },
  details: { flex: 1, minWidth: 0, gap: 2 },
  authorRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  author: { color: c.ink, fontSize: 15, fontWeight: '700' },
  youBadge: { paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: c.primary },
  youBadgeText: { color: '#FFFFFF', fontSize: 9, fontWeight: '700' },
  timestamp: { color: c.secondary, fontSize: 11 },
  body: { color: c.body, fontSize: 15.5, lineHeight: 22 },
  footer: {
    gap: 6,
    paddingHorizontal: 12,
    paddingTop: 6,
    paddingBottom: 10,
    backgroundColor: c.canvas,
    borderTopWidth: 1,
    borderColor: c.divider,
  },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: c.dangerSurface,
  },
  errorText: { flex: 1, color: c.danger, fontSize: 12 },
  attachment: { flexDirection: 'row', gap: 10, alignItems: 'center', padding: 8, backgroundColor: c.surface, borderRadius: 10 },
  attachmentImage: { width: 48, height: 48, borderRadius: 6 },
  attachmentName: { flex: 1, color: c.ink, fontSize: 13 },
  composer: {
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 6,
    backgroundColor: c.input,
    borderRadius: 22,
    paddingLeft: 4,
    paddingRight: 5,
    paddingVertical: 5,
  },
  input: {
    flex: 1,
    color: c.ink,
    fontSize: 15.5,
    minHeight: 40,
    maxHeight: 118,
    paddingTop: 9,
    paddingBottom: 9,
  },
  sendBtn: {
    width: 40,
    height: 40,
    borderRadius: 20,
    backgroundColor: c.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
