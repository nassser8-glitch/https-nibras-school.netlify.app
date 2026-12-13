/* نبراس — Service Worker للتثبيت والعمل دون اتصال */
const CACHE_NAME = 'nibras-v245';
const CORE_ASSETS = [
  './',
  './index.html',
  './toolbar.css?v=7',
  './toolbar.js?v=8',
  './offline-sync.js?v=1',
  './bulk-students-tool.js?v=bulk-girls-1',
  './teacher-batch-tool.js?v=teacher-batch-girls-1',
  './manifest.webmanifest',
  './apple-touch-icon.png',
  './icon-180.png',
  './icon-192.png',
  './icon-512.png',
  './logo.jpg',
  './assets/nibras-school-building.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim()).then(() =>
      // بعد سيطرة النسخة الجديدة نطلب من كل النوافذ إعادة التحميل مرة واحدة
      // حتى لا تبقى أي جهاز يعمل بملفات قديمة مخزنة
      self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) =>
        clients.forEach((client) => {
          try { client.postMessage({ type: 'NEW_VERSION', version: CACHE_NAME }); } catch (_) { /* تجاهل */ }
        })
      )
    )
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET') return;
  if (url.origin !== location.origin) return;
  if (url.pathname.indexOf('/api/') === 0) return;
  if (url.pathname.indexOf('/reset-password') === 0 || url.pathname.indexOf('/verify-email') === 0) return;
  if (url.pathname.indexOf('xlsx.full.min.js') >= 0) return;

  const acceptHdr = (req.headers && req.headers.get('accept')) || '';
  const isDocument = req.mode === 'navigate' || acceptHdr.indexOf('text/html') === 0;
  if (isDocument) {
    // الشبكة أولاً مع مهلة 3.5 ثوانٍ حتى لا يتجمّد التطبيق عند ضعف الإنترنت، ثم السقوط للكاش
    event.respondWith((async () => {
      const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const tid = ctrl ? setTimeout(() => { try { ctrl.abort(); } catch (_) {} }, 3500) : null;
      try {
        const resp = await fetch(req, ctrl ? { signal: ctrl.signal } : undefined);
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return resp;
      } catch (_) {
        const cached = await caches.match(req);
        return cached || caches.match('./index.html');
      } finally {
        if (tid) clearTimeout(tid);
      }
    })());
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      const network = fetch(req).then((resp) => {
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        }
        return resp;
      }).catch(() => cached);
      return cached || network;
    })
  );
});

