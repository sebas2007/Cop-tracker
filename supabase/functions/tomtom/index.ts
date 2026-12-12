// LI Heat "tomtom" Edge Function: everyone uses YOUR TomTom key, kept here as a secret (never in the app or the repo).
//   ?op=tile&z=&x=&y=            traffic-color map tile (PNG)
//   ?op=api&path=…&q=…           routing/1/calculateRoute/… or traffic/services/5/incidentDetails (the app's own query, minus the key)
// Set the secret:  Supabase → Edge Functions → Secrets → TOMTOM_KEY = your key.  Deploy as  tomtom  (Verify JWT off: it checks
// who's asking with Supabase Auth itself, so only people signed in to LI Heat can use it, each with a daily limit).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, OPTIONS" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const PATHS = [/^routing\/1\/calculateRoute\/[-0-9.,:]+\/json$/, /^traffic\/services\/5\/incidentDetails$/];
const API_DAY = 400, TILE_DAY = 4000;                     // per person per day (shared key: keep everyone inside TomTom's free plan)
const who = new Map<string, { at: number; id: string }>(), tiles = new Map<string, { d: string; n: number }>();

async function user(req: Request): Promise<string> {     // checked with Supabase Auth (cached 10 min per token)
  const a = req.headers.get("authorization") || ""; if (!a.startsWith("Bearer ")) return "";
  const c = who.get(a); if (c && Date.now() - c.at < 6e5) return c.id;
  const SBU = Deno.env.get("SUPABASE_URL")!, SKY = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/auth/v1/user`, { headers: { apikey: SKY, Authorization: a } }); if (!r.ok) return "";
    const id = (await r.json()).id || ""; if (who.size > 5000) who.clear(); who.set(a, { at: Date.now(), id }); return id; } catch { return ""; }
}
async function take(uid: string): Promise<string | null> {  // daily limit kept in the database (setup26.sql fn_take)
  const SBU = Deno.env.get("SUPABASE_URL")!, SKY = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/rest/v1/rpc/fn_take`, { method: "POST", headers: { apikey: SKY, Authorization: `Bearer ${SKY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_kind: "tomtom", p_uid: uid, p_gap_s: 0, p_user_day: API_DAY }) }); return r.ok ? await r.json() : null; } catch { return null; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const key = Deno.env.get("TOMTOM_KEY"); if (!key) return J({ error: "Add the TOMTOM_KEY secret in Supabase first.", setup: false }, 503);
  const u = new URL(req.url), op = u.searchParams.get("op");
  if (op === "ping") return J({ ok: true });
  const uid = await user(req); if (!uid) return J({ error: "Sign in to LI Heat first." }, 401);
  if (op === "tile") {
    const z = +u.searchParams.get("z")!, x = +u.searchParams.get("x")!, y = +u.searchParams.get("y")!;
    if (![z, x, y].every(Number.isInteger) || z < 6 || z > 14) return new Response("bad tile", { status: 400, headers: CORS });
    const d = new Date().toDateString(), t = tiles.get(uid) || { d, n: 0 }; if (t.d !== d) { t.d = d; t.n = 0; }
    if (++t.n > TILE_DAY) return new Response("daily limit", { status: 429, headers: CORS }); tiles.set(uid, t);
    const r = await fetch(`https://api.tomtom.com/traffic/map/4/tile/flow/relative0-dark/${z}/${x}/${y}.png?key=${encodeURIComponent(key)}&thickness=6`);
    return new Response(r.body, { status: r.status, headers: { ...CORS, "Content-Type": r.headers.get("content-type") || "image/png", "Cache-Control": "public, max-age=300" } });
  }
  if (op === "api") {
    const path = u.searchParams.get("path") || "", q = new URLSearchParams(u.searchParams.get("q") || "");
    if (!PATHS.some(p => p.test(path))) return J({ error: "not allowed" }, 400);
    const t = await take(uid); if (t === "daily limit") return J({ error: "Daily live-traffic limit reached. It resets tomorrow." }, 429);
    q.delete("key"); q.set("key", key);
    const r = await fetch(`https://api.tomtom.com/${path}?${q}`, { signal: AbortSignal.timeout(14000) });
    return new Response(await r.text(), { status: r.status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }
  return J({ error: "op?" }, 400);
});
