import type { ActivitySection } from '@circleup/circles';
import type { NotificationTargetView } from '../features/notifications/notifications-panel';

export type WorkspaceView = NotificationTargetView | 'activity' | 'chat' | 'members' | 'dm';

export interface SavedWorkspaceState {
  userId?: string;
  menuScope: 'home' | 'group';
  view: WorkspaceView;
  selectedGroupId: string;
  selectedGroupName: string;
  activitySection: ActivitySection;
  activeDm?: { peerId: string; peerName: string };
  navigationOpen: boolean;
}

const STORAGE_KEY = 'circleup:workspace';

const VALID_VIEWS = new Set<WorkspaceView>([
  'messages',
  'dm',
  'chat',
  'members',
  'groups',
  'activity',
  'location',
  'calls',
  'notifications',
  'guardian',
  'safety',
  'account',
]);

const GROUP_SCOPED_VIEWS = new Set<WorkspaceView>([
  'chat',
  'members',
  'groups',
  'activity',
  'location',
]);

const VALID_ACTIVITY_SECTIONS = new Set<ActivitySection>([
  'Events',
  'Expenses',
  'Polls',
  'Photos',
]);

export function isGroupScopedView(view: WorkspaceView): boolean {
  return GROUP_SCOPED_VIEWS.has(view);
}

export function loadWorkspaceState(): SavedWorkspaceState | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Partial<SavedWorkspaceState> | null;
    if (!parsed || typeof parsed !== 'object') return undefined;

    const selectedGroupId =
      typeof parsed.selectedGroupId === 'string' ? parsed.selectedGroupId : '';
    const selectedGroupName =
      typeof parsed.selectedGroupName === 'string' ? parsed.selectedGroupName : '';
    const activitySection: ActivitySection =
      parsed.activitySection && VALID_ACTIVITY_SECTIONS.has(parsed.activitySection)
        ? parsed.activitySection
        : 'Events';

    const activeDm =
      parsed.activeDm &&
      typeof parsed.activeDm === 'object' &&
      typeof parsed.activeDm.peerId === 'string' &&
      parsed.activeDm.peerId.length > 0 &&
      typeof parsed.activeDm.peerName === 'string'
        ? { peerId: parsed.activeDm.peerId, peerName: parsed.activeDm.peerName }
        : undefined;

    let view: WorkspaceView =
      parsed.view && VALID_VIEWS.has(parsed.view) ? parsed.view : 'messages';
    let menuScope: 'home' | 'group' =
      parsed.menuScope === 'group' && selectedGroupId ? 'group' : 'home';

    // Don't drop a reloaded tab onto a disconnected call stage.
    if (view === 'calls') {
      if (activeDm && menuScope === 'home') {
        view = 'dm';
      } else if (selectedGroupId) {
        view = 'chat';
        menuScope = 'group';
      } else {
        view = 'messages';
        menuScope = 'home';
      }
    }

    if (view === 'dm' && !activeDm) {
      view = 'messages';
      menuScope = 'home';
    }

    if (GROUP_SCOPED_VIEWS.has(view) && !selectedGroupId) {
      view = 'messages';
      menuScope = 'home';
    }

    return {
      userId: typeof parsed.userId === 'string' && parsed.userId ? parsed.userId : undefined,
      menuScope,
      view,
      selectedGroupId,
      selectedGroupName,
      activitySection,
      activeDm,
      navigationOpen: typeof parsed.navigationOpen === 'boolean' ? parsed.navigationOpen : true,
    };
  } catch {
    return undefined;
  }
}

export function saveWorkspaceState(state: SavedWorkspaceState): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Ignore storage quota or privacy-mode errors cleanly.
  }
}

export function clearWorkspaceState(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage errors cleanly.
  }
}
