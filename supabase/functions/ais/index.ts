// Scout AIS Edge Function: fetches the visible area from Open Waters and keeps a shared
// latest-position record per MMSI in Supabase. Deploy: ais (Verify JWT on).
const H = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json", "Cache-Control": "no-store" };
const out = (v: unknown, s = 200) => new Response(JSON.stringify(v), { status: s, headers: H });
Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response(null, { headers: H });
  if (req.method !== "GET") return out({ error: "method" }, 405);
  const u = new URL(req.url), n = (k: string) => Number(u.searchParams.get(k));
  const south = n("south"), west = n("west"), north = n("north"), east = n("east");
  if (![south, west, north, east].every(Number.isFinite) || south < -90 || north > 90 || west < -180 || east > 180 || south >= north || west >= east)
    return out({ error: "bounds" }, 400);
  // Open Waters' anonymous tier allows up to 100 square degrees per request.
  if ((north - south) * (east - west) > 100) return out({ error: "zoom in to load AIS for this area", areaLimit: 100 }, 400);

  const base = Deno.env.get("SUPABASE_URL") || "", key = Deno.env.get("SB_SECRET_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!base || !key) return out({ error: "Supabase server configuration missing" }, 503);
  const params = new URLSearchParams({ bbox: [south, west, north, east].join(","), kind: "vessel", max_age: "7d", max_age_moving: "30m" });
  let fc: any;
  try {
    const r = await fetch("https://ais.openwaters.io/v1/vessels?" + params, {
      headers: { "User-Agent": "Scout/150 (https://github.com/sebas2007/Cop-tracker)", "Accept": "application/geo+json, application/json" },
      signal: AbortSignal.timeout(12000)
    });
    if (!r.ok) return out({ error: "Open Waters request failed", status: r.status }, 502);
    fc = await r.json();
  } catch { return out({ error: "Open Waters unavailable" }, 502); }

  const rows = (Array.isArray(fc?.features) ? fc.features : []).flatMap((f: any) => {
    const p = f?.properties || {}, xy = f?.geometry?.coordinates, mmsi = Number(p.mmsi ?? f?.id);
    if (!Number.isSafeInteger(mmsi) || !Array.isArray(xy) || !Number.isFinite(Number(xy[0])) || !Number.isFinite(Number(xy[1]))) return [];
    const seen = p.seen && Number.isFinite(Date.parse(p.seen)) ? new Date(p.seen).toISOString() : new Date().toISOString();
    return [{ mmsi, name: typeof p.name === "string" ? p.name.trim() : null, lat: Number(xy[1]), lon: Number(xy[0]),
      sog: Number.isFinite(Number(p.sog)) ? Number(p.sog) : null, cog: Number.isFinite(Number(p.cog)) ? Number(p.cog) : null,
      hdg: Number.isFinite(Number(p.heading)) ? Number(p.heading) : null, type: Number.isFinite(Number(p.type)) ? Number(p.type) : null,
      seen, source: typeof p.source === "string" ? p.source : "Open Waters AIS" }];
  });
  if (rows.length) {
    try {
      const r = await fetch(base + "/rest/v1/ais_vessels?on_conflict=mmsi", { method: "POST",
        headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json", Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(rows), signal: AbortSignal.timeout(12000) });
      if (!r.ok) return out({ error: "AIS storage unavailable; run setup30.sql", status: r.status }, 503);
    } catch { return out({ error: "AIS storage unavailable; run setup30.sql" }, 503); }
  }
  const cutoff = new Date(Date.now() - 7 * 86400000).toISOString();
  const q = new URLSearchParams({ select: "mmsi,name,lat,lon,sog,cog,hdg,type,seen", lat: "gte." + south, lon: "gte." + west,
    seen: "gte." + cutoff, order: "seen.desc", limit: "500" });
  // PostgREST uses one filter per column; add the remaining viewport edges to the URL directly.
  q.append("lat", "lte." + north); q.append("lon", "lte." + east);
  try {
    const r = await fetch(base + "/rest/v1/ais_vessels?" + q, { headers: { apikey: key, Authorization: "Bearer " + key }, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return out({ error: "AIS query unavailable", status: r.status }, 503);
    const data = await r.json();
    return out({ v: data.map((x: any) => ({ mmsi: Number(x.mmsi), name: x.name || undefined, lat: Number(x.lat), lon: Number(x.lon),
      sog: x.sog == null ? null : Number(x.sog), cog: x.cog == null ? null : Number(x.cog), hdg: x.hdg == null ? null : Number(x.hdg),
      type: x.type == null ? undefined : Number(x.type), t: Date.parse(x.seen) })), cached: false });
  } catch { return out({ error: "AIS query unavailable" }, 503); }
});
