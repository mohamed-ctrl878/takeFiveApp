/**
 * Web Push handlers for the three apps, added to the generated service worker as push-sw.js (workbox importScripts).
 * One source for all apps. When the app is open on screen the notification is silent: the app plays its own sound.
 */
const PUSH_SW = `/* Web Push: shows the notification, with sound and vibration, even when the app is closed. */
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (e) { data = { title: 'Take 5', body: event.data && event.data.text() }; }
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const onScreen = wins.some((c) => c.visibilityState === 'visible');
    const id = data.data && (data.data.order_id || data.data.withdrawal_id || data.data.grant_request_id);
    const tag = data.kind ? data.kind + (id ? ':' + id : '') : undefined;
    await self.registration.showNotification(data.title || 'Take 5', {
      body: data.body || '',
      icon: '/pwa-192.png',
      badge: '/pwa-192.png',
      dir: 'rtl',
      lang: 'ar',
      tag,
      renotify: !!tag,
      silent: onScreen,
      requireInteraction: !!data.urgent && !onScreen,
      vibrate: onScreen ? undefined : data.urgent ? [300, 120, 300, 120, 300] : [200, 100, 200],
      timestamp: Date.now(),
      data: { url: data.url || '/' },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) { if ('focus' in c) { await c.focus(); if ('navigate' in c) await c.navigate(url).catch(() => undefined); return; } }
    await self.clients.openWindow(url);
  })());
});
`;

interface EmitContext { emitFile(f: { type: 'asset'; fileName: string; source: string }): unknown }

export function pushSw() {
  return {
    name: 'tf-push-sw',
    generateBundle(this: EmitContext) { this.emitFile({ type: 'asset', fileName: 'push-sw.js', source: PUSH_SW }); },
  };
}
