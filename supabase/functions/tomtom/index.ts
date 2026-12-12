// Scout "tomtom" Edge Function: everyone uses YOUR TomTom key, kept here as a secret (never in the app or the repo).
//   ?op=tile&z=&x=&y=            traffic-color map tile (PNG)
//   ?op=api&path=…&q=…           routing/1/calculateRoute/… or traffic/services/5/incidentDetails (the app's own query, minus the key)
// Set the secret:  Supabase → Edge Functions → Secrets → TOMTOM_KEY = your key.  Deploy as  tomtom  (Verify JWT off: it checks
// who's asking with Supabase Auth itself, so only people signed in to Scout can use it, each with a daily limit).
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, OPTIONS" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const PATHS = [/^routing\/1\/calculateRoute\/[-0-9.,:]+\/json$/, /^traffic\/services\/5\/incidentDetails$/];
const API_DAY = 400, TILE_DAY = 4000;                     // per person per day by default (Admin → Usage can change them; shared key: stay in the free plan)
let CFG = { at: 0, v: {} as Record<string, any> };          // Admin settings (setup29.sql app_config), re-read every minute
async function cfg() {
  if (Date.now() - CFG.at < 60000) return CFG.v;
  const SBU = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/rest/v1/app_config?select=k,v`, { headers: { apikey: SK, Authorization: `Bearer ${SK}` } });
    if (r.ok) CFG.v = Object.fromEntries((await r.json()).map((x: { k: string; v: unknown }) => [x.k, x.v])); } catch { /* */ }
  CFG.at = Date.now(); return CFG.v;
}
const who = new Map<string, { at: number; id: string }>(), tiles = new Map<string, { d: string; n: number }>();

// who's asking: the sign-in token's signature is checked against the project's public keys (no extra server call per map tile)
const JWKS = createRemoteJWKSet(new URL(`${Deno.env.get("SUPABASE_URL")}/auth/v1/.well-known/jwks.json`));
async function user(req: Request): Promise<string> {
  const a = req.headers.get("authorization") || ""; if (!/^bearer /i.test(a)) { console.warn("auth: no bearer", a.slice(0, 12)); return ""; }
  const c = who.get(a); if (c && Date.now() - c.at < 6e5) return c.id;
  try { const { payload } = await jwtVerify(a.slice(7).trim(), JWKS);
    const id = String(payload.sub || ""); if (!id || payload.role !== "authenticated") { console.warn("auth: role", payload.role, !!id); return ""; }
    if (who.size > 5000) who.clear(); who.set(a, { at: Date.now(), id }); return id;
  } catch (e) { console.warn("auth", String(e).slice(0, 120)); return ""; }
}
async function take(uid: string, perDay: number): Promise<string | null> {  // daily limit kept in the database (setup26.sql fn_take)
  const SBU = Deno.env.get("SUPABASE_URL")!, SKY = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/rest/v1/rpc/fn_take`, { method: "POST", headers: { apikey: SKY, Authorization: `Bearer ${SKY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_kind: "tomtom", p_uid: uid, p_gap_s: 0, p_user_day: perDay }) }); return r.ok ? await r.json() : null; } catch { return null; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const key = (Deno.env.get("TOMTOM_KEY") || "").trim().replace(/^["']|["']$/g, ""); if (!key) return J({ error: "Add the TOMTOM_KEY secret in Supabase first.", setup: false }, 503);
  const u = new URL(req.url), op = u.searchParams.get("op");
  if (op === "ping") {                                     // health check: does TomTom accept the key? (status codes only, never the key)
    const t = await fetch(`https://api.tomtom.com/traffic/map/4/tile/flow/relative0-dark/10/301/384.png?key=${encodeURIComponent(key)}`).catch(() => null);
    return J({ ok: true, tile: t ? t.status : 0, looksRight: /^[A-Za-z0-9]{32}$/.test(key) });
  }
  const C = await cfg(), L = C.limits || {};
  if (C.switches?.tomtom === false) return J({ error: "Live traffic is switched off right now." }, 503);
  const uid = await user(req); if (!uid) { console.log("tomtom: no user"); return J({ error: "Sign in to Scout first." }, 401); }
  if (op === "tile") {
    const z = +u.searchParams.get("z")!, x = +u.searchParams.get("x")!, y = +u.searchParams.get("y")!;
    if (![z, x, y].every(Number.isInteger) || z < 6 || z > 14) return new Response("bad tile", { status: 400, headers: CORS });
    const d = new Date().toDateString(), t = tiles.get(uid) || { d, n: 0 }; if (t.d !== d) { t.d = d; t.n = 0; }
    if (++t.n > (Number(L.tomtom_tiles) || TILE_DAY)) return new Response("daily limit", { status: 429, headers: CORS }); tiles.set(uid, t);
    const r = await fetch(`https://api.tomtom.com/traffic/map/4/tile/flow/relative0-dark/${z}/${x}/${y}.png?key=${encodeURIComponent(key)}&thickness=6`);
    if (!r.ok) console.log("tomtom tile upstream", r.status);
    return new Response(r.body, { status: r.status, headers: { ...CORS, "Content-Type": r.headers.get("content-type") || "image/png", "Cache-Control": "public, max-age=300" } });
  }
  if (op === "api") {
    const path = u.searchParams.get("path") || "", q = new URLSearchParams(u.searchParams.get("q") || "");
    if (!PATHS.some(p => p.test(path))) return J({ error: "not allowed" }, 400);
    const t = await take(uid, Number(L.tomtom_api) || API_DAY); if (t === "daily limit") return J({ error: "Daily live-traffic limit reached. It resets tomorrow." }, 429);
    q.delete("key"); q.set("key", key);
    const r = await fetch(`https://api.tomtom.com/${path}?${q}`, { signal: AbortSignal.timeout(14000) });
    return new Response(await r.text(), { status: r.status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }
  return J({ error: "op?" }, 400);
});
