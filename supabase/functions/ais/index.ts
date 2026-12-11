// LI Heat "ais" Edge Function: ships and boats near you for Boat mode, from aisstream.io (AIS_KEY) or AISHub (AISHUB_USER).
// The key never goes to the app.
const H = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json" };
const out = (v: unknown, s = 200) => new Response(JSON.stringify(v), { status: s, headers: H });
type V = { mmsi: number; name?: string; lat: number; lon: number; sog?: number | null; cog?: number | null; hdg?: number | null; type?: number; t: number };
const seen = new Map<number, V>();                            // vessels heard in the last 20 min (slow reporters stay on the map)
const mem = new Map<string, { t: number; v: V[] }>();

function listen(key: string, box: number[][], ms: number): Promise<void> {
  return new Promise(res => {
    let ws: WebSocket;
    try { ws = new WebSocket("wss://stream.aisstream.io/v0/stream"); } catch { return res(); }
    let fin = false; const done = () => { if (fin) return; fin = true; clearTimeout(tm); try { ws.close(); } catch { /* */ } res(); };
    const tm = setTimeout(done, ms);
    ws.onopen = () => ws.send(JSON.stringify({ APIKey: key, BoundingBoxes: [box], FilterMessageTypes: ["PositionReport", "StandardClassBPositionReport", "ExtendedClassBPositionReport", "ShipStaticData", "StaticDataReport"] }));
    ws.onmessage = async e => {
      try {
        const txt = typeof e.data === "string" ? e.data : await new Response(e.data).text(), m = JSON.parse(txt), md = m.MetaData || {}, id = md.MMSI;
        if (!id) return;
        const v: V = seen.get(id) || { mmsi: id, lat: md.latitude, lon: md.longitude, t: Date.now() };
        if (md.ShipName && String(md.ShipName).trim()) v.name = String(md.ShipName).trim();
        const P = m.Message?.PositionReport || m.Message?.StandardClassBPositionReport || m.Message?.ExtendedClassBPositionReport;
        if (P) { v.lat = P.Latitude ?? md.latitude; v.lon = P.Longitude ?? md.longitude; v.sog = P.Sog >= 102.2 ? null : P.Sog; v.cog = P.Cog >= 360 ? null : P.Cog;
          v.hdg = P.TrueHeading === 511 || P.TrueHeading == null ? null : P.TrueHeading; v.t = Date.now(); if (P.Type != null && v.type == null && m.Message?.ExtendedClassBPositionReport) v.type = P.Type; }
        const S = m.Message?.ShipStaticData; if (S) { if (S.Type != null) v.type = S.Type; if (S.Name && String(S.Name).trim()) v.name = String(S.Name).trim(); }
        const R = m.Message?.StaticDataReport; if (R) { if (R.ReportB?.ShipType != null) v.type = R.ReportB.ShipType; if (R.ReportA?.Name && String(R.ReportA.Name).trim()) v.name = String(R.ReportA.Name).trim(); }
        if (Number.isFinite(v.lat) && Number.isFinite(v.lon) && Math.abs(v.lat) <= 90) seen.set(id, v);
      } catch { /* skip a bad message */ }
    };
    ws.onerror = done; ws.onclose = done;
  });
}
Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  const key = Deno.env.get("AIS_KEY"), hubUser = Deno.env.get("AISHUB_USER");
  if (!key && !hubUser) return out({ noKey: true, v: [] });
  const u = new URL(req.url), lat = +(u.searchParams.get("lat") || NaN), lon = +(u.searchParams.get("lon") || NaN);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85) return out({ error: "lat/lon" }, 400);
  const nm = Math.min(25, Math.max(3, +(u.searchParams.get("nm") || 15))), dLat = nm / 60, dLon = nm / (60 * Math.cos(lat * Math.PI / 180));
  const ck = lat.toFixed(2) + "," + lon.toFixed(2) + "," + nm, hit = mem.get(ck);
  if (hit && Date.now() - hit.t < 25000) return out({ v: hit.v, cached: true });
  if (key) await listen(key, [[lat - dLat, lon - dLon], [lat + dLat, lon + dLon]], 7000);
  else await aishub(hubUser!, lat - dLat, lat + dLat, lon - dLon, lon + dLon);
  const now = Date.now(); for (const [k, v] of seen) if (now - v.t > 20 * 6e4) seen.delete(k);
  const v = [...seen.values()].filter(x => Math.abs(x.lat - lat) <= dLat && Math.abs(x.lon - lon) <= dLon).slice(0, 400);
  mem.set(ck, { t: now, v }); if (mem.size > 200) mem.delete(mem.keys().next().value!);
  return out({ v });
});

// AISHub (free when you share your own AIS receiver's data with them): secret AISHUB_USER = your AISHub username.
// They allow one request a minute, so the whole answer is kept for 60 s and every request in that time shares it.
let hubAt = 0;
async function aishub(user: string, la0: number, la1: number, lo0: number, lo1: number) {
  if (Date.now() - hubAt < 61000) return; hubAt = Date.now();
  try {
    const u = `https://data.aishub.net/ws.php?username=${encodeURIComponent(user)}&format=1&output=json&compress=0&latmin=${(la0 - .5).toFixed(3)}&latmax=${(la1 + .5).toFixed(3)}&lonmin=${(lo0 - .7).toFixed(3)}&lonmax=${(lo1 + .7).toFixed(3)}`;
    const j = await (await fetch(u, { signal: AbortSignal.timeout(12000) })).json();
    const list = Array.isArray(j) && Array.isArray(j[1]) ? j[1] : [];
    for (const x of list) { const id = +x.MMSI; if (!id) continue;
      seen.set(id, { mmsi: id, name: String(x.NAME || "").trim() || undefined, lat: +x.LATITUDE, lon: +x.LONGITUDE, sog: x.SOG >= 102.3 ? null : +x.SOG,
        cog: x.COG >= 360 ? null : +x.COG, hdg: x.HEADING === 511 ? null : +x.HEADING, type: +x.TYPE || undefined, t: Date.now() }); }
  } catch { /* AISHub busy: keep what we had */ }
}
