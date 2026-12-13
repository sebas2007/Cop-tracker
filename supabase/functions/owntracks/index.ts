// LI Heat "owntracks" edge function: receives locations from the free OwnTracks app (even with the phone locked)
// and marks you as driving for your LI Heat groups. Each user's link has their own secret token (?t=...).
// Deploy: Supabase → Edge Functions → Deploy a new function → Via editor → name it  owntracks  → paste → Deploy.
// Then turn OFF "Verify JWT" for it (OwnTracks can't sign in; the token in the link is the key).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

// 🔔 iPhone app notifications: a push_subs row whose endpoint is "apns:<prod|sandbox>:<device token>" is sent through Apple
// (APNs) instead of web push. Needs the Edge Function secrets APNS_KEY (the .p8 file's text), APNS_KEY_ID and APNS_TEAM_ID.
// Without them those rows are just skipped. Same message as web push: { title, body, tag, url }.
let apnsJwt = { t: 0, tok: "" };
async function apnsAuth() {
  if (Date.now() - apnsJwt.t < 40 * 6e4) return apnsJwt.tok;
  const pem = Deno.env.get("APNS_KEY"), kid = (Deno.env.get("APNS_KEY_ID") || "").trim(), iss = (Deno.env.get("APNS_TEAM_ID") || "").trim();
  if (!pem || !kid || !iss) throw new Error("APNs secrets not set");
  // both IDs are exactly 10 letters/digits; say which one is off (by length only, never the value)
  if (!/^[A-Z0-9]{10}$/i.test(kid)) throw new Error(`APNS_KEY_ID should be the 10-character Key ID (it has ${kid.length} characters)`);
  if (!/^[A-Z0-9]{10}$/i.test(iss)) throw new Error(`APNS_TEAM_ID should be your 10-character Team ID (it has ${iss.length} characters)`);
  const der = Uint8Array.from(atob(pem.replace(/-----[^-]+-----|\\n|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const b64u = (x: string | ArrayBuffer) => btoa(typeof x === "string" ? x : String.fromCharCode(...new Uint8Array(x))).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const head = b64u(JSON.stringify({ alg: "ES256", kid })), claims = b64u(JSON.stringify({ iss, iat: Math.floor(Date.now() / 1000) }));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(head + "." + claims));
  apnsJwt = { t: Date.now(), tok: `${head}.${claims}.${b64u(sig)}` };
  return apnsJwt.tok;
}
type PushMsg = { title: string; body: string; tag?: string; url?: string };
async function sendPush(t: { endpoint: string; p256dh: string; auth: string }, m: PushMsg, opt: { TTL?: number; urgency?: string } = {}) {
  if (!t.endpoint.startsWith("apns:")) return webpush.sendNotification({ endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } }, JSON.stringify(m), opt as never);
  const [, env, dev] = t.endpoint.split(":");
  // a build run from Xcode gets a test-only (sandbox) address even when the app labels it "prod", and the reverse can happen too:
  // when Apple says the address is unknown on one server, try the other one before giving up
  const bearer = "bearer " + await apnsAuth();
  const send = (sandbox: boolean) => fetch(`https://${sandbox ? "api.sandbox.push.apple.com" : "api.push.apple.com"}/3/device/${dev}`, {
    method: "POST",
    headers: { authorization: bearer, "apns-topic": Deno.env.get("APNS_TOPIC") || "com.sebas2007.liheat", "apns-push-type": "alert",
      "apns-priority": "10", "apns-expiration": String(Math.floor(Date.now() / 1000) + (opt.TTL || 900)), ...(m.tag ? { "apns-collapse-id": m.tag.slice(0, 64) } : {}) },
    body: JSON.stringify({ aps: { alert: { title: m.title, body: m.body }, sound: "default", "thread-id": (m.tag || "scout").split("-")[0] }, url: m.url || "" }),
  });
  let r = await send(env === "sandbox");
  if (r.ok) return;
  let e = await r.json().catch(() => ({})) as { reason?: string };
  if (/ProviderToken/.test(e.reason || "")) apnsJwt.t = 0;   // Apple refused our sign-in token: make a fresh one next time (e.g. after the secrets are fixed)
  if (r.status === 400 && e.reason === "BadDeviceToken") {
    r = await send(env !== "sandbox");
    if (r.ok) return;
    e = await r.json().catch(() => ({})) as { reason?: string };
  }
  throw Object.assign(new Error(`APNs ${r.status} ${e.reason || ""}`), { statusCode: r.status === 410 || e.reason === "Unregistered" ? 410 : r.status === 404 ? 400 : r.status });
}

// how often the phone reports, set remotely: streets ≈ every minute / 200 m, highway ≈ every 3 minutes
const STREET = { _type: "configuration", monitoring: 2, locatorDisplacement: 200, locatorInterval: 60 };
// highway: an update every ~1 km / 60 s (was 4.5 km / 3 min: friends saw jumps of almost 3 miles)
const HWY = { _type: "configuration", monitoring: 2, locatorDisplacement: 1000, locatorInterval: 60 };
// a friend is watching you drive (setup19.sql): report every ~30 m / 3 s so their view stays about 5 s behind you
const WATCHED = { _type: "configuration", monitoring: 2, locatorDisplacement: 30, locatorInterval: 3 };
// not driving: OwnTracks "significant changes" mode (very little battery; wakes up when the phone moves ~500 m)
const IDLE = { _type: "configuration", monitoring: 1 };
// the invisible "parked" circle: iPhone watches it for OwnTracks at almost no battery cost and wakes OwnTracks the moment
// you leave it, so a drive is noticed within about a block. Fixed tst so OwnTracks updates this one circle instead of adding more.
const PARK = "LI Heat parked";
const park = (lat: number, lon: number) => ({ _type: "cmd", action: "setWaypoints", waypoints: { _type: "waypoints", waypoints: [
  { _type: "waypoint", desc: PARK, lat: +lat.toFixed(6), lon: +lon.toFixed(6), rad: 150, tst: 1700000000 }] } });
const ok = (body: unknown = []) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return ok();
  try {
    const token = new URL(req.url).searchParams.get("t") || "";
    const msg = await req.json().catch(() => ({}));
    // OwnTracks' answer to "status": location permission, Background App Refresh, version → the app's checklist
    if (token && msg?._type === "status") {
      const key = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
      const admin = createClient(Deno.env.get("SUPABASE_URL")!, key, { auth: { persistSession: false } });
      const s = msg.iOS ? { os: "ios", auth: String(msg.iOS.locationManagerAuthorizationStatus ?? ""), bg: msg.iOS.backgroundRefreshStatus ?? null, v: msg.iOS.version ?? null, sys: msg.iOS.deviceSystemVersion ?? null }
        : msg.android ? { os: "android", loc: msg.android.loc ?? null, ps: msg.android.ps ?? null, bo: msg.android.bo ?? null } : { raw: msg };
      try { await admin.rpc("ot_status_save", { p_token: token, p_status: s }); } catch { /* ignore */ }
      return ok();
    }
    // you just left the parked circle: switch OwnTracks to frequent updates right now
    if (token && msg?._type === "transition" && msg.event === "leave" && msg.desc === PARK && typeof msg.lat === "number") {
      if (msg.tst && Date.now() / 1000 - msg.tst > 600) return ok();
      const key = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
      const admin = createClient(Deno.env.get("SUPABASE_URL")!, key, { auth: { persistSession: false } });
      try { await admin.rpc("ot_wake", { p_token: token, p_lat: msg.lat, p_lon: msg.lon }); } catch { /* still switch to frequent updates */ }
      return ok([{ _type: "cmd", action: "setConfiguration", configuration: STREET }]);
    }
    if (!token || msg?._type !== "location" || typeof msg.lat !== "number" || typeof msg.lon !== "number") return ok();
    // ignore old queued fixes (e.g. sent late after the phone had no signal)
    if (msg.tst && Date.now() / 1000 - msg.tst > 600) return ok();

    const key = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, key, { auth: { persistSession: false } });
    const { data, error } = await admin.rpc("ot_ingest", {
      p_token: token, p_lat: msg.lat, p_lon: msg.lon, p_kmh: msg.vel ?? 0, p_cog: msg.cog ?? null,
    });
    if (error) { console.error(error.message); return ok(); }

    if (String(data || "").includes("+start")) {        // a new drive: tell friends "X started driving"
      try {
        const { data: targets } = await admin.rpc("drive_start_targets_tok", { p_token: token });
        if (targets?.length) {
          webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "mailto:liheat@example.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
          await Promise.all(targets.map((t: { endpoint: string; p256dh: string; auth: string; title: string; body: string; follow: string }) =>
            sendPush(t, ({ title: t.title, body: t.body, tag: "drive-" + t.follow, url: "?follow=" + t.follow }), { TTL: 600 }).catch(() => {})));
        }
      } catch (e) { console.error("drive push", String(e)); }
    }
    if (String(data || "").startsWith("drive ended")) {  // "X finished a drive · 12 mi · 23 min · top 61 mph"
      try {
        const { data: targets } = await admin.rpc("drive_done_targets_tok", { p_token: token });
        if (targets?.length) {
          webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "mailto:liheat@example.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
          await Promise.all(targets.map((t: { endpoint: string; p256dh: string; auth: string; title: string; body: string; follow: string }) =>
            sendPush(t, ({ title: t.title, body: t.body, tag: "drive-" + t.follow, url: `?done=${t.follow}&t=${encodeURIComponent(t.title)}&b=${encodeURIComponent(t.body)}` }), { TTL: 1800 }).catch(() => {})));
        }
      } catch (e) { console.error("done push", String(e)); }
    }
    if (String(data || "").startsWith("driving")) {      // "🚨 Police ahead · 1.2 mi" with the screen locked (setup9.sql)
      try {
        const { data: targets } = await admin.rpc("cop_ahead_targets_tok", { p_token: token });
        if (targets?.length) {
          webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "mailto:liheat@example.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
          await Promise.all(targets.map((t: { endpoint: string; p256dh: string; auth: string; title: string; body: string; lat: number; lon: number; k: string }) =>
            sendPush(t, ({ title: t.title, body: t.body, tag: "ahead-" + t.k, url: `?cop=${t.lat},${t.lon}` }), { TTL: 300, urgency: "high" })
              .catch(async (e: { statusCode?: number }) => { if (e.statusCode === 404 || e.statusCode === 410) await admin.rpc("drop_push", { p_endpoint: t.endpoint }); })));
        }
      } catch (e) { console.error("ahead push", String(e)); }
    }
    const sw = String(data || "").split("|")[1] || "";  // switch reporting speed? ("idle+park" = low-power + new parked circle here)
    const cmds: unknown[] = [];
    const mode = sw.split("+")[0];                       // e.g. "street+park" = keep frequent updates AND move the parked circle here
    let watched = false;
    if (mode === "hwy" || mode === "street" || mode === "move") { try { const { data: w } = await admin.rpc("ot_watched_tok", { p_token: token }); watched = !!w; } catch { /* setup19 not run yet */ } }
    if (watched) cmds.push({ _type: "cmd", action: "setConfiguration", configuration: WATCHED });
    else if (mode === "hwy") cmds.push({ _type: "cmd", action: "setConfiguration", configuration: HWY });
    else if (mode === "street" || mode === "move") cmds.push({ _type: "cmd", action: "setConfiguration", configuration: STREET });
    if (mode === "idle") cmds.push({ _type: "cmd", action: "setConfiguration", configuration: IDLE });
    if (sw.includes("park")) cmds.push(park(msg.lat, msg.lon));
    try { const { data: due } = await admin.rpc("ot_status_due", { p_token: token }); if (due) cmds.push({ _type: "cmd", action: "status" }); } catch { /* ignore */ }
    return ok(cmds);
  } catch (e) {
    console.error(String(e));
    return ok();                                         // always 200 so OwnTracks doesn't keep retrying
  }
});
