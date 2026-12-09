// MUSE service worker: shows push notifications and opens MUSE when one is clicked.
self.addEventListener('push', (event) => {
  const d = event.data ? event.data.json() : { title: 'Muse 360', body: '' };
  event.waitUntil(self.registration.showNotification(d.title, { body: d.body, image: d.image, icon: 'icon.svg', tag: d.type, data: { url: d.url } }));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || self.registration.scope;
  event.waitUntil(self.clients.matchAll({ type: 'window' }).then((wins) => {
    const open = wins.find((w) => w.url.startsWith(self.registration.scope));
    return open ? open.focus() : self.clients.openWindow(url);
  }));
});
