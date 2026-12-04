// Service worker: guarda la app en el teléfono para que abra sin señal.
// Los datos no pasan por acá (Firestore tiene su propia caché); solo los archivos de la app,
// la biblioteca de Firebase y las tipografías.
// Al publicar una versión nueva, cambiar VERSION para que los teléfonos la descarguen.
const VERSION = 'np-v1';
const PROPIOS = ['./', './index.html', './datos.js', './firebase-config.js', './manifest.webmanifest',
  './iconos/icono-192.png', './iconos/icono-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(PROPIOS)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  const propio = u.origin === location.origin;
  const biblioteca = u.hostname === 'www.gstatic.com' && u.pathname.startsWith('/firebasejs/');
  const fuentes = u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com';
  if (!propio && !biblioteca && !fuentes) return; // Firestore, inicio de sesión, etc.: directo a la red
  if (propio) {
    // Archivos de la app: primero la red (para tener lo último) y, sin señal, lo guardado.
    e.respondWith(fetch(e.request).then((r) => {
      if (r.ok) { const copia = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copia)); }
      return r;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('./index.html'))));
  } else {
    // Biblioteca y tipografías no cambian: lo guardado primero.
    e.respondWith(caches.match(e.request).then((g) => g || fetch(e.request).then((r) => {
      const copia = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copia)); return r;
    })));
  }
});
