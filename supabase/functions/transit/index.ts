// Scout "transit" Edge Function: live LIRR, Metro-North, subway and IndyGo times and service alerts from the MTA's free real-time feeds
// (no key needed). The feeds are protobuf; this turns them into small JSON for Transit mode. Cached ~20 s.
//   ?op=dep&stops=L:237,S:127&feeds=lirr,ace   next departures at those stations (live predictions)
//   ?op=alerts                                 LIRR, subway + NICE bus alerts (delays, suspensions, changes)
//   ?op=delays                                 live stop times of every running LIRR, Metro-North and subway train, for planning
// Deploy as  transit  (Verify JWT off: public data, no secrets).
import GtfsRealtimeBindings from "npm:gtfs-realtime-bindings@1.1.1";
const H = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Content-Type": "application/json" };
const out = (v: unknown, s = 200) => new Response(JSON.stringify(v), { status: s, headers: H });
const BASE = "https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/";
const FEED: Record<string, string> = {
  lirr: "lirr%2Fgtfs-lirr", "123": "nyct%2Fgtfs", ace: "nyct%2Fgtfs-ace", bdfm: "nyct%2Fgtfs-bdfm", g: "nyct%2Fgtfs-g", jz: "nyct%2Fgtfs-jz",
  nqrw: "nyct%2Fgtfs-nqrw", l: "nyct%2Fgtfs-l", si: "nyct%2Fgtfs-si",
  mnr: "mnr%2Fgtfs-mnr",
  alirr: "camsys%2Flirr-alerts", asub: "camsys%2Fsubway-alerts",
};
const FULL: Record<string, string> = { indygo: "https://realtime.indygo.net/infopoint/GTFS-Realtime.ashx?&Type=TripUpdate",   // other agencies' feeds
  anice: "http://nicebus.com/downloads/gtfs/NYC_NICE.proto" };
