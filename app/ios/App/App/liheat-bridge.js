/* LI Heat app bridge: runs inside the iPhone app only, before the page's own scripts (AppViewController.swift).
   The web version never loads this file. It adds app features on top of the live site and never changes how the
   site works in Safari or from the Home Screen. Keep it small, and wrap everything in try/catch: a mistake here
   must never break the site. */
(function () {
  "use strict";
  if (window.LIHEAT_NATIVE) return;                       // already set up for this page
  var cap = window.Capacitor, P = (cap && cap.Plugins) || {};
  window.LIHEAT_NATIVE = { v: 1 };                        // the page can check this to know the native extras are here

  /* ---- step 1: no signal ----
     Tell the app whether the phone is online as this page starts. With no signal the app shows its own
     "No connection" screen instead of an old saved copy of the site (which would have no data). */
  try {
    if (location.protocol === "https:" && window.webkit && webkit.messageHandlers && webkit.messageHandlers.liheatPage)
      webkit.messageHandlers.liheatPage.postMessage({ online: navigator.onLine !== false });
  } catch (e) {}

  /* ---- step 1: splash screen ----
     The splash (dark background + icon) stays up until the page has been read, so you never see a blank white
     screen while the site loads. capacitor.config.json also hides it on its own after a few seconds, just in case. */
  function hideSplash() { try { P.SplashScreen && P.SplashScreen.hide({ fadeOutDuration: 250 }); } catch (e) {} }
  if (document.readyState !== "loading") setTimeout(hideSplash, 150);
  else document.addEventListener("DOMContentLoaded", function () { setTimeout(hideSplash, 150); });

  /* ---- step 2: native location (LocationTracker.swift, LiHeatNativePlugin.swift) ----
     The page keeps doing everything it does today. This part only:
     1. gives navigator.geolocation its fixes from the app (one iOS location permission, for the app, instead of
        a "this website wants your location" box every time it opens);
     2. tells the app the page's login, sharing setting and groups, and each push_presence the page sends, so the
        app can carry on the same drive when the screen goes off and the page stops running;
     3. lets the app renew the Supabase login for the page (a refresh token works once; two renewers = logged out). */
  function NP() { var c = window.Capacitor; return c && c.Plugins && c.Plugins.LiHeatNative; }
  function call(m, a) {
    try { var p = NP(); if (p && p[m]) return p[m](a || {}); } catch (e) {}
    return Promise.reject(new Error("LI Heat app feature not available"));
  }
  function quiet(m, a) { call(m, a).catch(function () {}); }
  if (!NP()) return;                                      // offline page, or an older app build: nothing more to do
  window.LIHEAT_NATIVE.location = true;

  var LS = null;
  try { LS = window.localStorage; } catch (e) {}
  function readJSON(k) { try { var v = LS && LS.getItem("liheat." + k); return v ? JSON.parse(v) : null; } catch (e) { return null; } }
  function sendSession(s) { if (s && s.tok && s.ref) quiet("setSession", { tok: s.tok, ref: s.ref, exp: +s.exp || 0, uid: s.uid || "" }); }
  function sendPrefs() {
    var c = readJSON("settings") || {}, codes = readJSON("fr.codes") || [];
    quiet("setPrefs", { share: c.share !== false, groups: Array.isArray(codes) ? codes.length : 0, mode: c.mode || "drive" });
  }

  // what's saved already, and every later save of the login / settings / groups
  sendSession(readJSON("sb.sess"));
  sendPrefs();
  try {
    var oSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      var r = oSet.apply(this, arguments);
      try {
        if (this === LS) {
          if (k === "liheat.sb.sess") sendSession(JSON.parse(v));
          else if (k === "liheat.settings" || k === "liheat.fr.codes") sendPrefs();
        }
      } catch (e) {}
      return r;
    };
  } catch (e) {}

  // the page's requests to Supabase
  var oFetch = window.fetch, sbSeen = "";
  function header(h, name) {
    try { if (!h) return ""; if (typeof h.get === "function") return h.get(name) || ""; return h[name] || ""; } catch (e) { return ""; }
  }
  function json(status, body) { return new Response(body || "{}", { status: status, headers: { "Content-Type": "application/json" } }); }
  window.fetch = function (input, init) {
    try {
      var url = typeof input === "string" ? input : (input && input.url) || "";
      var m = /^(https:\/\/[a-z0-9-]+\.supabase\.co)\//.exec(url);
      if (m && init) {
        var base = m[1], key = header(init.headers, "apikey");
        if (key && sbSeen !== base + key) { sbSeen = base + key; quiet("configure", { url: base, key: key }); }
        if (url.indexOf("/auth/v1/token?grant_type=refresh_token") > 0) {
          var ref = "";
          try { ref = JSON.parse(init.body).refresh_token || ""; } catch (e) {}
          return call("refresh", { ref: ref, url: base, key: key }).then(function (r) {
            var st = +(r && r.status) || 503;
            return json(st >= 200 && st <= 599 ? st : 503, r && r.body);
          }, function () { return json(503, '{"error":"app"}'); });   // never let the page renew on its own here
        }
        if (url.indexOf("/rest/v1/rpc/push_presence") > 0) {
          var b = {};
          try { b = JSON.parse(init.body) || {}; } catch (e) {}
          quiet("pageSent", { driving: !!b.p_driving, demo: !!(b.p_nav && b.p_nav.demo), navJson: b.p_nav ? JSON.stringify(b.p_nav) : "" });
        }
        if (url.indexOf("/rest/v1/rpc/trip_alerts_set") > 0) {          // step 3: the trip reminders, also as notifications on the phone
          try { tripSync((JSON.parse(init.body) || {}).p_alerts || []); } catch (e) {}
        }
        if (url.indexOf("/rest/v1/rpc/trip_alert_done") > 0) {          // already shown on screen: drop that notification
          try { tripDone((JSON.parse(init.body) || {}).p_k); } catch (e) {}
        }
      }
    } catch (e) {}
    return oFetch.apply(this, arguments);
  };

  // navigator.geolocation from the app
  var geo = navigator.geolocation, watches = {}, nextId = 1, lastPos = null, listening = false;
  function errObj(code, msg) { return { code: code, message: msg || "", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }; }
  function toPos(d) {
    var n = function (x) { return typeof x === "number" ? x : null; };
    return { timestamp: d.t || Date.now(), coords: { latitude: d.lat, longitude: d.lon, accuracy: d.acc,
      altitude: n(d.alt), altitudeAccuracy: n(d.altAcc), heading: n(d.course), speed: n(d.speed) } };
  }
  function listen() {
    if (listening) return; listening = true;
    var p = NP();
    p.addListener("location", function (d) {
      lastPos = toPos(d);
      Object.keys(watches).forEach(function (k) { var w = watches[k]; if (w) try { w.ok(lastPos); } catch (e) {} });
    });
    p.addListener("locationError", function (d) {
      var e = errObj(d.code || 2, d.message);
      Object.keys(watches).forEach(function (k) { var w = watches[k]; if (w && w.err) try { w.err(e); } catch (x) {} });
    });
  }
  function syncWatch() {
    var on = false, high = false;
    Object.keys(watches).forEach(function (k) { on = true; if (watches[k].hi) high = true; });
    quiet("watch", { on: on, high: high });
  }
  function watchPosition(ok, err, opt) {
    listen();
    var id = nextId++;
    watches[id] = { ok: ok, err: err, hi: !!(opt && opt.enableHighAccuracy) };
    syncWatch();
    var maxAge = (opt && opt.maximumAge) || 0;
    if (lastPos && Date.now() - lastPos.timestamp <= maxAge) setTimeout(function () { if (watches[id]) try { ok(lastPos); } catch (e) {} }, 0);
    return id;
  }
  function clearWatch(id) { if (watches[id]) { delete watches[id]; syncWatch(); } }
  function getCurrentPosition(ok, err, opt) {
    opt = opt || {};
    if (lastPos && Date.now() - lastPos.timestamp <= (opt.maximumAge || 0)) { setTimeout(function () { ok(lastPos); }, 0); return; }
    var done = false, timer = null, id;
    var end = function () { done = true; if (timer) clearTimeout(timer); clearWatch(id); };
    id = watchPosition(function (p) { if (!done) { end(); ok(p); } }, function (e) { if (!done) { end(); if (err) err(e); } }, opt);
    if (typeof opt.timeout === "number" && isFinite(opt.timeout)) timer = setTimeout(function () { if (!done) { end(); if (err) err(errObj(3, "Timeout")); } }, opt.timeout);
  }
  if (geo) {
    try { geo.watchPosition = watchPosition; geo.clearWatch = clearWatch; geo.getCurrentPosition = getCurrentPosition; }
    catch (e) {
      try { ["watchPosition", "clearWatch", "getCurrentPosition"].forEach(function (k, i) {
        Object.defineProperty(geo, k, { value: [watchPosition, clearWatch, getCurrentPosition][i], configurable: true }); }); } catch (x) {}
    }
  }

  // navigator.permissions.query({ name: "geolocation" }) answers with the app's location permission
  try {
    var perms = navigator.permissions, oQuery = perms && perms.query ? perms.query.bind(perms) : null;
    var query = function (d) {
      if (d && d.name === "geolocation") return call("status").then(function (r) {
        return { name: "geolocation", state: (r && r.state) || "prompt", onchange: null, addEventListener: function () {}, removeEventListener: function () {} };
      });
      return oQuery ? oQuery(d) : Promise.reject(new TypeError("Not supported"));
    };
    if (perms) { try { perms.query = query; } catch (e) { Object.defineProperty(perms, "query", { value: query, configurable: true }); } }
    else Object.defineProperty(navigator, "permissions", { value: { query: query }, configurable: true });
  } catch (e) {}

  /* ---- step 3: Transit trip reminders as notifications on the phone (@capacitor/local-notifications) ----
     When you start a trip, the page sends its reminders ("10 minutes left", "Time to go", ticket, "Your stop is next")
     to the server with trip_alerts_set, for web push. The app can't get web push, so it schedules the same reminders on
     the phone itself: they come at the right time even with the phone locked and no signal. A new list (train late,
     trip stopped) replaces the old one. While LI Heat is on screen they stay silent, because the page shows its own card. */
  var TRIP_IDS = { w10: 7101, go: 7102, tix: 7103, stop: 7104 }, notePerm = "prompt";
  function LN() { var c = window.Capacitor; return c && c.Plugins && c.Plugins.LocalNotifications; }
  function allTripIds() { return Object.keys(TRIP_IDS).map(function (k) { return { id: TRIP_IDS[k] }; }); }
  function askNotes() {
    var ln = LN(); if (!ln) return Promise.resolve("denied");
    if (notePerm === "granted" || notePerm === "denied") return Promise.resolve(notePerm);
    return ln.requestPermissions().then(function (r) { notePerm = (r && r.display) === "granted" ? "granted" : "denied"; return notePerm; },
      function () { return notePerm; });
  }
  function tripSync(list) {
    var ln = LN(); if (!ln) return;
    var now = Date.now(), notes = [];
    (Array.isArray(list) ? list : []).forEach(function (a) {
      var id = a && TRIP_IDS[a.k];
      if (id && +a.at > now + 5000) notes.push({ id: id, title: String(a.t || "LI Heat"), body: String(a.b || ""),
        schedule: { at: new Date(+a.at) }, silent: true, extra: { k: a.k, trip: 1 } });
    });
    ln.cancel({ notifications: allTripIds() }).catch(function () {}).then(function () {
      if (!notes.length) return;
      return askNotes().then(function (p) { if (p === "granted") return ln.schedule({ notifications: notes }); });
    }).catch(function () {});
  }
  function tripDone(k) { var ln = LN(), id = TRIP_IDS[k]; if (ln && id) ln.cancel({ notifications: [{ id: id }] }).catch(function () {}); }

  if (LN()) {
    window.LIHEAT_NATIVE.tripNotes = true;
    try { LN().checkPermissions().then(function (r) { var d = r && r.display; notePerm = d === "granted" || d === "denied" ? d : "prompt"; }, function () {}); } catch (e) {}
    // tapping a reminder opens the trip box
    try {
      LN().addListener("localNotificationActionPerformed", function (e) {
        var x = e && e.notification && e.notification.extra;
        if (!x || !x.trip) return;
        var open = function () { try { if (typeof window.trGoBox === "function") window.trGoBox(); } catch (er) {} };
        if (document.readyState === "complete") setTimeout(open, 300); else window.addEventListener("load", function () { setTimeout(open, 600); });
      });
    } catch (e) {}
    // the page's "Trip started" message talks about web push, which the app doesn't have: say what the app does instead
    var fixToast = function () {
      var ot = window.toast;
      if (typeof ot !== "function" || ot.liheatApp) return;
      var wrapped = function (kind, title) {
        try {
          if (typeof title === "string" && title.indexOf("Trip started") >= 0 && title.indexOf("turn on notifications") >= 0) {
            if (notePerm === "denied")
              return ot.call(this, "warn", "▶ Trip started", "Notifications are off for LI Heat. To get the reminders with your phone locked, turn them on in Settings → Notifications → LI Heat.", 8000);
            return ot.call(this, "info", "▶ Trip started", "You'll get a notification when it's time to leave and before your stop, even with your phone locked.", 5000);
          }
        } catch (e) {}
        return ot.apply(this, arguments);
      };
      wrapped.liheatApp = true;
      try { window.toast = wrapped; } catch (e) {}
    };
    if (document.readyState !== "loading") fixToast(); else document.addEventListener("DOMContentLoaded", fixToast);
  }
})();
