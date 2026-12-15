// LI Heat "ny511" Edge Function: live 511 police activity, crashes, disabled vehicles, closures and roadwork for the map.
// New York (hub login) plus any state whose 511 key is in Supabase secrets:
//   GA511_KEY, WI511_KEY, UT511_KEY, LA511_KEY, ID511_KEY, AK511_KEY, OHGO_KEY, WSDOT_KEY (same keys as the GitHub secrets)
// Sources (any that are set up are used, merged, duplicates dropped):
//   1. NYSDOT CARS data hub (Castle Rock): data/feu-g.xml (all events) + data/waze/cifs.xml (Waze closure/incident feed)
//      → Supabase secrets NY511_USER and NY511_PASS (the same hub login as the GitHub secrets)
//   2. 511ny.org developer API → Supabase secret NY511_KEY (optional)
//   3. Free feeds, no key: Kansas KanDrive + KC Scout, Indiana, Minnesota and Mass511 (CARS events), Missouri MoDOT,
//      Maryland CHART, Alabama ALGO, South Carolina 511 roadwork, and WZDx work zones for IA, KY, OK, Maricopa AZ, MS, ND, SD,
//      NH/VT/ME, Austin, DE, FL, WI, WA, ID and NJ
// Deploy: Supabase → Edge Functions → ny511 → paste this file → Deploy.
// Recording (setup20.sql): Supabase Cron job every 5 min → this function, POST, body {"record": 1}.
// Everyone shares one copy for 60 seconds, so the hub is asked at most once a minute.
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
// ---- service switches + counting (setup37.sql): a service can be off for everyone or for one person (admin page) ----
const OFFS = new Map<string, { at: number; k: string[] }>();
const SW_SB = () => { const SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  return { u: Deno.env.get("SUPABASE_URL")!, h: { apikey: SK, Authorization: `Bearer ${SK}`, "Content-Type": "application/json" } }; };
async function offFor(uid: string): Promise<string[]> {           // services switched off for this person (re-read every minute)
  const c = OFFS.get(uid); if (c && Date.now() - c.at < 60000) return c.k;
  let k: string[] = []; const s = SW_SB();
  try { const r = await fetch(`${s.u}/rest/v1/rpc/api_off`, { method: "POST", headers: s.h, body: JSON.stringify({ p_uid: uid }), signal: AbortSignal.timeout(4000) });
    if (r.ok) k = (await r.json()) || []; } catch { /* can't check: leave it on */ }
  if (OFFS.size > 5000) OFFS.clear(); OFFS.set(uid, { at: Date.now(), k }); return k;
}
async function countUse(kind: string, uid: string) {             // one request, for the admin page's API use
  const s = SW_SB(); try { await fetch(`${s.u}/rest/v1/rpc/api_hit`, { method: "POST", headers: s.h, body: JSON.stringify({ p_kind: kind, p_uid: uid }), signal: AbortSignal.timeout(3000) }); } catch { /* not counted */ }
}
// ---- end switches ----
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const HUB = "https://nysdot.carsprogram.org/hub/";
type Ev = { id: string; type: string; sub: string; lat: number; lon: number; road: string; dir: string; desc: string; lanes: string; sev: string; planned: boolean; pub: number; src: string };

const num = (v: unknown) => { const n = Number(v); return isFinite(n) ? n : null; };
const deg = (v: unknown) => { const n = num(v); return n == null ? null : Math.abs(n) > 1000 ? n / 1e6 : n; };
const unx = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const RX: Record<string, RegExp> = {};                  // compiled once (building them per tag per event used up the CPU limit)
const rx = (n: string, g = "") => RX[n + g] ??= new RegExp(`<(?:[\\w-]+:)?${n}(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?${n}>`, g);
const tag = (b: string, n: string) => { const m = b.match(rx(n)); return m ? unx(m[1]) : ""; };
const tags = (b: string, n: string) => [...b.matchAll(rx(n, "g"))].map(m => unx(m[1])).filter(Boolean);

