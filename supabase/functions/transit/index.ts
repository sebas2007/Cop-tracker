// LI Heat "transit" Edge Function: live LIRR + subway times and service alerts from the MTA's free real-time feeds
// (no key needed). The feeds are protobuf; this turns them into small JSON for Transit mode. Cached ~20 s.
//   ?op=dep&stops=L:237,S:127&feeds=lirr,ace   next departures at those stations (live predictions)
//   ?op=alerts                                 LIRR + subway alerts (delays, suspensions, changes)
// Deploy as  transit  (Verify JWT off: public data, no secrets).
import GtfsRealtimeBindings from "npm:gtfs-realtime-bindings@1.1.1";
const H = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json" };
const out = (v: unknown, s = 200) => new Response(JSON.stringify(v), { status: s, headers: H });
const BASE = "https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/";
const FEED: Record<string, string> = {
  lirr: "lirr%2Fgtfs-lirr", "123": "nyct%2Fgtfs", ace: "nyct%2Fgtfs-ace", bdfm: "nyct%2Fgtfs-bdfm", g: "nyct%2Fgtfs-g", jz: "nyct%2Fgtfs-jz",
  nqrw: "nyct%2Fgtfs-nqrw", l: "nyct%2Fgtfs-l", si: "nyct%2Fgtfs-si",
  alirr: "camsys%2Flirr-alerts", asub: "camsys%2Fsubway-alerts",
};
// deno-lint-ignore no-explicit-any
const cache = new Map<string, { t: number; v: any }>();
// deno-lint-ignore no-explicit-any
async function feed(k: string): Promise<any> {
  const c = cache.get(k); if (c && Date.now() - c.t < 20000) return c.v;
  const r = await fetch(BASE + FEED[k], { signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(k + " HTTP " + r.status);
  const v = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(new Uint8Array(await r.arrayBuffer()));
  cache.set(k, { t: Date.now(), v }); return v;
}
const num = (x: unknown) => x == null ? null : typeof x === "number" ? x : Number(x as { toString(): string });
const txt = (t: { translation?: { text?: string; language?: string }[] } | null | undefined) =>
  (t?.translation?.find(x => !x.language || x.language === "en")?.text || t?.translation?.[0]?.text || "").replace(/\s+/g, " ").trim();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  const u = new URL(req.url), op = u.searchParams.get("op") || "dep";
  try {
    if (op === "alerts") {
      const now = Date.now() / 1000, list: unknown[] = [];
      for (const k of ["alirr", "asub"]) {
        try {
          const f = await feed(k);
          for (const e of f.entity || []) { const a = e.alert; if (!a) continue;
            const act = (a.activePeriod || []).length === 0 || a.activePeriod.some((p: { start?: unknown; end?: unknown }) => (num(p.start) || 0) <= now + 1800 && (!num(p.end) || num(p.end)! >= now));
            if (!act) continue;
            const routes = [...new Set((a.informedEntity || []).map((x: { routeId?: string }) => x.routeId).filter(Boolean))];
            list.push({ k: k === "alirr" ? "l" : "s", routes, h: txt(a.headerText).slice(0, 220), d: txt(a.descriptionText).slice(0, 600), eff: a.effect ?? null }); }
        } catch (e) { list.push({ k: k === "alirr" ? "l" : "s", err: String(e).slice(0, 80) }); }
      }
      return out({ t: Date.now(), alerts: list });
    }
    // departures: predictions for the stations asked for
    const stops = (u.searchParams.get("stops") || "").split(",").filter(Boolean).slice(0, 12);
    const want = new Set<string>(); for (const s of stops) { const id = s.replace(/^[LS]:/, ""); want.add(id); if (s.startsWith("S:")) { want.add(id + "N"); want.add(id + "S"); } }
    const feeds = [...new Set((u.searchParams.get("feeds") || "lirr").split(",").filter(k => FEED[k] && !k.startsWith("a")))].slice(0, 6);
    const now = Date.now() / 1000, dep: unknown[] = [], errs: string[] = [];
    await Promise.all(feeds.map(async k => {
      try {
        const f = await feed(k);
        for (const e of f.entity || []) { const tu = e.tripUpdate; if (!tu) continue; const sts = tu.stopTimeUpdate || [];
          const last = sts.at(-1)?.stopId || "";
          for (const s of sts) { if (!want.has(s.stopId)) continue;
            const t = num(s.departure?.time) || num(s.arrival?.time); if (!t || t < now - 60 || t > now + 3 * 3600) continue;
            dep.push({ f: k, st: (k === "lirr" ? "L:" : "S:") + String(s.stopId).replace(/[NS]$/, ""), dir: k === "lirr" ? (tu.trip?.directionId ?? null) : String(s.stopId).slice(-1),
              r: tu.trip?.routeId || "", trip: tu.trip?.tripId || "", t, delay: num(s.departure?.delay ?? s.arrival?.delay), to: String(last).replace(/[NS]$/, "") }); } }
      } catch (e) { errs.push(String(e).slice(0, 80)); }
    }));
    // deno-lint-ignore no-explicit-any
    dep.sort((a: any, b: any) => a.t - b.t);
    return out({ t: Date.now(), dep: dep.slice(0, 200), errs });
  } catch (e) { return out({ error: String(e).slice(0, 200) }, 500); }
});
