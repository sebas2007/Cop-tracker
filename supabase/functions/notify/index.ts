// LI Heat "notify" edge function: when you report a cop, sends a phone notification
// to friends in your groups whose rough area is within their alert radius.
// Also {type:"drive"}: tells your groups you just started driving; {type:"done"}: you finished a drive (miles, time, top speed).
// Deploy: Supabase → Edge Functions → Deploy a new function → Via editor → name it  notify  → paste → Deploy.
// Then in its settings turn OFF "Verify JWT" (this code checks the sign-in itself).
// Secrets it needs (Edge Functions → Secrets): VAPID_PUBLIC, VAPID_PRIVATE  (from the README).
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

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// tapping "X finished a drive" opens a card with the trip's stats in the app
const doneUrl = (id: string, title: string, body: string) => `?done=${id}&t=${encodeURIComponent(title)}&b=${encodeURIComponent(body)}`;
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const url = Deno.env.get("SUPABASE_URL")!;
    const key = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const admin = createClient(url, key, { auth: { persistSession: false } });

    // who is calling? (their own sign-in token from the app)
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error: ue } = await admin.auth.getUser(token);
    if (ue || !u?.user) return json({ error: "not signed in" }, 401);

    const body = await req.json();
    // {type:"test", endpoint}: one "Scout ✓" alert to the caller's own phone, right after they turn alerts on
    if (body.type === "test") {
      const { data: mine } = await admin.from("push_subs").select("endpoint, p256dh, auth").eq("user_id", u.user.id).eq("endpoint", String(body.endpoint || "")).limit(1);
      if (!mine?.length) return json({ error: "no alert sign-up for this phone" }, 404);
      webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "mailto:liheat@example.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
      try {
        await sendPush(mine[0], { title: "Scout ✓", body: "Alerts work on this phone. You'll get friends' police reports and drive alerts here. Tap this to check that taps open Scout.", tag: "test-" + u.user.id, url: "?tapcheck=1" }, { TTL: 300 });
        return json({ sent: 1 });
      } catch (e) {
        const m = String((e as Error).message || e);
        return json({ sent: 0, error: (/InvalidProviderToken/.test(m) ? "Apple refused the key: APNS_KEY_ID must be that key's Key ID, and APNS_TEAM_ID your Team ID (" + m + ")" : m).slice(0, 200) });
      }
    }
    const report_id = body.report_id;
    const num = (v: unknown, max: number) => Math.max(0, Math.min(max, Number(v) || 0));
    const { data: targets, error } = body.type === "drive"            // "Sebas started driving"
      ? await admin.rpc("drive_start_targets", { p_uid: u.user.id })
      : body.type === "done"                                           // "Sebas finished a drive · 12.4 mi · 23 min · top 61 mph"
      ? await admin.rpc("drive_done_targets", { p_uid: u.user.id, p_mi: num(body.mi, 2000), p_mins: Math.round(num(body.mins, 1440)),
          p_top: Math.round(num(body.top, 160)), p_to: String(body.to || "").slice(0, 60), p_demo: !!body.demo })
      : await admin.rpc("push_targets", { p_report: report_id, p_uid: u.user.id });
    if (error) return json({ error: error.message }, 400);

    webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT") || "mailto:liheat@example.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
    let sent = 0;
    await Promise.all((targets || []).map(async (t: { endpoint: string; p256dh: string; auth: string; title: string; body: string; lat?: number; lon?: number }) => {
      try {
        await sendPush(t, ({ title: t.title, body: t.body, tag: body.type === "drive" || body.type === "done" ? "drive-" + u.user.id : "cop-" + report_id,
            url: body.type === "drive" ? "?follow=" + u.user.id : body.type === "done" ? doneUrl(u.user.id, t.title, t.body) : `?cop=${t.lat},${t.lon}` }), { TTL: 900, urgency: "high" });
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await admin.rpc("drop_push", { p_endpoint: t.endpoint });   // phone unsubscribed
      }
    }));
    return json({ sent });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
