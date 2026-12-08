// LI Heat service worker: shows friends' cop alerts as phone notifications, even with the app closed.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", e => e.waitUntil(self.clients.claim()));
self.addEventListener("push", e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: "LI Heat", body: e.data && e.data.text() }; }
  e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(cs => cs.forEach(c => c.postMessage({ type: "cop" }))));   // app open: refresh right away
  e.waitUntil(self.registration.showNotification(d.title || "LI Heat", {
    body: d.body || "", tag: d.tag || "liheat", renotify: true, icon: "icon-180.png", badge: "icon-180.png",
    vibrate: [200, 100, 200], data: { url: self.registration.scope }
  }));
});
self.addEventListener("notificationclick", e => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) if ("focus" in c) return c.focus();
    return self.clients.openWindow(e.notification.data?.url || "./");
  })());
});
