// LI Heat "events" Edge Function: big concerts and games near you.
// Uses SeatGeek (free developer account, personal projects OK) when the secret  SG_CLIENT_ID  is set,
// otherwise Ticketmaster ( TM_KEY ). Keys live only in Supabase → Edge Functions → Secrets. Results per area are reused for 30 minutes.
// Only bigger venues are kept (ones with lots of upcoming events), so a bar gig doesn't show up as "event traffic".
// Deploy: Edge Functions → Deploy new function → name it  events  → paste → Deploy (keep Verify JWT on).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, OPTIONS" };
const out = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const mem = new Map<string, { t: number; v: unknown }>();
const iso = (d: Date) => d.toISOString().replace(/\.\d{3}Z$/, "Z");

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const sg = Deno.env.get("SG_CLIENT_ID"), key = Deno.env.get("TM_KEY"); if (!sg && !key) return out({ setup: false, events: [] });
  const u = new URL(req.url), lat = Number(u.searchParams.get("lat")), lon = Number(u.searchParams.get("lon"));
  if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return out({ error: "bad request" }, 400);
  const ck = `${(lat / 0.2).toFixed(0)}:${(lon / 0.2).toFixed(0)}`, h = mem.get(ck);
  if (h && Date.now() - h.t < 18e5) return out(h.v);
  try {
    const from = new Date(Date.now() - 4 * 3600e3), to = new Date(Date.now() + 20 * 3600e3);
    if (sg) {                                                           // SeatGeek: sports + concerts within 30 miles
      const q = new URLSearchParams({ client_id: sg, lat: lat.toFixed(3), lon: lon.toFixed(3), range: "30mi", per_page: "100", sort: "datetime_utc.asc",
        "datetime_utc.gte": iso(from).slice(0, 19), "datetime_utc.lte": iso(to).slice(0, 19) });
      const r = await fetch("https://api.seatgeek.com/2/events?" + q, { signal: AbortSignal.timeout(10000) });
      if (!r.ok) { console.log("seatgeek", r.status, (await r.text()).slice(0, 200)); return out({ error: "seatgeek " + r.status, events: [] }, 502); }
      const j = await r.json(), seen = new Set<string>();
      const events = (j.events ?? []).map((e: Record<string, any>) => {
        const v = e.venue ?? {}, la = Number(v.location?.lat), lo = Number(v.location?.lon), t = Date.parse((e.datetime_utc ?? "") + "Z");
        if (!isFinite(la) || !isFinite(lo) || !isFinite(t) || e.time_tbd) return null;
        if (!/sports|concert|nba|nhl|mlb|nfl|ncaa|mls|soccer|football|basketball|hockey|baseball/i.test(String(e.type ?? "") + (e.taxonomies ?? []).map((x: { name?: string }) => x.name).join(" "))) return null;
        if ((v.score ?? 1) < 0.35 && (v.capacity ?? 99999) < 5000) return null;   // small venue: no real traffic effect
        const k = v.id + "|" + t; if (seen.has(k)) return null; seen.add(k);
        return { id: "sg" + e.id, name: String(e.short_title || e.title || "").slice(0, 80), venue: String(v.name ?? "").slice(0, 60), lat: la, lon: lo, t };
      }).filter(Boolean);
      const v = { events }; mem.set(ck, { t: Date.now(), v }); if (mem.size > 300) mem.delete(mem.keys().next().value!);
      return out(v);
    }
    const q = new URLSearchParams({ apikey: key, latlong: `${lat.toFixed(3)},${lon.toFixed(3)}`, radius: "30", unit: "miles", size: "120", sort: "date,asc",
      startDateTime: iso(from), endDateTime: iso(to), classificationName: "Sports,Music" });
    const r = await fetch("https://app.ticketmaster.com/discovery/v2/events.json?" + q, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) { console.log("ticketmaster", r.status, (await r.text()).slice(0, 200)); return out({ error: "ticketmaster " + r.status, events: [] }, 502); }
    const j = await r.json(), seen = new Set<string>();
    const events = (j._embedded?.events ?? []).map((e: Record<string, any>) => {
      const v = e._embedded?.venues?.[0] ?? {}, la = Number(v.location?.latitude), lo = Number(v.location?.longitude), t = Date.parse(e.dates?.start?.dateTime ?? "");
      if (!isFinite(la) || !isFinite(lo) || !isFinite(t) || e.dates?.status?.code === "cancelled") return null;
      if ((v.upcomingEvents?._total ?? 99) < 20) return null;            // small venue: no real traffic effect
      const k = v.id + "|" + t; if (seen.has(k)) return null; seen.add(k);   // the same show listed twice
      return { id: e.id, name: String(e.name ?? "").slice(0, 80), venue: String(v.name ?? "").slice(0, 60), lat: la, lon: lo, t };
    }).filter(Boolean);
    const v = { events };
    mem.set(ck, { t: Date.now(), v }); if (mem.size > 300) mem.delete(mem.keys().next().value!);
    return out(v);
  } catch (e) { console.log("events error", String(e)); return out({ error: "timeout", events: [] }, 504); }
});
