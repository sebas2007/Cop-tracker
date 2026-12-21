// Scout service worker: shows friends' cop alerts as phone notifications, even with the app closed,
// and keeps the app + map working with no signal (see the "fetch" part at the bottom).
const NAV_HELPER = new URL("scout-nav-protocol.js?v=272", self.registration.scope);
self.addEventListener("install", e => e.waitUntil((async () => {
  // Prime the page and helper together. Preserve data, tiles and alert caches.
  const shell = await caches.open(SHELL);
  await shell.addAll([self.registration.scope, NAV_HELPER.href].map(url => new Request(url, { cache: "reload" })));
  await self.skipWaiting();
})()));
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
  if (u.origin === location.origin && (u.pathname === NAV_HELPER.pathname ||
      req.mode === "navigate" || /\.(html|webmanifest|png)$|\/$/.test(u.pathname))) {
    const scope = self.registration.scope;
    const home = u.pathname === new URL(scope).pathname || u.pathname === new URL("index.html", scope).pathname;
    const helper = u.pathname === NAV_HELPER.pathname;
    const key = home ? scope : helper ? req : new URL(u.pathname, u.origin).href;
    const net = fetch(req, { cache: "no-cache" }).then(r => {
      if (!r.ok) throw new Error("Unavailable site resource");
      return r;
    });
    // Retain a successful late refresh even if the saved page wins on a slow network.
    e.waitUntil(net.then(r => {
      const copy = r.clone();
      return caches.open(SHELL).then(c => c.put(key, copy));
    }).catch(() => {}));
    e.respondWith((async () => {
      const saved = await caches.match(key).catch(() => null);
      if (!saved || u.searchParams.has("v")) return net.catch(() => saved || Response.error());
      let timer;
      try { return await Promise.race([net, new Promise(ok => { timer = setTimeout(() => ok(saved), 4000); })]); }
      catch { return saved; } finally { clearTimeout(timer); }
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
      // Do not replace a good offline snapshot with a failed response or an older status.
      const cache = await caches.open(DATA).catch(() => null);
      let r;
      try { r = await fetch(req); } catch {}
      if (!r?.ok) return (await cache?.match(key).catch(() => null)) || r || Response.error();
      if (!cache) return r;
      if (u.pathname.endsWith("/live.json")) {
        const prior = await cache.match(key).catch(() => null);
        const snapshot = await r.clone().json().catch(() => null);
        const old = prior && await prior.clone().json().catch(() => null);
        if (!Number.isSafeInteger(snapshot?.updated) || snapshot.updated <= 0 ||
            snapshot.updated > Date.now()+60000 || (old?.updated <= Date.now()+60000 && snapshot.updated < old.updated) ||
            !["police","hazards","jams"].every(k => Array.isArray(snapshot[k])))
          return prior || Response.error();
      }
      await cache.put(key, r.clone()).catch(() => {});
      return r;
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
