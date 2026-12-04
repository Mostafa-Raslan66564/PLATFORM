/* Service worker: يعرض إشعارات المنصة في شريط إشعارات الهاتف ويفتح الموقع عند الضغط عليها */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; }
  catch (error) { d = { title: 'بالقرآن نحيا', body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (windows.some(client => client.visibilityState === 'visible')) return;
    await self.registration.showNotification(d.title || 'بالقرآن نحيا', {
      body: d.body || '',
      dir: 'rtl',
      lang: 'ar',
      icon: d.icon || './شعار.png',
      badge: d.icon || './شعار.png',
      vibrate: [200, 100, 200],
      tag: d.tag || d.id || undefined,
      data: { url: d.url || './', id: d.id || '', recipient: d.recipient || '', ref: d.data || {} },
    });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil((async () => {
    const destination = new URL(e.notification.data && e.notification.data.url || './', self.registration.scope).href;
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of windows) {
      if (new URL(client.url).origin !== new URL(destination).origin) continue;
      if ('navigate' in client && client.url !== destination) await client.navigate(destination);
      return client.focus();
    }
    return self.clients.openWindow(destination);
  })());
});
