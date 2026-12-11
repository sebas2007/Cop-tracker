// LI Heat "notify" edge function: when you report a cop, sends a phone notification
// to friends in your groups whose rough area is within their alert radius.
// Also {type:"drive"}: tells your groups you just started driving; {type:"done"}: you finished a drive (miles, time, top speed).
// Deploy: Supabase → Edge Functions → Deploy a new function → Via editor → name it  notify  → paste → Deploy.
// Then in its settings turn OFF "Verify JWT" (this code checks the sign-in itself).
// Secrets it needs (Edge Functions → Secrets): VAPID_PUBLIC, VAPID_PRIVATE  (from the README).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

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
        await webpush.sendNotification({ endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } },
          JSON.stringify({ title: t.title, body: t.body, tag: body.type === "drive" || body.type === "done" ? "drive-" + u.user.id : "cop-" + report_id,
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
