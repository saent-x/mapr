// Shows alerts while the desk is closed. Registered when notifications are switched on.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  const m = e.data.json();
  e.waitUntil(self.registration.showNotification(m.title, { body: m.body, tag: m.tag, icon: '/icon-192.png', data: { url: m.url } }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data.url, self.location.origin).href;
  e.waitUntil(
    (async () => {
      const [desk] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      if (!desk) return self.clients.openWindow(url);
      await desk.focus();
      // The desk opens it without loading again.
      desk.postMessage({ type: 'open', url });
    })(),
  );
});
