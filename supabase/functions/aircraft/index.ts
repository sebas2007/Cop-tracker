// LI Heat "aircraft" Edge Function: planes + helicopters near a point, with police / law-enforcement aircraft flagged.
// Public ADS-B data from 4 free sources (adsb.lol, airplanes.live, adsb.fi, OpenSky): the one that worked last goes first,
// a failing one is skipped for 2 minutes, and if all fail the last good planes for that area are returned (up to 90 s old). Browsers can't call those directly, so the app asks this function.
// Flight tracker (Fly mode): ?callsign=JBU123 (or ?hex=a1b2c3) finds one flight anywhere, at any altitude, with the extra fields the tracker
// uses (vertical rate, autopilot-selected altitude and heading, squawk, emergency). ?all=1 with lat/lon also keeps planes above 20,000 ft.
// Deploy: Supabase → Edge Functions → Deploy new function → name it  aircraft  → paste this file → Deploy. No secrets needed.
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const HELI = /^(EC(20|30|35|45|55|75)|H1[2-7]\d|H16\d|AS(32|35|50|55|65)|A1(09|19|69)|AW(09|1[0-9]\d|169|189)|B(06|05|07|12|47|50|429|430|505)|B4(07|12|27|29)|S(61|64|70|76|92)|R(22|44|66)|MD(52|60|90)|EN28|EXPL|UH\d+|HH\d+|MH\d+|CH\d+|AH\d+)/i;
const POLICE = /police|sheriff|patrol|state of new york|county of|nypd|law enforcement|trooper|department of public safety|homeland security|customs|border|marshal|corrections|state police/i;
const cache = new Map<string, { t: number; body: string }>(), last = new Map<string, { t: number; body: string }>(), cool = new Map<string, number>();
let lastGood = "adsb.lol";

type Plane = { hex: string; flight: string; reg: string; type: string; desc: string; op: string; lat: number; lon: number; alt: number | null; gs: number | null; track: number | null; heli: boolean; police: boolean;
  x?: Record<string, unknown> };
// the extra fields the flight tracker reads (only sent back for ?callsign / ?hex / ?all)
const EXTRA = ["alt_baro", "alt_geom", "baro_rate", "geom_rate", "nav_altitude_mcp", "nav_altitude_fms", "nav_heading", "nav_qnh", "squawk", "emergency", "seen_pos", "seen", "mach", "ias", "tas", "category"];


function tidy(a: Record<string, unknown>): Plane | null {
  const lat = Number(a.lat), lon = Number(a.lon); if (!isFinite(lat) || !isFinite(lon)) return null;
  const type = String(a.t ?? ""), desc = String(a.desc ?? ""), op = String(a.ownOp ?? ""), flight = String(a.flight ?? "").trim();
  const heli = a.category === "A7" || HELI.test(type) || /helicopter|rotor/i.test(desc);
  const alt = a.alt_baro === "ground" ? 0 : (typeof a.alt_baro === "number" ? a.alt_baro : (typeof a.alt_geom === "number" ? a.alt_geom : null)) as number | null;
  return { hex: String(a.hex ?? ""), flight, reg: String(a.r ?? ""), type, desc, op, lat, lon, alt, gs: typeof a.gs === "number" ? a.gs : null,
    track: typeof a.track === "number" ? a.track : (typeof a.true_heading === "number" ? a.true_heading : null), heli, police: POLICE.test(op) || /^(NYPD|SCPD|NCPD|POLICE|TROOP|COPTER)/i.test(flight),
    x: Object.fromEntries(EXTRA.filter(k => a[k] !== undefined).map(k => [k, a[k]])) };
}

