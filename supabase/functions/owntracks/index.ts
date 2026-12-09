// LI Heat "owntracks" edge function: receives locations from the free OwnTracks app (even with the phone locked)
// and marks you as driving for your LI Heat groups. Each user's link has their own secret token (?t=...).
// Deploy: Supabase → Edge Functions → Deploy a new function → Via editor → name it  owntracks  → paste → Deploy.
// Then turn OFF "Verify JWT" for it (OwnTracks can't sign in; the token in the link is the key).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

// how often the phone reports, set remotely: streets ≈ every minute / 200 m, highway ≈ every 3 minutes
const STREET = { _type: "configuration", monitoring: 2, locatorDisplacement: 200, locatorInterval: 60 };
// highway: an update every ~1 km / 60 s (was 4.5 km / 3 min: friends saw jumps of almost 3 miles)
const HWY = { _type: "configuration", monitoring: 2, locatorDisplacement: 1000, locatorInterval: 60 };
// not driving: OwnTracks "significant changes" mode (very little battery; wakes up when the phone moves ~500 m)
const IDLE = { _type: "configuration", monitoring: 1 };
const ok = (body: unknown = []) => new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method !== "POST") return ok();
  try {
    const token = new URL(req.url).searchParams.get("t") || "";
    const msg = await req.json().catch(() => ({}));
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
          webpush.setVapidDetails("mailto:liheat@example.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
          await Promise.all(targets.map((t: { endpoint: string; p256dh: string; auth: string; title: string; body: string; follow: string }) =>
            webpush.sendNotification({ endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } },
              JSON.stringify({ title: t.title, body: t.body, tag: "drive-" + t.follow, url: "?follow=" + t.follow }), { TTL: 600 }).catch(() => {})));
        }
      } catch (e) { console.error("drive push", String(e)); }
    }
    if (String(data || "").startsWith("drive ended")) {  // "X finished a drive · 12 mi · 23 min · top 61 mph"
      try {
        const { data: targets } = await admin.rpc("drive_done_targets_tok", { p_token: token });
        if (targets?.length) {
          webpush.setVapidDetails("mailto:liheat@example.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
          await Promise.all(targets.map((t: { endpoint: string; p256dh: string; auth: string; title: string; body: string; follow: string }) =>
            webpush.sendNotification({ endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } },
              JSON.stringify({ title: t.title, body: t.body, tag: "drive-" + t.follow, url: "" }), { TTL: 1800 }).catch(() => {})));
        }
      } catch (e) { console.error("done push", String(e)); }
    }
    if (String(data || "").startsWith("driving")) {      // "🚨 Police ahead · 1.2 mi" with the screen locked (setup9.sql)
      try {
        const { data: targets } = await admin.rpc("cop_ahead_targets_tok", { p_token: token });
        if (targets?.length) {
          webpush.setVapidDetails("mailto:liheat@example.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
          await Promise.all(targets.map((t: { endpoint: string; p256dh: string; auth: string; title: string; body: string; lat: number; lon: number; k: string }) =>
            webpush.sendNotification({ endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } },
              JSON.stringify({ title: t.title, body: t.body, tag: "ahead-" + t.k, url: `?cop=${t.lat},${t.lon}` }), { TTL: 300, urgency: "high" })
              .catch(async (e: { statusCode?: number }) => { if (e.statusCode === 404 || e.statusCode === 410) await admin.rpc("drop_push", { p_endpoint: t.endpoint }); })));
        }
      } catch (e) { console.error("ahead push", String(e)); }
    }
    const sw = String(data || "").split("|")[1];       // switch reporting speed?
    if (sw === "hwy") return ok([{ _type: "cmd", action: "setConfiguration", configuration: HWY }]);
    if (sw === "street" || sw === "move") return ok([{ _type: "cmd", action: "setConfiguration", configuration: STREET }]);
    if (sw === "idle") return ok([{ _type: "cmd", action: "setConfiguration", configuration: IDLE }]);
    return ok();
  } catch (e) {
    console.error(String(e));
    return ok();                                         // always 200 so OwnTracks doesn't keep retrying
  }
});
