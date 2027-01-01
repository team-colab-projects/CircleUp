'use client';

import { randomUuid } from '../lib/random-uuid';
import { CacheProvider, GroupPrefetch } from '@circleup/circles';
import { webCircleStorage } from '../lib/circle-cache';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ConnectError } from '@connectrpc/connect';
import styles from './member-workspace.module.css';
import { GroupActivity } from '../features/groups/activity';
import { AccountPanel } from '../features/users/account-panel';
import { SafetyPanel } from '../features/users/safety-panel';
import { GroupsPanel } from '../features/groups/groups-panel';
import { GroupChatPanel } from '../features/groups/group-chat-panel';
import { MembersPanel } from '../features/groups/members-panel';
import {
  MemberProfileModal,
  type WebProfileTarget,
  type WebSocialSnapshot,
} from '../features/groups/member-profile-modal';
import { InviteModal } from '../features/groups/invite-modal';
import { CreateJoinGroupModal } from '../features/groups/create-join-modal';
import { DirectChatPanel } from '../features/social/direct-chat-panel';
import {
  CUSTOM_SWATCHES,
  loadGroupCustomization,
  loadProfileCustomization,
  saveGroupCustomization,
  type GroupCustomization,
  type ProfileCustomization,
} from '../lib/customization-store';
import { deleteSharedIcon, uploadSharedIcon, webAvatarUrl } from '../lib/avatar-upload';
import socialStyles from '../features/social/social.module.css';
import { LocationPanel } from '../features/location/location-panel';
import { CallsPanel, type IncomingCallEvent } from '../features/calls/calls-panel';
import { useGroupVoice } from '../features/calls/use-group-voice';
import { IncomingCallBanner } from '../features/calls/incoming-call-banner';
import {
  NotificationsPanel,
  type NotificationTargetView,
} from '../features/notifications/notifications-panel';
import { GuardianPanel } from '../features/guardian/guardian-panel';
import { useEffectiveConfig } from '../features/rules/config-polling';
import { CallStatus, CallType } from '@circleup/generated/web/calls/v1/calls_pb';
import { callsClient, groupsClient, identityClient, notificationsClient, transport } from '../features/auth/grpc';
import type { GroupSummary } from '@circleup/generated/web/groups/v1/groups_pb';
import { groupInviteToken, isRingingPush, previewMessageBody, type ActivitySection, type PushRoute } from '@circleup/circles';
import { useWebPush } from '../features/notifications/web-push';

import {
  clearWorkspaceState,
  isGroupScopedView,
  loadWorkspaceState,
  saveWorkspaceState,
  type SavedWorkspaceState,
  type WorkspaceView,
} from '../lib/workspace-state';

const paths = {
  profile: 'M20 21v-2a5 5 0 0 0-5-5H9a5 5 0 0 0-5 5v2M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  compass: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Zm4.24-14.24-2.12 6.36-6.36 2.12 2.12-6.36 6.36-2.12Z',
  at: 'M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm4 0v1a3 3 0 0 0 6 0v-5a10 10 0 1 0-4 8',
  hash: 'M10 3 8 21m8-18-2 18M4 9h16M3 15h16',
  overview: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  members: 'M15 20v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m18 0v-2a4 4 0 0 0-3-4m-5-6a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm3-4a4 4 0 0 1 0 8',
  activity: 'M3 12h4l3-7 4 14 3-7h4',
  pin: 'M19 10c0 4-7 10-7 10S5 14 5 10a7 7 0 0 1 14 0Zm-7-2a2 2 0 1 0 0 4 2 2 0 0 0 0-4Z',
  speaker: 'M4 9h4l4-4v14l-4-4H4zm12 0q3 3 0 6m3-9q6 6 0 12',
  micOff: 'M2 2l20 20M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V5a3 3 0 0 0-5.94-.6M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .74-.12 1.46-.33 2.13M12 19v3M8 22h8',
  phone: 'M8 3H4a1 1 0 0 0-1 1c0 9.4 7.6 17 17 17a1 1 0 0 0 1-1v-4l-5-2-2 2a13 13 0 0 1-6-6l2-2z',
  camera: 'M2 6h14v12H2zM22 8l-6 4 6 4V8Z',
  bell: 'M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9Zm-4.27 13a2 2 0 0 1-3.46 0',
  shield: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z',
  plus: 'M12 5v14M5 12h14',
  check: 'm5 12 5 5L20 7',
  menu: 'M4 6h16M4 12h16M4 18h16',
  close: 'm6 6 12 12M6 18 18 6',
  userPlus: 'M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2m8-10a4 4 0 1 0 0-8 4 4 0 0 0 0 8Zm11-3v6m3-3h-6',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Zm10 2-4.35-4.35',
  settings: 'M10 3h4l1 3 3 1 3-1 1 3-2 2v3l2 2-2 3-3-1-2 1-1 3h-4l-1-3-3-1-3 1-1-3 2-2v-3L2 9l2-3 3 1 2-1zm5 9a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
  calendar: 'M4 6h16v14H4zM8 4v4m8-4v4M4 10h16',
  photos: 'M4 4h16v16H4zM4 17l5-5 4 4 3-3 4 4M15 8h.01',
  wallet: 'M4 6h16v13H4zM4 10h16m-6 5h3',
};

function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

function getInitials(name: string): string {
  return (
    name
      .match(/[\p{L}\p{N}]+/gu)
      ?.slice(0, 2)
      .map(word => word[0])
      .join('')
      .toUpperCase() || 'G'
  );
}

function shortTime(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.valueOf())) return '';
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

const VIEW_TITLES: Record<WorkspaceView, string> = {
  messages: 'Discover',
  dm: 'Direct Message',
  chat: 'Chat',
  members: 'Members',
  groups: 'Overview',
  activity: 'Group activity',
  location: 'Map',
  calls: 'Group call',
  notifications: 'Notifications',
  guardian: 'Guardian & Consent',
  safety: 'Safety and privacy',
  account: 'Profile settings',
};

