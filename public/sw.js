// Сервис-воркер: кэширует только статические файлы интерфейса. Сначала сеть — чтобы на устройстве не залипала старая версия кода;
// кэш используется лишь без связи. Запросы /api/ и /mcp не кэшируются никогда.
const CACHE = 'jarvis-3.1.0';
const ASSETS = ['./', './index.html', './style.css?v=3.1.0', './app.js?v=3.1.0', './audio-core.js?v=3.1.0', './voice.js?v=3.1.0', './capture-worklet.js?v=3.1.0', './manifest.webmanifest', './assets/icon-192.png', './assets/icon-512.png', './assets/icon-180.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/') || url.pathname === '/mcp' || url.pathname === '/health') return;
  e.respondWith(fetch(e.request).then(r => { if (r.ok) { const copy = r.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); } return r; }).catch(() => caches.match(e.request, {ignoreSearch: false}).then(r => r || caches.match('./index.html'))));
});
