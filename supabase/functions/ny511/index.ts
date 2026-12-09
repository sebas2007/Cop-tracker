// LI Heat "ny511" Edge Function: live 511NY crashes, disabled vehicles, closures and roadwork for the map.
// Sources (any that are set up are used, merged, duplicates dropped):
//   1. NYSDOT CARS data hub (Castle Rock): data/feu-g.xml (all events) + data/waze/cifs.xml (Waze closure/incident feed)
//      → Supabase secrets NY511_USER and NY511_PASS (the same hub login as the GitHub secrets)
//   2. 511ny.org developer API → Supabase secret NY511_KEY (optional)
// Deploy: Supabase → Edge Functions → ny511 → paste this file → Deploy.
// Everyone shares one copy for 60 seconds, so the hub is asked at most once a minute.
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, OPTIONS" };
const HUB = "https://nysdot.carsprogram.org/hub/";
type Ev = { id: string; type: string; sub: string; lat: number; lon: number; road: string; dir: string; desc: string; lanes: string; sev: string; planned: boolean; pub: number; src: string };
let cache: { t: number; ev: Ev[]; stat: Record<string, string> } | null = null;

const num = (v: unknown) => { const n = Number(v); return isFinite(n) ? n : null; };
const deg = (v: unknown) => { const n = num(v); return n == null ? null : Math.abs(n) > 1000 ? n / 1e6 : n; };
const unx = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const rx = (n: string, g = "") => new RegExp(`<(?:[\\w-]+:)?${n}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${n}>`, g);
const tag = (b: string, n: string) => { const m = b.match(rx(n)); return m ? unx(m[1]) : ""; };
const tags = (b: string, n: string) => [...b.matchAll(rx(n, "g"))].map(m => unx(m[1])).filter(Boolean);

