'use client';

import { useEffect, useRef } from 'react';
import { readPushRoute, type PushRoute } from '@circleup/circles';
import { DevicePlatform } from '@circleup/generated/web/notifications/v1/notifications_pb';
import { browserSessionClient, identityClient, notificationsClient } from '../auth/grpc';

const cacheName = 'circleup-push';
const accountKey = '/circleup-push-account';
const registrationKey = 'circleup.web-push';
const configuration = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};
const vapidKey = process.env.NEXT_PUBLIC_FIREBASE_VAPID_KEY;

function webPushBlocker() {
  if (typeof window === 'undefined') return 'Open CircleUp in a browser to enable push notifications.';
  if (!window.isSecureContext) {
    return 'Open CircleUp over HTTPS to enable notifications. For local development, use http://localhost:3001 on the machine running the web app.';
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return 'Push notifications are unavailable in this browser or browsing mode.';
  }
  if (!vapidKey?.trim() || !Object.values(configuration).every(value => value?.trim())) {
    return 'Web push is not configured. The server needs the Firebase web app settings and a public VAPID key.';
  }
}

function savedRegistration(): { userId: string; token: string } | undefined {
  try {
    return JSON.parse(localStorage.getItem(registrationKey) ?? 'null') ?? undefined;
  } catch {
    return undefined;
  }
}

let operation = Promise.resolve();
let signingOut = false;
function serialize(work: () => Promise<void>) {
  const run = async () => {
    if (navigator.locks) await navigator.locks.request('circleup-web-push', work);
    else await work();
  };
  const next = operation.then(run, run);
  operation = next.catch(() => undefined);
  return next;
}

async function firebaseMessaging() {
  const [app, sdk] = await Promise.all([import('firebase/app'), import('firebase/messaging')]);
  if (!await sdk.isSupported()) throw new Error('This browser does not support push notifications.');
  const name = 'circleup-push';
  const firebaseApp = app.getApps().find(item => item.name === name) ?? app.initializeApp(configuration, name);
  return { sdk, messaging: sdk.getMessaging(firebaseApp) };
}

async function clearBrowserPush() {
  await caches.delete(cacheName);
  const registration = await navigator.serviceWorker.getRegistration('/');
  for (const notification of await registration?.getNotifications() ?? []) notification.close();
}

function register(userId: string) {
  return serialize(async () => {
    if (signingOut || webPushBlocker()) return;
    if ((await identityClient.getMe({}, { timeoutMs: 5000 })).userId !== userId || signingOut) return;
    const saved = savedRegistration();
    if (saved && saved.userId !== userId) await clearBrowserPush();
    if (Notification.permission !== 'granted') {
      if (saved?.userId === userId) {
        await clearBrowserPush();
        await notificationsClient.revokeDeviceToken({ token: saved.token }, { timeoutMs: 5000 });
        localStorage.removeItem(registrationKey);
      }
      return;
    }
    const { sdk, messaging } = await firebaseMessaging();
    const registration = await navigator.serviceWorker.register('/circleup-push.js', { scope: '/' });
    const active = await navigator.serviceWorker.ready;
    if (active.scope !== registration.scope) throw new Error('CircleUp push service worker is unavailable.');
    const token = await sdk.getToken(messaging, { vapidKey, serviceWorkerRegistration: registration });
    if (signingOut) return;
    if (saved?.userId === userId && saved.token !== token) {
      await notificationsClient.revokeDeviceToken({ token: saved.token }, { timeoutMs: 5000 });
    }
    localStorage.setItem(registrationKey, JSON.stringify({ userId, token }));
    await notificationsClient.registerDeviceToken({
      token, platform: DevicePlatform.WEB, expectedUserId: userId,
    }, { timeoutMs: 5000 });
    const cache = await caches.open(cacheName);
    if (await (await cache.match(accountKey))?.text() !== userId) await clearBrowserPush();
    await (await caches.open(cacheName)).put(accountKey, new Response(userId));
  });
}

export async function enableWebPush(userId: string) {
  const blocker = webPushBlocker();
  if (blocker) throw new Error(blocker);
  const permission = await Notification.requestPermission();
  if (permission === 'denied') {
    throw new Error('Notifications are blocked. You can enable them in your browser settings.');
  }
  if (permission !== 'granted') throw new Error('Notification permission was not granted.');
  await register(userId);
}

export async function signOutWithWebPush() {
  signingOut = true;
  try {
    await serialize(async () => {
      const saved = savedRegistration();
      if (saved) {
        await clearBrowserPush();
        try {
          await notificationsClient.revokeDeviceToken({ token: saved.token }, { timeoutMs: 5000 });
        } catch (error) {
          // Unsubscribing also prevents delivery if the API is unavailable.
          const registration = await navigator.serviceWorker.getRegistration('/');
          const subscription = await registration?.pushManager.getSubscription();
          if (subscription && !await subscription.unsubscribe()) throw error;
        }
        localStorage.removeItem(registrationKey);
      }
      await browserSessionClient.signOut({});
    });
  } catch (error) {
    signingOut = false;
    throw error;
  }
}

export function useWebPush(
  userId: string,
  onOpen: (route: PushRoute) => void,
  isVisible: (route: PushRoute) => boolean,
) {
  const handlers = useRef({ onOpen, isVisible });
  handlers.current = { onOpen, isVisible };
  useEffect(() => {
    if (!userId || !('serviceWorker' in navigator)) return;
    signingOut = false;
    const refresh = () => {
      if (document.visibilityState === 'visible') void register(userId).catch(() => undefined);
    };
    refresh();
    const timer = setInterval(refresh, 60 * 60 * 1000);
    document.addEventListener('visibilitychange', refresh);
    const listener = (event: MessageEvent) => {
      const { type, data } = event.data ?? {};
      const route = readPushRoute(data, userId);
      if (!route || signingOut) return;
      if (type === 'circleup-push-open') {
        event.ports[0]?.postMessage(true);
        handlers.current.onOpen(route);
      } else if (type === 'circleup-push-visible') {
        event.ports[0]?.postMessage(document.visibilityState === 'visible' && handlers.current.isVisible(route));
      }
    };
    navigator.serviceWorker.addEventListener('message', listener);
    if (location.hash.startsWith('#push?')) {
      const route = readPushRoute(Object.fromEntries(new URLSearchParams(location.hash.slice(6))), userId);
      history.replaceState(history.state, '', location.pathname + location.search);
      if (route) handlers.current.onOpen(route);
    }
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
      navigator.serviceWorker.removeEventListener('message', listener);
    };
  }, [userId]);
}
