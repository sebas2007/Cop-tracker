// LI Heat "notify" edge function: when you report a cop, sends a phone notification
// to friends in your groups whose rough area is within their alert radius.
// Deploy: Supabase → Edge Functions → Deploy a new function → Via editor → name it  notify  → paste → Deploy.
// Then in its settings turn OFF "Verify JWT" (this code checks the sign-in itself).
// Secrets it needs (Edge Functions → Secrets): VAPID_PUBLIC, VAPID_PRIVATE  (from the README).
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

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

    const { report_id } = await req.json();
    const { data: targets, error } = await admin.rpc("push_targets", { p_report: report_id, p_uid: u.user.id });
    if (error) return json({ error: error.message }, 400);

    webpush.setVapidDetails("mailto:liheat@example.com", Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
    let sent = 0;
    await Promise.all((targets || []).map(async (t: { endpoint: string; p256dh: string; auth: string; title: string; body: string }) => {
      try {
        await webpush.sendNotification({ endpoint: t.endpoint, keys: { p256dh: t.p256dh, auth: t.auth } },
          JSON.stringify({ title: t.title, body: t.body, tag: "cop-" + report_id }), { TTL: 900, urgency: "high" });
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
