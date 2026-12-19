// Scout service worker: shows friends' cop alerts as phone notifications, even with the app closed,
// and keeps the app + map working with no signal (see the "fetch" part at the bottom).
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: "Scout", body: e.data && e.data.text() }; }
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => cs.forEach(c => c.postMessage({ type: "cop" }))));   // app open: refresh right away
  e.waitUntil(self.registration.showNotification(d.title || "Scout", {
    body: d.body || "", tag: d.tag || "liheat", renotify: true, icon: "icon-180.png", badge: "icon-180.png",
    vibrate: [200, 100, 200], data: { url: self.registration.scope + (d.url || "") }
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil((async () => {
    const url = e.notification.data?.url || self.registration.scope;
    // leave the link for the app too: on iPhone the message below can get lost while the app wakes up
    try { const c = await caches.open("liheat-pending"); await c.put("pending", new Response(JSON.stringify({ url, t: Date.now() }), { headers: { "Content-Type": "application/json" } })); } catch {}
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) { try { c.postMessage({ type: "open", url }); if ("focus" in c) await c.focus(); return; } catch {} }   // app already open: follow / show the cop
    return self.clients.openWindow(url);                                                                    // app closed: open straight to it
  })());
});

/* ---------- offline ----------
   app files: the newest copy from the internet when there's signal. If that takes over 4 s and we have a saved copy, the
   saved copy is used; with NO saved copy (first visit, or the phone cleared it) we keep waiting for the internet.
   map library + fonts (versioned, never change): saved copy first.
   map style (style.json): internet first, saved copy only without signal (so Carto's style/font updates reach the app).
   map tiles: a saved copy if it's under 30 days old (an area you downloaded, or one you looked at recently), otherwise
   the internet; up to ~3000 recently viewed tiles are kept so roads you drove keep working without signal. */
const DATA = "lih-data-v1";
const SHELL = "lih-shell-v1", RECENT = "lih-tiles-recent", MAPHOST = /(^|\.)(cartocdn\.com|openfreemap\.org|arcgis\.com)$/, TILE_DAYS = 30;
let recentPuts = 0;
async function trimRecent() { const c = await caches.open(RECENT), k = await c.keys(); if (k.length > 3100) await Promise.all(k.slice(0, k.length - 3000).map(r => c.delete(r))); }
const fresh = r => { const d = Date.parse(r.headers.get("date") || ""); return !isFinite(d) || Date.now() - d < TILE_DAYS * 864e5; };
self.addEventListener("fetch", e => {
  const req = e.request; if (req.method !== "GET") return;
  const u = new URL(req.url);
  if (u.origin === location.origin && /version\.json$/.test(u.pathname)) return;        // update check: always the network
  if (u.origin === location.origin && u.searchParams.has("check")) return;                 // the page comparing versions: always the network
  if (req.mode === "navigate" || (u.origin === location.origin && /\.(html|webmanifest|png)$|\/$/.test(u.pathname))) {
    e.respondWith((async () => {
      const saved = async () => (await caches.match(req, { ignoreSearch: true })) || (await caches.match(self.registration.scope, { ignoreSearch: true }));
      const net = fetch(req).then(async r => { if (r.ok) { const c = await caches.open(SHELL); await c.put(req.mode === "navigate" ? self.registration.scope : req, r.clone()); } return r; });
      const have = await saved();
      // Faster start: open the saved copy right away and fetch the new one in the background for next time (before: it waited
      // up to 4 s for the whole app to download on every launch). "Tap to update" (?v=…) still waits for the new version.
      if (have && req.mode === "navigate" && !u.searchParams.has("v")) { e.waitUntil(net.catch(() => {})); return have; }
      if (!have) { try { return await net; } catch { return Response.error(); } }   // nothing saved: wait as long as the internet needs
      try { return await Promise.race([net, new Promise((_, no) => setTimeout(() => no(new Error("slow")), 4000))]); }
      catch { return have; }
    })()); return;
  }
  if (u.hostname === "cdn.jsdelivr.net" || u.hostname === "fonts.gstatic.com") {
    e.respondWith((async () => { const hit = await caches.match(req); if (hit) return hit;
      const r = await fetch(req); if (r.ok) (await caches.open(SHELL)).put(req, r.clone()); return r; })()); return;
  }
  /* the app's data on GitHub (hotspots, cameras, traffic-camera lists, live.json): internet first; with no signal the last
     copy we got (any ?version= of the same file). Not the big model file (the app keeps that itself). */
  if (u.hostname === "raw.githubusercontent.com" && /\.(json|geojson|txt)$/.test(u.pathname)) {
    e.respondWith((async () => {
      const key = u.origin + u.pathname;
      try { const r = await fetch(req); if (r.ok) (await caches.open(DATA)).put(key, r.clone()); return r; }
      catch { return (await caches.match(key)) || Response.error(); }
    })()); return;
  }
  if (MAPHOST.test(u.hostname)) {
    const style = /style\.json$/.test(u.pathname);
    e.respondWith((async () => {
      if (!style) { const hit = await caches.match(req); if (hit && fresh(hit)) return hit; }
      try { const r = await fetch(req); if (r.ok) { (await caches.open(RECENT)).put(req, r.clone()); if (++recentPuts % 50 === 0) trimRecent(); } return r; }
      catch { return (await caches.match(req)) || Response.error(); }          // no signal: an old copy beats nothing
    })());
  }
});
