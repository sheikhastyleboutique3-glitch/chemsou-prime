// App-shell cache so the PWA opens offline. API calls are never cached (data must come from the server).
const V = 'cp-v20';
const SHELL = ['/', '/style.css', '/vendor/html5-qrcode.min.js', '/js/app.js', '/js/api.js', '/js/util.js', '/js/scanner.js', '/js/dist.js', '/js/admin.js', '/js/hid.js', '/js/printer.js', '/js/labels.js', '/js/update.js', '/js/bulk.js', '/js/session.js', '/js/stockin.js', '/js/ops.js', '/js/notify.js', '/js/icons.js', '/js/files.js', '/js/pdf.js', '/js/exports.js', '/js/quick.js', '/js/chat.js', '/js/rtc.js', '/js/chatmedia.js', '/js/scanq.js', '/js/plist.js', '/js/push.js', '/vendor/bwip-js-min.js', '/icons/icon.svg', '/manifest.webmanifest'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(V).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())); });
self.addEventListener('activate', (e) => { e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== V).map((k) => caches.delete(k)))).then(() => self.clients.claim())); });
// Tapping a notification opens (or focuses) the app on the screen it refers to.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = '/' + (e.notification.data?.url || '#/');
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) { if ('focus' in c) { c.navigate?.(url).catch(() => {}); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.startsWith('/api/')) return;
  // network-first so deployments propagate; fall back to cache when offline
  e.respondWith(fetch(e.request).then((r) => { if (r.ok) { const c = r.clone(); caches.open(V).then((ch) => ch.put(e.request, c)); } return r; })
    .catch(() => caches.match(e.request).then((m) => m || caches.match('/'))));
});
