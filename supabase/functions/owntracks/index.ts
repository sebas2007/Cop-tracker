// LI Heat "owntracks" edge function: receives locations from the free OwnTracks app (even with the phone locked)
// and marks you as driving for your LI Heat groups. Each user's link has their own secret token (?t=...).
// Deploy: Supabase → Edge Functions → Deploy a new function → Via editor → name it  owntracks  → paste → Deploy.
// Then turn OFF "Verify JWT" for it (OwnTracks can't sign in; the token in the link is the key).
import { createClient } from "npm:@supabase/supabase-js@2";

// how often the phone reports, set remotely: streets ≈ every minute / 200 m, highway ≈ every 3 minutes
const STREET = { _type: "configuration", monitoring: 2, locatorDisplacement: 200, locatorInterval: 60 };
const HWY = { _type: "configuration", monitoring: 2, locatorDisplacement: 4500, locatorInterval: 180 };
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

    const sw = String(data || "").split("|")[1];       // switch reporting speed?
    if (sw === "hwy") return ok([{ _type: "cmd", action: "setConfiguration", configuration: HWY }]);
    if (sw === "street") return ok([{ _type: "cmd", action: "setConfiguration", configuration: STREET }]);
    return ok();
  } catch (e) {
    console.error(String(e));
    return ok();                                         // always 200 so OwnTracks doesn't keep retrying
  }
});
