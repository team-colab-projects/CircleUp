import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Code, ConnectError, createClient, type Transport } from '@connectrpc/connect';
import { useConversation, type ChatRealtimeConfig } from './conversation';
import { GroupsService, type ChatEntry } from '@circleup/generated/web/groups/v1/groups_pb';

export function retainUnchangedMessages(previous: ChatEntry[], incoming: ChatEntry[]): ChatEntry[] {
  if (previous.length !== incoming.length) return incoming;
  const unchanged = previous.every((message, index) => {
    const next = incoming[index];
    return next &&
      message.messageId === next.messageId &&
      message.authorId === next.authorId &&
      message.author === next.author &&
      message.createdAt === next.createdAt &&
      message.body === next.body &&
      message.edited === next.edited &&
      message.mine === next.mine &&
      message.canDelete === next.canDelete &&
      message.replyTo === next.replyTo &&
      message.quote === next.quote &&
      message.photoId === next.photoId;
  });
  return unchanged ? previous : incoming;
}

export function useChat(
  transport: Transport,
  groupId: string,
  uuid: () => string,
  token?: string,
  realtime?: ChatRealtimeConfig,
) {
  const client = useMemo(() => createClient(GroupsService, transport), [transport]);
  const options = useMemo(() => ({
    headers: token ? { Authorization: 'Bearer ' + token } : undefined, timeoutMs: 10000,
  }), [token]);
  const fetchPage = useCallback(
    (before: string, signal?: AbortSignal, after?: string) =>
      client.listMessages({ groupId, before, after: after ?? '' }, { ...options, signal }),
    [client, groupId, options],
  );
  const { messages, loading, more, denied, problem, load, loadOlder, patch } = useConversation(
    'group',
    groupId,
    fetchPage,
    realtime ?? (token ? { token } : undefined),
  );
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [target, setTarget] = useState<{ kind: 'reply' | 'edit'; message: ChatEntry }>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const retry = useRef<{ id: string; body: string; replyTo?: string; photoId?: string } | undefined>(undefined);

  function cancel() {
    setTarget(undefined);
    setDraft('');
    setError('');
    retry.current = undefined;
  }

  async function submit(remove?: ChatEntry, extra?: { photoId?: string; body?: string }) {
    const nextBody = (extra?.body ?? draft).trim();
    const photoId = extra?.photoId;
    if (denied || pending.current || (!remove && !nextBody && !photoId)) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try {
      const body = nextBody;
      if (remove) {
        await client.deleteMessage({ groupId, messageId: remove.messageId }, options);
        patch(rows => rows.filter(row => row.messageId !== remove.messageId));
        if (target?.message.messageId === remove.messageId) cancel();
      } else if (target?.kind === 'edit') {
        await client.editMessage({ groupId, messageId: target.message.messageId, body }, options);
        patch(rows => rows.map(row => row.messageId === target.message.messageId ? { ...row, body, edited: true } : row));
        cancel();
      } else {
        const replyTo = target?.message.messageId;
        if (!retry.current || retry.current.body !== body || retry.current.replyTo !== replyTo || retry.current.photoId !== photoId) {
          retry.current = { id: uuid(), body, replyTo, photoId };
        }
        const sent = await client.sendMessage({ groupId, messageId: retry.current.id, body, replyTo, photoId }, options);
        patch(rows => rows.some(row => row.messageId === sent.messageId) ? rows : [...rows, { $typeName: "groups.v1.ChatEntry", messageId: sent.messageId, author: "You", authorId: "", body, createdAt: new Date().toISOString(), edited: false, mine: true, canDelete: true, replyTo: replyTo ?? "", quote: target?.message.body.slice(0, 120) ?? "", photoId, avatarKey: "", avatarColor: "" }]);
        cancel();
      }
      void load();
      return true;
    } catch (e) {
      setError(ConnectError.from(e).rawMessage || 'Message action failed. Try again.');
      return false;
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  return {
    messages, loading, more, problem, error, draft, setDraft, busy: busy || denied, target, cancel, submit,
    loadOlder,
    start(kind: 'reply' | 'edit', message: ChatEntry) {
      setTarget({ kind, message });
      setError('');
      if (kind === 'edit') setDraft(message.body);
      else if (target?.kind === 'edit') setDraft('');
    },
  };
}
