/* 畅联 PWA Service Worker
 * 策略：网络优先（前端实时下发优先），断网才回退缓存。
 * 不缓存任何 API / 登录 / 管理 / 上传文件，避免数据陈旧或占空间。
 */
const CACHE = 'changlian-v1';
const CORE = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './favicon.ico',
  './manifest.webmanifest',
  './pwa-192.png',
  './pwa-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(CORE).catch(() => {}))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// 只处理同源、GET、静态资源；API/登录/管理/上传一律直接走网络
function isCacheable(url) {
  if (url.origin !== self.location.origin) return false;
  const p = url.pathname;
  if (/^\/(api|admin|uploads|login|brand-logo)(\/|$)/i.test(p)) return false;
  if (/\.(json)$/i.test(p) && !/manifest\.webmanifest$/i.test(p)) return false;
  return true;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (!isCacheable(url)) return;

  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res && res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('./index.html')))
  );
});

// 点击通知/桌面图标时，若已有窗口则聚焦
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) if ('focus' in c) return c.focus();
    return self.clients.openWindow('./');
  }));
});
