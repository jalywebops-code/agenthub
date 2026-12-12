// AgentHub's service worker: shows the "you are needed" alert when a push arrives, and opens the board when it is tapped.
// The push says only how many chats are waiting ("2 waiting on you"), never what they are about. It caches nothing.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let text = 'Something is waiting on you';
  try { text = event.data?.text() || text; } catch { /* keep the plain words */ }
  // One alert at a time: a newer one replaces the older (tag) and sounds again (renotify).
  event.waitUntil(self.registration.showNotification('AgentHub', {
    body: text.slice(0, 120), tag: 'agenthub-needs', renotify: true, icon: '/brand/icon-192.png', badge: '/brand/icon-192.png', data: { url: '/' },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((open) => {
    const here = open.find((c) => new URL(c.url).origin === self.location.origin);
    return here ? here.focus() : self.clients.openWindow('/');
  }));
});
