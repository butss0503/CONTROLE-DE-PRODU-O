// Service worker da tela de bipagem: deixa a tela abrir mesmo sem internet.
// Página e script: busca na rede primeiro (sempre a versão nova) e usa a cópia
// guardada só quando está offline. Bibliotecas e fontes: usa a cópia guardada.
// Chamadas ao Apps Script (script.google.com) nunca passam pelo cache.
const CACHE = 'ga-bipar-v3';
const SHELL = ['bipar.html', 'bipar.js?v=2026-12-04-desfazer', 'bipar.webmanifest', 'assets/bipar-192.png',
  'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.js'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(SHELL.map(u => c.add(u).catch(() => null)))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('ga-bipar-') && k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  const local = url.origin === self.location.origin;
  const lib = /(^|\.)(jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com)$/.test(url.hostname);
  if (!local && !lib) return;   // Apps Script e o resto: direto na rede

  if (lib) {
    e.respondWith(caches.match(req).then(hit => hit || fetch(req).then(res => {
      if (res.ok || res.type === 'opaque') { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    })));
    return;
  }

  e.respondWith(fetch(req).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
    return res;
  }).catch(() => caches.match(req, { ignoreSearch: true })
    .then(hit => hit || (req.mode === 'navigate' ? caches.match('bipar.html') : Response.error()))));
});
