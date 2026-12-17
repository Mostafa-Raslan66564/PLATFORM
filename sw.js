/* Service worker: يعرض إشعارات المنصة في شريط إشعارات الهاتف ويفتح الموقع عند الضغط عليها */
const APP_CACHE = 'qu-app-shell-v1';

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    try {
      const cache = await caches.open(APP_CACHE);
      await cache.addAll(['./', './index.html', './شعار.png', './push-notifications.js']);
    } catch (error) {
      console.error('تعذّر حفظ ملفات التطبيق للعمل دون اتصال:', error);
    }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith('qu-app-shell-') && key !== APP_CACHE).map(key => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) {
          const cache = await caches.open(APP_CACHE);
          await cache.put(new URL('./', self.registration.scope).href, response.clone());
          await cache.put(new URL('./index.html', self.registration.scope).href, response.clone());
        }
        return response;
      } catch (error) {
        const cache = await caches.open(APP_CACHE);
        const cached = await cache.match(new URL('./', self.registration.scope).href)
          || await cache.match(new URL('./index.html', self.registration.scope).href);
        if (cached) return cached;
        throw error;
      }
    })());
    return;
  }

  const decodedPath = decodeURIComponent(url.pathname);
  if (decodedPath.endsWith('/شعار.png') || decodedPath.endsWith('/push-notifications.js')) {
    event.respondWith((async () => {
      const cache = await caches.open(APP_CACHE);
      const cached = await cache.match(request);
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(request, response.clone());
      return response;
    })());
  }
});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; }
  catch (error) { d = { title: 'بالقرآن نحيا', body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const activeClients = await Promise.all(windows.map(async client => {
      try {
        if (new URL(client.url).origin !== self.location.origin || client.visibilityState !== 'visible') return null;
        const channel = new MessageChannel();
        const active = await new Promise(resolve => {
          const timeout = setTimeout(() => resolve(false), 1000);
          channel.port1.onmessage = event => {
            clearTimeout(timeout);
            resolve(!!(event.data && event.data.active));
          };
          client.postMessage({ type: 'qu-push-check', recipient: d.recipient || '' }, [channel.port2]);
        });
        channel.port1.close();
        return active ? client : null;
      } catch (error) {
        return null;
      }
    }));
    const matchingClients = activeClients.filter(Boolean);
    matchingClients.forEach(client => client.postMessage({ type: 'qu-push-received', id: d.id || '' }));
    /* الموقع مفتوح ومرئي لنفس الحساب: الإشعار يظهر داخل الموقع فقط، فلا نعرض إشعار نظام مكرراً */
    if (matchingClients.length) return;
    await self.registration.showNotification(d.title || 'بالقرآن نحيا', {
      body: d.body || '',
      dir: 'rtl',
      lang: 'ar',
      icon: d.icon || './شعار.png',
      badge: d.icon || './شعار.png',
      vibrate: d.silent ? [] : [200, 100, 200],
      silent: !!d.silent,
      tag: d.tag || d.id || undefined,
      renotify: false,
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
