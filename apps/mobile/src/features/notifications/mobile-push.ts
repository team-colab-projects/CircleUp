import { useEffect, useRef } from 'react';
import { AppState, Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { readPushRoute, type PushRoute } from '@circleup/circles';
import { DevicePlatform } from '@circleup/generated/web/notifications/v1/notifications_pb';
import { notificationsClient } from '../auth/grpc';

const registrationKey = 'circleup.push.registration';
const channelId = 'circleup-updates';
type FcmSdk = typeof import('@react-native-firebase/messaging');
type LocalNotifications = typeof import('expo-notifications');

function nativePush() {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return;
  try {
    const sdk: FcmSdk = require('@react-native-firebase/messaging');
    const messaging = sdk.getMessaging();
    const local: LocalNotifications = require('expo-notifications');
    return { sdk, messaging, local };
  } catch {
    // Expo Go or a build without Firebase configuration.
    return undefined;
  }
}

async function savedRegistration(): Promise<{ userId: string; token: string } | undefined> {
  const raw = await SecureStore.getItemAsync(registrationKey);
  return raw ? JSON.parse(raw) : undefined;
}

let operation = Promise.resolve();
let signingOut = false;
function serialize(work: () => Promise<void>) {
  const next = operation.then(work, work);
  operation = next.catch(() => undefined);
  return next;
}

async function ensureAndroidChannel(local: LocalNotifications) {
  if (Platform.OS === 'android') {
    await local.setNotificationChannelAsync(channelId, {
      name: 'CircleUp updates', importance: local.AndroidImportance.HIGH,
    });
  }
}

function register(userId: string, accessToken: string, isCurrent = () => true) {
  return serialize(async () => {
    const native = nativePush();
    if (!native || signingOut || !isCurrent()) return;
    const { sdk, messaging, local } = native;
    const options = { headers: { Authorization: `Bearer ${accessToken}` }, timeoutMs: 5000 };
    const saved = await savedRegistration();
    const permission = await local.getPermissionsAsync();
    if (!permission.granted && permission.ios?.status !== local.IosAuthorizationStatus.PROVISIONAL) {
      if (saved?.userId === userId) {
        await notificationsClient.revokeDeviceToken({ token: saved.token }, options);
        await SecureStore.deleteItemAsync(registrationKey);
      }
      return;
    }
    if (Platform.OS === 'ios' && !messaging.isDeviceRegisteredForRemoteMessages) {
      await sdk.registerDeviceForRemoteMessages(messaging);
    }
    await ensureAndroidChannel(local);
    if (saved && saved.userId !== userId) {
      await sdk.deleteToken(messaging);
      await local.dismissAllNotificationsAsync();
    }
    const token = await sdk.getToken(messaging);
    if (signingOut || !isCurrent()) return;
    if (saved?.userId === userId && saved.token !== token) {
      await notificationsClient.revokeDeviceToken({ token: saved.token }, options);
    }
    await SecureStore.setItemAsync(registrationKey, JSON.stringify({ userId, token }));
    await notificationsClient.registerDeviceToken({
      token, expectedUserId: userId, platform: Platform.OS === 'ios' ? DevicePlatform.IOS : DevicePlatform.ANDROID,
    }, options);
  });
}

export async function enableMobilePush(userId: string, accessToken: string) {
  const native = nativePush();
  if (!native) throw new Error('Push requires a Firebase-configured CircleUp build on a real device.');
  const { local } = native;
  await ensureAndroidChannel(local);
  const permission = await local.requestPermissionsAsync();
  if (!permission.granted && permission.ios?.status !== local.IosAuthorizationStatus.PROVISIONAL) {
    throw new Error('Notifications are blocked. You can enable them in device settings.');
  }
  await register(userId, accessToken);
}

export async function revokeMobilePush(accessToken: string) {
  signingOut = true;
  return serialize(async () => {
    const saved = await savedRegistration();
    const native = nativePush();
    if (saved) {
      try {
        await notificationsClient.revokeDeviceToken({ token: saved.token }, {
          headers: { Authorization: `Bearer ${accessToken}` }, timeoutMs: 5000,
        });
        await native?.sdk.deleteToken(native.messaging).catch(() => undefined);
      } catch (error) {
        if (!native) throw error;
        await native.sdk.deleteToken(native.messaging);
      }
      await SecureStore.deleteItemAsync(registrationKey);
    }
    await native?.local.dismissAllNotificationsAsync();
    native?.local.clearLastNotificationResponse();
  });
}

// Background notification messages are displayed by the OS.
export function initializeMobilePush() {
  const native = nativePush();
  if (!native) return;
  native.sdk.setBackgroundMessageHandler(native.messaging, async () => {});
  native.local.setNotificationHandler({
    handleNotification: async notification => {
      const local = notification.request.content.data.circleupLocal === true;
      return { shouldShowBanner: local, shouldShowList: local, shouldPlaySound: local, shouldSetBadge: false };
    },
  });
}

export function useMobilePush(
  userId: string,
  accessToken: string,
  onOpen: (route: PushRoute) => void,
  isVisible: (route: PushRoute) => boolean,
) {
  const handlers = useRef({ onOpen, isVisible });
  handlers.current = { onOpen, isVisible };
  const handled = useRef(new Set<string>());

  useEffect(() => {
    const native = nativePush();
    if (!userId || !native) return;
    const { sdk, messaging, local } = native;
    let active = true;
    signingOut = false;
    const refresh = () => void register(userId, accessToken, () => active).catch(() => undefined);
    const open = (data?: Record<string, unknown>) => {
      if (!active || signingOut) return;
      const route = readPushRoute(data, userId);
      const id = data?.notificationId;
      if (!route || typeof id !== 'string' || handled.current.has(id)) return;
      if (handled.current.size >= 100) handled.current.clear();
      handled.current.add(id);
      handlers.current.onOpen(route);
    };
    const readLocalResponse = (response: ReturnType<typeof local.getLastNotificationResponse>) => {
      if (!response || !active) return;
      open(response.notification.request.content.data);
      local.clearLastNotificationResponse();
    };
    const appState = AppState.addEventListener('change', state => { if (state === 'active') refresh(); });
    const tokenChanged = sdk.onTokenRefresh(messaging, refresh);
    const opened = sdk.onNotificationOpenedApp(messaging, message => open(message.data));
    const localOpened = local.addNotificationResponseReceivedListener(readLocalResponse);
    const received = sdk.onMessage(messaging, async message => {
      if (!active || signingOut || AppState.currentState !== 'active' || message.data?.recipientId !== userId) return;
      const route = readPushRoute(message.data, userId);
      if (route?.kind === 'call' && route.expiresAt * 1000 <= Date.now()) return;
      if (route && handlers.current.isVisible(route)) return;
      if (!message.notification?.title) return;
      await local.scheduleNotificationAsync({
        identifier: typeof message.data?.notificationId === 'string' ? message.data.notificationId : undefined,
        content: {
          title: message.notification.title, body: message.notification.body,
          data: { ...message.data, circleupLocal: true },
        },
        trigger: Platform.OS === 'android' ? { channelId } : null,
      }).catch(() => undefined);
    });
    void sdk.getInitialNotification(messaging).then(message => open(message?.data)).catch(() => undefined);
    readLocalResponse(local.getLastNotificationResponse());
    refresh();
    return () => {
      active = false;
      appState.remove();
      tokenChanged();
      opened();
      localOpened.remove();
      received();
    };
  }, [userId, accessToken]);
}
