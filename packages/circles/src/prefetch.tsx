import { useEffect, useMemo } from 'react';
import type { Transport } from '@connectrpc/connect';
import { client, type Api, type Group, type Member } from './api';
import { cacheKey, useCircleCache } from './cache';

export type GroupData = { group: Group; members: Member[] };
export const groupKey = (id: string) => cacheKey('group', id);
export const eventsKey = (id: string) => cacheKey('events', id);
export const expensesKey = (id: string, currency = 'INR') => cacheKey('expenses', id, currency);
export const albumsKey = (id: string) => cacheKey('albums', id);
export const photosKey = (id: string, album = '') => cacheKey('photos', id, album);
export const pollIdsKey = (groupId: string) => cacheKey('pollIds', groupId);
export const pollKey = (groupId: string, pollId: string) => cacheKey('poll', groupId, pollId);

export async function groupData(api: Api, groupId: string): Promise<GroupData> {
  const [record, first] = await Promise.all([
    api.groups.getGroup({ groupId }, api.read),
    api.groups.listMembers({ groupId, page: { limit: 50 } }, api.read),
  ]);
  const group = record.group;
  if (!group) throw new Error('Group unavailable.');
  const members: Member[] = [...first.members];
  let cursor = first.page?.nextCursor ?? '';
  while (cursor) {
    const page = await api.groups.listMembers({ groupId, page: { limit: 50, cursor } }, api.read);
    members.push(...page.members);
    cursor = page.page?.nextCursor ?? '';
  }
  return { group, members };
}

export function GroupPrefetch({
  groupId,
  transport,
  uuid,
  token,
}: {
  groupId: string;
  transport: Transport;
  uuid: () => string;
  token?: string;
}) {
  const cache = useCircleCache();
  const api = useMemo(() => client(transport, uuid, token), [transport, uuid, token]);
  useEffect(() => {
    if (!groupId || !cache) return;
    const knownPolls = cache.read<string[]>(pollIdsKey(groupId)) ?? [];
    void Promise.allSettled([
      cache.fetch(groupKey(groupId), () => groupData(api, groupId)),
      cache.fetch(eventsKey(groupId), () => api.events.listEvents({ groupId }, api.read)),
      cache.fetch(expensesKey(groupId), () => api.expenses.getBalances({ groupId, currency: 'INR' }, api.read)),
      cache.fetch(albumsKey(groupId), () => api.media.listAlbums({ groupId }, api.read)),
      cache.fetch(photosKey(groupId), () => api.media.listPhotos({ groupId }, api.read)),
      ...knownPolls.slice(0, 10).map(pollId =>
        cache.fetch(pollKey(groupId, pollId), () => api.polls.getResults({ pollId }, api.read)),
      ),
    ]);
  }, [cache, groupId, api]);
  return null;
}
