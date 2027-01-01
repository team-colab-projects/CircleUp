const identityCache = 'circleup-push';
const identityKey = '/circleup-push-account';

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

async function ownsPush(data) {
  const cache = await caches.open(identityCache);
  const account = await cache.match(identityKey);
  return !!account && await account.text() === data?.recipientId;
}

function askClient(client, type, data) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const finish = handled => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(handled);
    };
    const timer = setTimeout(() => finish(false), 350);
    channel.port1.onmessage = event => finish(event.data === true);
    try {
      client.postMessage({ type, data }, [channel.port2]);
    } catch {
      finish(false);
    }
  });
}

self.addEventListener('push', event => {
  let data;
  try {
    data = event.data?.json()?.data;
  } catch {
    return;
  }
  if (!data?.notificationId || !data.title) return;
  event.waitUntil((async () => {
    if (!await ownsPush(data) || (data.expiresAt && Number(data.expiresAt) * 1000 <= Date.now())) return;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const suppressed = await Promise.all(windows.filter(client => client.visibilityState === 'visible')
      .map(client => askClient(client, 'circleup-push-visible', data)));
    if (suppressed.some(Boolean) || !await ownsPush(data)) return;
    await self.registration.showNotification(data.title, {
      body: data.body, data, tag: data.notificationId, icon: '/circleup-icon.png',
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const data = event.notification.data;
  event.waitUntil((async () => {
    if (!await ownsPush(data)) return;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (await askClient(client, 'circleup-push-open', data)) {
        await client.focus();
        return;
      }
    }
    const fields = ['recipientId', 'templateKey', 'callId', 'conversationId', 'expiresAt', 'peerId', 'groupId'];
    const route = new URLSearchParams(fields.flatMap(key => data[key] ? [[key, data[key]]] : []));
    await self.clients.openWindow('/#push?' + route);
  })());
});