async function adsblol(lat: number, lon: number, nm: number): Promise<Plane[]> {
  const r = await fetch(`https://api.adsb.lol/v2/point/${lat.toFixed(3)}/${lon.toFixed(3)}/${nm}`, { headers: { "User-Agent": "LI-Heat/1.0" }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error("adsb.lol " + r.status);
  const j = await r.json(); return (j.ac ?? j.aircraft ?? []).map(tidy).filter(Boolean) as Plane[];
}
// same data format as adsb.lol (ADSBexchange v2)
async function v2(url: string, name: string): Promise<Plane[]> {
  const r = await fetch(url, { headers: { "User-Agent": "LI-Heat/1.0" }, signal: AbortSignal.timeout(6000) });
  if (!r.ok) throw new Error(name + " " + r.status);
  const j = await r.json(); return (j.ac ?? j.aircraft ?? []).map(tidy).filter(Boolean) as Plane[];
}
const airlive = (lat: number, lon: number, nm: number) => v2(`https://api.airplanes.live/v2/point/${lat.toFixed(3)}/${lon.toFixed(3)}/${nm}`, "airplanes.live");
const adsbfi = (lat: number, lon: number, nm: number) => v2(`https://opendata.adsb.fi/api/v2/lat/${lat.toFixed(3)}/lon/${lon.toFixed(3)}/dist/${nm}`, "adsb.fi");
async function opensky(lat: number, lon: number, nm: number): Promise<Plane[]> {
  const d = nm / 60, e = d / Math.cos(lat * Math.PI / 180);
  const r = await fetch(`https://opensky-network.org/api/states/all?lamin=${lat - d}&lomin=${lon - e}&lamax=${lat + d}&lomax=${lon + e}&extended=1`, { signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error("opensky " + r.status);
  const j = await r.json();
  return (j.states ?? []).map((s: unknown[]) => tidy({ hex: s[0], flight: s[1], lon: s[5], lat: s[6], alt_baro: s[8] ? "ground" : (s[7] != null ? Math.round(Number(s[7]) * 3.281) : undefined),
    gs: s[9] != null ? Math.round(Number(s[9]) * 1.944) : undefined, track: s[10], category: s[17] === 8 ? "A7" : undefined })).filter(Boolean) as Plane[];
}

// one flight by callsign or ICAO hex, anywhere (same v2 format on all three)
const byId = (kind: "callsign" | "hex", id: string) => [
  ["adsb.lol", () => v2(`https://api.adsb.lol/v2/${kind}/${id}`, "adsb.lol")],
  ["airplanes.live", () => v2(`https://api.airplanes.live/v2/${kind}/${id}`, "airplanes.live")],
  ["adsb.fi", () => v2(`https://opendata.adsb.fi/api/v2/${kind}/${id}`, "adsb.fi")]] as const;

const SOURCES = [["adsb.lol", adsblol], ["airplanes.live", airlive], ["adsb.fi", adsbfi], ["OpenSky", opensky]] as const;
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const u0 = new URL(req.url), cs = (u0.searchParams.get("callsign") || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8),
    hex = (u0.searchParams.get("hex") || "").toLowerCase().replace(/[^0-9a-f~]/g, "").slice(0, 7);
  const full = !!u0.searchParams.get("all");
  if (cs || hex) {
    const key = cs ? "cs:" + cs : "hex:" + hex, hit = cache.get(key);
    if (hit && Date.now() - hit.t < 8000) return new Response(hit.body, { headers: { ...CORS, "Content-Type": "application/json", "X-Cache": "hit" } });
    let err = "";
    for (const [name, fn] of byId(cs ? "callsign" : "hex", cs || hex)) {
      if ((cool.get("id:" + name) ?? 0) > Date.now()) continue;
      try { const ac = await fn(); const body = JSON.stringify({ t: Date.now(), src: name, ac: ac.slice(0, 5) });
        if (ac.length || name === "adsb.fi") { cache.set(key, { t: Date.now(), body }); return new Response(body, { headers: { ...CORS, "Content-Type": "application/json" } }); } }
      catch (e) { err += String(e).slice(0, 80) + "; "; cool.set("id:" + name, Date.now() + 60000); }
    }
    return new Response(JSON.stringify({ t: Date.now(), src: "", err, ac: [] }), { status: err ? 503 : 200, headers: { ...CORS, "Content-Type": "application/json" } });
  }
  const u = u0, lat = Number(u.searchParams.get("lat")), lon = Number(u.searchParams.get("lon")), nm = Math.min(40, Math.max(5, Number(u.searchParams.get("nm")) || 25));
  if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 85) return new Response(JSON.stringify({ error: "lat/lon needed" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
  const key = `${lat.toFixed(1)},${lon.toFixed(1)},${nm}${full ? ",all" : ""}`, hit = cache.get(key);
  if (hit && Date.now() - hit.t < 12000) return new Response(hit.body, { headers: { ...CORS, "Content-Type": "application/json", "X-Cache": "hit" } });
  let planes: Plane[] = [], src = "", err = "";
  const order = [...SOURCES].sort((a, b) => (a[0] === lastGood ? -1 : b[0] === lastGood ? 1 : 0));
  for (const [name, fn] of order) {
    if ((cool.get(name) ?? 0) > Date.now() && !(name === lastGood && order.every(([n]) => (cool.get(n) ?? 0) > Date.now()))) continue;   // failed recently: skip (unless every source is resting)
    try { planes = await fn(lat, lon, nm); src = name; lastGood = name; break; }
    catch (e) { err += String(e).slice(0, 80) + "; "; cool.set(name, Date.now() + 120000); }
  }
  if (!src) {                                                                 // everything failed: last good planes for this area, if recent
    console.error("aircraft: all sources failed:", err);
    const old = last.get(key);
    if (old && Date.now() - old.t < 90000) return new Response(old.body.replace('"t":', `"stale":true,"t":`), { headers: { ...CORS, "Content-Type": "application/json", "X-Cache": "stale" } });
    return new Response(JSON.stringify({ t: Date.now(), src: "", err, ac: [] }), { status: 503, headers: { ...CORS, "Content-Type": "application/json", "Retry-After": "20" } });
  }
  const body = JSON.stringify({ t: Date.now(), src, ac: planes.filter(p => full || p.alt === null || p.alt < 20000 || p.police).slice(0, 400).map(p => full ? p : { ...p, x: undefined }) });
  cache.set(key, { t: Date.now(), body }); last.set(key, { t: Date.now(), body });
  if (cache.size > 300) cache.clear(); if (last.size > 300) last.clear();
  return new Response(body, { headers: { ...CORS, "Content-Type": "application/json" } });
});
