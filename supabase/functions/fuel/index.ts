// LI Heat "fuel" Edge Function: car list + MPG (free, from the EPA's fueleconomy.gov) and gas prices / EV charger
// availability (Google Places API (New), same GOOGLE_PLACES_KEY secret as the "places" function).
// Google lookups are limited to 40 a day / 900 a month (Google's free amount is 1,000), counted in places_usage (setup17.sql).
// Tank size: the EPA doesn't publish it, so it's looked up with Gemini (GEMINI_API_KEY, the same one the camera AI uses).
// Results for the same area are reused for 30 minutes. Deploy: Edge Functions → new function  fuel  → paste → Deploy (keep Verify JWT on).
import { createClient } from "npm:@supabase/supabase-js@2";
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
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const out = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const EPA = "https://www.fueleconomy.gov/ws/rest/vehicle/";
const mem = new Map<string, { t: number; v: unknown }>();
// empty answers (a source was down) are kept only 5 minutes, so the list comes back by itself once the source is up again
const remember = async (k: string, ms: number, f: () => Promise<unknown>) => { const h = mem.get(k); if (h && Date.now() - h.t < (isEmpty(h.v) ? 3e5 : ms)) return h.v;
  const v = await f(); mem.set(k, { t: Date.now(), v }); if (mem.size > 800) mem.delete(mem.keys().next().value!); return v; };
const isEmpty = (v: unknown) => v == null || (Array.isArray(v) && !v.length);
const arr = (x: unknown) => (Array.isArray(x) ? x : x ? [x] : []) as Record<string, string>[];

async function epa(path: string) {
  const r = await fetch(EPA + path, { headers: { Accept: "application/json", "User-Agent": "Mozilla/5.0 (compatible; Scout/1.0; +https://sebas2007.github.io/Cop-tracker/)" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error("fueleconomy.gov " + r.status); return r.json();
}
let epaDownAt = 0, epaFails = 0;                             // fueleconomy.gov failing: use the backup for 10 minutes
const epaUp = () => Date.now() - epaDownAt > 6e5;
// one slow answer among the ~33 years asked at once used to mark the EPA "down" and leave a make with no models: now it takes 4 in a row
async function epaTry(path: string) { if (!epaUp()) throw new Error("fueleconomy.gov down");
  try { const v = await epa(path); epaFails = 0; return v; } catch (e) { if (/ 5\d\d|timed out|abort/i.test(String(e)) && ++epaFails >= 4) { epaDownAt = Date.now(); epaFails = 0; } throw e; } }
async function pool<T>(items: T[], n: number, f: (x: T) => Promise<void>) {     // at most n requests at a time (33 at once got throttled)
  let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await f(items[i++]); }));
}

