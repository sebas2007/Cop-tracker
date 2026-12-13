// LI Heat "drivewatch" edge function: runs every minute (Supabase Cron). Ends drives whose phone went quiet
// (no movement for 6+ minutes), saves them, and sends "🏁 X finished a drive · 12 mi · 23 min · top 61 mph".
// Also sends the "🔍 YOLO scan done" push (setup24.sql), and starts the GitHub camera watch every 15 min.
// Deployed as  drive-watch  (Verify JWT off). Supabase Cron: every minute → POST .../functions/v1/drive-watch
// Optional lock: set the CRON_SECRET Edge Function secret and send it from the cron job as an "x-cron-secret" header.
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
const json = (b: unknown) => new Response(JSON.stringify(b), { headers: { "Content-Type": "application/json" } });
const SUBJ = () => Deno.env.get("VAPID_SUBJECT") || "mailto:liheat@example.com";

Deno.serve(async (req) => {
  // only the Supabase Cron job may run this: it sends the CRON_SECRET (Edge Function secret) in an "x-cron-secret" header
  const want = Deno.env.get("CRON_SECRET"); if (want && req.headers.get("x-cron-secret") !== want) return new Response("no", { status: 401 });
  const key = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const admin = createClient(Deno.env.get("SUPABASE_URL")!, key, { auth: { persistSession: false } });
  const { data: done, error } = await admin.rpc("close_stale_drives");
  if (error) console.error(error.message);               // setup14.sql not run: skip drives, still do the YOLO push below
  let sent = 0;
  for (const d of (done || []) as { uid: string; mi: number; mins: number; top: number; dest: string | null }[]) {
    const { data: targets } = await admin.rpc("drive_done_targets", { p_uid: d.uid, p_mi: d.mi, p_mins: d.mins, p_top: d.top, p_to: d.dest || "", p_demo: false });
    if (!targets?.length) continue;
    webpush.setVapidDetails(SUBJ(), Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
    await Promise.all(targets.map((t: { endpoint: string; p256dh: string; auth: string; title: string; body: string; follow: string }) =>
      sendPush(t, ({ title: t.title, body: t.body, tag: "drive-" + t.follow,
          url: `?done=${t.follow}&t=${encodeURIComponent(t.title)}&b=${encodeURIComponent(t.body)}` }), { TTL: 1800 })
        .then(() => { sent++; })
        .catch(async (e: { statusCode?: number }) => { if (e.statusCode === 404 || e.statusCode === 410) await admin.rpc("drop_push", { p_endpoint: t.endpoint }); })));
  }
  // GitHub's own 15-minute timer for the camera watch is unreliable (it often skips for hours), so start it from here
  try { await camwatchTick(); } catch (e) { console.warn("camwatch tick", String(e).slice(0, 120)); }
  // same for "Update data" (hotspots every 6 h): GitHub skipped most of its scheduled runs, so the app said "updated 11 h ago"
  try { await dataTick(); } catch (e) { console.warn("data tick", String(e).slice(0, 120)); }
  // YOLO camera scans that finished while the app was closed (setup24.sql): "🔍 YOLO scan done"
  try {
    const { data: ys } = await admin.rpc("yolo_done_targets");
    if (ys?.length) {
      webpush.setVapidDetails(SUBJ(), Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
      await Promise.all(ys.map((t: { scan_id: number; endpoint: string; p256dh: string; auth: string; found: number; failed: boolean }) =>
        sendPush(t, ({ title: t.failed ? "🔍 YOLO scan didn't finish" : t.found ? `🔍 YOLO scan done: ${t.found} possible police` : "🔍 YOLO scan done",
            body: t.failed ? "Something went wrong on GitHub. Try again in a few minutes." : t.found ? "Tap to see them on the map. Not double-checked." : "No high-confidence matches on any camera right now.",
            tag: "yolo-" + t.scan_id, url: `?yolo=${t.scan_id}` }), { TTL: 1800 })
          .then(() => { sent++; })
          .catch(async (e: { statusCode?: number }) => { if (e.statusCode === 404 || e.statusCode === 410) await admin.rpc("drop_push", { p_endpoint: t.endpoint }); })));
    }
  } catch { /* setup24.sql not run yet */ }
  // 🚆 Transit trip alerts (setup28.sql): "Time to go", ticket reminder, "your stop is next", sent at their time
  try {
    const { data: ta } = await admin.rpc("trip_alerts_due");
    if (ta?.length) {
      webpush.setVapidDetails(SUBJ(), Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
      await Promise.all(ta.map((t: { ak: string; atitle: string; abody: string; aurl: string; endpoint: string; p256dh: string; auth: string }) =>
        sendPush(t, ({ title: t.atitle, body: t.abody, tag: "trgo-" + t.ak, url: t.aurl || "?trip=1" }), { TTL: 600, urgency: "high" })
          .then(() => { sent++; })
          .catch(async (e: { statusCode?: number }) => { if (e.statusCode === 404 || e.statusCode === 410) await admin.rpc("drop_push", { p_endpoint: t.endpoint }); })));
    }
  } catch { /* setup28.sql not run yet */ }
  return json({ closed: (done || []).length, sent });
});

// Starts the GitHub "Camera watch" (YOLO + Gemini) about every 15 minutes. Needs the GH_TOKEN secret (same one yoloscan uses).
async function camwatchTick() {
  const tok = Deno.env.get("GH_TOKEN"); if (!tok) return;
  if (new Date().getUTCMinutes() % 15 !== 4) return;                     // :04 :19 :34 :49
  const repo = Deno.env.get("GH_REPO") || "sebas2007/Cop-tracker", ref = Deno.env.get("GH_REF") || "main";
  const hd = { Authorization: `Bearer ${tok}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "LI-Heat", "Content-Type": "application/json" };
  const base = `https://api.github.com/repos/${repo}/actions/workflows/camwatch.yml`;
  const r = await fetch(`${base}/runs?per_page=10`, { headers: hd }); if (!r.ok) return;
  const runs = ((await r.json()).workflow_runs || []).filter((x: { display_title?: string }) => x.display_title !== "YOLO scan");
  if (runs.some((x: { created_at: string; status: string }) => Date.now() - Date.parse(x.created_at) < 12 * 6e4 || x.status === "queued")) return;
  await fetch(`${base}/dispatches`, { method: "POST", headers: hd, body: JSON.stringify({ ref, inputs: { mode: "gemini" } }) });
}

// Starts the GitHub "Update data" job when it hasn't run for 6 hours (checked once an hour at :17).
async function dataTick() {
  const tok = Deno.env.get("GH_TOKEN"); if (!tok) return;
  if (new Date().getUTCMinutes() !== 17) return;
  const repo = Deno.env.get("GH_REPO") || "sebas2007/Cop-tracker", ref = Deno.env.get("GH_REF") || "main";
  const hd = { Authorization: `Bearer ${tok}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "LI-Heat", "Content-Type": "application/json" };
  const base = `https://api.github.com/repos/${repo}/actions/workflows/data.yml`;
  const r = await fetch(`${base}/runs?per_page=5`, { headers: hd }); if (!r.ok) return;
  const runs = (await r.json()).workflow_runs || [];
  if (runs.some((x: { created_at: string; status: string }) => x.status !== "completed" || Date.now() - Date.parse(x.created_at) < 5.75 * 36e5)) return;
  await fetch(`${base}/dispatches`, { method: "POST", headers: hd, body: JSON.stringify({ ref }) });
}
