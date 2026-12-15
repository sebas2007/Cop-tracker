// LI Heat "fuel" Edge Function: car list + MPG (free, from the EPA's fueleconomy.gov) and gas prices / EV charger
// availability (Google Places API (New), same GOOGLE_PLACES_KEY secret as the "places" function).
// Google lookups are limited to 40 a day / 900 a month (Google's free amount is 1,000), counted in places_usage (setup17.sql).
// Tank size: the EPA doesn't publish it, so it's looked up with Gemini (GEMINI_API_KEY, the same one the camera AI uses).
// Car list: read from our own saved copy (table epa_cars, setup41.sql, refreshed every 30 days by .github/workflows/cars.yml),
// so adding a car works even when fueleconomy.gov is down. Only while that table is still empty does it ask the EPA live.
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
const remember = async (k: string, ms: number, f: () => Promise<unknown>) => { const h = mem.get(k); if (h && Date.now() - h.t < ms) return h.v;
  const v = await f(); mem.set(k, { t: Date.now(), v }); if (mem.size > 800) mem.delete(mem.keys().next().value!); return v; };
const arr = (x: unknown) => (Array.isArray(x) ? x : x ? [x] : []) as Record<string, string>[];

async function epa(path: string) {                // live EPA (only while the saved list is empty); one quiet retry if it hiccups
  for (let i = 0; ; i++) {
    let st = 0;
    try { const r = await fetch(EPA + path, { headers: { Accept: "application/json", "User-Agent": "LI-Heat/1.0" }, signal: AbortSignal.timeout(8000) });
      if (r.ok) return r.json(); st = r.status; await r.body?.cancel(); } catch { st = 0; }
    if (i >= 1 || (st && st < 500 && st !== 429)) throw new Error("fueleconomy.gov " + (st || "no answer"));
    await new Promise(f => setTimeout(f, 700));
  }
}
async function eachYear(ys: number[], f: (y: number) => Promise<void>) {   // 6 at a time, so the EPA site isn't hit with 30+ requests at once
  let fails = 0; const q = [...ys];
  await Promise.all(Array.from({ length: 6 }, async () => { for (let y; (y = q.shift()) !== undefined;) { try { await f(y); } catch { fails++; } } }));
  return fails;
}
// ---- saved car list (setup41.sql): null = not filled yet, so ask the EPA live ----
const CDB = () => createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
async function savedList(what: string, year?: number, make?: string, model?: string): Promise<any[] | null> {
  try { const { data, error } = await CDB().rpc("epa_list", { p_what: what, p_year: year ?? null, p_make: make ?? null, p_model: model ?? null });
    if (error) { console.log("saved list", error.message); return null; } return Array.isArray(data) ? data : null; } catch { return null; }
}
async function savedCar(id: string) {
  try { const { data } = await CDB().from("epa_cars").select("*").eq("id", +id).maybeSingle(); if (!data) return null;
    return { id, year: data.year, make: data.make, model: data.model, city: data.city, hwy: data.hwy, comb: data.comb, fuel: data.fuel, ev: data.ev, phev: data.phev,
      range: data.range, kwh100: data.kwh100, vclass: data.vclass }; } catch { return null; }
}
const DOWN = "The EPA's car list (fueleconomy.gov) isn't answering right now, and Scout's saved copy isn't filled yet. Try again in a little while.";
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
  return { list };
}

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  let b: Record<string, any>; try { b = await req.json(); } catch { return out({ error: "bad request" }, 400); }
  try {
    if (b.op === "menu") {                      // year list, makes for a year, models, versions (trim / engine)
      const p = String(b.path ?? "");
      if (!/^(year|make\?year=\d{4}|model\?year=\d{4}&make=[\w%.+\- ]{1,40}|options\?year=\d{4}&make=[\w%.+\- ]{1,40}&model=[\w%.+\-/() ]{1,80})$/.test(p)) return out({ error: "bad menu" }, 400);
      const items = await remember("m:" + p, 864e5, async () => {
        const q = new URLSearchParams(p.split("?")[1] ?? ""), y = +(q.get("year") ?? 0), mk = q.get("make") ?? "", md = q.get("model") ?? "";
        const sv = p === "year" ? await savedList("years") : p.startsWith("make?") ? await savedList("makes_year", y) : p.startsWith("model?") ? await savedList("models_year", y, mk) : await savedList("options", y, mk, md);
        if (sv) return sv.map((x: any) => typeof x === "object" ? x : { t: String(x), v: String(x) });
        return arr((await epa("menu/" + p.replace(/ /g, "%20")) as any)?.menuItem).map(x => ({ t: x.text, v: x.value })); });
      return out({ items });
    }
    if (b.op === "makes") {                     // every car maker in the EPA list, 1995 → next model year (brands that stopped, like Scion or Saturn, too)
      const makes = await remember("makes", 864e5, async () => { const sv = await savedList("makes"); if (sv) return sv;
        const set = new Set<string>(), now = new Date().getFullYear(), ys = Array.from({ length: now + 2 - 1995 }, (_, i) => 1995 + i);
        const fails = await eachYear(ys, async y => { for (const x of arr((await epa("menu/make?year=" + y) as any)?.menuItem)) set.add(String(x.value)); });
        if (!set.size || fails > 3) throw new Error("fueleconomy.gov down");    // next year not published yet is normal; more misses = site down (don't keep a half list)
        return [...set].sort((a, b) => a.localeCompare(b)); });
      return out({ makes });
    }
    if (b.op === "models") {                    // every model a maker sold since 1995, with the years it was sold (so you pick the model first)
      const mk = String(b.make ?? ""); if (!/^[\w%.+\- ]{1,40}$/.test(mk)) return out({ error: "bad make" }, 400);
      const models = await remember("ms:" + mk, 864e5, async () => { const sv = await savedList("models", undefined, mk); if (sv) return sv;
        const now = new Date().getFullYear(), years = Array.from({ length: now + 2 - 1995 }, (_, i) => now + 1 - i), by = new Map<string, number[]>();
        const fails = await eachYear(years, async y => { for (const x of arr((await epa(`menu/model?year=${y}&make=${encodeURIComponent(mk)}`) as any)?.menuItem)) {
          const k = String(x.value); if (!by.has(k)) by.set(k, []); by.get(k)!.push(y); } });
        if (!by.size && fails > 3) throw new Error("fueleconomy.gov down");     // nothing came back: don't keep an empty list
        return [...by.entries()].map(([m, ys]) => ({ m, ys: ys.sort((p, q) => q - p) })).sort((p, q) => p.m.localeCompare(q.m));
      });
      return out({ models });
    }
    if (b.op === "vehicle") {                   // MPG etc. for one exact version
      const id = String(b.id ?? ""); if (!/^\d{1,7}$/.test(id)) return out({ error: "bad id" }, 400);
      const v = await remember("v:" + id, 864e5, async () => { const sv = await savedCar(id); if (sv) return sv; const x = await epa(id) as Record<string, string>;
        const ev = x.atvType === "EV" || x.fuelType1 === "Electricity";
        return { id, year: +x.year, make: x.make, model: x.model, city: num(x.city08), hwy: num(x.highway08), comb: num(x.comb08), fuel: ev ? "Electricity" : x.fuelType1 || x.fuelType || "Regular Gasoline",
          ev, phev: x.atvType === "Plug-in Hybrid", range: num(x.range) ?? num(x.rangeA), kwh100: num(x.combE), vclass: x.VClass ?? "" }; });
      return out(v);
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
        for (const m of [...new Set([Deno.env.get("GEMINI_MODEL"), "gemini-2.5-flash", "gemini-2.5-flash-lite"].filter(Boolean))]) {
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, { method: "POST", signal: AbortSignal.timeout(15000),
            headers: { "Content-Type": "application/json", "x-goog-api-key": key },
            body: JSON.stringify({ contents: [{ parts: [{ text: `What is the factory fuel tank capacity, in US gallons, of this exact US-market car: ${car}? If trims differ, give the one that matches this engine/drivetrain. Answer only with JSON.` }] }],
              generationConfig: { temperature: 0, maxOutputTokens: 1024, responseMimeType: "application/json",
                responseSchema: { type: "OBJECT", properties: { gallons: { type: "NUMBER" }, sure: { type: "BOOLEAN" } }, required: ["gallons", "sure"] } } }) });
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
  } catch (e) { console.log("fuel error", String(e));
    return /fueleconomy\.gov/.test(String(e)) ? out({ error: DOWN, down: true }, 503) : out({ error: String(e).slice(0, 120) }, 502); }
});