// ---- backup when fueleconomy.gov is down: car names from the government's NHTSA list (vPIC), MPG and tank from Gemini ----
const VPIC = "https://vpic.nhtsa.dot.gov/api/vehicles/";
async function vpic(path: string) {
  const r = await fetch(VPIC + path + (path.includes("?") ? "&" : "?") + "format=json", { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error("vpic " + r.status); return ((await r.json()).Results ?? []) as Record<string, any>[];
}
// the brands people actually drive in the US (vPIC also lists trailer and kit makers by the thousand)
const BRANDS = ["Acura","Alfa Romeo","Aston Martin","Audi","Bentley","BMW","Buick","Cadillac","Chevrolet","Chrysler","Dodge","Ferrari","Fiat","Fisker","Ford","Genesis","GMC","Honda","Hummer","Hyundai","Infiniti","Jaguar","Jeep","Kia","Lamborghini","Land Rover","Lexus","Lincoln","Lotus","Lucid","Maserati","Mazda","McLaren","Mercedes-Benz","Mercury","Mini","Mitsubishi","Nissan","Plymouth","Polestar","Pontiac","Porsche","Ram","Rivian","Rolls-Royce","Saab","Saturn","Scion","Smart","Subaru","Suzuki","Tesla","Toyota","Volkswagen","Volvo"];
async function backupModels(make: string) {
  const now = new Date().getFullYear(), by = new Map<string, number[]>(), end = Date.now() + 20000;
  const years = Array.from({ length: now + 2 - 1995 }, (_, i) => now + 1 - i);
  await pool(years, 6, async y => { if (Date.now() > end) return;
    try { for (const x of await vpic(`GetModelsForMakeYear/make/${encodeURIComponent(make)}/modelyear/${y}`)) {
      const m = String(x.Model_Name ?? "").trim(); if (!m) continue; if (!by.has(m)) by.set(m, []); if (!by.get(m)!.includes(y)) by.get(m)!.push(y); } } catch { /* skip */ } });
  if (!by.size) {                                     // still nothing: every model the maker ever had, in one request (years unknown: all offered)
    try { for (const x of await vpic(`GetModelsForMake/${encodeURIComponent(make)}`)) { const m = String(x.Model_Name ?? "").trim(); if (m && !by.has(m)) by.set(m, years.slice()); } } catch { /* nothing */ }
  }
  return [...by.entries()].map(([m, ys]) => ({ m, ys: ys.sort((p, q) => q - p) })).sort((p, q) => p.m.localeCompare(q.m));
}
async function geminiCar(year: number, make: string, model: string) {         // MPG, fuel, EV range and tank for one car, when the EPA list is down
  const key = Deno.env.get("GEMINI_API_KEY"); if (!key) return null;
  const car = `${year} ${make} ${model}`.replace(/[^\w .,/()+-]/g, "").slice(0, 120);
  const end = Date.now() + 22000;                     // the whole lookup: at most ~22 s (the app waits 30)
  for (const m of [...new Set([Deno.env.get("GEMINI_MODEL"), "gemini-3.6-flash", "gemini-flash-latest", "gemini-flash-lite-latest", "gemini-2.5-flash", "gemini-2.5-flash-lite"].filter(Boolean))]) {
    const left = end - Date.now(); if (left < 2000) break;
    let r: Response;
    try { r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { method: "POST", signal: AbortSignal.timeout(Math.min(18000, left)),
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ parts: [{ text: `EPA fuel economy for the most common US version of the ${car}: city, highway and combined MPG (for an electric car: MPGe, its EPA range in miles and kWh per 100 miles), the fuel it takes (Regular Gasoline, Premium Gasoline, Diesel, Electricity), and its fuel tank size in US gallons. Answer only with JSON.` }] }],
        generationConfig: { temperature: 0, maxOutputTokens: 1024, responseMimeType: "application/json",
          responseSchema: { type: "OBJECT", properties: { city: { type: "NUMBER" }, hwy: { type: "NUMBER" }, comb: { type: "NUMBER" }, fuel: { type: "STRING" }, ev: { type: "BOOLEAN" },
            range: { type: "NUMBER" }, kwh100: { type: "NUMBER" }, tank: { type: "NUMBER" }, vclass: { type: "STRING" } }, required: ["comb", "fuel", "ev"] } } }) }); }
    catch (e) { console.log("car gemini", m, String(e)); continue; }        // too slow: the next model
    if (!r.ok) { console.log("car gemini", m, r.status); continue; }
    const t = (await r.json()).candidates?.[0]?.content?.parts?.map((x: { text?: string }) => x.text ?? "").join("") ?? "";
    try { const j = JSON.parse(t.match(/\{[\s\S]*\}/)?.[0] ?? "{}"); if (num(j.comb)) return j; } catch { /* next model */ }
  }
  return null;
}
// ---- end backup ----
const num = (v: unknown) => { const n = Number(v); return isFinite(n) && n > 0 ? n : null; };

