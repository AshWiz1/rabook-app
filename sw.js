// Minimal offline shell cache for rabook (models & artifacts are cached elsewhere:
// transformers.js uses the browser Cache API, artifacts live in OPFS/IndexedDB).
const CACHE = 'rabook-shell-v20';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.webmanifest',
  './js/app.js',
  './js/annotations.js',
  './js/chunk.js',
  './js/models.js',
  './js/transcribe-worker.js',
  './js/epub.js',
  './js/align.js',
  './js/audio.js',
  './js/whisper.js',
  './js/artifact.js',
  './js/player.js',
  './js/download.js',
  './vendor/jszip.min.js',
  './vendor/transformers/transformers.web.js',
  './vendor/transformers/ort-wasm-simd-threaded.jsep.mjs',
  './vendor/transformers/ort-wasm-simd-threaded.jsep.wasm',
  './vendor/transformers/ort-wasm-simd-threaded.mjs',
  './vendor/transformers/ort-wasm-simd-threaded.wasm',
  './vendor/transformers/ort.webgpu.bundle.min.mjs',
  './icons/favicon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin !== location.origin) return; // model downloads go straight to the network
  if (url.pathname.startsWith('/api/')) return; // server API (health/transcribe) is never cached
  e.respondWith(
    caches.match(e.request).then((hit) => {
      if (hit && hit.ok) return hit;
      return fetch(e.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(() => caches.match('./index.html'));
    }),
  );
});
