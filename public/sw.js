'use strict';

const CACHE = 'pwhd-remote-v12';
const ASSETS = [
  '/app.css?v=20261201-5', '/app.js?v=20261201-5', '/identity.js?v=20261201-1',
  '/shared/protocol.js?v=20261201-1', '/remote-icon.svg', '/manifest.webmanifest'
];
self.addEventListener('install', event => event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(ASSETS))));
self.addEventListener('activate', event => event.waitUntil(Promise.all([
  self.clients.claim(),
  caches.keys().then(keys => Promise.all(keys.filter(key => key !== CACHE).map(key => caches.delete(key))))
])));
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || new URL(event.request.url).origin !== location.origin) return;
  event.respondWith(fetch(event.request).then(response => {
    if (response.ok && !event.request.url.includes('/play/')) caches.open(CACHE).then(cache => cache.put(event.request, response.clone()));
    return response;
  }).catch(() => caches.match(event.request)));
});