async function stations(kind: string, lat: number, lon: number, poly: string, key: string, take: () => Promise<number>) {
  const ev = kind === "ev", type = ev ? "electric_vehicle_charging_station" : "gas_station";
  const mask = "places.id,places.displayName,places.location,places.shortFormattedAddress," + (ev ? "places.evChargeOptions" : "places.fuelOptions");
  if (!(await take())) return { limit: true };
  const H = { "X-Goog-Api-Key": key, "X-Goog-FieldMask": mask, "Content-Type": "application/json" };
  const r = poly
    ? await fetch("https://places.googleapis.com/v1/places:searchText", { method: "POST", headers: H, signal: AbortSignal.timeout(9000),
        body: JSON.stringify({ textQuery: ev ? "EV charging station" : "gas station", includedType: type, strictTypeFiltering: true, pageSize: 20, searchAlongRouteParameters: { polyline: { encodedPolyline: poly } } }) })
    : await fetch("https://places.googleapis.com/v1/places:searchNearby", { method: "POST", headers: H, signal: AbortSignal.timeout(9000),
        body: JSON.stringify({ includedTypes: [type], maxResultCount: 20, rankPreference: "DISTANCE", locationRestriction: { circle: { center: { latitude: lat, longitude: lon }, radius: 9000 } } }) });
  if (!r.ok) { console.log("google", r.status, (await r.text()).slice(0, 300)); return { error: "google " + r.status }; }
  const G: Record<string, string> = { REGULAR_UNLEADED: "regular", MIDGRADE: "midgrade", PREMIUM: "premium", DIESEL: "diesel", E85: "e85", E80: "e85" };
  const list = ((await r.json()).places ?? []).map((p: Record<string, any>) => {
    const prices: Record<string, { p: number; t: string }> = {};
    for (const f of p.fuelOptions?.fuelPrices ?? []) { const g = G[f.type]; const v = Number(f.price?.units ?? 0) + Number(f.price?.nanos ?? 0) / 1e9; if (g && v > 0.5 && v < 15) prices[g] = { p: Math.round(v * 1000) / 1000, t: f.updateTime ?? "" }; }
    const c = p.evChargeOptions;
    return { id: p.id, name: p.displayName?.text ?? "", lat: p.location?.latitude, lon: p.location?.longitude, addr: p.shortFormattedAddress ?? "", prices,
      ev: c ? { n: c.connectorCount ?? 0, plugs: (c.connectorAggregation ?? []).map((a: Record<string, any>) => ({ type: String(a.type ?? "").replace("EV_CONNECTOR_TYPE_", ""), kw: a.maxChargeRateKw ?? null,
        count: a.count ?? 0, free: a.availableCount ?? null, broken: a.outOfServiceCount ?? null, t: a.availabilityLastUpdateTime ?? "" })) } : null };
  }).filter((s: { lat: number }) => isFinite(s.lat));
  if (ev && list.length) { try { await evExtras(list); } catch (e) { console.log("nrel", String(e).slice(0, 200)); } }
  return { list };
}

/* EV chargers: price, network and fast/Level 2 counts from the US DOE station list (NREL AFDC, free; NREL_KEY secret, else the
   public demo key). Google has the live plug availability but no prices. Matched to Google's stations by position (~120 m). */
