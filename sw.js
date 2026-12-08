const CACHE = 'xianying-v69';
const ASSETS = [
  './', './index.html', './fx.js', './manifest.webmanifest',
  './vendor/gsap.min.js', './vendor/lenis.min.js', './vendor/lenis.css', './vendor/fraunces-600.woff2', './vendor/supabase.min.js', './supabase-config.js',
  './icon-192.png', './icon-512.png', './icon-maskable-512.png', './apple-touch-icon.png'
];

self.addEventListener('install', e => {
  // cache:'reload'：繞過瀏覽器的 HTTP 快取（GitHub Pages 會讓檔案快取 10 分鐘），確保裝進來的是新版
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // 不碰 API

  // 換頁：網路優先（更新才進得來），離線退回快取
  if (req.mode === 'navigate') {
    // 只有 App 本身（/ 或 index.html）才存進快取；其他頁面（例如 dash.html）直接走網路，不能蓋掉 App
    if (!/\/(index\.html)?$/.test(url.pathname)) return;
    e.respondWith(
      fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(r => {
        const copy = r.clone();
        caches.open(CACHE).then(c => c.put('./index.html', copy));
        return r;
      }).catch(() => caches.match('./index.html'))
    );
    return;
  }

  // 其他同源資源：先回快取（快、離線可用），同時背景更新，下次就是新的
  e.respondWith(
    caches.open(CACHE).then(c =>
      c.match(req).then(hit => {
        const net = fetch(req).then(r => { if (r && r.ok) c.put(req, r.clone()); return r; }).catch(() => hit);
        return hit || net;
      })
    )
  );
});

// 台北日期：App 自己發的和伺服器推播用同一個 tag，同一天只會留一則、不會響兩次
const taipeiDay = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);

// 頁面在今天的時刻到來時呼叫
self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'moment') {
    self.registration.showNotification('現在。', {
      body: '有兩分鐘。拍下你現在看到的。',
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: 'moment-' + (d.day || taipeiDay()),
      renotify: false,
      requireInteraction: false,
      data: { url: './' }
    });
  }
});

// 伺服器推播（Edge Function push）
// 沒有內容＝今天的時刻；有內容（例如「有人回你一句話了」）就照內容顯示。收到時順便回報有沒有內容（診斷用，不含帳號資料）
const ACK_URL = 'https://qjuevgidreeexnrkiowc.supabase.co/functions/v1/push';
self.addEventListener('push', e => {
  let p = { title: '現在。', body: '有兩分鐘。拍下你現在看到的。', tag: '', url: './' }, raw = null, ok = false;
  try { if (e.data) { raw = e.data.text(); p = Object.assign(p, JSON.parse(raw)); ok = true; } } catch (_) {}
  const show = self.registration.showNotification(p.title, {
    body: p.body, icon: './icon-192.png', badge: './icon-192.png',
    tag: p.tag ? p.tag + '-' + taipeiDay() : 'moment-' + taipeiDay(), renotify: !!p.tag, data: { url: p.url || './' }
  });
  const ack = fetch(ACK_URL, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'ack', has_data: !!e.data, data_len: raw ? raw.length : 0, json_ok: ok, tag: p.tag || 'moment', sw: CACHE }) }).catch(() => {});
  e.waitUntil(Promise.all([show, ack]));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    for (const c of list) if ('focus' in c) return c.focus();
    if (clients.openWindow) return clients.openWindow((e.notification.data && e.notification.data.url) || './');
  }));
});
