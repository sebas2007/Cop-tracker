// LI Heat "places" Edge Function: Google rating, reviews and photos for a place you tapped in search.
// Uses Google Places API (New). The key lives only in Supabase → Edge Functions → Secrets as  GOOGLE_PLACES_KEY .
// Stays inside Google's free monthly amounts: at most 30 places a day / 900 a month, and 60 photos a day / 900 a month
// (counted in the places_usage table from setup17.sql). Past that it just says "limit reached" instead of costing money.
// Deploy: Supabase → Edge Functions → Deploy new function → name it  places  → paste this file → Deploy (keep "Verify JWT" ON).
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
const G = "https://places.googleapis.com/v1/";
const DETAILS = "id,displayName,formattedAddress,rating,userRatingCount,reviews,photos,googleMapsUri,priceLevel,currentOpeningHours.openNow,regularOpeningHours.weekdayDescriptions,nationalPhoneNumber,websiteUri,editorialSummary,fuelOptions,evChargeOptions";
const seen = new Map<string, { t: number; body: string }>();   // same place asked twice within 30 min: answered without asking Google again
const out = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });

Deno.serve(async req => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const key = Deno.env.get("GOOGLE_PLACES_KEY"); if (!key) return out({ setup: false });
  const uid = await approvedUid(req); if (!uid) return out(NOT_APPROVED, 403);
  if ((await offFor(uid)).includes("google")) return out({ setup: false, off: true });
  await countUse("google", uid);
  let b: { name?: string; lat?: number; lon?: number };
  try { b = await req.json(); } catch { return out({ error: "bad request" }, 400); }
  const name = String(b.name ?? "").slice(0, 120).trim(), lat = Number(b.lat), lon = Number(b.lon);
  if (!name || !isFinite(lat) || !isFinite(lon)) return out({ error: "bad request" }, 400);
  const ck = `${name.toLowerCase()}@${lat.toFixed(4)},${lon.toFixed(4)}`, hit = seen.get(ck);
  if (hit && Date.now() - hit.t < 18e5) return new Response(hit.body, { headers: { ...CORS, "Content-Type": "application/json" } });

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
  const take = async (kind: string, n: number, day: number) => { const { data, error } = await db.rpc("places_take", { p_kind: kind, p_n: n, p_day: day, p_month: 900 }); if (error) { console.log("places_take", error.message); return 0; } return Number(data) || 0; };
  const H = (mask: string) => ({ "X-Goog-Api-Key": key, "X-Goog-FieldMask": mask, "Content-Type": "application/json" });

  try {
    // 1. find the Google listing within ~400 m of the pin (an "IDs only" search, which Google doesn't charge for)
    const d = 0.004, dl = d / Math.cos(lat * Math.PI / 180);
    const s = await fetch(G + "places:searchText", { method: "POST", headers: H("places.id"), signal: AbortSignal.timeout(7000),
      body: JSON.stringify({ textQuery: name, pageSize: 1, locationRestriction: { rectangle: { low: { latitude: lat - d, longitude: lon - dl }, high: { latitude: lat + d, longitude: lon + dl } } } }) });
    if (!s.ok) { console.log("search", s.status, (await s.text()).slice(0, 300)); return out({ error: "google " + s.status }, 502); }
    const id = (await s.json()).places?.[0]?.id; if (!id) return out({ found: false });

    // 2. rating, reviews, hours, photos list (counted: 30 a day)
    if (!(await take("details", 1, 30))) return out({ limit: true });
    const r = await fetch(G + "places/" + id, { headers: H(DETAILS), signal: AbortSignal.timeout(7000) });
    if (!r.ok) { console.log("details", r.status, (await r.text()).slice(0, 300)); return out({ error: "google " + r.status }, 502); }
    const p = await r.json();

    // 3. up to 3 photos (counted: 60 a day). Google gives a temporary image link the app can show directly.
    const ph = (p.photos ?? []).slice(0, 3), nPh = ph.length ? await take("photos", ph.length, 60) : 0;
    const photos = (await Promise.all(ph.slice(0, nPh).map(async (x: { name: string; authorAttributions?: { displayName?: string; uri?: string }[] }) => {
      try { const m = await fetch(`${G}${x.name}/media?maxWidthPx=900&skipHttpRedirect=true`, { headers: { "X-Goog-Api-Key": key }, signal: AbortSignal.timeout(6000) });
        if (!m.ok) return null; const u = (await m.json()).photoUri; return u ? { url: u, by: x.authorAttributions?.[0]?.displayName ?? "", byUrl: x.authorAttributions?.[0]?.uri ?? "" } : null; } catch { return null; } }))).filter(Boolean);

    const body = JSON.stringify({ found: true, name: p.displayName?.text ?? name, addr: p.formattedAddress ?? "", rating: p.rating ?? null, count: p.userRatingCount ?? 0,
      price: p.priceLevel ?? "", open: p.currentOpeningHours?.openNow ?? null, hours: p.regularOpeningHours?.weekdayDescriptions ?? [], phone: p.nationalPhoneNumber ?? "",
      fuel: (p.fuelOptions?.fuelPrices ?? []).map((f: Record<string, any>) => ({ type: f.type, p: Number(f.price?.units ?? 0) + Number(f.price?.nanos ?? 0) / 1e9, t: f.updateTime ?? "" })).filter((f: { p: number }) => f.p > 0.5),
      ev: p.evChargeOptions ? (p.evChargeOptions.connectorAggregation ?? []).map((a: Record<string, any>) => ({ type: String(a.type ?? "").replace("EV_CONNECTOR_TYPE_", ""), kw: a.maxChargeRateKw ?? null, count: a.count ?? 0, free: a.availableCount ?? null })) : null,
      web: p.websiteUri ?? "", about: p.editorialSummary?.text ?? "", url: p.googleMapsUri ?? "", photos, morePhotos: (p.photos ?? []).length > photos.length,
      reviews: (p.reviews ?? []).slice(0, 5).map((v: Record<string, any>) => ({ by: v.authorAttribution?.displayName ?? "", byUrl: v.authorAttribution?.uri ?? "", pic: v.authorAttribution?.photoUri ?? "",
        stars: v.rating ?? 0, when: v.relativePublishTimeDescription ?? "", text: v.text?.text ?? v.originalText?.text ?? "" })) });
    seen.set(ck, { t: Date.now(), body }); if (seen.size > 300) seen.delete(seen.keys().next().value!);
    return new Response(body, { headers: { ...CORS, "Content-Type": "application/json" } });
  } catch (e) { console.log("places error", String(e)); return out({ error: "timeout" }, 504); }
});
