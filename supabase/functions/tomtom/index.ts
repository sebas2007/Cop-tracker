// Scout "tomtom" Edge Function: everyone uses YOUR TomTom key, kept here as a secret (never in the app or the repo).
//   ?op=tile&z=&x=&y=            traffic-color map tile (PNG)
//   ?op=api&path=…&q=…           routing/1/calculateRoute/… or traffic/services/5/incidentDetails (the app's own query, minus the key)
//   ?op=search&q=…&lat=…&lon=…   place search by name (Scout's search asks this only when OpenStreetMap had no good match).
//                                Counted as "ttsearch" on the admin page, with its own switch; capped app-wide at SEARCH_DAY / SEARCH_MONTH
//                                (places_usage table, setup17.sql) so it stays inside TomTom's free search amount.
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
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const PATHS = [/^routing\/1\/calculateRoute\/[-0-9.,:]+\/json$/, /^traffic\/services\/5\/incidentDetails$/];
const API_DAY = 400, TILE_DAY = 4000, SEARCH_USER_DAY = 25;   // per person per day by default (Admin → Usage can change them; shared key: stay in the free plan)
const SEARCH_DAY = 80, SEARCH_MONTH = 2400;                // place search for the whole app (TomTom's free Search API amount is 2,500 a month)
let CFG = { at: 0, v: {} as Record<string, any> };          // Admin settings (setup29.sql app_config), re-read every minute
async function cfg() {
  if (Date.now() - CFG.at < 60000) return CFG.v;
  const SBU = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/rest/v1/app_config?select=k,v`, { headers: { apikey: SK, Authorization: `Bearer ${SK}` } });
    if (r.ok) CFG.v = Object.fromEntries((await r.json()).map((x: { k: string; v: unknown }) => [x.k, x.v])); } catch { /* */ }
  CFG.at = Date.now(); return CFG.v;
}
const tiles = new Map<string, { d: string; n: number }>();

async function take(uid: string, perDay: number, kind = "tomtom"): Promise<string | null> {  // daily limit kept in the database (setup26.sql fn_take)
  const SBU = Deno.env.get("SUPABASE_URL")!, SKY = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/rest/v1/rpc/fn_take`, { method: "POST", headers: { apikey: SKY, Authorization: `Bearer ${SKY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ p_kind: kind, p_uid: uid, p_gap_s: 0, p_user_day: perDay }) }); return r.ok ? await r.json() : null; } catch { return null; }
}
async function appTake(kind: string, day: number, month: number): Promise<boolean> {  // whole-app cap (setup17.sql places_take); can't check = no
  const s = SW_SB();
  try { const r = await fetch(`${s.u}/rest/v1/rpc/places_take`, { method: "POST", headers: s.h, body: JSON.stringify({ p_kind: kind, p_n: 1, p_day: day, p_month: month }), signal: AbortSignal.timeout(4000) });
    return r.ok && Number(await r.json()) > 0; } catch { return false; }
}
type TTHit = { poi?: { name?: string; categories?: string[] }; address?: { freeformAddress?: string }; position?: { lat?: number; lon?: number } };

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
  if (op === "search") {                                   // place search by name: its own switch, so turning it off leaves traffic alone
    if (C.switches?.ttsearch === false) return J({ error: "Extra place search is switched off right now.", off: true }, 503);
    if ((await offFor(uid)).includes("ttsearch")) return J({ error: "Extra place search is switched off for this account.", off: true }, 503);
    const q = (u.searchParams.get("q") || "").trim().slice(0, 100), lat = Number(u.searchParams.get("lat")), lon = Number(u.searchParams.get("lon"));
    if (q.length < 2 || !isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return J({ error: "bad request" }, 400);
    const t = await take(uid, Number(L.ttsearch) || SEARCH_USER_DAY, "ttsearch"); if (t === "daily limit") return J({ error: "Daily place search limit reached.", limit: true }, 429);
    if (!(await appTake("ttsearch", SEARCH_DAY, SEARCH_MONTH))) return J({ results: [], limit: true });   // free amount used up: answer nothing, never pay
    const p = new URLSearchParams({ key, lat: lat.toFixed(4), lon: lon.toFixed(4), limit: "10", typeahead: "false", language: "en-US", idxSet: "POI,PAD,Addr", countrySet: "US,CA,PR" });
    try {
      const r = await fetch(`https://api.tomtom.com/search/2/search/${encodeURIComponent(q)}.json?${p}`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) { console.log("tomtom search upstream", r.status); return J({ error: "tomtom " + r.status }, 502); }
      const j = await r.json();
      const results = ((j.results || []) as TTHit[]).map(x => ({ name: x.poi?.name || x.address?.freeformAddress || "", addr: x.address?.freeformAddress || "",
        lat: Number(x.position?.lat), lon: Number(x.position?.lon), cats: (x.poi?.categories || []).slice(0, 4), poi: !!x.poi }))
        .filter(x => x.name && isFinite(x.lat) && isFinite(x.lon));
      return new Response(JSON.stringify({ results }), { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });   // TomTom: no shared caching
    } catch (e) { console.log("tomtom search error", String(e)); return J({ error: "timeout" }, 504); }
  }
  if (C.switches?.tomtom === false) return J({ error: "Live traffic is switched off right now." }, 503);
  if ((await offFor(uid)).includes("tomtom")) return J({ error: "Live traffic is switched off for this account." }, 503);
  if (op === "tile") {
    const z = +u.searchParams.get("z")!, x = +u.searchParams.get("x")!, y = +u.searchParams.get("y")!;
    if (![z, x, y].every(Number.isInteger) || z < 6 || z > 14) return new Response("bad tile", { status: 400, headers: CORS });
    const d = new Date().toDateString(), t = tiles.get(uid) || { d, n: 0 }; if (t.d !== d) { t.d = d; t.n = 0; }
    if (++t.n > (Number(L.tomtom_tiles) || TILE_DAY)) return new Response("daily limit", { status: 429, headers: CORS }); tiles.set(uid, t);
    const r = await fetch(`https://api.tomtom.com/traffic/map/4/tile/flow/relative0-dark/${z}/${x}/${y}.png?key=${encodeURIComponent(key)}`);
    // (was "&thickness=6": TomTom only allows thickness on some styles, so every tile came back 400 and the traffic layer stayed empty)
    if (!r.ok) { console.log("tomtom tile upstream", r.status, (await r.text()).slice(0, 160)); return new Response("tile error", { status: r.status, headers: CORS }); }
    return new Response(r.body, { status: r.status, headers: { ...CORS, "Content-Type": r.headers.get("content-type") || "image/png", "Cache-Control": "public, max-age=300" } });
  }
  if (op === "api") {
    const path = u.searchParams.get("path") || "", q = new URLSearchParams(u.searchParams.get("q") || "");
    if (!PATHS.some(p => p.test(path))) return J({ error: "not allowed" }, 400);
    const t = await take(uid, Number(L.tomtom_api) || API_DAY); if (t === "daily limit") return J({ error: "Daily live-traffic limit reached. It resets tomorrow." }, 429);
    q.delete("key"); q.set("key", key);
    // routing with supportingPoints (the app re-times ITS route with live traffic) is a POST with a small JSON body
    let init: RequestInit = { signal: AbortSignal.timeout(14000) };
    if (req.method === "POST" && path.startsWith("routing/")) {
      const body = await req.text(); if (body.length > 60000) return J({ error: "too big" }, 413);
      init = { ...init, method: "POST", headers: { "Content-Type": "application/json" }, body };
    }
    const r = await fetch(`https://api.tomtom.com/${path}?${q}`, init);
    return new Response(await r.text(), { status: r.status, headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store" } });
  }
  return J({ error: "op?" }, 400);
});