function kind(t: string): [string, string] {
  t = t.toLowerCase();
  if (/\bpolice\b|law enforcement|speed trap/.test(t)) return ["POLICE", ""];
  if (/crash|accident|collision|overturn|rollover/.test(t)) return ["ACCIDENT", /major|serious|multi|fatal/.test(t) ? "ACCIDENT_MAJOR" : "ACCIDENT_MINOR"];
  if (/road_closed|road closed|closed in both|all lanes (closed|blocked)|closure/.test(t)) return ["ROAD_CLOSED", ""];
  if (/construction|roadwork|road work|maintenance|paving|work zone|bridge work/.test(t) && !/disabled|stalled|crash/.test(t)) return ["HAZARD", "HAZARD_ON_ROAD_CONSTRUCTION"];
  if (/disabled|stalled|stopped vehicle|car_stopped|\btow(ing|ed)?\b|tow truck/.test(t)) return ["HAZARD", "HAZARD_ON_SHOULDER_CAR_STOPPED"];
  if (/debris|object|animal|pothole/.test(t)) return ["HAZARD", "HAZARD_ON_ROAD_OBJECT"];
  if (/flood/.test(t)) return ["HAZARD", "HAZARD_WEATHER_FLOOD"];
  if (/construction|roadwork|road work|maintenance|paving|work zone|bridge work/.test(t)) return ["HAZARD", "HAZARD_ON_ROAD_CONSTRUCTION"];
  if (/lane/.test(t)) return ["HAZARD", "HAZARD_ON_ROAD_LANE_CLOSED"];
  return ["HAZARD", ""];
}
const PLANNED = /construction|roadwork|road work|maintenance|paving|special event|scheduled|planned|bridge work|work zone/i;
function when(d: string, t = "", off = ""): number | null {
  if (/^\d{8}$/.test(d)) { const o = /^[+-]\d{4}$/.test(off) ? off : "-0500", tt = t.padStart(6, "0");
    const v = Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T${tt.slice(0, 2)}:${tt.slice(2, 4)}:${tt.slice(4, 6)}${o.slice(0, 3)}:${o.slice(3)}`); return isFinite(v) ? v : null; }
  const v = Date.parse(d); if (isFinite(v)) return v;
  const m = d.match(/(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2})/); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1], +m[4] + 5, +m[5]) : null;
}
async function hub(path: string): Promise<string> {
  const u = Deno.env.get("NY511_USER"), p = Deno.env.get("NY511_PASS"); if (!u || !p) throw new Error("no hub login");
  const r = await fetch(HUB + path, { headers: { Authorization: "Basic " + btoa(`${u}:${p}`), Accept: "text/xml" }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(`${path} ${r.status}`); return await r.text();
}
// FEU-g (full event update): one block per event, with a location (micro-degrees) and description text
export function parseFeu(x: string): Ev[] {
  let blocks = x.match(/<(?:[\w-]+:)?full-event-update\b[\s\S]*?<\/(?:[\w-]+:)?full-event-update>/g);
  if (!blocks?.length) blocks = x.match(/<(?:[\w-]+:)?event-element-detail\b[\s\S]*?<\/(?:[\w-]+:)?event-element-detail>/g) ?? [];
  const out: Ev[] = [];
  for (const b of blocks) {
    const lat = deg(tag(b, "latitude")), lon = deg(tag(b, "longitude")); if (!lat || !lon) continue;
    const descs = [...tags(b, "description"), ...tags(b, "headline"), ...tags(b, "additional-text")];
    const text = [...descs, ...tags(b, "event-type"), ...tags(b, "event-category"), ...tags(b, "phrase"), ...tags(b, "incident"), ...tags(b, "roadwork"), ...tags(b, "closures")].join(" · ");
    const road = tag(b, "link-name") || tag(b, "link-designator") || tag(b, "route-designator") || tag(b, "roadway-name");
    if (/no active reporting|no reported (events|incidents)|^\s*$/i.test(descs[0] || text)) continue;     // status rows for road segments, not incidents
    // police only if the headline says so ("roadwork" that mentions police in its fine print stays roadwork)
    let [type, sub] = kind(text); if (type === "POLICE" && !/\bpolice\b|law enforcement/i.test([descs[0] || "", ...tags(b, "event-type")].join(" "))) [type, sub] = kind(text.replace(/\bpolice\b|law enforcement/gi, ""));
    const id = tag(b, "event-id") || `${lat.toFixed(4)},${lon.toFixed(4)}`;
    out.push({ id: "feu" + id, type, sub, lat, lon, road, dir: tag(b, "link-direction") || tag(b, "direction"), desc: (descs[0] || text).slice(0, 220),
      lanes: tag(b, "lanes-affected") || tag(b, "lane-status"), sev: tag(b, "severity") || tag(b, "event-severity"), planned: PLANNED.test(text) && !/crash|accident|disabled/i.test(text),
      pub: when(tag(b, "date"), tag(b, "time"), tag(b, "utc-offset")) ?? Date.now(), src: "511NY" });
  }
  return out;
}
// Waze CIFS: <incident id="…"><type>ROAD_CLOSED</type><description/><location><street/><polyline>lat lon …</polyline>…</incident>
export function parseCifs(x: string): Ev[] {
  const out: Ev[] = [];
  for (const m of x.matchAll(/<(?:[\w-]+:)?incident\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?incident>/g)) {
    const b = m[2], pl = (tag(b, "polyline") || "").split(/[\s,]+/).map(Number).filter(isFinite);
    let lat = pl[0], lon = pl[1];
    if (!(lat && lon)) { lat = deg(tag(b, "latitude")) ?? 0; lon = deg(tag(b, "longitude")) ?? 0; }
    if (!lat || !lon || Math.abs(lat) > 90) continue;
    const t = tag(b, "type"), st = tag(b, "subtype"), desc = tag(b, "description"), [type, sub] = kind(`${t} ${st} ${desc}`);
    const id = (m[1].match(/id="([^"]+)"/) || [])[1] || tag(b, "id") || `${lat},${lon}`;
    out.push({ id: "wz" + id, type, sub, lat, lon, road: tag(b, "street"), dir: tag(b, "direction"), desc: desc.slice(0, 220), lanes: "", sev: "",
      planned: PLANNED.test(`${t} ${st} ${desc}`) && !/ACCIDENT|CAR_STOPPED/i.test(t + st), pub: when(tag(b, "starttime") || tag(b, "creationtime") || tag(b, "updatetime")) ?? Date.now(), src: "511NY · Waze feed" });
  }
  return out;
}
async function apiKey(): Promise<Ev[]> {
  const key = Deno.env.get("NY511_KEY"); if (!key) throw new Error("no key");
  const r = await fetch(`https://511ny.org/api/getevents?key=${key}&format=json`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("511ny api " + r.status);
  return ((await r.json()) as Record<string, unknown>[]).map(e => {
    const lat = num(e.Latitude), lon = num(e.Longitude); if (lat == null || lon == null) return null;
    const [type, sub] = kind(`${e.EventType ?? ""} ${e.EventSubType ?? ""} ${e.Description ?? ""}`);
    return { id: "ny" + (e.ID ?? e.Id), type, sub, lat, lon, road: String(e.RoadwayName ?? ""), dir: String(e.DirectionOfTravel ?? ""), desc: String(e.Description ?? "").slice(0, 220),
      lanes: String(e.LanesAffected ?? ""), sev: String(e.Severity ?? ""), planned: PLANNED.test(`${e.EventType} ${e.EventSubType}`), pub: when(String(e.LastUpdated ?? e.Reported ?? "")) ?? Date.now(), src: "511NY" } as Ev;
  }).filter(Boolean) as Ev[];
}
async function load() {
  const stat: Record<string, string> = {}, all: Ev[] = [];
  const jobs: [string, () => Promise<Ev[]>][] = [["feu-g", async () => parseFeu(await hub("data/feu-g.xml"))], ["waze-cifs", async () => parseCifs(await hub("data/waze/cifs.xml"))], ["api", apiKey]];
  for (const [n, fn] of jobs) { try { const e = await fn(); all.push(...e); stat[n] = String(e.length); } catch (e) { stat[n] = "off: " + String(e).slice(0, 60); } }
  const out: Ev[] = [];                                  // the same crash from two feeds → keep one (hub events first)
  for (const e of all) if (!out.some(o => o.type === e.type && Math.abs(o.lat - e.lat) < .0015 && Math.abs(o.lon - e.lon) < .002)) out.push(e);
  return { ev: out, stat };
}
if (typeof Deno !== "undefined" && Deno.serve) Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try { if (!cache || Date.now() - cache.t > 60000) { const r = await load(); if (r.ev.length || !cache) cache = { t: Date.now(), ...r }; } }
  catch (e) { if (!cache) return new Response(JSON.stringify({ error: String(e).slice(0, 120) }), { status: 502, headers: { ...CORS, "Content-Type": "application/json" } }); }
  const u = new URL(req.url), b = (u.searchParams.get("bbox") || "").split(",").map(Number);   // minLon,minLat,maxLon,maxLat
  const ev = b.length === 4 && b.every(isFinite) ? cache!.ev.filter(e => e.lon >= b[0] && e.lon <= b[2] && e.lat >= b[1] && e.lat <= b[3]) : cache!.ev;
  return new Response(JSON.stringify({ t: cache!.t, stat: cache!.stat, ev }), { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "max-age=30" } });
});