function kind(t: string): [string, string] {
  t = t.toLowerCase();
  // a crash with "police on scene" is a crash; only police activity on its own is police
  if (/crash|accident|collision|overturn|rollover/.test(t)) return ["ACCIDENT", /major|serious|multi|fatal/.test(t) ? "ACCIDENT_MAJOR" : "ACCIDENT_MINOR"];
  if (/\bpolice\b|law enforcement|speed trap/.test(t)) return ["POLICE", ""];
  if (/road_closed|road closed|closed in both|all lanes (closed|blocked)|full closure|road closure|ramp closure|bridge closure|\bclosed\b/.test(t) && !/lane clos|shoulder clos|lanes? (is |are )?closed/.test(t)) return ["ROAD_CLOSED", ""];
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
const LEAF = /<(?:[\w-]+:)?([\w-]+)(?:\s[^>]*)?>([^<]*)<\/(?:[\w-]+:)?\1>/g;
const CDATA = /<!\[CDATA\[([\s\S]*?)\]\]>/g;
const ent = (s: string) => s.indexOf("&") < 0 ? s.trim() : s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
export function parseFeu(x: string): Ev[] {
  const out: Ev[] = [];
  let open = /<(?:[\w-]+:)?full-event-update\b/g, close = /<\/(?:[\w-]+:)?full-event-update>/g;
  if (!open.test(x)) { open = /<(?:[\w-]+:)?event-element-detail\b/g; close = /<\/(?:[\w-]+:)?event-element-detail>/g; }
  open.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = open.exec(x));) {
    close.lastIndex = open.lastIndex; const c = close.exec(x); if (!c) break;
    let b = x.slice(m.index, c.index); open.lastIndex = close.lastIndex;
    if (b.indexOf("CDATA") >= 0) b = b.replace(CDATA, (_, t) => t.replace(/</g, "&lt;").replace(/>/g, "&gt;"));
    const T: Record<string, string[]> = {};                     // every <tag>text</tag> in this event, in one pass
    for (const l of b.matchAll(LEAF)) { const v = ent(l[2]); if (v) (T[l[1]] ??= []).push(v); }
    const one = (n: string) => T[n]?.[0] ?? "", all = (n: string) => T[n] ?? [];
    const lat = deg(one("latitude")), lon = deg(one("longitude")); if (!lat || !lon) continue;
    const descs = [...all("description"), ...all("headline"), ...all("headline-text"), ...all("additional-text")];
    const kinds: string[] = [];                                  // event type codes, wherever FEU nests them (<accidents-and-incidents>, <roadwork>, …)
    for (const k in T) if (/type|categor|phrase|incident|roadwork|closure|accident|obstruction|disturbance|activit|condition/.test(k)) kinds.push(...T[k]);
    const text = [...descs, ...kinds].join(" · ");
    const road = one("link-name") || one("link-designator") || one("route-designator") || one("roadway-name");
    if (/no active reporting|no reported (events|incidents)|^\s*$/i.test(descs[0] || text)) continue;     // status rows for road segments, not incidents
    // police only if the headline says so ("roadwork" that mentions police in its fine print stays roadwork)
    let [type, sub] = kind(text); if (type === "POLICE" && !/\bpolice\b|law enforcement/i.test([descs[0] || "", ...all("event-type")].join(" "))) [type, sub] = kind(text.replace(/\bpolice\b|law enforcement/gi, ""));
    const id = one("event-id") || `${lat.toFixed(4)},${lon.toFixed(4)}`;
    out.push({ id: "feu" + id, type, sub, lat, lon, road, dir: one("link-direction") || one("direction"), desc: (descs[0] || text).slice(0, 220),
      lanes: one("lanes-affected") || one("lane-status"), sev: one("severity") || one("event-severity"), planned: PLANNED.test(text) && !/crash|accident|disabled/i.test(text),
      pub: when(one("date"), one("time"), one("utc-offset")) ?? Date.now(), src: "511NY" });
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
// Unix seconds (IBI 511), "/Date(…)/" (WSDOT), or a date string
const tm = (v: unknown): number | null => { if (typeof v === "number") return v < 1e11 ? v * 1000 : v; const s = String(v ?? ""); const m = s.match(/Date\((\d+)/); if (m) return +m[1];
  if (/^\d{9,13}$/.test(s)) return +s < 1e11 ? +s * 1000 : +s; return s ? when(s) : null; };
// IBI 511 sites (same software): /api/v2/get/event, older ones /api/getevents
function ibi(base: string, env: string, label: string) {
  return async (): Promise<Ev[]> => {
    const key = Deno.env.get(env); if (!key) throw new Error("no key");
    let d: unknown = null, last: unknown = null;
    for (const p of [`/api/v2/get/event?key=${key}&format=json`, `/api/getevents?key=${key}&format=json`]) {
      try { const r = await fetch(base + p, { signal: AbortSignal.timeout(15000) }); if (!r.ok) throw new Error(`${r.status}`); d = await r.json(); break; } catch (e) { last = e; } }
    if (!Array.isArray(d)) throw last ?? new Error("bad answer");
    return (d as Record<string, unknown>[]).map(e => {
      const lat = num(e.Latitude), lon = num(e.Longitude); if (!lat || !lon) return null;
      // judged by sub-type + description: the category "accidentsAndIncidents" would make everything a crash
      const head = `${e.EventSubType ?? ""} ${e.Description ?? ""}`;
      let [type, sub] = kind(head); if (type === "HAZARD" && !sub && /roadwork/i.test(String(e.EventType ?? ""))) sub = "HAZARD_ON_ROAD_CONSTRUCTION";
      if (type === "HAZARD" && !sub && /closures/i.test(String(e.EventType ?? "")) && e.IsFullClosure) type = "ROAD_CLOSED";
      return { id: label.slice(0, 2) + (e.ID ?? e.Id ?? `${lat},${lon}`), type, sub, lat, lon, road: String(e.RoadwayName ?? ""), dir: String(e.DirectionOfTravel ?? ""), desc: String(e.Description ?? "").slice(0, 220),
        lanes: String(e.LanesAffected ?? ""), sev: String(e.Severity ?? ""), planned: /roadwork/i.test(String(e.EventType ?? "")) || PLANNED.test(head),
        pub: tm(e.LastUpdated ?? e.Reported ?? e.StartDate) ?? Date.now(), src: label } as Ev;
    }).filter(Boolean) as Ev[];
  };
}
// Ohio OHGO incidents (OHGO_KEY)
async function ohgo(): Promise<Ev[]> {
  const key = Deno.env.get("OHGO_KEY"); if (!key) throw new Error("no key");
  const r = await fetch("https://publicapi.ohgo.com/api/v1/incidents?page-all=true", { headers: { Authorization: "APIKEY " + key }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("ohgo " + r.status);
  const j = await r.json() as { results?: Record<string, unknown>[] };
  return (j.results ?? []).map(e => { const lat = num(e.latitude), lon = num(e.longitude); if (!lat || !lon) return null;
    const head = `${e.category ?? ""} ${e.description ?? ""}`; const [type, sub] = kind(head);
    return { id: "oh" + e.id, type, sub, lat, lon, road: String(e.routeName ?? e.location ?? ""), dir: String(e.direction ?? ""), desc: String(e.description ?? e.location ?? "").slice(0, 220), lanes: String(e.roadStatus ?? ""), sev: "",
      planned: PLANNED.test(head), pub: Date.now(), src: "Ohio OHGO" } as Ev; }).filter(Boolean) as Ev[];
}
// Washington WSDOT highway alerts (WSDOT_KEY)
async function wsdot(): Promise<Ev[]> {
  const key = Deno.env.get("WSDOT_KEY"); if (!key) throw new Error("no key");
  const r = await fetch(`https://wsdot.wa.gov/Traffic/api/HighwayAlerts/HighwayAlertsREST.svc/GetAlertsAsJson?AccessCode=${key}`, { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error("wsdot " + r.status);
  return ((await r.json()) as Record<string, any>[]).map(e => { const L = e.StartRoadwayLocation ?? {}, lat = num(L.Latitude), lon = num(L.Longitude); if (!lat || !lon) return null;
    const head = `${e.EventCategory ?? ""} ${e.HeadlineDescription ?? ""}`; const [type, sub] = kind(head);
    return { id: "wa" + e.AlertID, type, sub, lat, lon, road: String(L.RoadName ?? ""), dir: String(L.Direction ?? ""), desc: String(e.HeadlineDescription ?? "").slice(0, 220), lanes: "", sev: String(e.Priority ?? ""),
      planned: PLANNED.test(head) || /maintenance|construction/i.test(String(e.EventCategory ?? "")), pub: tm(e.LastUpdatedTime ?? e.StartTime) ?? Date.now(), src: "Washington WSDOT" } as Ev; }).filter(Boolean) as Ev[];
}
// ---- free feeds, no key (Dec 2026): Kansas City and other states ----
const UAH = { "User-Agent": "LI-Heat/1.0 (personal traffic map)", Accept: "application/json" };
async function getj(url: string, init: RequestInit = {}, ms = 25000): Promise<any> {
  const r = await fetch(url, { ...init, headers: { ...UAH, ...(init.headers as Record<string, string> ?? {}) }, signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${r.status}`); return await r.json();
}
// first point of a GeoJSON geometry (Point, LineString, MultiPoint, MultiLineString) as [lat, lon]
function first(g: any): [number, number] | null {
  let c = g?.coordinates; while (Array.isArray(c) && Array.isArray(c[0])) c = c[0];
  const lat = num(c?.[1]), lon = num(c?.[0]); return lat && lon ? [lat, lon] : null;
}
// Castle Rock CARS (Kansas incl. KC Scout, Indiana, Minnesota, Massachusetts): public events list
const CARS_SKIP = /^(restriction|device-status|mdss-conditions|traffic-condition)$/;
function cars(st: string, label: string) {
  return async (): Promise<Ev[]> => {
    const d = await getj(`https://${st}.carsprogram.org/carsapi_v1/api/events`, {}, 30000), out: Ev[] = [];
    for (const e of Array.isArray(d) ? d : []) {
      const cat = String(e?.headline?.category ?? ""); if (CARS_SKIP.test(cat) || /ended|inactive|cleared/i.test(String(e?.status ?? ""))) continue;
      const det = (e.details ?? [])[0] ?? {}, loc = (det.locations ?? [])[0] ?? {}, g = loc["primary-location"]?.["geo-location"] ?? {};
      const p: [number, number] | null = num(g.latitude) && num(g.longitude) ? [num(g.latitude)!, num(g.longitude)!] : first(e.geometry); if (!p) continue;
      const desc = String(e.description ?? "").replace(/\s+/g, " ").trim();
      const codes = (det.descriptions ?? []).map((x: any) => `${x?.kind?.category ?? ""} ${x?.kind?.code ?? ""}`).join(" ");
      const head = `${cat} ${e?.headline?.code ?? ""} ${codes} ${desc}`.replace(/_/g, " ");
      let [type, sub] = kind(head); if (cat === "incident" && /crash|collision|accident/i.test(head)) [type, sub] = kind("crash " + desc);
      if (cat === "closure" && type === "HAZARD" && !/lane/i.test(`${e?.headline?.code ?? ""}`)) type = "ROAD_CLOSED";
      const id = String(e["event-id"] ?? `${p[0]},${p[1]}`);
      out.push({ id: "cars" + st + id, type, sub, lat: p[0], lon: p[1], road: String(loc["route-designator"] ?? ""), dir: String(loc["link-direction"] ?? ""),
        desc: desc.slice(0, 220), lanes: "", sev: "", planned: /roadwork|special-event/.test(cat) || (PLANNED.test(head) && !/crash|accident|disabled|stalled/i.test(head)),
        pub: tm(e["update-time"]?.time ?? det["start-time"]?.time) ?? Date.now(), src: /^KCSCOUT/i.test(id) ? "KC Scout" : label });
    }
    return out;
  };
}
// Missouri MoDOT traveler map: closures, crashes and delays (one midpoint per event and direction)
const MO_LAYERS: [number, boolean][] = [[0, true], [1, true], [2, true], [3, true], [4, true], [5, false], [6, false], [7, false], [9, false]];   // [layer, road closed]
async function modot(): Promise<Ev[]> {
  const base = "https://mapping.modot.org/arcgis/rest/services/TravelerInformation/TravelerInformationMod/MapServer";
  const got = await Promise.allSettled(MO_LAYERS.map(([n]) => getj(`${base}/${n}/query?where=1%3D1&outFields=*&f=geojson&outSR=4326`)));
  if (got.every(g => g.status === "rejected")) throw new Error("modot " + String((got[0] as PromiseRejectedResult).reason).slice(0, 40));
  const out: Ev[] = [];
  got.forEach((g, i) => { if (g.status !== "fulfilled") return; const closed = MO_LAYERS[i][1], wz = [2, 3, 7].includes(MO_LAYERS[i][0]);
    for (const f of g.value?.features ?? []) { const p = first(f.geometry), a = f.properties ?? {}; if (!p) continue;
      const desc = [a.TYPE_CODE, a.EXT_COMMENT || [a.BEGIN_DESCRIPTION, a.END_DESCRIPTION].filter(Boolean).join(" to ")].filter(Boolean).join(": ");
      const head = `${a.TYPE_CODE ?? ""} ${a.EXT_COMMENT ?? ""}${wz ? " work zone" : ""}`; let [type, sub] = kind(head);
      if (closed && type !== "ACCIDENT") { type = "ROAD_CLOSED"; sub = ""; }
      out.push({ id: "mo" + (a.DATA_ID ?? `${p[0]},${p[1]}`) + (a.DIRECTION ?? ""), type, sub, lat: p[0], lon: p[1], road: String(a.TRAVELWAY_NAME ?? a.ROUTE ?? ""), dir: String(a.DIRECTION ?? ""),
        desc: (closed && !/clos/i.test(desc) ? "Closed: " + desc : String(desc)).slice(0, 220), lanes: "", sev: String(a.LEVEL_OF_IMPACT_CODE ?? ""), planned: wz || (PLANNED.test(head) && type !== "ACCIDENT"),
        pub: tm(a.START_DATE) ?? Date.now(), src: a.DISTRICT_ABBR === "KC" ? "MoDOT · Kansas City" : "Missouri MoDOT" }); } });
  return out;
}
// Maryland CHART: incidents and closures
async function maryland(): Promise<Ev[]> {
  const d = await getj("https://chartexp1.sha.maryland.gov/CHARTExportClientService/getEventMapDataJSON.do");
  return ((d?.data ?? []) as any[]).map(e => { const lat = num(e.lat), lon = num(e.lon); if (!lat || !lon || e.closed === true) return null;
    const head = `${e.incidentType ?? ""} ${e.name ?? ""} ${e.description ?? ""}`; const [type, sub] = kind(head);
    return { id: "md" + e.id, type, sub, lat, lon, road: "", dir: String(e.direction ?? ""), desc: String(e.description || e.name || "").slice(0, 220), lanes: String(e.lanesStatus ?? ""), sev: "",
      planned: PLANNED.test(head) && type !== "ACCIDENT", pub: tm(e.startDateTime ?? e.createTime) ?? Date.now(), src: "Maryland CHART" } as Ev; }).filter(Boolean) as Ev[];
}
// Alabama ALGO traffic events
async function alabama(): Promise<Ev[]> {
  const d = await getj("https://api.algotraffic.com/v4.0/TrafficEvents");
  return ((Array.isArray(d) ? d : []) as any[]).map(e => { const L = e.startLocation ?? {}, lat = num(L.latitude), lon = num(L.longitude); if (!lat || !lon || e.active === false) return null;
    const head = `${e.type ?? ""} ${e.title ?? ""} ${e.subTitle ?? ""} ${e.description ?? ""}`; let [type, sub] = kind(head); if (e.type === "Crash" && type !== "ACCIDENT") [type, sub] = kind("crash " + head);
    return { id: "al" + e.id, type, sub, lat, lon, road: String(L.displayRouteDesignator ?? ""), dir: String(L.direction ?? ""), desc: String(e.description || e.title || "").slice(0, 220), lanes: "", sev: String(e.severity ?? ""),
      planned: e.type === "Roadwork" || (PLANNED.test(head) && type !== "ACCIDENT"), pub: tm(e.lastUpdatedAt ?? e.start) ?? Date.now(), src: "Alabama ALGO" } as Ev; }).filter(Boolean) as Ev[];
}
// South Carolina 511 roadwork
async function scWork(): Promise<Ev[]> {
  const d = await getj("https://sc.cdn.iteris-atis.com/geojson/icons/metadata/icons.construction.geojson");
  return ((d?.features ?? []) as any[]).map(f => { const p = first(f.geometry), a = f.properties ?? {}; if (!p) return null;
    const desc = String(a.headline || a.location_description || "Roadwork"); const [type, sub] = kind(desc + " roadwork");
    return { id: "sc" + (a.event_id ?? `${p[0]},${p[1]}`), type, sub, lat: p[0], lon: p[1], road: "", dir: "", desc: desc.slice(0, 220), lanes: "", sev: "", planned: true, pub: Date.now(), src: "South Carolina 511" } as Ev; }).filter(Boolean) as Ev[];
}
// WZDx work-zone feeds (the USDOT standard): only zones active right now
function wzdx(url: string, label: string) {
  return async (): Promise<Ev[]> => {
    const d = await getj(url, {}, 30000), now = Date.now(), out: Ev[] = [];
    for (const f of d?.features ?? []) {
      const a = f.properties ?? {}, cd = a.core_details ?? a; if ((cd.event_type ?? "work-zone") !== "work-zone") continue;
      const s = tm(a.start_date), e = tm(a.end_date); if ((s && s > now) || (e && e < now)) continue;
      const p = first(f.geometry); if (!p) continue;
      const road = (cd.road_names ?? []).join(" / "), vi = String(a.vehicle_impact ?? ""), shut = /all-lanes-closed/i.test(vi);
      const what = shut ? "Road closed" : /closed/i.test(vi) ? "Lanes closed" : "";      // the app shows planned work only when it closes something
      out.push({ id: "wz" + label.slice(0, 3) + (f.id ?? a.road_event_id ?? `${p[0]},${p[1]}`), type: shut ? "ROAD_CLOSED" : "HAZARD", sub: shut ? "" : "HAZARD_ON_ROAD_CONSTRUCTION",
        lat: p[0], lon: p[1], road, dir: String(cd.direction ?? ""), desc: [what, String(cd.description || `Work zone${road ? " on " + road : ""}`).replace(/\s+/g, " ")].filter(Boolean).join(": ").slice(0, 220),
        lanes: String(a.vehicle_impact ?? "").replace(/-/g, " "), sev: "", planned: true, pub: tm(cd.update_date ?? a.start_date) ?? now, src: label });
    }
    return out;
  };
}
// work-zone-only feeds: skipped by the 5-minute crash recorder (they never have crashes)
const NOREC = new Set(["SC roadwork", "WZ Iowa", "WZ Kentucky", "WZ Oklahoma", "WZ Arizona", "WZ Mississippi", "WZ North Dakota", "WZ South Dakota",
  "WZ New England", "WZ Austin", "WZ Delaware", "WZ Florida", "WZ Wisconsin", "WZ Washington", "WZ Idaho", "WZ New Jersey"]);
// [name, area it covers (minLon,minLat,maxLon,maxLat), loader]; a source is only asked when the map is looking at its area
const SRC: [string, number[], () => Promise<Ev[]>][] = [
  ["feu-g", [-80, 38.8, -71.7, 45.1], async () => parseFeu(await hub("data/feu-g.xml"))],          // NY + NJ/CT (TRANSCOM)
  ["waze-cifs", [-80, 40.4, -71.7, 45.1], async () => parseCifs(await hub("data/waze/cifs.xml"))],
  ["ny-api", [-80, 40.4, -71.7, 45.1], ibi("https://511ny.org", "NY511_KEY", "511NY")],
  ["Georgia", [-85.7, 30.3, -80.8, 35.1], ibi("https://511ga.org", "GA511_KEY", "Georgia 511")],
  ["Wisconsin", [-92.9, 42.4, -86.2, 47.1], ibi("https://511wi.gov", "WI511_KEY", "Wisconsin 511")],
  ["Utah", [-114.1, 36.9, -109, 42.1], ibi("https://udottraffic.utah.gov", "UT511_KEY", "Utah UDOT")],
  ["Louisiana", [-94.1, 28.9, -88.8, 33.1], ibi("https://511la.org", "LA511_KEY", "Louisiana 511")],
  ["Idaho", [-117.3, 41.9, -111, 49.1], ibi("https://511.idaho.gov", "ID511_KEY", "Idaho 511")],
  ["Alaska", [-180, 51, -129, 72], ibi("https://511.alaska.gov", "AK511_KEY", "Alaska 511")],
  ["Ohio", [-84.9, 38.4, -80.5, 42.4], ohgo],
  ["Washington", [-124.9, 45.5, -116.9, 49.1], wsdot],
  // free, no key
  ["Kansas", [-102.1, 36.9, -94.5, 40.1], cars("ks", "Kansas KanDrive")],          // incl. KC Scout (Kansas City, both sides)
  ["Missouri", [-95.8, 35.9, -89.1, 40.7], modot],
  ["Indiana", [-88.1, 37.7, -84.7, 41.8], cars("in", "Indiana 511")],
  ["Minnesota", [-97.3, 43.4, -89.4, 49.4], cars("mn", "Minnesota 511")],
  ["Massachusetts", [-73.6, 41.2, -69.9, 42.9], cars("ma", "Mass511")],
  ["Maryland", [-79.5, 37.9, -75, 39.8], maryland],
  ["Alabama", [-88.5, 30.1, -84.9, 35.1], alabama],
  ["SC roadwork", [-83.4, 32, -78.5, 35.3], scWork],
  ["WZ Iowa", [-96.7, 40.3, -90.1, 43.6], wzdx("https://iowa-atms.cloud-q-free.com/api/rest/dataprism/wzdx/wzdxfeed", "Iowa DOT work zones")],
  ["WZ Kentucky", [-89.6, 36.4, -81.9, 39.2], wzdx("https://storage.googleapis.com/kytc-its-2020-openrecords/public/feeds/WZDx/kytc_wzdx_v4.1.geojson", "Kentucky KYTC work zones")],
  ["WZ Oklahoma", [-103.1, 33.6, -94.4, 37.1], wzdx("https://oktraffic.org/api/Geojsons/workzones?&access_token=feOPynfHRJ5sdx8tf3IN5yOsGz89TAUuzHsN3V0jo1Fg41LcpoLhIRltaTPmDngD", "Oklahoma DOT work zones")],
  ["WZ Arizona", [-113.4, 32.8, -111, 34.1], wzdx("https://wzdxapi.aztech.org/construction", "Maricopa County work zones")],
  ["WZ Mississippi", [-91.7, 30.1, -88.1, 35.1], wzdx("https://api.mdottraffic.com/prod/v3/data/wzdx", "Mississippi DOT work zones")],
  ["WZ North Dakota", [-104.1, 45.9, -96.5, 49.1], wzdx("https://travelfiles.dot.nd.gov/geojson_nc/wzdx_geojson.json", "North Dakota DOT work zones")],
  ["WZ South Dakota", [-104.1, 42.4, -96.4, 46], wzdx("https://sd.cdn.iteris-atis.com/wzdx/sd_wzdx_v1.geojson", "South Dakota DOT work zones")],
  ["WZ New England", [-73.5, 42.7, -66.9, 47.5], wzdx("https://api.dx.ne-compass.com/wzdx-latest/", "NH/VT/ME work zones")],
  ["WZ Austin", [-98.2, 30, -97.4, 30.6], wzdx("https://data.austintexas.gov/download/d9mm-cjw9", "Austin work zones")],
  ["WZ Delaware", [-75.8, 38.4, -75, 39.9], wzdx("https://wzdx.e-dot.com/del_dot_feed_wzdx_v4.1.geojson", "DelDOT work zones")],
  ["WZ Florida", [-87.7, 24.4, -79.9, 31.1], wzdx("https://api.depot.fdot.gov/wzdx-latest", "FDOT work zones")],
  ["WZ Wisconsin", [-92.9, 42.4, -86.2, 47.1], wzdx("https://511wi.gov/api/wzdx", "Wisconsin work zones")],
  ["WZ Washington", [-124.9, 45.5, -116.9, 49.1], wzdx("https://wzdx.wsdot.wa.gov/api/v4/WorkZoneFeed", "WSDOT work zones")],
  ["WZ Idaho", [-117.3, 41.9, -111, 49.1], wzdx("https://511.idaho.gov/api/wzdx", "Idaho work zones")],
  ["WZ New Jersey", [-75.6, 38.9, -73.8, 41.4], wzdx("https://smartworkzones.njit.edu/nj/wzdx", "NJDOT work zones")],
];
const C: Record<string, { t: number; ev: Ev[]; stat: string }> = {};
const BUSY: Record<string, Promise<{ t: number; ev: Ev[]; stat: string }>> = {};   // requests arriving together share one download + parse
const hit = (a: number[], b: number[]) => a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
function src(n: string, fn: () => Promise<Ev[]>) {
  const c = C[n]; if (c && Date.now() - c.t < (c.stat.startsWith("off: no") ? 600000 : 90000)) return Promise.resolve(c);
  return BUSY[n] ??= src1(n, fn).finally(() => delete BUSY[n]);
}
async function src1(n: string, fn: () => Promise<Ev[]>) {
  const c = C[n];
  try { const ev = await fn(); C[n] = { t: Date.now(), ev, stat: String(ev.length) }; }
  catch (e) { C[n] = { t: Date.now(), ev: c?.ev ?? [], stat: "off: " + String(e).replace(/^Error: /, "").slice(0, 60) }; }   // keep the last good copy
  return C[n];
}
if (typeof Deno !== "undefined" && Deno.serve) Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const u = new URL(req.url), b = (u.searchParams.get("bbox") || "").split(",").map(Number), box = b.length === 4 && b.every(isFinite) ? b : null;   // minLon,minLat,maxLon,maxLat
  // ?record=1 (Supabase Cron, every 5 min): save every crash + police event from every feed into event_log (setup20.sql),
  // the history behind police predictions where there's no city crash data
  let rec = u.searchParams.get("record") === "1";
  if (!rec && req.method === "POST") { try { rec = !!(await req.clone().json())?.record; } catch { /* no body */ } }
  if (rec) {
    const all = await Promise.all(SRC.filter(s => !NOREC.has(s[0])).map(s => src(s[0], s[2])));
    const rows = all.flatMap(g => g.ev).filter(e => (e.type === "ACCIDENT" || e.type === "POLICE") && !e.planned)
      .map(e => ({ id: e.id, type: e.type, lat: e.lat, lon: e.lon, pub: e.pub, road: e.road, src: e.src }));
    const key = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    let saved: unknown = 0;
    try { const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/log_events`, { method: "POST", headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ p_rows: rows }), signal: AbortSignal.timeout(20000) }); saved = r.ok ? await r.json() : "error " + r.status + " " + (await r.text()).slice(0, 120); }
    catch (e) { saved = "error " + String(e).slice(0, 120); }
    console.log("record", rows.length, "events, new:", saved);
    return new Response(JSON.stringify({ seen: rows.length, saved }), { headers: { ...CORS, "Content-Type": "application/json" } });
  }
  const uid = await approvedUid(req); if (!uid) return new Response(JSON.stringify(NOT_APPROVED), { status: 403, headers: { ...CORS, "Content-Type": "application/json" } });
  if ((await offFor(uid)).includes("ny511")) return new Response(JSON.stringify({ ev: [], stat: {}, off: true }), { headers: { ...CORS, "Content-Type": "application/json" } });
  await countUse("ny511", uid);
  const want = SRC.filter(s => !box || hit(s[1], box));
  const got = await Promise.all(want.map(s => src(s[0], s[2])));
  const stat: Record<string, string> = {}, out: Ev[] = [];
  want.forEach((s, i) => stat[s[0]] = got[i].stat);
  const grid = new Map<string, Ev[]>();                              // the same crash from two feeds → keep one (hub events first)
  for (const g of got) for (const e of g.ev) {
    if (box && !(e.lon >= box[0] && e.lon <= box[2] && e.lat >= box[1] && e.lat <= box[3])) continue;
    const gx = Math.floor(e.lon / .002), gy = Math.floor(e.lat / .0015); let dup = false;
    for (let dx = -1; dx <= 1 && !dup; dx++) for (let dy = -1; dy <= 1 && !dup; dy++)
      dup = !!grid.get(`${gx + dx},${gy + dy}`)?.some(o => o.type === e.type && Math.abs(o.lat - e.lat) < .0015 && Math.abs(o.lon - e.lon) < .002);
    if (dup) continue;
    out.push(e); const k = `${gx},${gy}`; (grid.get(k) ?? grid.set(k, []).get(k)!).push(e);
  }
  return new Response(JSON.stringify({ t: Date.now(), stat, ev: out }), { headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "max-age=30" } });
});
