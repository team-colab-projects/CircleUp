import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import Constants from 'expo-constants';
import * as Store from 'expo-secure-store';
import * as Notifications from 'expo-notifications';
import { requestCameraPermissionsAsync } from 'expo-image-picker';
import { requestRecordingPermissionsAsync } from 'expo-audio';
import { requestForegroundPermissionsAsync } from 'expo-location';
import { readPushRoute, type PushRoute } from '@circleup/circles';
import { Channel, DevicePlatform } from '@circleup/generated/web/notifications/v1/notifications_pb';
import { notificationsClient } from '../auth/grpc';

const channelId = 'circleup-updates';
const tokenKey = 'circleup.android.registration';
const permissionKey = 'circleup.permissions.v1';
let startup: Promise<void> | undefined;

export function requestStartupPermissions() {
  return startup ??= (async () => {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(channelId, {
        name: 'CircleUp updates', importance: Notifications.AndroidImportance.HIGH,
      });
    }
    if (await Store.getItemAsync(permissionKey)) return;
    for (const request of [
      () => Notifications.requestPermissionsAsync(),
      requestCameraPermissionsAsync, requestRecordingPermissionsAsync, requestForegroundPermissionsAsync,
    ]) {
      await request().catch(() => undefined);
    }
    await Store.setItemAsync(permissionKey, 'asked');
  })().catch(() => console.warn('Unable to initialize CircleUp permissions.'));
}

const options = (token: string) => ({ headers: { Authorization: 'Bearer ' + token }, timeoutMs: 6000 });
let registration = Promise.resolve();
let signingOut = false;

export async function revokeMobilePush(accessToken: string) {
  signingOut = true;
  try {
    await registration;
    const token = await Store.getItemAsync(tokenKey);
    if (token) {
      await notificationsClient.revokeDeviceToken({ token }, options(accessToken));
      await Store.deleteItemAsync(tokenKey);
    }
    await Notifications.dismissAllNotificationsAsync();
    Notifications.clearLastNotificationResponse();
  } catch (error) {
    signingOut = false;
    throw error;
  }
}

export function useMobilePush(
  userId: string, accessToken: string, setUnread: (count: number) => void,
  open: (route?: PushRoute) => void, visible: (route?: PushRoute) => boolean,
) {
  const handlers = useRef({ open, visible });
  handlers.current = { open, visible };
  useEffect(() => {
    if (!userId) return;
    let active = true;
    signingOut = false;
    let remote = false;
    let permitted = false;
    let polling = false;
    let previous: Set<string> | undefined;
    const current = () => active && !signingOut;
    const auth = options(accessToken);
    Notifications.setNotificationHandler({
      handleNotification: async notification => {
        const data = notification.request.content.data;
        const show = current() && data.recipientId === userId &&
          !handlers.current.visible(readPushRoute(data, userId)) &&
          (!data.expiresAt || Number(data.expiresAt) * 1000 > Date.now());
        return { shouldShowBanner: show, shouldShowList: show, shouldPlaySound: show, shouldSetBadge: false };
      },
    });
    const respond = (response: Notifications.NotificationResponse | null) => {
      if (!response || !current()) return;
      const data = response.notification.request.content.data;
      Notifications.clearLastNotificationResponse();
      if (data.recipientId === userId) handlers.current.open(readPushRoute(data, userId));
    };
    const listener = Notifications.addNotificationResponseReceivedListener(respond);
    respond(Notifications.getLastNotificationResponse());

    // Without Firebase, surface new inbox entries only while the app is active.
    async function poll() {
      if (!current() || !permitted || remote || polling || AppState.currentState !== 'active') return;
      polling = true;
      try {
        const { items, unreadCount } = await notificationsClient.listNotifications({ page: { limit: 30 } }, auth);
        if (!current() || remote) return;
        setUnread(unreadCount);
        const fresh = items.filter(item => previous && !previous.has(item.id) && !item.read);
        if (fresh.length) {
          const { preferences } = await notificationsClient.getPreferences({}, auth);
          for (const item of fresh.reverse()) {
            if (!current() || remote || AppState.currentState !== 'active') return;
            if (preferences.some(p => p.channel === Channel.PUSH && p.category === item.category && !p.enabled)) continue;
            const data = { ...JSON.parse(item.payloadJson || '{}'), recipientId: userId,
              notificationId: item.id, templateKey: item.templateKey };
            await Notifications.scheduleNotificationAsync({
              identifier: item.id, content: { title: item.title, body: item.body, data },
              trigger: Platform.OS === 'android' ? { channelId } : null,
            });
          }
        }
        previous = new Set(items.map(item => item.id));
      } catch {
        // Keep the previous cursor for the next online poll.
      } finally { polling = false; }
    }

    function refresh() {
      registration = registration.then(async () => {
        await requestStartupPermissions();
        if (!current()) return;
        permitted = (await Notifications.getPermissionsAsync()).granted;
        const saved = await Store.getItemAsync(tokenKey);
        if (!permitted) {
          if (saved) {
            await notificationsClient.revokeDeviceToken({ token: saved }, auth);
            await Store.deleteItemAsync(tokenKey);
          }
          remote = false;
          return;
        }
        if (Platform.OS !== 'android' || !Constants.expoConfig?.extra?.androidPush) return;
        const token = (await Notifications.getDevicePushTokenAsync()).data;
        if (!current() || typeof token !== 'string') return;
        if (saved && saved !== token) await notificationsClient.revokeDeviceToken({ token: saved }, auth);
        await notificationsClient.registerDeviceToken({ expectedUserId: userId, token, platform: DevicePlatform.ANDROID }, auth);
        await Store.setItemAsync(tokenKey, token);
        remote = true;
      }).catch(() => {
        console.warn('Android push registration failed. Check Firebase and gateway configuration.');
      }).finally(() => { void poll(); });
    }
    const changed = Notifications.addPushTokenListener(refresh);
    const state = AppState.addEventListener('change', value => { if (value === 'active') refresh(); });
    const timer = setInterval(() => void poll(), 8000);
    refresh();
    return () => {
      active = false;
      clearInterval(timer);
      state.remove();
      listener.remove();
      changed.remove();
      Notifications.setNotificationHandler(null);
    };
  }, [userId, accessToken, setUnread]);
}
