// Scout "tomtom" Edge Function: everyone uses YOUR TomTom key, kept here as a secret (never in the app or the repo).
//   ?op=tile&z=&x=&y=            traffic-color map tile (PNG)
//   ?op=api&path=…&q=…           routing/1/calculateRoute/… or traffic/services/5/incidentDetails (the app's own query, minus the key)
// Set the secret:  Supabase → Edge Functions → Secrets → TOMTOM_KEY = your key.  Deploy as  tomtom  (Verify JWT off: it checks
// who's asking itself: only phones approved in Friends → Pending (setup33.sql) can use it, each with a daily limit).
// ---- approval gate (setup33.sql): only phones the app's owner approved (Friends → Pending) can use the services behind his keys ----
import { createRemoteJWKSet as gateKeys, jwtVerify as gateVerify } from "npm:jose@5.9.6";
const GATE_JWKS = gateKeys(new URL(`${Deno.env.get("SUPABASE_URL")}/auth/v1/.well-known/jwks.json`));
const GATE = new Map<string, { at: number; uid: string; ok: boolean }>();
async function approvedUid(req: Request): Promise<string> {       // the approved person's account id, or "" (not signed in / not approved)
  const a = req.headers.get("authorization") || ""; if (!/^bearer /i.test(a)) return "";
  const c = GATE.get(a); if (c && Date.now() - c.at < (c.ok ? 60000 : 15000)) return c.ok ? c.uid : "";
  let uid = "", ok = false;
  try { const { payload } = await gateVerify(a.slice(7).trim(), GATE_JWKS); if (payload.role === "authenticated") uid = String(payload.sub || ""); } catch { /* bad or expired sign-in */ }
  if (uid) { const SBU = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    try { const r = await fetch(`${SBU}/rest/v1/rpc/access_ok`, { method: "POST", headers: { apikey: SK, Authorization: `Bearer ${SK}`, "Content-Type": "application/json" },
        body: JSON.stringify({ p_uid: uid }), signal: AbortSignal.timeout(5000) }); ok = r.ok && (await r.json()) === true; } catch { /* can't check: not approved */ } }
  if (GATE.size > 5000) GATE.clear(); GATE.set(a, { at: Date.now(), uid, ok }); return ok ? uid : "";
}
const NOT_APPROVED = { error: "Waiting for approval. This turns on once you're approved in Friends.", approval: false };
// ---- end approval gate ----
// ---- service switches + counting (setup37.sql): a service can be off for everyone or for one person (admin page) ----
const OFFS = new Map<string, { at: number; k: string[] }>();
const SW_SB = () => { const SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  return { u: Deno.env.get("SUPABASE_URL")!, h: { apikey: SK, Authorization: `Bearer ${SK}`, "Content-Type": "application/json" } }; };
async function offFor(uid: string): Promise<string[]> {           // services switched off for this person (re-read every minute)
  const c = OFFS.get(uid); if (c && Date.now() - c.at < 60000) return c.k;
  let k: string[] = []; const s = SW_SB();
  try { const r = await fetch(`${s.u}/rest/v1/rpc/api_off`, { method: "POST", headers: s.h, body: JSON.stringify({ p_uid: uid }), signal: AbortSignal.timeout(4000) });
    if (r.ok) k = (await r.json()) || []; } catch { /* can't check: leave it on */ }
  if (OFFS.size > 5000) OFFS.clear(); OFFS.set(uid, { at: Date.now(), k }); return k;
}
// ---- end switches ----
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
const tiles = new Map<string, { d: string; n: number }>();

async function take(uid: string, perDay: number): Promise<string | null> {  // daily limit kept in the database (setup26.sql fn_take)
  const SBU = Deno.env.get("SUPABASE_URL")!, SKY = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/rest/v1/rpc/fn_take`, { method: "POST", headers: { apikey: SKY, Authorization: `Bearer ${SKY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_kind: "tomtom", p_uid: uid, p_gap_s: 0, p_user_day: perDay }) }); return r.ok ? await r.json() : null; } catch { return null; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const key = (Deno.env.get("TOMTOM_KEY") || "").trim().replace(/^["']|["']$/g, ""); if (!key) return J({ error: "Add the TOMTOM_KEY secret in Supabase first.", setup: false }, 503);
  const u = new URL(req.url), op = u.searchParams.get("op");
  const uid = await approvedUid(req); if (!uid) return J(NOT_APPROVED, 403);
  if (op === "ping") {                                     // health check: does TomTom accept the key? (status codes only, never the key)
    const t = await fetch(`https://api.tomtom.com/traffic/map/4/tile/flow/relative0-dark/10/301/384.png?key=${encodeURIComponent(key)}`).catch(() => null);
    return J({ ok: true, tile: t ? t.status : 0, looksRight: /^[A-Za-z0-9]{32}$/.test(key) });
  }
  const C = await cfg(), L = C.limits || {};
  if (C.switches?.tomtom === false) return J({ error: "Live traffic is switched off right now." }, 503);
  if ((await offFor(uid)).includes("tomtom")) return J({ error: "Live traffic is switched off for this account." }, 503);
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
