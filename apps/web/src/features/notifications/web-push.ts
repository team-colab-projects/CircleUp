'use client';

import { useEffect, useRef } from 'react';
import { readPushRoute, type PushRoute } from '@circleup/circles';
import { DevicePlatform } from '@circleup/generated/web/notifications/v1/notifications_pb';
import { browserSessionClient, identityClient, notificationsClient } from '../auth/grpc';

const cacheName = 'circleup-push';
const accountKey = '/circleup-push-account';
const registrationKey = 'circleup.web-push';
const vapidKey = process.env.NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY?.trim();

function webPushBlocker() {
  if (typeof window === 'undefined') return 'Open CircleUp in a browser to enable push notifications.';
  if (!window.isSecureContext) {
    return 'Open CircleUp over HTTPS to enable notifications. For local development, use http://localhost:3001 on the machine running the web app.';
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    return 'Push notifications are unavailable in this browser or browsing mode.';
  }
  if (!vapidKey) {
    return 'Web push is not configured. CircleUp needs its public Web Push (VAPID) key.';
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

function applicationServerKey(key: string) {
  const base64 = key.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(base64), char => char.charCodeAt(0));
}

async function getSubscription(registration: ServiceWorkerRegistration, key: string) {
  const publicKey = applicationServerKey(key);
  const current = await registration.pushManager.getSubscription();
  if (current) {
    const existingKey = new Uint8Array(current.options.applicationServerKey ?? new ArrayBuffer(0));
    if (existingKey.length === publicKey.length && existingKey.every((byte, i) => byte === publicKey[i])) {
      return current;
    }
    await current.unsubscribe();
  }
  return registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
}

async function clearBrowserPush() {
  await caches.delete(cacheName);
  const registration = await navigator.serviceWorker.getRegistration('/');
  for (const notification of await registration?.getNotifications() ?? []) notification.close();
}

function register(userId: string) {
  return serialize(async () => {
    if (signingOut || !vapidKey || webPushBlocker()) return;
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
    const registration = await navigator.serviceWorker.register('/circleup-push.js', { scope: '/' });
    const active = await navigator.serviceWorker.ready;
    if (active.scope !== registration.scope) throw new Error('CircleUp push service worker is unavailable.');
    const subscription = await getSubscription(active, vapidKey);
    const { endpoint, keys } = subscription.toJSON();
    if (!endpoint || !keys?.p256dh || !keys.auth) throw new Error('The browser did not return a push subscription.');
    if (signingOut) return;
    if (saved?.userId === userId && saved.token !== endpoint) {
      await notificationsClient.revokeDeviceToken({ token: saved.token }, { timeoutMs: 5000 });
    }
    await notificationsClient.registerDeviceToken({
      platform: DevicePlatform.WEB, expectedUserId: userId,
      webPushSubscription: { endpoint, p256dh: keys.p256dh, auth: keys.auth },
    }, { timeoutMs: 5000 });
    localStorage.setItem(registrationKey, JSON.stringify({ userId, token: endpoint }));
    const cache = await caches.open(cacheName);
    if (await (await cache.match(accountKey))?.text() !== userId) await clearBrowserPush();
    await (await caches.open(cacheName)).put(accountKey, new Response(userId));
    window.dispatchEvent(new Event('circleup-push-change'));
  });
}

export async function isWebPushEnabled(userId: string): Promise<boolean> {
  if (!userId || signingOut || webPushBlocker() || Notification.permission !== 'granted') return false;
  const saved = savedRegistration();
  if (saved?.userId !== userId) return false;
  const worker = await navigator.serviceWorker.getRegistration('/');
  const subscription = await worker?.pushManager.getSubscription();
  if (!subscription || subscription.endpoint !== saved.token) return false;
  return await (await (await caches.open(cacheName)).match(accountKey))?.text() === userId;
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
  if (!await isWebPushEnabled(userId)) throw new Error('Registration incomplete. Reload and try again.');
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
