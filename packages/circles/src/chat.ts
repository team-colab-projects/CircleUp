import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Code, ConnectError, createClient, type Transport } from '@connectrpc/connect';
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

export function useChat(transport: Transport, groupId: string, uuid: () => string, token?: string) {
  const client = useMemo(() => createClient(GroupsService, transport), [transport]);
  const options = useMemo(() => ({
    headers: token ? { Authorization: 'Bearer ' + token } : undefined, timeoutMs: 10000,
  }), [token]);
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [more, setMore] = useState(false);
  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState(false);
  const [problem, setProblem] = useState('');
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [target, setTarget] = useState<{ kind: 'reply' | 'edit'; message: ChatEntry }>();
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const retry = useRef<{ id: string; body: string; replyTo?: string; photoId?: string } | undefined>(undefined);
  const [pages, setPages] = useState(1);
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n + 1), []);

  useEffect(() => {
    if (!groupId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function sync() {
      try {
        let before = '';
        let hasMore = false;
        let rows: ChatEntry[] = [];
        for (let i = 0; i < pages; i++) {
          const page = await client.listMessages({ groupId, before }, { ...options, signal: controller.signal });
          rows = [...page.messages, ...rows];
          hasMore = page.more;
          if (!hasMore || !page.messages[0]) break;
          before = page.messages[0].messageId;
        }
        if (controller.signal.aborted) return;
        setDenied(false);
        setMessages(previous => retainUnchangedMessages(previous, rows));
        setMore(hasMore);
        setProblem('');
      } catch (e) {
        if (controller.signal.aborted) return;
        const code = ConnectError.from(e).code;
        if (code === Code.PermissionDenied || code === Code.Unauthenticated) {
          setDenied(true);
          setTarget(undefined);
          setDraft('');
          retry.current = undefined;
          setMessages([]);
          setMore(false);
          setProblem('Chat access unavailable.');
          return;
        }
        setProblem('Could not refresh chat. Reconnecting…');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
      if (!controller.signal.aborted) timer = setTimeout(sync, 3000);
    }
    void sync();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [groupId, client, options, pages, revision]);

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
        if (target?.message.messageId === remove.messageId) cancel();
      } else if (target?.kind === 'edit') {
        await client.editMessage({ groupId, messageId: target.message.messageId, body }, options);
        cancel();
      } else {
        const replyTo = target?.message.messageId;
        if (!retry.current || retry.current.body !== body || retry.current.replyTo !== replyTo || retry.current.photoId !== photoId) {
          retry.current = { id: uuid(), body, replyTo, photoId };
        }
        await client.sendMessage({ groupId, messageId: retry.current.id, body, replyTo, photoId }, options);
        cancel();
      }
      refresh();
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
    loadOlder: () => { setLoading(true); setPages(n => n + 1); },
    start(kind: 'reply' | 'edit', message: ChatEntry) {
      setTarget({ kind, message });
      setError('');
      if (kind === 'edit') setDraft(message.body);
      else if (target?.kind === 'edit') setDraft('');
    },
  };
}
