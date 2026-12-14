// Scout "flighthist" Edge Function: how a flight number actually flew on the last two days, from the OpenSky Network (free).
// Fly mode's flight tracker uses it to predict your route. The app tries OpenSky directly first; this is the backup route.
// No key needed (OpenSky's anonymous allowance). Optional secrets for a bigger daily allowance with a free OpenSky account:
//   OPENSKY_CLIENT_ID, OPENSKY_CLIENT_SECRET  (OpenSky → Account → API client)
// Deploy: Supabase → Edge Functions → new function  flighthist  → paste → Deploy (keep Verify JWT on).
// GET ?cs=JBU1234&dep=KJFK&arr=KBOS  →  {tracks: [{day, icao24, dep, arr, pts: [[lat, lon, alt ft], ...]}]}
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
const H = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json" };
const out = (v: unknown, s = 200) => new Response(JSON.stringify(v), { status: s, headers: H });
const API = "https://opensky-network.org/api";
const mem = new Map<string, { t: number; v: unknown }>();
let tok: { v: string; exp: number } | null = null;

async function auth(): Promise<Record<string, string>> {
  const id = Deno.env.get("OPENSKY_CLIENT_ID"), sec = Deno.env.get("OPENSKY_CLIENT_SECRET");
  if (!id || !sec) return {};
  if (!tok || Date.now() > tok.exp) {
    const r = await fetch("https://auth.opensky-network.org/auth/realms/opensky-network/protocol/openid-connect/token", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: sec }), signal: AbortSignal.timeout(10000) });
    if (!r.ok) return {};
    const j = await r.json(); tok = { v: j.access_token, exp: Date.now() + (Math.max(60, (j.expires_in || 1800) - 60)) * 1000 };
  }
  return { Authorization: "Bearer " + tok.v };
}
async function os(path: string) {
  const r = await fetch(API + path, { headers: await auth(), signal: AbortSignal.timeout(15000) });
  if (r.status === 404) return null;
  if (r.status === 429) throw new Error("OpenSky's free daily allowance is used up");
  if (!r.ok) throw new Error("OpenSky " + r.status);
  return r.json();
}

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  if (!(await approvedUid(req))) return out(NOT_APPROVED, 403);
  const u = new URL(req.url);
  const cs = (u.searchParams.get("cs") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
  const dep = (u.searchParams.get("dep") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
  const arr = (u.searchParams.get("arr") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4);
  if (!cs || dep.length !== 4) return out({ error: "cs and dep (ICAO, e.g. KJFK) are needed" }, 400);
  const key = cs + dep + arr, hit = mem.get(key);
  if (hit && Date.now() - hit.t < 6 * 36e5) return out(hit.v);
  try {
    const day0 = Math.floor(Date.now() / 864e5) * 86400, tracks: unknown[] = [];
    for (const d of [1, 2]) {                                  // yesterday, then the day before (OpenSky publishes flights a day late)
      const fl = (await os(`/flights/departure?airport=${dep}&begin=${day0 - d * 86400}&end=${day0 - (d - 1) * 86400}`)) || [];
      const f = fl.find((x: any) => (x.callsign || "").trim() === cs && (!arr || !x.estArrivalAirport || x.estArrivalAirport === arr));
      if (!f) continue;
      const t = await os(`/tracks/all?icao24=${f.icao24}&time=${f.firstSeen + 60}`);
      const pts = (t?.path || []).filter((p: any[]) => p[1] != null && p[2] != null).map((p: any[]) => [+p[1].toFixed(4), +p[2].toFixed(4), p[3] != null ? Math.round(p[3] * 3.28084) : null]);
      if (pts.length > 5) tracks.push({ day: new Date((day0 - d * 86400) * 1000).toISOString().slice(0, 10), icao24: f.icao24, dep: f.estDepartureAirport, arr: f.estArrivalAirport, pts });
      if (tracks.length) break;
    }
    const v = { tracks, src: "OpenSky Network" }; mem.set(key, { t: Date.now(), v }); return out(v);
  } catch (e) { return out({ tracks: [], error: String((e as Error).message || e) }); }
});