// station id prefix in the app for each feed (LIRR "L:123", Metro-North "L:mnr:123", subway "S:127", IndyGo "S:indygo:123")
const PRE: Record<string, string> = { lirr: "L:", mnr: "L:mnr:", indygo: "S:indygo:" };
// deno-lint-ignore no-explicit-any
const cache = new Map<string, { t: number; v: any }>();
// deno-lint-ignore no-explicit-any
const pending = new Map<string, Promise<any>>();
async function feed(k:string) {
  const old=pending.get(k);
  if(old) return old;
  const task=readFeed(k).finally(()=>pending.delete(k));
  pending.set(k,task);
  return task;
}
async function readFeed(k: string): Promise<any> {
  const c = cache.get(k); if (c && Date.now() - c.t < 20000) return c.v;
  const r = await fetch(FULL[k] || BASE + FEED[k], { signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error(k + " HTTP " + r.status);
  const v = GtfsRealtimeBindings.transit_realtime.FeedMessage.decode(new Uint8Array(await r.arrayBuffer()));
  cache.set(k, { t: Date.now(), v }); return v;
}
const num = (x: unknown) => x == null ? null : typeof x === "number" ? x : Number(x as { toString(): string });
const txt = (t: { translation?: { text?: string; language?: string }[] } | null | undefined) =>
  (t?.translation?.find(x => !x.language || x.language === "en")?.text || t?.translation?.[0]?.text || "").replace(/\s+/g, " ").trim();

// A future stop time does not establish when the prediction was observed.
// Reuse the feed timestamp only when the individual trip has no timestamp.
function freshObservation(t: number | null, now: number): boolean {
  return t !== null && Number.isFinite(t) && t >= now - 150 && t <= now + 20;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: H });
  const u = new URL(req.url), op = u.searchParams.get("op") || "dep";
  try {
    if (op === "alerts") {
      const now = Date.now() / 1000, list: unknown[] = [];
      for (const k of ["alirr", "asub", "anice"]) {
        try {
          const f = await feed(k);
          for (const e of f.entity || []) { const a = e.alert; if (!a) continue;
            const act = (a.activePeriod || []).length === 0 || a.activePeriod.some((p: { start?: unknown; end?: unknown }) => (num(p.start) || 0) <= now + 1800 && (!num(p.end) || num(p.end)! >= now));
            if (!act) continue;
            const routes = [...new Set((a.informedEntity || []).map((x: { routeId?: string }) => x.routeId).filter(Boolean))];
            list.push({ k: k === "alirr" ? "l" : k === "anice" ? "n" : "s", routes, h: txt(a.headerText).slice(0, 220), d: txt(a.descriptionText).slice(0, 600), eff: a.effect ?? null }); }
        } catch (e) { list.push({ k: k === "alirr" ? "l" : k === "anice" ? "n" : "s", err: String(e).slice(0, 80) }); }
      }
      return out({ t: Date.now(), alerts: list });
    }
    // departures: predictions for the stations asked for
    if (op === "trains") {
      // Report measured positions only. A fresh feed header cannot refresh an old vehicle fix.
      const f = await feed("lirr"), now = Math.floor(Date.now() / 1000);
      const destinations = new Map<string,string>();
      for (const e of f.entity || []) {
        const tu = e.tripUpdate, id = tu?.trip?.tripId, last = tu?.stopTimeUpdate?.at(-1)?.stopId;
        if (id && last) destinations.set(id, last);
      }
      const trains = new Map<string, {trip:string; route:string; lat:number; lon:number; at:number; stop:string; to:string;speed:number|null;bearing:number|null}>();
      for (const e of f.entity || []) {
        const v = e.vehicle, p = v?.position, trip = v?.trip?.tripId;
        const at = num(v?.timestamp), lat = p?.latitude, lon = p?.longitude;
        if (!trip || !at || !Number.isFinite(at) || now - at > 120 || at > now + 10) continue;
        if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < 40.4 || lat > 41.3 || lon < -74.2 || lon > -71.7) continue;
        if ((trains.get(trip)?.at || 0) >= at) continue;
        trains.set(trip, {trip, route:v.trip.routeId || "", lat, lon, at,
          speed: Object.hasOwn(p,"speed") && p.speed>=0 && p.speed<100 ? p.speed:null,
          bearing: Object.hasOwn(p,"bearing") && p.bearing>=0 && p.bearing<=360 ? p.bearing:null, stop:v.stopId || "", to:destinations.get(trip) || ""});
      }
      return out({now, trains:Array.from(trains.values()).slice(0,400)});
    }
    if (op === "delays") {
      // [feed, trip, start day, cancelled, [[stop id, unix time], ...]] for trains with a fresh report
      const now = Date.now() / 1000, trips: unknown[] = [], errs: string[] = [];
      await Promise.all(["lirr", "mnr", "123", "ace", "bdfm", "g", "jz", "nqrw", "l", "si"].map(async k => {
        try {
          const f = await feed(k), stamp = num(f.header?.timestamp);
          if (stamp && !freshObservation(stamp,now)) throw Error(k + " stale feed");
          for (const e of f.entity || []) {
            const tu = e.tripUpdate, trip = tu?.trip?.tripId; if (!trip) continue;
            const at = num(tu.timestamp) || stamp; if (!freshObservation(at,now)) continue;
            const day = tu.trip.startDate || "", rail = k in PRE;
            if ([3, 7].includes(tu.trip.scheduleRelationship)) { trips.push([k, trip, day, 1, [], at]); continue; }
            const sts: unknown[] = [];
            for (const x of tu.stopTimeUpdate || []) {
              if (!x.stopId || x.scheduleRelationship === 1 || x.scheduleRelationship === 2) continue;
              const t = num(x.departure?.time) || num(x.arrival?.time); if (!t || t < now - 600 || t > now + 3 * 3600) continue;
              sts.push([(PRE[k] || "S:") + (rail ? String(x.stopId) : String(x.stopId).replace(/[NS]$/, "")), t, !!num(x.departure?.time)]);
            }
            if (sts.length) trips.push([k, trip, day, 0, sts, at]);
          }
        } catch (e) { errs.push(String(e).slice(0, 80)); }
      }));
      return out({ t: Date.now(), trips, errs });
    }
    const stops = (u.searchParams.get("stops") || "").split(",").filter(Boolean).slice(0, 96);
    const want = new Set<string>(); for (const s of stops) { const id = s.replace(/^[LS]:([a-z]+:)?/, ""); want.add(id); if (/^S:\d/.test(s) || /^S:[A-Z]/.test(s)) { want.add(id + "N"); want.add(id + "S"); } }
    const feeds = [...new Set((u.searchParams.get("feeds") || "lirr").split(",").filter(k => (Object.hasOwn(FEED,k) || Object.hasOwn(FULL,k)) && !k.startsWith("a")))].slice(0, 6);
    const now = Date.now() / 1000, dep: any[] = [], errs: string[] = [];
    const trips = new Set((u.searchParams.get("trips")||"").split(",").filter(Boolean).slice(0,32));
    const changes: unknown[] = [], sources:Record<string,number>={};
    await Promise.all(feeds.map(async k => {
      try {
        const f = await feed(k);
        const stamp=num(f.header?.timestamp);
        if(stamp && !freshObservation(stamp,now)) throw Error(k+" stale feed");
        if(stamp) sources[k]=stamp;
        for (const e of f.entity || []) {
          const tu=e.tripUpdate; if(!tu) continue;
          const trip=tu.trip?.tripId || "", day=tu.trip?.startDate || "";
          const at=num(tu.timestamp)||stamp;
          if(!freshObservation(at,now)) continue;
          const sts=tu.stopTimeUpdate || [];
          if([3,7].includes(tu.trip?.scheduleRelationship)) {
            if(trips.has(trip) || sts.some((s:{stopId:string})=>want.has(s.stopId)))
              changes.push({trip,day,f:k,at,kind:"cancelled"});
            continue;
          }
          const last = sts.at(-1)?.stopId || "";
          for (const s of sts) { if (!s.stopId || (!want.has(s.stopId) && !trips.has(trip))) continue;
            const rail = k in PRE;
            const st=(PRE[k] || "S:")+(rail?String(s.stopId):String(s.stopId).replace(/[NS]$/,""));
            if(s.scheduleRelationship===1){changes.push({trip,day,f:k,at,st,kind:"skipped"}); continue;}
            if(s.scheduleRelationship===2) continue;
            const t = num(s.departure?.time) || num(s.arrival?.time); if (!t || t < now - 60 || t > now + 3 * 3600) continue;
            const event=num(s.departure?.time)?s.departure:s.arrival;
            dep.push({f:k,st,day,at,departure:num(s.departure?.time)||null,arrival:num(s.arrival?.time)||null,dir: rail ? (tu.trip?.directionId ?? null) : String(s.stopId).slice(-1),
              r: tu.trip?.routeId || "", trip: tu.trip?.tripId || "", t, delay: event && Object.hasOwn(event,"delay") ? num(event.delay):null, to: rail ? String(last) : String(last).replace(/[NS]$/, "") }); } }
      } catch (e) { errs.push(String(e).slice(0, 80)); }
    }));
    // deno-lint-ignore no-explicit-any
    dep.sort((a: any, b: any) => a.t - b.t);
    const picked=dep.filter(d=>trips.has(d.trip)), rest=dep.filter(d=>!trips.has(d.trip));
    return out({t:Date.now(),sources,changes:changes.slice(0,500),dep:[...picked,...rest].slice(0,trips.size?1200:200),errs});
  } catch (e) { return out({ error: String(e).slice(0, 200) }, 500); }
});