export function MemberWorkspace({
  email,
  onSignOut,
}: {
  email: string;
  onSignOut: () => void;
}) {
  const [navigationOpen, setNavigationOpen] = useState(true);
  const [menuScope, setMenuScope] = useState<'home' | 'group'>('home');
  const [view, setView] = useState<WorkspaceView>('messages');
  const [selectedGroupId, setSelectedGroupId] = useState('');
  const [selectedGroupName, setSelectedGroupName] = useState('');
  const [workspaceRestored, setWorkspaceRestored] = useState(false);
  const restoredRef = useRef<SavedWorkspaceState | undefined>(undefined);
  const pushSelectedGroup = useRef(false);
  const [groups, setGroups] = useState<GroupSummary[]>([]);
  const [activitySection, setActivitySection] = useState<ActivitySection>('Events');
  const [search, setSearch] = useState('');
  const [profileOpen, setProfileOpen] = useState(false);
  const [profileName, setProfileName] = useState(email || 'You');
  const [currentUserId, setCurrentUserId] = useState('');
  const [unreadCount, setUnreadCount] = useState(0);
  const [incomingCall, setIncomingCall] = useState<IncomingCallEvent>();
  const [pushCall, setPushCall] = useState<{ call: IncomingCallEvent; route: Extract<PushRoute, { kind: 'call' }> }>();
  const [pushNotice, setPushNotice] = useState('');
  const [directCall, setDirectCall] = useState<{ peerId: string; peerName: string; type: CallType }>();
  const dismissedCall = useRef('');
  const [lastEventCallId, setLastEventCallId] = useState<string>();

  // Social / DMs / Modals
  const [socialError, setSocialError] = useState(false);
  const [social, setSocial] = useState<WebSocialSnapshot>({
    friends: [], incoming: [], outgoing: [],
  });
  const callFriends = useRef(social.friends);
  callFriends.current = social.friends;
  const hasFriends = social.friends.length > 0;
  const [activeDm, setActiveDm] = useState<{ peerId: string; peerName: string }>();
  const activeDmRef = useRef(activeDm);
  activeDmRef.current = activeDm;
  const [profileTarget, setProfileTarget] = useState<WebProfileTarget>();
  const [inviteOpen, setInviteOpen] = useState(false);
  const [linkedToken, setLinkedToken] = useState<string>();
  const [createJoinOpen, setCreateJoinOpen] = useState(false);
  const [groupIconOpen, setGroupIconOpen] = useState(false);
  const [profileCustom, setProfileCustom] = useState<ProfileCustomization>({});
  const [groupCustomMap, setGroupCustomMap] = useState<Record<string, GroupCustomization>>({});
  const [addFriendOpen, setAddFriendOpen] = useState(false);
  const groupIconDialogRef = useRef<HTMLDialogElement>(null);
  const [friendEmail, setFriendEmail] = useState('');
  const [friendBusy, setFriendBusy] = useState(false);
  const [friendError, setFriendError] = useState('');
  const [friendNotice, setFriendNotice] = useState('');

  useEffect(() => {
    const openInvite = () => {
      const token = groupInviteToken(window.location.hash);
      if (!token) return;
      window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search);
      setLinkedToken(token);
      setCreateJoinOpen(true);
    };
    openInvite();
    window.addEventListener('hashchange', openInvite);
    return () => window.removeEventListener('hashchange', openInvite);
  }, []);

  const navigationTrigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const settingsDialog = useRef<HTMLDialogElement>(null);

  const config = useEffectiveConfig();
  const locationEnabled = config.isFeatureEnabled('location', true);
  const callsEnabled = config.isFeatureEnabled('calls', true);
  const maxSharingSeconds = config.getInt('location.maxSharingSeconds', 86_400);

  const selectGroup = useCallback((groupId: string, groupName: string) => {
    setSelectedGroupId(groupId);
    setSelectedGroupName(groupName);
  }, []);

  const closeNavigation = useCallback(() => {
    setNavigationOpen(false);
    navigationTrigger.current?.focus();
  }, []);

  const navigate = useCallback(
    (next: WorkspaceView) => {
      setView(next);
      closeNavigation();
    },
    [closeNavigation],
  );

  const openActivity = (section: ActivitySection) => {
    setActivitySection(section);
    navigate('activity');
  };

  const openDm = useCallback(
    (peerId: string, peerName: string) => {
      setActiveDm({ peerId, peerName });
      setView('dm');
      closeNavigation();
    },
    [closeNavigation],
  );

  const voice = useGroupVoice({
    groupId: selectedGroupId,
    groupName: selectedGroupName,
    currentUserId,
    featureEnabled: callsEnabled,
    onDisconnectedToChat: disconnectedGroupId => {
      if (!disconnectedGroupId) {
        setDirectCall(undefined);
        setView(current => current === 'calls' ? 'dm' : current);
      } else if (disconnectedGroupId === selectedGroupId) {
        setView(current => (current === 'calls' ? 'chat' : current));
      }
    },
  });

  const handleOpenGroupVoice = useCallback(
    async (opts?: { groupId?: string; groupName?: string; eventCallId?: string }) => {
      const targetGroupId = opts?.groupId || selectedGroupId;
      const targetGroupName = opts?.groupName || selectedGroupName;
      if (!targetGroupId) return;
      setDirectCall(undefined);
      setLastEventCallId(opts?.eventCallId);
      setView('calls');
      closeNavigation();
      const outcome = await voice.joinGroupVoice({
        groupId: targetGroupId,
        groupName: targetGroupName,
        eventCallId: opts?.eventCallId,
      });
      if (outcome === 'failed') {
        setView(current => (current === 'calls' ? 'chat' : current));
        setNavigationOpen(true);
      }
    },
    [closeNavigation, selectedGroupId, selectedGroupName, voice],
  );

  async function openDirectCall(peer: { peerId: string; peerName: string }, type: CallType, callId?: string) {
    if (voice.connectionState === 'connecting') return;
    setDirectCall({ ...peer, type });
    openDm(peer.peerId, peer.peerName);
    setView('calls');
    await voice.joinGroupVoice({ peerId: peer.peerId, groupName: peer.peerName, type, eventCallId: callId });
  }

  async function openPush(route: PushRoute, foreground = false) {
    try {
      setPushNotice('');
      if (route.kind === 'direct') {
        const { friends } = await groupsClient.listSocialOverview({});
        const friend = friends.find(item => item.userId === route.peerId);
        if (!friend) throw new Error('Conversation unavailable.');
        openDm(friend.userId, friend.displayName);
      } else if (route.kind === 'group') {
        const { group } = await groupsClient.getGroup({ groupId: route.groupId });
        if (!group) throw new Error('Conversation unavailable.');
        pushSelectedGroup.current = true;
        selectGroup(group.groupId, group.name);
        setMenuScope('group');
        navigate('chat');
      } else {
        if (!callsEnabled || voice.activeCall || voice.connectionState === 'connecting' || dismissedCall.current === route.callId) return;
        const { call } = await callsClient.getCall({ callId: route.callId });
        if (!isRingingPush(call, route, currentUserId)) throw new Error('This call is no longer ringing.');
        const friend = callFriends.current.find(item => item.userId === call.createdById);
        setPushCall({ route, call: {
          callId: call.callId, groupId: call.directRecipientId ? '' : call.groupId,
          groupName: call.directRecipientId ? 'Direct message' : groups.find(group => group.groupId === call.groupId)?.name,
          peerId: call.directRecipientId ? call.createdById : undefined,
          callerLabel: friend?.displayName || 'CircleUp user', type: call.type,
        } });
      }
    } catch {
      if (!foreground) setPushNotice(route.kind === 'call' ? 'This call is no longer ringing.' : 'This conversation is unavailable.');
    }
  }

  useWebPush(currentUserId, route => void openPush(route), route => {
    if (route.kind === 'call') {
      if (incomingCall?.callId === route.callId || pushCall?.call.callId === route.callId) return true;
      if (!callsEnabled || voice.activeCall || voice.connectionState === 'connecting') return false;
      void openPush(route, true);
      return true;
    }
    return route.kind === 'direct'
      ? view === 'dm' && activeDm?.peerId === route.peerId
      : view === 'chat' && selectedGroupId === route.groupId;
  });

  useEffect(() => {
    if (!pushCall) return;
    const timer = setTimeout(() => setPushCall(undefined), Math.max(0, pushCall.route.expiresAt * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [pushCall]);

  useEffect(() => {
    if (!callsEnabled || !currentUserId || !hasFriends || voice.activeCall || voice.connectionState === 'connecting') {
      setIncomingCall(undefined);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function pollIncoming() {
      try {
        const { calls } = await callsClient.listCalls({ directOnly: true, page: { limit: 25 } }, { signal: controller.signal });
        if (controller.signal.aborted) return;
        const call = calls.find(row =>
          row.status === CallStatus.PENDING &&
          row.directRecipientId === currentUserId &&
          row.callId !== dismissedCall.current &&
          callFriends.current.some(friend => friend.userId === row.createdById));
        const friend = callFriends.current.find(row => row.userId === call?.createdById);
        setIncomingCall(call && friend ? {
          callId: call.callId, groupId: '', groupName: 'Direct message', peerId: friend.userId,
          callerLabel: friend.displayName, type: call.type,
        } : undefined);
      } catch {
        if (!controller.signal.aborted) setIncomingCall(undefined);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(pollIncoming, 3000);
      }
    }
    void pollIncoming();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [callsEnabled, currentUserId, hasFriends, voice.activeCall, voice.connectionState]);

  const loadSocial = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await groupsClient.listSocialOverview({}, { signal });
      if (!signal?.aborted) {
        setSocialError(false);
        const nextFriends = [...res.friends];
        setSocial({
          friends: nextFriends,
          incoming: [...res.incoming],
          outgoing: [...res.outgoing],
        });
        const currentDm = activeDmRef.current;
        if (currentDm) {
          const match = nextFriends.find(f => f.userId === currentDm.peerId);
          if (!match) {
            setActiveDm(undefined);
            setView(prev => (prev === 'dm' ? 'messages' : prev));
          } else if (match.displayName && match.displayName !== currentDm.peerName) {
            setActiveDm({ peerId: currentDm.peerId, peerName: match.displayName });
          }
        }
      }
    } catch {
      if (!signal?.aborted) setSocialError(true);
    }
  }, []);

  const refreshGroups = useCallback(
    async (selectId?: string, selectName?: string) => {
      const res = await groupsClient.listMyGroups({ page: { limit: 50 } });
      setGroups(res.groups);
      if (selectId) {
        const match = res.groups.find(g => g.groupId === selectId);
        selectGroup(selectId, match?.name || selectName || '');
        setMenuScope('group');
      }
    },
    [selectGroup],
  );

  useEffect(() => {
    const saved = loadWorkspaceState();
    restoredRef.current = saved;
    if (saved) {
      setMenuScope(saved.menuScope);
      setView(saved.view);
      setSelectedGroupId(saved.selectedGroupId);
      setSelectedGroupName(saved.selectedGroupName);
      setActivitySection(saved.activitySection);
      setActiveDm(saved.activeDm);
      setNavigationOpen(saved.navigationOpen);
    }
    setWorkspaceRestored(true);

    const controller = new AbortController();
    identityClient
      .getMe({}, { signal: controller.signal })
      .then(account => {
        if (account.userId) {
          if (saved?.userId && saved.userId !== account.userId) {
            clearWorkspaceState();
            restoredRef.current = undefined;
            setMenuScope('home');
            setView('messages');
            setActiveDm(undefined);
            setActivitySection('Events');
            setSelectedGroupId('');
            setSelectedGroupName('');
          }
          setCurrentUserId(account.userId);
        }
        setProfileName(account.displayName || account.email);
        setProfileCustom(prev => {
          const local = account.userId ? loadProfileCustomization(account.userId) : prev;
          return {
            ...local,
            avatarDataUrl: webAvatarUrl(account.avatarKey),
            avatarColor: account.avatarColor || local.avatarColor,
          };
        });
      })
      .catch(() => undefined);
    notificationsClient
      .getUnreadCount({}, { signal: controller.signal })
      .then(res => setUnreadCount(res.unreadCount))
      .catch(() => undefined);
    groupsClient
      .listMyGroups({ page: { limit: 50 } }, { signal: controller.signal })
      .then(res => {
        setGroups(res.groups);
        if (pushSelectedGroup.current) return;
        const restoredGroupId = restoredRef.current?.selectedGroupId;
        if (restoredGroupId) {
          const match = res.groups.find(g => g.groupId === restoredGroupId);
          if (match) {
            selectGroup(match.groupId, match.name);
            return;
          }
          if (res.groups[0]) {
            selectGroup(res.groups[0].groupId, res.groups[0].name);
            setView(prev => (isGroupScopedView(prev) ? 'chat' : prev));
          } else {
            selectGroup('', '');
            setMenuScope('home');
            setView(prev => (isGroupScopedView(prev) ? 'messages' : prev));
          }
          return;
        }
        if (res.groups[0]) {
          selectGroup(res.groups[0].groupId, res.groups[0].name);
        }
      })
      .catch(() => undefined);
    void loadSocial(controller.signal);
    const timer = setInterval(() => void loadSocial(controller.signal), 15_000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!workspaceRestored) return;
    saveWorkspaceState({
      userId: currentUserId || restoredRef.current?.userId,
      menuScope,
      view,
      selectedGroupId,
      selectedGroupName,
      activitySection,
      activeDm,
      navigationOpen,
    });
  }, [
    workspaceRestored,
    currentUserId,
    menuScope,
    view,
    selectedGroupId,
    selectedGroupName,
    activitySection,
    activeDm,
    navigationOpen,
  ]);

  async function submitFriendByEmail() {
    const trimmed = friendEmail.trim();
    if (!trimmed || friendBusy) return;
    setFriendBusy(true);
    setFriendError('');
    setFriendNotice('');
    try {
      const res = await groupsClient.sendFriendRequest({ email: trimmed });
      setFriendEmail('');
      setFriendNotice(
        res.status === 'accepted'
          ? `${res.displayName || 'User'} added to Direct Messages!`
          : `Friend request sent to ${res.displayName || trimmed}.`,
      );
      await loadSocial();
    } catch (reason) {
      setFriendError(ConnectError.from(reason).rawMessage || 'Unable to send request.');
    } finally {
      setFriendBusy(false);
    }
  }

  async function respondIncoming(requestId: string, accept: boolean) {
    if (friendBusy) return;
    setFriendBusy(true);
    try {
      await groupsClient.respondFriendRequest({ requestId, accept });
      await loadSocial();
    } catch {
      // ignore
    } finally {
      setFriendBusy(false);
    }
  }

  async function cancelOutgoing(requestId: string) {
    if (friendBusy) return;
    setFriendBusy(true);
    try {
      await groupsClient.cancelFriendRequest({ requestId });
      await loadSocial();
    } catch {
      // ignore
    } finally {
      setFriendBusy(false);
    }
  }

  useEffect(() => {
    if (!currentUserId) return;
    const local = loadProfileCustomization(currentUserId);
    setProfileCustom(prev => ({
      ...local,
      avatarDataUrl: prev.avatarDataUrl,
      avatarColor: prev.avatarColor || local.avatarColor,
    }));
  }, [currentUserId]);

  useEffect(() => {
    const map: Record<string, GroupCustomization> = {};
    for (const g of groups) {
      const local = loadGroupCustomization(g.groupId);
      map[g.groupId] = {
        iconDataUrl: webAvatarUrl(g.iconKey),
        iconColor: g.iconColor || local.iconColor,
      };
    }
    setGroupCustomMap(map);
  }, [groups]);

  useEffect(() => {
    const d = groupIconDialogRef.current;
    if (!d) return;
    if (groupIconOpen && !d.open) d.showModal();
    if (!groupIconOpen && d.open) d.close();
  }, [groupIconOpen]);

  async function handleGroupIconUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !selectedGroupId) return;
    try {
      const iconKey = await uploadSharedIcon(file, selectedGroupId);
      const next: GroupCustomization = {
        ...(groupCustomMap[selectedGroupId] ?? {}),
        iconDataUrl: webAvatarUrl(iconKey),
      };
      setGroupCustomMap(prev => ({ ...prev, [selectedGroupId]: next }));
      setGroups(prev => prev.map(g => (g.groupId === selectedGroupId ? { ...g, iconKey } : g)));
      saveGroupCustomization(selectedGroupId, next);
    } catch (reason) {
      window.alert(reason instanceof Error ? reason.message : 'Could not upload group icon.');
    }
  }

  async function setGroupIconColor(hex: string) {
    if (!selectedGroupId) return;
    const next: GroupCustomization = {
      ...(groupCustomMap[selectedGroupId] ?? {}),
      iconColor: hex,
    };
    setGroupCustomMap(prev => ({ ...prev, [selectedGroupId]: next }));
    saveGroupCustomization(selectedGroupId, next);
    try {
      await groupsClient.updateGroupAppearance({ groupId: selectedGroupId, iconColor: hex });
      setGroups(prev => prev.map(g => (g.groupId === selectedGroupId ? { ...g, iconColor: hex } : g)));
    } catch (reason) {
      window.alert(ConnectError.from(reason).rawMessage || 'Could not update group color.');
    }
  }

  async function clearGroupIcon() {
    if (!selectedGroupId) return;
    try {
      await deleteSharedIcon(selectedGroupId);
      const next: GroupCustomization = {
        ...(groupCustomMap[selectedGroupId] ?? {}),
        iconDataUrl: undefined,
      };
      setGroupCustomMap(prev => ({ ...prev, [selectedGroupId]: next }));
      setGroups(prev => prev.map(g => (g.groupId === selectedGroupId ? { ...g, iconKey: '' } : g)));
      saveGroupCustomization(selectedGroupId, next);
    } catch (reason) {
      window.alert(reason instanceof Error ? reason.message : 'Could not remove group icon.');
    }
  }

  const showingHome = menuScope === 'home' || !selectedGroupId;
  const activeGroup = groups.find(g => g.groupId === selectedGroupId);
  const homeBadge = social.incoming.length + unreadCount;
  const q = search.trim().toLowerCase();

  const filteredFriends = social.friends.filter(
    f =>
      !q ||
      f.displayName.toLowerCase().includes(q) ||
      f.lastMessage.toLowerCase().includes(q),
  );
  const filteredGroups = groups.filter(g => !q || g.name.toLowerCase().includes(q));

  const groupTools: {
    label: string;
    icon: keyof typeof paths;
    view: WorkspaceView;
    section?: ActivitySection;
  }[] = [
    { label: 'Overview', icon: 'overview', view: 'groups' },
    { label: 'Members', icon: 'members', view: 'members' },
    { label: 'Events', icon: 'calendar', view: 'activity', section: 'Events' },
    { label: 'Map', icon: 'pin', view: 'location' },
    { label: 'Album', icon: 'photos', view: 'activity', section: 'Photos' },
    { label: 'Expenses', icon: 'wallet', view: 'activity', section: 'Expenses' },
    { label: 'Polls', icon: 'activity', view: 'activity', section: 'Polls' },
  ];

  const headerTitle =
    view === 'dm' && activeDm
      ? activeDm.peerName
      : view === 'activity'
        ? activitySection === 'Photos'
          ? 'Album'
          : activitySection
        : VIEW_TITLES[view];

  const headerSubtitle =
    view === 'calls' && directCall
      ? directCall.peerName
      : view === 'dm'
      ? 'Direct Message'
      : ['chat', 'members', 'groups', 'activity', 'location', 'calls'].includes(view) &&
          (activeGroup?.name || selectedGroupName)
        ? activeGroup?.name || selectedGroupName
        : 'CircleUp';

  const offeredCall = !voice.activeCall && voice.connectionState !== 'connecting' ? pushCall?.call ?? incomingCall : undefined;
  return (
    <CacheProvider user={currentUserId} storage={webCircleStorage}>
    <GroupPrefetch groupId={selectedGroupId} transport={transport} uuid={randomUuid} />
    <div className={`${styles.messenger} ${navigationOpen ? styles.navigationOpen : ''}`}>
      {offeredCall && (
        <IncomingCallBanner
          call={offeredCall}
          onAccept={async call => {
            if (pushCall?.call.callId === call.callId) {
              const route = pushCall.route;
              const result = await callsClient.getCall({ callId: call.callId }).catch(() => undefined);
              setPushCall(undefined);
              if (!isRingingPush(result?.call, route, currentUserId)) {
                setIncomingCall(undefined);
                setPushNotice('This call is no longer ringing.');
                return;
              }
            }
            if (call.peerId) {
              dismissedCall.current = call.callId;
              setIncomingCall(undefined);
              void openDirectCall({ peerId: call.peerId, peerName: call.callerLabel }, call.type, call.callId);
              return;
            }
            setSelectedGroupId(call.groupId);
            if (call.groupName) setSelectedGroupName(call.groupName);
            setIncomingCall(undefined);
            void handleOpenGroupVoice({
              groupId: call.groupId,
              groupName: call.groupName || selectedGroupName,
              eventCallId: call.callId,
            });
          }}
          onDecline={call => {
            dismissedCall.current = call.callId;
            setIncomingCall(undefined);
            setPushCall(undefined);
            if (call.peerId) void callsClient.endCall({ callId: call.callId }).catch(() => undefined);
          }}
        />
      )}

      <button
        type="button"
        className={styles.navigationShade}
        aria-label="Close navigation"
        tabIndex={-1}
        onClick={closeNavigation}
      />

      <aside className={styles.serverNavigation} id="circle-navigation" aria-label="CircleUp navigation">
        {/* Far-left Discord Server Rail (#1E1F22) */}
        <nav className={styles.circleRail} aria-label="Groups">
          <button
            type="button"
            onClick={() => {
              setMenuScope('home');
              setActiveDm(undefined);
              setView('messages');
            }}
            className={`${styles.circleTile} ${styles.circleHome}`}
            aria-label="Discover and direct messages"
            aria-current={showingHome ? 'page' : undefined}
            title="Discover"
          >
            <Icon name="compass" size={22} />
            {homeBadge > 0 && (
              <span className={styles.railBadge} aria-label="Notifications and requests">
                {homeBadge > 9 ? '9+' : homeBadge}
              </span>
            )}
          </button>
          <span className={styles.circleRailDivider} aria-hidden="true" />
          {groups.map(group => {
            const gCustom = groupCustomMap[group.groupId];
            return (
              <button
                key={group.groupId}
                type="button"
                className={styles.circleTile}
                style={{
                  background: gCustom?.iconColor || undefined,
                  overflow: 'hidden',
                }}
                aria-label={group.name}
                title={group.name}
                aria-current={!showingHome && selectedGroupId === group.groupId ? 'page' : undefined}
                onClick={() => {
                  selectGroup(group.groupId, group.name);
                  setMenuScope('group');
                  setView('chat');
                }}
              >
                {gCustom?.iconDataUrl ? (
                  <img
                    src={gCustom.iconDataUrl}
                    alt=""
                    style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                  />
                ) : (
                  getInitials(group.name)
                )}
              </button>
            );
          })}
          <button
            type="button"
            onClick={() => setCreateJoinOpen(true)}
            className={`${styles.circleTile} ${styles.createCircle}`}
            aria-label="Create or join a group"
            title="Create or join a group"
          >
            <Icon name="plus" />
          </button>
        </nav>

        {/* Rounded Channel / Discover Panel (#2B2D31) */}
        <div className={styles.channelSidebar}>
          <header className={styles.channelHeading}>
            <strong>{showingHome ? 'Discover' : selectedGroupName || 'Circle'}</strong>
            {!showingHome && selectedGroupId && (
              <button
                type="button"
                className={styles.iconButton}
                aria-label="Set group icon"
                title="Set group icon"
                onClick={() => setGroupIconOpen(true)}
              >
                <Icon name="photos" size={16} />
              </button>
            )}
            {!showingHome && selectedGroupId && (
              <button
                type="button"
                className={styles.iconButton}
                style={{ color: 'var(--green)' }}
                aria-label="Invite people to this group"
                title="Invite people"
                onClick={() => setInviteOpen(true)}
              >
                <Icon name="plus" size={18} />
              </button>
            )}
            <button
              ref={closeButton}
              type="button"
              className={`${styles.iconButton} ${styles.closeNavigation}`}
              aria-label="Close navigation"
              onClick={closeNavigation}
            >
              <Icon name="close" />
            </button>
          </header>

          <nav
            className={styles.channelList}
            aria-label={showingHome ? 'Discover and direct messages' : 'Group channels'}
          >
            <div className={styles.dmSearchWrap}>
              <Icon name="search" size={15} />
              <input
                aria-label={showingHome ? 'Search DMs and circles' : 'Search channels'}
                placeholder={showingHome ? 'Search DMs & circles…' : 'Search channels…'}
                value={search}
                onChange={event => setSearch(event.target.value)}
              />
              {showingHome && (
                <button
                  type="button"
                  className={styles.iconButton}
                  style={{ width: 28, minHeight: 28, color: addFriendOpen ? '#bcc2ff' : undefined }}
                  aria-label="Add friend"
                  title="Add friend"
                  aria-expanded={addFriendOpen}
                  onClick={() => {
                    setAddFriendOpen(v => !v);
                    setFriendError('');
                    setFriendNotice('');
                  }}
                >
                  <Icon name="userPlus" size={16} />
                </button>
              )}
            </div>

            {showingHome ? (
              <>
                {addFriendOpen && (
                  <div className={styles.addFriendBox}>
                    <strong>Add Friend</strong>
                    <small>Send a friend request by registered email.</small>
                    <input
                      className={styles.groupInput}
                      type="email"
                      placeholder="friend@example.com"
                      value={friendEmail}
                      onChange={e => setFriendEmail(e.target.value)}
                    />
                    {friendError && (
                      <small style={{ color: '#ffb4b6' }}>{friendError}</small>
                    )}
                    {friendNotice && (
                      <small style={{ color: '#5fd18b' }}>{friendNotice}</small>
                    )}
                    <button
                      type="button"
                      disabled={friendBusy || !friendEmail.trim()}
                      onClick={() => void submitFriendByEmail()}
                    >
                      {friendBusy ? 'Sending…' : 'Send Friend Request'}
                    </button>
                  </div>
                )}

                {(social.incoming.length > 0 || social.outgoing.length > 0) && (
                  <>
                    <h2 className={styles.railSection}>
                      FRIEND REQUESTS · {social.incoming.length + social.outgoing.length}
                    </h2>
                    {social.incoming.map(req => (
                      <div key={req.friendshipId} className={styles.memberRow} style={{ background: 'var(--bg-user)', borderRadius: 8, marginBottom: 4 }}>
                        <span
                          className={styles.avatar}
                          style={{ ...(req.avatarColor ? { background: req.avatarColor } : {}), overflow: 'hidden' }}
                          aria-hidden="true"
                        >
                          {webAvatarUrl(req.avatarKey) ? (
                            <img src={webAvatarUrl(req.avatarKey)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                          ) : (
                            getInitials(req.displayName)
                          )}
                        </span>
                        <div className={styles.dmRowText}>
                          <strong>{req.displayName}</strong>
                          <small>Incoming request</small>
                        </div>
                        <button
                          type="button"
                          className={styles.iconButton}
                          style={{ width: 28, minHeight: 28, background: 'var(--green)', color: '#1e1f22' }}
                          aria-label={`Accept ${req.displayName}`}
                          onClick={() => void respondIncoming(req.friendshipId, true)}
                        >
                          <Icon name="check" size={14} />
                        </button>
                        <button
                          type="button"
                          className={styles.iconButton}
                          style={{ width: 28, minHeight: 28, background: 'var(--bg-selected)' }}
                          aria-label={`Decline ${req.displayName}`}
                          onClick={() => void respondIncoming(req.friendshipId, false)}
                        >
                          <Icon name="close" size={14} />
                        </button>
                      </div>
                    ))}
                    {social.outgoing.map(req => (
                      <div key={req.friendshipId} className={styles.memberRow} style={{ background: 'var(--bg-user)', borderRadius: 8, marginBottom: 4 }}>
                        <span
                          className={styles.avatar}
                          style={{ ...(req.avatarColor ? { background: req.avatarColor } : {}), overflow: 'hidden' }}
                          aria-hidden="true"
                        >
                          {webAvatarUrl(req.avatarKey) ? (
                            <img src={webAvatarUrl(req.avatarKey)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                          ) : (
                            getInitials(req.displayName)
                          )}
                        </span>
                        <div className={styles.dmRowText}>
                          <strong>{req.displayName}</strong>
                          <small>Pending · Sent</small>
                        </div>
                        <button
                          type="button"
                          className={styles.iconButton}
                          style={{ width: 28, minHeight: 28, background: 'var(--bg-selected)' }}
                          aria-label={`Cancel request to ${req.displayName}`}
                          onClick={() => void cancelOutgoing(req.friendshipId)}
                        >
                          <Icon name="close" size={14} />
                        </button>
                      </div>
                    ))}
                  </>
                )}

                <h2 className={styles.railSection}>
                  DIRECT MESSAGES · {filteredFriends.length}
                </h2>
                {socialError && <p role="alert">Friends and requests could not refresh. Retrying…</p>}
                {filteredFriends.map(f => {
                  const preview = f.lastMessage
                    ? (f.lastSenderId === currentUserId ? 'You: ' : '') + previewMessageBody(f.lastMessage)
                    : 'Click to start a private chat';
                  return (
                    <button
                      key={f.friendshipId}
                      type="button"
                      className={`${styles.channelRow} ${styles.dmRow}`}
                      aria-current={view === 'dm' && activeDm?.peerId === f.userId ? 'page' : undefined}
                      onClick={() => openDm(f.userId, f.displayName)}
                    >
                      <span
                        className={styles.avatar}
                        style={{ ...(f.avatarColor ? { background: f.avatarColor } : {}), overflow: 'hidden' }}
                        aria-hidden="true"
                      >
                        {webAvatarUrl(f.avatarKey) ? (
                          <img src={webAvatarUrl(f.avatarKey)} alt="" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                        ) : (
                          getInitials(f.displayName)
                        )}
                        <i className={styles.onlineDot} />
                      </span>
                      <span className={styles.dmRowText}>
                        <span style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                          <strong>{f.displayName}</strong>
                          {f.lastMessageAt && <small>{shortTime(f.lastMessageAt)}</small>}
                        </span>
                        <small>{preview}</small>
                      </span>
                    </button>
                  );
                })}
                {!filteredFriends.length && (
                  <p>
                    {q ? 'No matching friends.' : 'No direct messages yet. Add a friend to start chatting.'}
                  </p>
                )}
              </>
            ) : (
              <>
                <h2 className={styles.railSection}>CHANNEL</h2>
                {(!q || 'chat'.includes(q)) && (
                  <button
                    type="button"
                    className={styles.channelRow}
                    aria-current={view === 'chat' ? 'page' : undefined}
                    onClick={() => navigate('chat')}
                  >
                    <Icon name="hash" size={17} />
                    <span>Chat</span>
                  </button>
                )}

                <h2 className={styles.railSection}>CIRCLE TOOLS</h2>
                {groupTools
                  .filter(item => !q || item.label.toLowerCase().includes(q))
                  .map(item => (
                    <button
                      key={item.label}
                      type="button"
                      className={styles.channelRow}
                      aria-current={
                        view === item.view && (!item.section || activitySection === item.section)
                          ? 'page'
                          : undefined
                      }
                      onClick={() => (item.section ? openActivity(item.section) : navigate(item.view))}
                    >
                      <Icon name={item.icon} size={17} />
                      <span>{item.label}</span>
                    </button>
                  ))}

                <h2 className={styles.railSection}>VOICE</h2>
                {(!q || 'group call'.includes(q)) && (
                  <div className={styles.voiceChannel}>
                    <button
                      type="button"
                      className={styles.channelRow}
                      aria-label={
                        voice.connectionState === 'connecting' && !voice.activeCall
                          ? 'Group call, connecting'
                          : voice.activeCall?.groupId === selectedGroupId
                            ? 'Group call, connected'
                            : 'Group call'
                      }
                      aria-current={view === 'calls' ? 'page' : undefined}
                      aria-busy={voice.connectionState === 'connecting' && !voice.activeCall}
                      onClick={() => void handleOpenGroupVoice()}
                    >
                      <Icon name="speaker" size={17} />
                      <span>Group call</span>
                      {voice.connectionState === 'connecting' && !voice.activeCall ? (
                        <em className={styles.voiceStatusText}>Connecting…</em>
                      ) : voice.activeCall?.groupId === selectedGroupId && !voice.activeCall.isEventCall ? (
                        <em className={styles.voiceStatusText}>
                          {voice.connectionState === 'reconnecting' ? 'Reconnecting…' : 'In call'}
                        </em>
                      ) : null}
                    </button>
                    {voice.joinError && !voice.activeCall && (
                      <div className={styles.voiceErrorRow} role="alert">
                        <span>{voice.joinError}</span>
                        <button
                          type="button"
                          className={styles.voiceRetryBtn}
                          onClick={() => void handleOpenGroupVoice()}
                        >
                          Retry
                        </button>
                      </div>
                    )}
                    {voice.channelMembers.length > 0 && (
                      <ul
                        className={styles.voiceMemberList}
                        aria-label="Members in Group call"
                      >
                        {voice.channelMembers.map(member => (
                          <li key={member.userId} className={styles.voiceMemberItem}>
                            <span
                              className={`${styles.voiceAvatar} ${member.speaking ? styles.voiceAvatarSpeaking : ''}`}
                              aria-hidden="true"
                            >
                              {getInitials(member.displayName)}
                            </span>
                            <span className={styles.voiceMemberName} title={member.displayName}>
                              {member.displayName}
                            </span>
                            {member.isSelf && <span className={styles.voiceYouTag}>You</span>}
                            {(member.muted || member.cameraOn) && (
                              <span className={styles.voiceStateIcons}>
                                {member.muted && (
                                  <span
                                    className={styles.voiceStateMuted}
                                    role="img"
                                    aria-label="Muted"
                                    title="Muted"
                                  >
                                    <Icon name="micOff" size={14} />
                                  </span>
                                )}
                                {member.cameraOn && (
                                  <span
                                    className={styles.voiceStateCam}
                                    role="img"
                                    aria-label="Camera on"
                                    title="Camera on"
                                  >
                                    <Icon name="camera" size={14} />
                                  </span>
                                )}
                              </span>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </>
            )}
          </nav>
        </div>

        {/* Floating bottom User Dock (Bell, Shield, Settings Gear) */}
        <div className={styles.userDock} style={{ cursor: 'default' }}>
          <span
            className={styles.avatar}
            style={{ background: profileCustom.avatarColor || undefined, overflow: 'hidden' }}
            aria-hidden="true"
          >
            {profileCustom.avatarDataUrl ? (
              <img
                src={profileCustom.avatarDataUrl}
                alt=""
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              />
            ) : profileName ? (
              getInitials(profileName)
            ) : (
              'C'
            )}
            <i className={styles.onlineDot} />
          </span>
          <div className={styles.userMetaText} style={{ flex: 1 }}>
            <strong title={profileName}>{profileName}</strong>
            <small>{profileCustom.statusText?.trim() || 'Online'}</small>
          </div>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="Notifications"
            title="Notifications"
            style={{ position: 'relative' }}
            onClick={() => navigate('notifications')}
          >
            <Icon name="bell" size={17} />
            {unreadCount > 0 && (
              <span className={styles.railBadge} style={{ right: 0, top: 0, bottom: 'auto' }}>
                {unreadCount > 9 ? '9+' : unreadCount}
              </span>
            )}
          </button>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="Guardian"
            title="Guardian"
            onClick={() => navigate('guardian')}
          >
            <Icon name="shield" size={17} />
          </button>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="Profile settings"
            title="Profile settings"
            onClick={() => {
              closeNavigation();
              setProfileOpen(true);
              settingsDialog.current?.showModal();
            }}
          >
            <Icon name="settings" size={17} />
          </button>
        </div>
      </aside>

      {/* Modals */}
      <dialog
        ref={settingsDialog}
        className={styles.settingsDialog}
        aria-labelledby="profile-settings-title"
        onClose={() => setProfileOpen(false)}
      >
        <div className={styles.dialogHeader}>
          <h2 id="profile-settings-title">Profile settings</h2>
          <button
            type="button"
            className={styles.iconButton}
            aria-label="Close profile settings"
            onClick={() => settingsDialog.current?.close()}
          >
            <Icon name="close" />
          </button>
        </div>
        {profileOpen && (
          <AccountPanel
            onSignOut={onSignOut}
            onProfileChange={(nextName, nextCustom) => {
              if (nextName) setProfileName(nextName);
              if (nextCustom) setProfileCustom(nextCustom);
            }}
          />
        )}
      </dialog>

      <dialog
        ref={groupIconDialogRef}
        className={socialStyles.dialog}
        onClose={() => setGroupIconOpen(false)}
        onClick={e => {
          if (e.target === groupIconDialogRef.current) setGroupIconOpen(false);
        }}
      >
        <div className={socialStyles.modalHeader}>
          <h2>Group Server Icon</h2>
          <button
            type="button"
            className={socialStyles.closeBtn}
            aria-label="Close"
            onClick={() => setGroupIconOpen(false)}
          >
            ✕
          </button>
        </div>
        <div className={socialStyles.modalBody}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
            <div
              style={{
                width: 60,
                height: 60,
                borderRadius: 18,
                background: groupCustomMap[selectedGroupId]?.iconColor || 'var(--accent)',
                overflow: 'hidden',
                display: 'grid',
                placeItems: 'center',
                color: '#fff',
                fontWeight: 700,
                fontSize: 20,
              }}
            >
              {groupCustomMap[selectedGroupId]?.iconDataUrl ? (
                <img
                  src={groupCustomMap[selectedGroupId]!.iconDataUrl}
                  alt=""
                  style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                />
              ) : (
                getInitials(selectedGroupName || 'G')
              )}
            </div>
            <div style={{ display: 'grid', gap: 6, flex: 1 }}>
              <label className={socialStyles.primaryBtn} style={{ cursor: 'pointer' }}>
                {groupCustomMap[selectedGroupId]?.iconDataUrl ? 'Change icon' : 'Upload icon'}
                <input type="file" accept="image/*" hidden onChange={e => void handleGroupIconUpload(e)} />
              </label>
              {groupCustomMap[selectedGroupId]?.iconDataUrl && (
                <button type="button" className={socialStyles.dangerBtn} onClick={() => void clearGroupIcon()}>
                  Remove image
                </button>
              )}
            </div>
          </div>
          <span className={socialStyles.sectionLabel}>Icon color</span>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {CUSTOM_SWATCHES.map(hex => {
              const selected =
                (groupCustomMap[selectedGroupId]?.iconColor || '').toLowerCase() === hex.toLowerCase();
              return (
                <button
                  key={hex}
                  type="button"
                  onClick={() => void setGroupIconColor(hex)}
                  style={{
                    width: 30,
                    height: 30,
                    borderRadius: '50%',
                    background: hex,
                    border: selected ? '2px solid #fff' : '2px solid transparent',
                    cursor: 'pointer',
                  }}
                />
              );
            })}
          </div>
        </div>
      </dialog>

      <MemberProfileModal
        member={profileTarget}
        social={social}
        onClose={() => setProfileTarget(undefined)}
        onSocialChanged={loadSocial}
        onOpenDm={openDm}
      />

      <InviteModal
        visible={inviteOpen}
        groupId={selectedGroupId}
        groupName={selectedGroupName || 'Group'}
        friends={social.friends}
        onClose={() => setInviteOpen(false)}
        onDmSent={() => void loadSocial()}
      />

      <CreateJoinGroupModal
        visible={createJoinOpen}
        linkedToken={linkedToken}
        onClose={() => { setCreateJoinOpen(false); setLinkedToken(undefined); }}
        onSuccess={async (groupId, groupName) => {
          await refreshGroups(groupId, groupName);
          navigate('chat');
        }}
      />

      {/* Main Content Stage (clean header — no call or settings redirect buttons) */}
      <main className={styles.conversationStage}>
        <header className={`${styles.conversationHeader} ${view === 'messages' && !pushNotice ? styles.blankHeader : ''}`}>
          <button
            ref={navigationTrigger}
            type="button"
            className={`${styles.iconButton} ${styles.mobileBack}`}
            aria-label="Open navigation"
            aria-expanded={navigationOpen}
            aria-controls="circle-navigation"
            onClick={() => setNavigationOpen(true)}
          >
            <Icon name="menu" />
          </button>
          {view !== 'messages' && (
            <>
              {view === 'dm' && <Icon name="at" size={19} />}
              {view === 'chat' && <Icon name="hash" size={19} />}
              {view === 'members' && <Icon name="members" size={19} />}
              {view === 'groups' && <Icon name="overview" size={18} />}
              {view === 'activity' && <Icon name="activity" size={19} />}
              {view === 'location' && <Icon name="pin" size={19} />}
              {view === 'calls' && <Icon name="speaker" size={19} />}
              {view === 'notifications' && <Icon name="bell" size={19} />}
              {view === 'guardian' && <Icon name="shield" size={19} />}
              {view === 'safety' && <Icon name="shield" size={19} />}
              <div className={styles.conversationTitle}>
                <h1>{headerTitle}</h1>
                <small>{headerSubtitle}</small>
              </div>
              {view === 'calls' && directCall && !voice.activeCall && !voice.busy && (
                <button type="button" onClick={() => {
                  openDm(directCall.peerId, directCall.peerName);
                  setDirectCall(undefined);
                }}>Back to message</button>
              )}
              {view === 'dm' && activeDm && callsEnabled && (
                <div className={styles.dmCallActions} role="group" aria-label="Direct calls">
                  <button type="button" className={styles.iconButton} aria-label="Start voice call" title="Start voice call"
                    disabled={voice.busy} onClick={() => void openDirectCall(activeDm, CallType.AUDIO)}>
                    <Icon name="phone" size={20} />
                  </button>
                  <button type="button" className={styles.iconButton} aria-label="Start video call" title="Start video call"
                    disabled={voice.busy} onClick={() => void openDirectCall(activeDm, CallType.VIDEO)}>
                    <Icon name="camera" size={20} />
                  </button>
                </div>
              )}
              {view === 'dm' && activeDm && (
                <button
                  type="button"
                  className={styles.iconButton}
                  aria-label={`View ${activeDm.peerName}'s profile`}
                  title="View profile"
                  onClick={() =>
                    setProfileTarget({ userId: activeDm.peerId, displayName: activeDm.peerName, isMe: false })
                  }
                >
                  <Icon name="profile" size={18} />
                </button>
              )}
            </>
          )}
          {pushNotice && <p role="status">{pushNotice}</p>}
        </header>

        <div className={styles.stageBody}>
          <div className={styles.stageContent}>
            {view === 'account' ? (
              <AccountPanel onSignOut={onSignOut} onProfileChange={setProfileName} />
            ) : view === 'safety' ? (
              <SafetyPanel />
            ) : view === 'dm' && activeDm ? (
              <DirectChatPanel
                key={activeDm.peerId}
                peerId={activeDm.peerId}
                peerName={activeDm.peerName}
                onMessageSent={() => void loadSocial()}
                onPressProfile={target => setProfileTarget(target)}
              />
            ) : view === 'chat' ? (
              <GroupChatPanel
                key={selectedGroupId}
                groupId={selectedGroupId}
                groupName={activeGroup?.name || selectedGroupName}
                myAvatarDataUrl={profileCustom.avatarDataUrl}
                myAvatarColor={profileCustom.avatarColor}
                onPressProfile={target => setProfileTarget(target)}
              />
            ) : view === 'members' ? (
              <MembersPanel
                groupId={selectedGroupId}
                currentUserId={currentUserId}
                onSelectMember={target => setProfileTarget(target)}
              />
            ) : view === 'groups' ? (
              <GroupsPanel
                selectedGroupId={selectedGroupId}
                onSelectGroup={selectGroup}
                onGroupsChange={setGroups}
                onOpenDialog={() => setCreateJoinOpen(true)}
                onOpenActivity={openActivity}
                onOpenChat={() => navigate('chat')}
                onOpenMap={() => navigate('location')}
                onOpenCalls={() => void handleOpenGroupVoice()}
              />
            ) : view === 'activity' ? (
              <GroupActivity groupId={selectedGroupId} section={activitySection} onSectionChange={openActivity}
                onEventCall={callId => {
                  void handleOpenGroupVoice({ eventCallId: callId });
                }} />
            ) : view === 'location' ? (
              <LocationPanel
                groupId={selectedGroupId}
                groupName={selectedGroupName}
                featureEnabled={locationEnabled}
                maxSharingSeconds={maxSharingSeconds}
              />
            ) : view === 'calls' ? (
              <CallsPanel
                voice={voice}
                groupName={directCall?.peerName ?? selectedGroupName}
                currentUserId={currentUserId}
                onRetry={() => directCall
                  ? void openDirectCall(directCall, directCall.type)
                  : void handleOpenGroupVoice({ eventCallId: lastEventCallId })}
                chat={directCall ? (
                  <DirectChatPanel key={directCall.peerId} peerId={directCall.peerId} peerName={directCall.peerName}
                    onMessageSent={() => void loadSocial()} onPressProfile={setProfileTarget} />
                ) : (
                  <GroupChatPanel
                    groupId={selectedGroupId}
                    groupName={activeGroup?.name || selectedGroupName}
                    myAvatarDataUrl={profileCustom.avatarDataUrl}
                    myAvatarColor={profileCustom.avatarColor}
                    onPressProfile={setProfileTarget}
                  />
                )}
              />
            ) : view === 'notifications' ? (
              <NotificationsPanel
                onUnreadCountChange={setUnreadCount}
                onNavigate={(next, groupId, section) => {
                  if (groupId) {
                    selectGroup(groupId, groups.find(g => g.groupId === groupId)?.name ?? '');
                  }
                  if (section) setActivitySection(section);
                  navigate(next);
                }}
              />
            ) : view === 'guardian' ? (
              <GuardianPanel />
            ) : null}
          </div>
        </div>
      </main>
    </div>
    </CacheProvider>
  );
}
