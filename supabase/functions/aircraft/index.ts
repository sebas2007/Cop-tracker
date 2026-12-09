// LI Heat "aircraft" Edge Function: planes + helicopters near a point, with police / law-enforcement aircraft flagged.
// Public ADS-B data (adsb.lol, then OpenSky as a backup). Browsers can't call those directly, so the app asks this function.
// Deploy: Supabase → Edge Functions → Deploy new function → name it  aircraft  → paste this file → Deploy. No secrets needed.
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const HELI = /^(EC(20|30|35|45|55|75)|H1[2-7]\d|H16\d|AS(32|35|50|55|65)|A1(09|19|69)|AW(09|1[0-9]\d|169|189)|B(06|05|07|12|47|50|429|430|505)|B4(07|12|27|29)|S(61|64|70|76|92)|R(22|44|66)|MD(52|60|90)|EN28|EXPL|UH\d+|HH\d+|MH\d+|CH\d+|AH\d+)/i;
const POLICE = /police|sheriff|patrol|state of new york|county of|nypd|law enforcement|trooper|department of public safety|homeland security|customs|border|marshal|corrections|state police/i;
const cache = new Map<string, { t: number; body: string }>();

type Plane = { hex: string; flight: string; reg: string; type: string; desc: string; op: string; lat: number; lon: number; alt: number | null; gs: number | null; track: number | null; heli: boolean; police: boolean };

function tidy(a: Record<string, unknown>): Plane | null {
  const lat = Number(a.lat), lon = Number(a.lon); if (!isFinite(lat) || !isFinite(lon)) return null;
  const type = String(a.t ?? ""), desc = String(a.desc ?? ""), op = String(a.ownOp ?? ""), flight = String(a.flight ?? "").trim();
  const heli = a.category === "A7" || HELI.test(type) || /helicopter|rotor/i.test(desc);
  const alt = a.alt_baro === "ground" ? 0 : (typeof a.alt_baro === "number" ? a.alt_baro : (typeof a.alt_geom === "number" ? a.alt_geom : null)) as number | null;
  return { hex: String(a.hex ?? ""), flight, reg: String(a.r ?? ""), type, desc, op, lat, lon, alt, gs: typeof a.gs === "number" ? a.gs : null,
    track: typeof a.track === "number" ? a.track : (typeof a.true_heading === "number" ? a.true_heading : null), heli, police: POLICE.test(op) || /^(NYPD|SCPD|NCPD|POLICE|TROOP|COPTER)/i.test(flight) };
}

async function adsblol(lat: number, lon: number, nm: number): Promise<Plane[]> {
  const r = await fetch(`https://api.adsb.lol/v2/point/${lat.toFixed(3)}/${lon.toFixed(3)}/${nm}`, { headers: { "User-Agent": "LI-Heat/1.0" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("adsb.lol " + r.status);
  const j = await r.json(); return (j.ac ?? j.aircraft ?? []).map(tidy).filter(Boolean) as Plane[];
}
async function opensky(lat: number, lon: number, nm: number): Promise<Plane[]> {
  const d = nm / 60, e = d / Math.cos(lat * Math.PI / 180);
  const r = await fetch(`https://opensky-network.org/api/states/all?lamin=${lat - d}&lomin=${lon - e}&lamax=${lat + d}&lomax=${lon + e}&extended=1`, { signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error("opensky " + r.status);
  const j = await r.json();
  return (j.states ?? []).map((s: unknown[]) => tidy({ hex: s[0], flight: s[1], lon: s[5], lat: s[6], alt_baro: s[8] ? "ground" : (s[7] != null ? Math.round(Number(s[7]) * 3.281) : undefined),
    gs: s[9] != null ? Math.round(Number(s[9]) * 1.944) : undefined, track: s[10], category: s[17] === 8 ? "A7" : undefined })).filter(Boolean) as Plane[];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const u = new URL(req.url), lat = Number(u.searchParams.get("lat")), lon = Number(u.searchParams.get("lon")), nm = Math.min(40, Math.max(5, Number(u.searchParams.get("nm")) || 25));
  if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 85) return new Response(JSON.stringify({ error: "lat/lon needed" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
  const key = `${lat.toFixed(1)},${lon.toFixed(1)},${nm}`, hit = cache.get(key);
  if (hit && Date.now() - hit.t < 12000) return new Response(hit.body, { headers: { ...CORS, "Content-Type": "application/json", "X-Cache": "hit" } });
  let planes: Plane[] = [], src = "", err = "";
  for (const [name, fn] of [["adsb.lol", adsblol], ["OpenSky", opensky]] as const) {
    try { planes = await fn(lat, lon, nm); src = name; break; } catch (e) { err += String(e).slice(0, 80) + "; "; }
  }
  const body = JSON.stringify({ t: Date.now(), src, err: src ? undefined : err, ac: planes.filter(p => p.alt === null || p.alt < 20000 || p.police).slice(0, 400) });
  if (src) cache.set(key, { t: Date.now(), body });
  if (cache.size > 300) cache.clear();
  return new Response(body, { status: src ? 200 : 502, headers: { ...CORS, "Content-Type": "application/json" } });
});
