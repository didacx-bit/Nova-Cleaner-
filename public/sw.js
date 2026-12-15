/* Service worker mínimo: solo para que Android considere la app
   instalable (icono en pantalla de inicio). NO cachea nada: cada
   petición va siempre a la red, para que ninguna corrección quede
   retenida en una versión antigua (la caché ya dio un problema en
   el iPhone de Diego). La app necesita conexión de todos modos. */
self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Borra cualquier caché que pudiera quedar de versiones anteriores.
    const keys = await caches.keys();
    await Promise.all(keys.map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  // Siempre red, sin guardar copias.
  event.respondWith(fetch(event.request));
});
