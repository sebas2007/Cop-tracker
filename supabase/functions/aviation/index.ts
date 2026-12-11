// LI Heat "aviation" Edge Function: airport weather for Fly mode. aviationweather.gov doesn't let browsers call it directly,
// so the app asks this function. No key needed. Deploy: Supabase → Edge Functions → new function  aviation  → paste → Deploy (keep Verify JWT on).
// ops: metar (bbox=minLat,minLon,maxLat,maxLon  or  ids=KFRG,KISP), taf (ids), airport (ids, with runways), tfr (temporary flight restriction shapes),
//      tidest + tide (NOAA tides, a backup route for Boat and Fish mode)
const H = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json" };
const UA = { "User-Agent": "LIHeat/1.0 (personal hobby app)" };
const out = (v: unknown, s = 200) => new Response(JSON.stringify(v), { status: s, headers: H });
const mem = new Map<string, { t: number; v: unknown }>();

async function awc(path: string, qs: string) {
  for (const base of ["https://aviationweather.gov/api/data/", "https://aviationweather.gov/api/site/"]) {
    try {
      const r = await fetch(base + path + "?" + qs, { headers: UA, signal: AbortSignal.timeout(10000) });
      if (r.status === 204) return [];
      if (r.ok) { const t = await r.text(); return t.trim() ? JSON.parse(t) : []; }
    } catch { /* try the other address */ }
  }
  throw new Error("aviationweather.gov unavailable");
}
const num = (v: unknown) => { const n = parseFloat(String(v ?? "").replace("+", "")); return Number.isFinite(n) ? n : null; };
function cat(a: Record<string, any>) {                       // flight category if the feed didn't include it
  if (a.fltCat) return a.fltCat;
  const vis = num(a.visib), cl = (a.clouds || []).filter((c: any) => /BKN|OVC|OVX|VV/.test(c.cover) && c.base != null).map((c: any) => c.base);
  const ceil = cl.length ? Math.min(...cl) : null; if (vis == null && ceil == null) return null;
  if ((ceil != null && ceil < 500) || (vis != null && vis < 1)) return "LIFR";
  if ((ceil != null && ceil < 1000) || (vis != null && vis < 3)) return "IFR";
  if ((ceil != null && ceil <= 3000) || (vis != null && vis <= 5)) return "MVFR";
  return "VFR";
}
async function tfr() {
  const r = await fetch("https://tfr.faa.gov/geoserver/TFR/ows?service=WFS&version=1.0.0&request=GetFeature&typeName=TFR:V_TFR_LOC&maxFeatures=600&outputFormat=application/json&srsName=EPSG:4326",
    { headers: UA, signal: AbortSignal.timeout(12000) });
  if (!r.ok) return [];
  const j = await r.json(), F: unknown[] = [];
  for (const f of j.features || []) {
    const g = f.geometry; if (!g || !/Polygon/.test(g.type)) continue;
    const first = g.type === "Polygon" ? g.coordinates?.[0]?.[0] : g.coordinates?.[0]?.[0]?.[0];
    if (!first) continue;
    if (first[0] > 0 && first[1] < 0) {                       // came back as [lat, lon]: flip to [lon, lat]
      const flip = (ring: number[][]) => ring.map(p => [p[1], p[0]]);
      g.coordinates = g.type === "Polygon" ? g.coordinates.map(flip) : g.coordinates.map((poly: number[][][]) => poly.map(flip));
    }
    const p = f.properties || {};
    F.push({ type: "Feature", properties: { id: p.NOTAM_KEY || p.notam_key || p.NOTAM_ID || "", d: p.TITLE || p.title || p.LEGAL || p.legal || "" }, geometry: g });
  }
  return F;
}
Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  const u = new URL(req.url), op = u.searchParams.get("op") || "metar";
  const ids = (u.searchParams.get("ids") || "").toUpperCase().replace(/[^A-Z0-9,]/g, "").slice(0, 80);
  const bbox = (u.searchParams.get("bbox") || "").split(",").map(Number);
  const key = op + "|" + ids + "|" + (bbox.length === 4 ? bbox.map(v => v.toFixed(1)).join(",") : "") + "|" + (u.searchParams.get("station") || "") + (u.searchParams.get("interval") || "") + (u.searchParams.get("begin") || "");
  const ttl = op === "tfr" ? 15 * 6e4 : op === "airport" || op === "tidest" ? 24 * 36e5 : op === "tide" ? 60 * 6e4 : 4 * 6e4;
  const hit = mem.get(key); if (hit && Date.now() - hit.t < ttl) return out(hit.v);
  try {
    let v: Record<string, unknown>;
    if (op === "metar") {
      let raw: any[];
      if (ids) raw = await awc("metar", `ids=${ids}&format=json`);
      else {
        if (bbox.length !== 4 || bbox.some(x => !Number.isFinite(x))) return out({ error: "bbox" }, 400);
        const [s, w, n, e] = bbox; if (n - s > 7 || e - w > 9) return out({ m: [] });        // zoomed far out: too many airports
        raw = await awc("metar", `bbox=${s},${w},${n},${e}&format=json`);
      }
      const seen = new Set<string>();
      v = { m: (raw || []).filter(a => a.icaoId && !seen.has(a.icaoId) && seen.add(a.icaoId)).map(a => ({ icaoId: a.icaoId, name: a.name, lat: a.lat, lon: a.lon, elev: a.elev,
        temp: a.temp, dewp: a.dewp, wdir: a.wdir, wspd: a.wspd, wgst: a.wgst, visib: a.visib, altim: a.altim, fltCat: cat(a), clouds: a.clouds, rawOb: a.rawOb, obsTime: a.obsTime })) };
    } else if (op === "taf") {
      if (!ids) return out({ t: [] });
      v = { t: (await awc("taf", `ids=${ids}&format=json`) || []).map((x: any) => ({ icaoId: x.icaoId, rawTAF: x.rawTAF })) };
    } else if (op === "airport") {
      if (!ids) return out({ a: [] });
      v = { a: (await awc("airport", `ids=${ids}&format=json`) || []).map((x: any) => ({ icaoId: x.icaoId, name: x.name, lat: x.lat, lon: x.lon, elev: x.elev, runways: x.runways })) };
    } else if (op === "tfr") v = { f: await tfr() };
    else if (op === "tidest") {                                 // NOAA tide stations (backup route for Boat/Fish mode if the phone can't reach NOAA directly)
      const r = await fetch("https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations.json?type=tidepredictions", { headers: UA, signal: AbortSignal.timeout(15000) });
      const j = await r.json(); v = { s: (j.stations || []).map((x: any) => [x.id, x.name, +x.lat, +x.lng]) };
    } else if (op === "tide") {
      const st = (u.searchParams.get("station") || "").replace(/[^0-9A-Za-z]/g, "").slice(0, 12), iv = u.searchParams.get("interval") === "hilo" ? "hilo" : "h";
      const b = (u.searchParams.get("begin") || "").replace(/[^0-9]/g, "").slice(0, 8); if (!st || b.length !== 8) return out({ error: "station/begin" }, 400);
      const r = await fetch(`https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?product=predictions&datum=MLLW&station=${st}&time_zone=lst_ldt&units=english&format=json&application=LIHeat&begin_date=${b}&range=60&interval=${iv}`, { headers: UA, signal: AbortSignal.timeout(12000) });
      v = await r.json();
    }
    else return out({ error: "unknown op" }, 400);
    mem.set(key, { t: Date.now(), v }); if (mem.size > 500) mem.delete(mem.keys().next().value!);
    return out(v);
  } catch (e) {
    if (hit) return out(hit.v);                                // stale copy beats nothing
    return out({ error: String(e) }, 502);
  }
});
