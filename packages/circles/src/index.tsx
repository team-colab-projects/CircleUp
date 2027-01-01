import { useEffect, useMemo, useState } from 'react';
import type { Transport } from '@connectrpc/connect';
import { client, type Group, type Member } from './api';
import { useCachedValue } from './cache';
import { groupData, groupKey, type GroupData } from './prefetch';
import { Context, type Kit, useAction } from './ui';
import { Expenses } from './expenses';
import { Events } from './events';
import { Photos } from './photos';
import { Polls } from './polls';
export { groupInviteLink, groupInviteToken } from './invite-link';
export { retainUnchangedMessages, useChat } from './chat';
export { previewMessageBody } from './message-preview';
export { isRingingPush, readPushRoute, type PushRoute } from './push-route';
export type { Kit, UploadFile } from './ui';
const tabs = { Expenses, Events, Polls, Photos };
export type ActivitySection = keyof typeof tabs;
export function activitySectionForNotification(category: string, templateKey: string): ActivitySection {
  const key = `${category} ${templateKey}`.toLowerCase();
  if (key.includes('expense')) return 'Expenses';
  if (key.includes('poll')) return 'Polls';
  if (/media|photo/.test(key)) return 'Photos';
  return 'Events';
}
type Props = {
  ui: Kit;
  transport: Transport;
  uuid: () => string;
  token?: string;
  groupId?: string;
  section?: ActivitySection;
  onSectionChange?: (section: ActivitySection) => void;
  onEventCall?: (callId: string) => void;
};
export function Circles(props: Props) {
  const [demo, preview] = useState(false);
  return (
    <Workspace
      {...props}
      key={String(demo)}
      demo={demo}
      toggle={() => preview(!demo)}
    />
  );
}
function Workspace({
  ui,
  transport,
  uuid,
  token,
  groupId,
  section,
  onSectionChange,
  onEventCall,
  demo,
  toggle,
}: Props & { demo: boolean; toggle: () => void }) {
  const api = useMemo(
    () => client(transport, uuid, token),
    [transport, uuid, token],
  );
  const { Box, Button, Label } = ui,
    { run, status, pending } = useAction(ui);
  const { value: saved, cache } = useCachedValue<GroupData>(groupKey(groupId ?? ""));
  const [groups, show] = useState<Group[]>([]),
    [selectedGroup, select] = useState<Group>(),
    [selectedMembers, fill] = useState<Member[]>([]),
    [me, identify] = useState('');
  const group = !demo && groupId ? cache ? saved?.group : selectedGroup : selectedGroup;
  const members = !demo && groupId ? cache ? saved?.members ?? [] : selectedMembers : selectedMembers;
  const [tab, pick] = useState('Expenses');
  const [pollEvent, setPollEvent] = useState<{ id: string; title: string; groupId: string }>();
  async function choose(g: Group, silent = false) {
    let cursor = '';
    const rows: Member[] = [];
    do {
      const r = await api.groups.listMembers(
        { groupId: g.groupId, page: { limit: 50, cursor } },
        api.read,
      );
      rows.push(...r.members);
      cursor = r.page?.nextCursor || '';
    } while (cursor);
    select(g);
    if (!silent) switchGroups(false);
    fill(rows);
  }
  async function loadGroups() {
    const rows: Group[] = [];
    let cursor = '';
    do {
      const result = await api.groups.listMyGroups({ status: 1, page: { cursor, limit: 50 } }, api.read);
      rows.push(...result.groups);
      cursor = result.page?.nextCursor || '';
    } while (cursor);
    return rows;
  }

  async function load() {
    if (demo) {
      const g = { groupId: 'demo', name: 'Weekend trip', myRole: 1 };
      identify('0');
      show([g]);
      select(g);
      fill(
        ['You', 'Asha', 'Kiran'].map((displayName, i) => ({
          displayName,
          userId: String(i),
        })),
      );
      return;
    }
    if (groupId) {
      const data = cache ? await cache.fetch(groupKey(groupId), () => groupData(api, groupId)) : await groupData(api, groupId);
      select(data.group); fill(data.members);
      if (!cache) identify((await api.identity.getMe({}, api.read)).userId);
      else identify(cache.user);
      return;
    }
    select(undefined);
    show([]);
    const [account, rows] = await Promise.all([
      api.identity.getMe({}, api.read),
      loadGroups(),
    ]);
    identify(account.userId);
    show(rows);
    const selected = groupId ? rows.find(row => row.groupId === groupId) : rows[0];
    if (selected) await choose(selected);
    else return 'Join an active group to share expenses and plans.';
  }
  useEffect(() => {
    if (saved && cache) identify(cache.user);
    if (saved) void load().catch(() => {});
    else void run(load);
  }, [api, groupId, cache]);
  useEffect(() => {
    if (demo || !group) return;
    let cancelled = false;
    const timer = setInterval(() => {
      void (cache && groupId ? cache.fetch(groupKey(groupId), () => groupData(api, groupId)) : choose(group, true)).catch(() => {
        if (!cancelled) {
          // Keep current members visible if a background poll fails.
        }
      });
    }, 15_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [api, demo, group?.groupId, cache]);
  const [switching, switchGroups] = useState(false);
  const activeSection = section ?? tab;
  const [visited, visit] = useState(() => [activeSection]);
  useEffect(() => {
    visit(previous => previous.includes(activeSection) ? previous : [...previous, activeSection]);
  }, [activeSection]);
  return (
    <>
      {(!groupId || demo) && (
        <Box kind="between">
          <Box kind="entry">
            <ui.Avatar group name={group?.name || 'Groups'} />
            <Box kind="body">
              <Label kind="title">{group?.name || 'Group activity'}</Label>
              <Label kind="muted">
                {group
                  ? (members.length === 1
                      ? '1 member'
                      : members.length + ' members') + (demo ? ' · Preview' : '')
                  : 'Your shared plans and expenses'}
              </Label>
            </Box>
          </Box>
          <Box kind="row">
            {!groupId && groups.length > 1 && (
              <Button
                label={switching ? 'Done' : 'Switch group'}
                on={() => switchGroups(!switching)}
              />
            )}
            {(demo || !group) && !groupId && (
              <Button
                label={demo ? 'Exit preview' : 'Try a preview'}
                on={toggle}
              />
            )}
          </Box>
        </Box>
      )}
      {demo && (
        <Label kind="muted">
          Sample group · Changes disappear when you exit.
        </Label>
      )}
      {!group && status}
      {(switching || !group) && !demo && !groupId && (
        <Box kind="row">
          {groups.map((g) => (
            <Button
              key={g.groupId}
              label={g.name}
              disabled={pending || demo}
              selected={group?.groupId === g.groupId}
              on={() => run(() => choose(g))}
            />
          ))}
          {!demo && (
            <Button
              label="Reload groups"
              disabled={pending}
              on={() => run(load)}
            />
          )}
        </Box>
      )}
      {group && (
        <Context.Provider
          key={group.groupId}
          value={{
            ui, api, me: cache?.user ?? me, members, group, demo, onEventCall,
            pollEvent: pollEvent?.groupId === group.groupId ? pollEvent : undefined,
            clearPollEvent: () => setPollEvent(undefined),
            planPollEvent: poll => {
              setPollEvent({ ...poll, groupId: group.groupId });
              if (onSectionChange) onSectionChange('Events');
              else pick('Events');
            },
          }}
        >
          {!section && <Box kind="bar">
            {Object.keys(tabs).map((x) => (
              <Button
                key={x}
                tab
                label={x}
                selected={tab === x}
                on={() => pick(x)}
              />
            ))}
          </Box>}
          {Object.entries(tabs).map(([x, Panel]) =>
            (activeSection === x || visited.includes(x)) ? (
              <ui.Section key={x} visible={activeSection === x}>
                <Panel active={activeSection === x} />
              </ui.Section>
            ) : null,
          )}
        </Context.Provider>
      )}
    </>
  );
}

export { CacheProvider, clearCircleCache, useCircleCache, useCachedValue, cacheKey, useQueryClient } from './cache';

export { useConversation, mergeLatest, mergeAfter, type ChatRealtimeConfig } from './conversation';

export { GroupPrefetch, pollKey, pollIdsKey } from './prefetch';

export { loadBatchedPhoto, clearPhotoBatchCache } from './photo-batch';
export { avatarUrlFor } from './avatar';
