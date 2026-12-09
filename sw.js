// LI Heat service worker: shows friends' cop alerts as phone notifications, even with the app closed,
// and keeps the app + map working with no signal (see the "fetch" part at the bottom).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: "LI Heat", body: e.data && e.data.text() }; }
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => cs.forEach(c => c.postMessage({ type: "cop" }))));   // app open: refresh right away
  e.waitUntil(self.registration.showNotification(d.title || "LI Heat", {
    body: d.body || "", tag: d.tag || "liheat", renotify: true, icon: "icon-180.png", badge: "icon-180.png",
    vibrate: [200, 100, 200], data: { url: self.registration.scope + (d.url || "") }
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil((async () => {
    const url = e.notification.data?.url || self.registration.scope;
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) if ("focus" in c) { await c.focus(); c.postMessage({ type: "open", url }); return; }   // app already open: follow / show the cop
    return self.clients.openWindow(url);                                                                    // app closed: open straight to it
  })());
});

/* ---------- offline ----------
   app files: the newest copy from the internet when there's signal (gives up after 4 s), the saved copy when there isn't.
   map library + fonts (versioned, never change): saved copy first.
   map tiles: a saved copy if we have one (an area you downloaded, or one you looked at recently), otherwise the internet,
   and a copy is kept of recently viewed tiles (up to ~3000) so roads you drove keep working without signal. */
const SHELL = "lih-shell-v1", RECENT = "lih-tiles-recent", MAPHOST = /(^|\.)(cartocdn\.com|openfreemap\.org)$/;
let recentPuts = 0;
async function trimRecent() { const c = await caches.open(RECENT), k = await c.keys(); if (k.length > 3200) await Promise.all(k.slice(0, k.length - 3000).map(r => c.delete(r))); }
self.addEventListener("fetch", e => {
  const req = e.request; if (req.method !== "GET") return;
  const u = new URL(req.url);
  if (req.mode === "navigate" || (u.origin === location.origin && /\.(html|webmanifest|png)$|\/$/.test(u.pathname))) {
    e.respondWith((async () => {
      try { const r = await Promise.race([fetch(req), new Promise((_, no) => setTimeout(() => no(new Error("slow")), 4000))]);
        if (r.ok) { const c = await caches.open(SHELL); c.put(req.mode === "navigate" ? self.registration.scope : req, r.clone()); } return r; }
      catch { return (await caches.match(req, { ignoreSearch: true })) || (await caches.match(self.registration.scope, { ignoreSearch: true })) || Response.error(); }
    })()); return;
  }
  if (u.hostname === "cdn.jsdelivr.net" || u.hostname === "fonts.gstatic.com") {
    e.respondWith((async () => { const hit = await caches.match(req); if (hit) return hit;
      const r = await fetch(req); if (r.ok) (await caches.open(SHELL)).put(req, r.clone()); return r; })()); return;
  }
  if (MAPHOST.test(u.hostname)) {
    e.respondWith((async () => {
      const hit = await caches.match(req); if (hit) return hit;
      try { const r = await fetch(req); if (r.ok) { (await caches.open(RECENT)).put(req, r.clone()); if (++recentPuts % 200 === 0) trimRecent(); } return r; }
      catch { return Response.error(); }
    })());
  }
});
