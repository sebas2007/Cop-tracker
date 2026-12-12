// LI Heat "status" Edge Function: which server keys are set up (true/false only — never the values),
// so Settings → Services can show what works and what's missing. Deploy: Edge Functions → status (Verify JWT off).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json", "Cache-Control": "max-age=120" };
const has = (k: string) => !!(Deno.env.get(k) || "").trim();
Deno.serve(req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const s = {
    push: has("VAPID_PUBLIC") && has("VAPID_PRIVATE"), pushEmail: has("VAPID_SUBJECT"),
    github: has("GH_TOKEN"), gemini: has("GEMINI_API_KEY"), google: has("GOOGLE_PLACES_KEY"),
    ny511: has("NY511_USER") && has("NY511_PASS"), events: has("SG_CLIENT_ID") || has("TM_KEY"), ais: has("AIS_KEY") || has("AISHUB_USER"),
    admin: has("RUN_PASS"), cronLock: has("CRON_SECRET"), tomtom: has("TOMTOM_KEY"),
    states: ["GA511_KEY", "WI511_KEY", "UT511_KEY", "LA511_KEY", "ID511_KEY", "AK511_KEY", "OHGO_KEY", "WSDOT_KEY"].filter(has).map(k => k.replace(/511_KEY|_KEY/, "")),
  };
  return new Response(JSON.stringify(s), { headers: CORS });
});
