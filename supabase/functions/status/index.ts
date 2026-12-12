// Scout "status" Edge Function: which server keys are set up (true/false only — never the values), so Settings → Services can
// show what works and what's missing. Also the public part of the Admin settings (setup29.sql app_config): which shared features
// are switched on, the announcement banner and the lowest app version allowed ("force update"). Deploy: status (Verify JWT off).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json", "Cache-Control": "max-age=60" };
const has = (k: string) => !!(Deno.env.get(k) || "").trim();
let CFG = { at: 0, v: {} as Record<string, any> };
async function cfg() {
  if (Date.now() - CFG.at < 30000) return CFG.v;
  const SBU = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/rest/v1/app_config?select=k,v`, { headers: { apikey: SK, Authorization: `Bearer ${SK}` } });
    if (r.ok) CFG.v = Object.fromEntries((await r.json()).map((x: { k: string; v: unknown }) => [x.k, x.v])); } catch { /* setup29.sql not run yet */ }
  CFG.at = Date.now(); return CFG.v;
}
Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const c = await cfg(), sw = { tomtom: true, camscan: true, yolo: true, ...(c.switches || {}) };
  const s = {
    push: has("VAPID_PUBLIC") && has("VAPID_PRIVATE"), pushEmail: has("VAPID_SUBJECT"),
    github: has("GH_TOKEN"), gemini: has("GEMINI_API_KEY"), google: has("GOOGLE_PLACES_KEY"),
    ny511: has("NY511_USER") && has("NY511_PASS"), events: has("SG_CLIENT_ID") || has("TM_KEY"), ais: has("AIS_KEY") || has("AISHUB_USER"),
    admin: has("RUN_PASS"), cronLock: has("CRON_SECRET"), tomtom: has("TOMTOM_KEY") && sw.tomtom !== false,
    states: ["GA511_KEY", "WI511_KEY", "UT511_KEY", "LA511_KEY", "ID511_KEY", "AK511_KEY", "OHGO_KEY", "WSDOT_KEY"].filter(has).map(k => k.replace(/511_KEY|_KEY/, "")),
    cfg: { switches: sw, announce: c.announce?.text ? { id: String(c.announce.id || ""), text: String(c.announce.text).slice(0, 300) } : null, minVer: Number(c.min_ver) || 0 },
  };
  return new Response(JSON.stringify(s), { headers: CORS });
});