const PRICE_EST: [RegExp, number][] = [[/tesla/i, .45], [/electrify america/i, .56], [/evgo/i, .52], [/ionna/i, .5], [/blink/i, .49], [/chargepoint/i, .35], [/shell recharge|volta/i, .45], [/francis/i, .48]];
function evPrice(txt: string): { kwh?: number; hr?: number; min?: number; free?: boolean } {
  const t = (txt || "").replace(/,/g, "");
  if (/\bfree\b/i.test(t) && !/\$\s?\d/.test(t)) return { free: true };
  let m = t.match(/\$\s?(\d+(?:\.\d+)?)\s*(?:\/|per)\s*kwh/i) || t.match(/(\d?\.\d+)\s*(?:\/|per)\s*kwh/i); if (m) { const v = +m[1]; if (v > .03 && v < 2) return { kwh: v }; }
  m = t.match(/\$\s?(\d+(?:\.\d+)?)\s*(?:\/|per)\s*(?:hr|hour)/i); if (m) return { hr: +m[1] };
  m = t.match(/\$\s?(\d+(?:\.\d+)?)\s*(?:\/|per)\s*min/i); if (m) return { min: +m[1] };
  return {};
}
async function evExtras(list: Record<string, any>[]) {
  const la = list.reduce((a, s) => a + s.lat, 0) / list.length, lo = list.reduce((a, s) => a + s.lon, 0) / list.length;
  const mi = (a: number, b: number, c: number, d: number) => Math.hypot((a - c) * 69, (b - d) * 69 * Math.cos(a * Math.PI / 180));
  const rad = Math.min(60, Math.max(3, Math.max(...list.map(s => mi(la, lo, s.lat, s.lon))) + 1));
  const key = Deno.env.get("NREL_KEY") || "DEMO_KEY";
  const ck = `nrel:${la.toFixed(2)},${lo.toFixed(2)},${Math.round(rad)}`;
  const rows = await remember(ck, 6 * 3600e3, async () => {
    const u = `https://developer.nlr.gov/api/alt-fuel-stations/v1/nearest.json?api_key=${key}&fuel_type=ELEC&status=E&latitude=${la.toFixed(5)}&longitude=${lo.toFixed(5)}&radius=${rad.toFixed(1)}&limit=200`;
    const r = await fetch(u, { signal: AbortSignal.timeout(8000) }); if (!r.ok) { console.log("nrel", r.status); return []; }
    return ((await r.json()).fuel_stations ?? []).map((x: Record<string, any>) => ({ lat: x.latitude, lon: x.longitude, name: x.station_name ?? "", net: x.ev_network ?? "",
      cost: String(x.ev_pricing ?? "").slice(0, 140), dc: x.ev_dc_fast_num ?? 0, l2: x.ev_level2_evse_num ?? 0, hours: String(x.access_days_time ?? "").slice(0, 60) }));
  }) as Record<string, any>[];
  for (const s of list) {
    let best: Record<string, any> | null = null, bd = 1e9;
    for (const x of rows) { const d = mi(s.lat, s.lon, x.lat, x.lon) * 1609; if (d < bd) { bd = d; best = x; } }
    const net = best && bd < 150 ? String(best.net || "") : "";
    const p: { kwh?: number; hr?: number; min?: number; free?: boolean } = best && bd < 150 ? evPrice(best.cost) : {};
    let est = false;
    if (p.kwh == null && p.hr == null && p.min == null && !p.free) { const hit = PRICE_EST.find(([re]) => re.test(s.name + " " + net)); if (hit) { p.kwh = hit[1]; est = true; } }
    s.evx = { net: net.replace(/_/g, " "), cost: best && bd < 150 ? best.cost : "", ...p, est, dc: best && bd < 150 ? best.dc : null, l2: best && bd < 150 ? best.l2 : null,
      hours: best && bd < 150 ? best.hours : "" };
  }
}

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let b: Record<string, any>; try { b = await req.json(); } catch { return out({ error: "bad request" }, 400); }
  try {
    if (b.op === "menu") {                      // year list, makes for a year, models, versions (trim / engine)
      const p = String(b.path ?? "");
      if (!/^(year|make\?year=\d{4}|model\?year=\d{4}&make=[\w%.+\- ]{1,40}|options\?year=\d{4}&make=[\w%.+\- ]{1,40}&model=[\w%.+\-/() ]{1,80})$/.test(p)) return out({ error: "bad menu" }, 400);
      let items: unknown = [];
      try { items = await remember("m:" + p, 864e5, async () => arr((await epaTry("menu/" + p.replace(/ /g, "%20")) as any)?.menuItem).map(x => ({ t: x.text, v: x.value }))); } catch { items = []; }
      if (isEmpty(items)) {                       // fueleconomy.gov down: one version, worked out by the backup
        const o = p.match(/^options\?year=(\d{4})&make=(.+?)&model=(.+)$/);
        if (o) items = [{ t: "Standard (from a backup list)", v: `g:${o[1]}|${decodeURIComponent(o[2])}|${decodeURIComponent(o[3])}`.slice(0, 160) }];
        else if (/^make\?year=/.test(p)) items = BRANDS.map(m => ({ t: m, v: m }));
      }
      return out({ items });
    }
    if (b.op === "makes") {                     // every car maker in the EPA list, 1995 → next model year (brands that stopped, like Scion or Saturn, too)
      const makes = await remember("makes", 864e5, async () => { const set = new Set<string>(), now = new Date().getFullYear();
        if (epaUp()) await Promise.all(Array.from({ length: now + 2 - 1995 }, (_, i) => 1995 + i).map(async y => { try { for (const x of arr((await epaTry("menu/make?year=" + y) as any)?.menuItem)) set.add(String(x.value)); } catch { /* not published yet */ } }));
        if (!set.size) BRANDS.forEach(b => set.add(b));       // fueleconomy.gov down: the usual US brands
        return [...set].sort((a, b) => a.localeCompare(b)); });
      return out({ makes });
    }
    if (b.op === "models") {                    // every model a maker sold since 1995, with the years it was sold (so you pick the model first)
      const mk = String(b.make ?? ""); if (!/^[\w%.+\- ]{1,40}$/.test(mk)) return out({ error: "bad make" }, 400);
      const models = await remember("ms:" + mk, 864e5, async () => {
        const now = new Date().getFullYear(), years = Array.from({ length: now + 2 - 1995 }, (_, i) => now + 1 - i), by = new Map<string, number[]>();
        let ok = 0;
        if (epaUp()) await pool(years, 8, async y => { try { const items = arr((await epaTry(`menu/model?year=${y}&make=${encodeURIComponent(mk)}`) as any)?.menuItem); ok++;
          for (const x of items) { const k = String(x.value); if (!by.has(k)) by.set(k, []); by.get(k)!.push(y); } } catch { /* that year not published yet */ } });
        if (!by.size || ok < years.length / 2) {                 // fueleconomy.gov down or answering only part: add the NHTSA list
          for (const { m, ys } of await backupModels(mk)) if (!by.has(m)) by.set(m, ys);
        }
        return [...by.entries()].map(([m, ys]) => ({ m, ys: ys.sort((p, q) => q - p) })).sort((p, q) => p.m.localeCompare(q.m));
      });
      return out({ models });
    }
    if (b.op === "vehicle" && /^g:\d{4}\|/.test(String(b.id ?? ""))) {    // a car from the backup list: MPG and tank from Gemini
      const uid = await approvedUid(req); if (!uid) return out(NOT_APPROVED, 403);
      const [y, mk, md] = String(b.id).slice(2).split("|"); if (!mk || !md) return out({ error: "bad id" }, 400);
      const v = await remember("g:" + b.id, 30 * 864e5, async () => { const j = await geminiCar(+y, mk, md); if (!j) return null;
        const ev = !!j.ev || /electric/i.test(j.fuel || "");
        return { id: String(b.id), year: +y, make: mk, model: md, city: num(j.city), hwy: num(j.hwy), comb: num(j.comb), fuel: ev ? "Electricity" : String(j.fuel || "Regular Gasoline"),
          ev, phev: false, range: num(j.range), kwh100: num(j.kwh100), vclass: String(j.vclass || ""), tank: num(j.tank), est: true }; });
      if (v) return out(v);
      // the AI couldn't answer either: still let the car be added, with typical numbers you can fix later (marked rough)
      return out({ id: String(b.id), year: +y, make: mk, model: md, city: 24, hwy: 31, comb: 27, fuel: "Regular Gasoline", ev: false, phev: false,
        range: null, kwh100: null, vclass: "", tank: 14, est: true, rough: true });
    }
    if (b.op === "vehicle") {                   // MPG etc. for one exact version
      const id = String(b.id ?? ""); if (!/^\d{1,7}$/.test(id)) return out({ error: "bad id" }, 400);
      const v = await remember("v:" + id, 864e5, async () => { const x = await epaTry(id) as Record<string, string>;
        const ev = x.atvType === "EV" || x.fuelType1 === "Electricity";
        return { id, year: +x.year, make: x.make, model: x.model, city: num(x.city08), hwy: num(x.highway08), comb: num(x.comb08), fuel: ev ? "Electricity" : x.fuelType1 || x.fuelType || "Regular Gasoline",
          ev, phev: x.atvType === "Plug-in Hybrid", range: num(x.range) ?? num(x.rangeA), kwh100: num(x.combE), vclass: x.VClass ?? "" }; });
      return out(v);
    }
    if (b.op === "chargers") {                  // the search's "EV charging": the DOE list through Scout's own key (free; cached 6 h per ~2 km)
      const uid = await approvedUid(req); if (!uid) return out(NOT_APPROVED, 403);
      const lat = Number(b.lat), lon = Number(b.lon); if (!isFinite(lat) || !isFinite(lon)) return out({ error: "bad request" }, 400);
      const key = Deno.env.get("NREL_KEY") || "DEMO_KEY", ck = `chg2:${lat.toFixed(2)},${lon.toFixed(2)}`;
      const row = (x: Record<string, any>) => ({ id: x.id, station_name: x.station_name, latitude: x.latitude, longitude: x.longitude, ev_network: x.ev_network,
        ev_pricing: String(x.ev_pricing ?? "").slice(0, 140), ev_dc_fast_num: x.ev_dc_fast_num, ev_level2_evse_num: x.ev_level2_evse_num, street_address: x.street_address, city: x.city,
        ev_connector_types: x.ev_connector_types ?? [], access_days_time: String(x.access_days_time ?? "").slice(0, 80), access_detail_code: x.access_detail_code ?? "",
        restricted_access: !!x.restricted_access, facility_type: x.facility_type ?? "", date_last_confirmed: x.date_last_confirmed ?? "", cards_accepted: x.cards_accepted ?? "",
        status_code: x.status_code ?? "", ev_dc_fast_kw: x.ev_dc_fast_power_output ?? null });
      const list = await remember(ck, 6 * 3600e3, async () => {
        const base = `https://developer.nlr.gov/api/alt-fuel-stations/v1/nearest.json?api_key=${key}&fuel_type=ELEC&status=E,T&access=public&latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}`;
        const get = async (q: string) => { const r = await fetch(base + q, { signal: AbortSignal.timeout(8000) }); if (!r.ok) { console.log("nrel chargers", r.status); return []; } return (await r.json()).fuel_stations ?? []; };
        // everything within 25 mi, plus fast chargers out to 60 mi (there are few of them, and an EV driver will go farther for one)
        const [near, fast] = await Promise.all([get("&radius=25&limit=120"), get("&radius=60&limit=60&ev_charging_level=dc_fast").catch(() => [])]);
        const seen = new Set<number>(), outL: Record<string, any>[] = [];
        for (const x of [...near, ...fast]) { if (seen.has(x.id)) continue; seen.add(x.id); outL.push(row(x)); }
        return outL;
      });
      // Open Charge Map (optional, free key OCM_KEY): working / not working, and drivers' check-ins ("charged fine", "failed")
      let ocm: Record<string, any>[] = [];
      const okey = Deno.env.get("OCM_KEY");
      if (okey) {
        ocm = await remember(`ocm:${lat.toFixed(2)},${lon.toFixed(2)}`, 3 * 3600e3, async () => {
          try {
            const r = await fetch(`https://api.openchargemap.io/v3/poi/?output=json&latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&distance=30&distanceunit=Miles&maxresults=150&includecomments=true&verbose=true&compact=false&key=${okey}`,
              { headers: { "User-Agent": "Scout/1.0" }, signal: AbortSignal.timeout(9000) });
            if (!r.ok) { console.log("ocm", r.status); return []; }
            return ((await r.json()) ?? []).map((p: Record<string, any>) => {
              const cm = (p.UserComments ?? []).filter((c: Record<string, any>) => c.CheckinStatusType).slice(0, 5)
                .map((c: Record<string, any>) => ({ ok: !!c.CheckinStatusType?.IsPositive, at: c.DateCreated ?? "" }));
              return { lat: p.AddressInfo?.Latitude, lon: p.AddressInfo?.Longitude, name: p.AddressInfo?.Title ?? "", op: p.OperatorInfo?.Title ?? "",
                working: p.StatusType ? !!p.StatusType.IsOperational : null, status: p.StatusType?.Title ?? "", upd: p.DateLastStatusUpdate ?? "", cost: String(p.UsageCost ?? "").slice(0, 100),
                plugs: (p.Connections ?? []).map((c: Record<string, any>) => ({ t: c.ConnectionType?.Title ?? "", kw: c.PowerKW ?? null, n: c.Quantity ?? 1, ok: c.StatusType ? !!c.StatusType.IsOperational : null })).slice(0, 8),
                checks: cm, addr: [p.AddressInfo?.AddressLine1, p.AddressInfo?.Town].filter(Boolean).join(", ") };
            }).filter((x: { lat: number }) => isFinite(x.lat));
          } catch (e) { console.log("ocm", String(e).slice(0, 120)); return []; }
        }) as Record<string, any>[];
      }
      return out({ fuel_stations: list, ocm });
    }
    if (b.op === "tank" || b.op === "stations") {
      const uid = await approvedUid(req); if (!uid) return out(NOT_APPROVED, 403);
      const kind = b.op === "tank" ? "gemini" : "google";                 // tank size asks Gemini; station prices ask Google
      if ((await offFor(uid)).includes(kind)) return out(b.op === "tank" ? { gallons: null, off: true } : { setup: false, off: true });
      await countUse(kind, uid);
    }
    if (b.op === "tank") {                      // fuel tank size in gallons for one exact car
      const key = Deno.env.get("GEMINI_API_KEY"); if (!key) return out({ setup: false });
      const car = [b.year, b.make, b.model, b.opt].map(x => String(x ?? "").replace(/[^\w .,/()+-]/g, "").slice(0, 80)).join(" ").trim();
      if (car.length < 6) return out({ error: "bad request" }, 400);
      const v = await remember("t:" + car.toLowerCase(), 30 * 864e5, async () => {
        const end = Date.now() + 22000;
        for (const m of [...new Set([Deno.env.get("GEMINI_MODEL"), "gemini-3.6-flash", "gemini-flash-latest", "gemini-flash-lite-latest", "gemini-2.5-flash", "gemini-2.5-flash-lite"].filter(Boolean))]) {
          const left = end - Date.now(); if (left < 2000) break;
          let r: Response;
          try { r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { method: "POST", signal: AbortSignal.timeout(Math.min(18000, left)),
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: JSON.stringify({ contents: [{ parts: [{ text: `What is the factory fuel tank capacity, in US gallons, of this exact US-market car: ${car}? If trims differ, give the one that matches this engine/drivetrain. Answer only with JSON.` }] }],
              generationConfig: { temperature: 0, maxOutputTokens: 1024, responseMimeType: "application/json",
                responseSchema: { type: "OBJECT", properties: { gallons: { type: "NUMBER" }, sure: { type: "BOOLEAN" } }, required: ["gallons", "sure"] } } }) }); }
          catch (e) { console.log("tank", m, String(e)); continue; }
          if (!r.ok) { console.log("tank", m, r.status); continue; }
          const t = (await r.json()).candidates?.[0]?.content?.parts?.map((x: { text?: string }) => x.text ?? "").join("") ?? "";
          try { const j = JSON.parse(t.match(/\{[\s\S]*\}/)?.[0] ?? "{}"); const g = Number(j.gallons); if (g >= 4 && g <= 45) return { gallons: Math.round(g * 10) / 10, sure: !!j.sure }; } catch { /* try next */ }
        }
        return { gallons: null };
      });
      return out(v);
    }
    if (b.op === "stations") {
      const key = Deno.env.get("GOOGLE_PLACES_KEY"); if (!key) return out({ setup: false });
      const lat = Number(b.lat), lon = Number(b.lon), poly = typeof b.poly === "string" ? b.poly.slice(0, 12000) : "", kind = b.kind === "ev" ? "ev" : "gas";
      if (!poly && (!isFinite(lat) || !isFinite(lon))) return out({ error: "bad request" }, 400);
      const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
      const take = async () => { const { data, error } = await db.rpc("places_take", { p_kind: "fuel", p_n: 1, p_day: 40, p_month: 900 }); if (error) console.log(error.message); return Number(data) || 0; };
      const ck = kind + ":" + (poly ? "r" + poly.length + poly.slice(0, 40) + poly.slice(-40) : lat.toFixed(2) + "," + lon.toFixed(2));
      const h = mem.get(ck); if (h && Date.now() - h.t < 18e5) return out(h.v);
      const v = await stations(kind, lat, lon, poly, key, take) as Record<string, unknown>;
      if (v.list) mem.set(ck, { t: Date.now(), v }); return out(v);
    }
    return out({ error: "unknown op" }, 400);
  } catch (e) { console.log("fuel error", String(e)); return out({ error: String(e).slice(0, 120) }, 502); }
});
