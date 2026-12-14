// LI Heat "ny511" Edge Function: live 511 police activity, crashes, disabled vehicles, closures and roadwork for the map.
// New York (hub login) plus any state whose 511 key is in Supabase secrets:
//   GA511_KEY, WI511_KEY, UT511_KEY, LA511_KEY, ID511_KEY, AK511_KEY, OHGO_KEY, WSDOT_KEY (same keys as the GitHub secrets)
// Sources (any that are set up are used, merged, duplicates dropped):
//   1. NYSDOT CARS data hub (Castle Rock): data/feu-g.xml (all events) + data/waze/cifs.xml (Waze closure/incident feed)
//      → Supabase secrets NY511_USER and NY511_PASS (the same hub login as the GitHub secrets)
//   2. 511ny.org developer API → Supabase secret NY511_KEY (optional)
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
    const all = await Promise.all(SRC.map(s => src(s[0], s[2])));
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
