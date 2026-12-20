/* Service Worker: macht die App installierbar und hält die App-Dateien offline bereit.
   Daten von api.github.com werden nie zwischengespeichert. */
const CACHE='nebenkosten-v102';
const FILES=['./','./index.html','./calc.js','./manifest.webmanifest','./icon-192.png','./icon-512.png','./apple-touch-icon.png','./qrcode.js'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()))});
/* nur eigene alte Stände löschen – alle Apps unter ntsv2014.github.io teilen sich den Speicher */
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k.startsWith('nebenkosten-v')&&k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{
  const u=new URL(e.request.url);
  if(e.request.method!=='GET'||u.origin!==location.origin||!u.pathname.includes('/nebenkosten/')) return;
  e.respondWith(fetch(e.request,{cache:'no-cache'}).then(r=>{const c=r.clone();caches.open(CACHE).then(x=>x.put(e.request,c));return r}).catch(()=>caches.match(e.request)));
});
