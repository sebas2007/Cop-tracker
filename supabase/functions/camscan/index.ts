// Scout "camscan" edge function: the AI camera watch for the cameras near a driver. YOLO first, on the phone itself:
//   GET  ?img=<camera url>   the camera picture, passed through (so the phone's YOLO can read it)
//   POST {cams:[{url,lat,lon,name,yolo:{s,boxes}}], noGemini}   only the pictures YOLO flagged come here; Gemini double-checks them.
//        When Gemini is out of free checks (or switched off), YOLO decides alone with a bar learned from Gemini's past answers
//        (app_config yolo_cal, kept up to date by the camera watch job), and the alert says it's unconfirmed.
// Each Gemini answer on a YOLO match is saved (yolo_pairs, setup30.sql) to keep teaching that bar.
// A camera checked in the last 5 minutes (by anyone) is reused, so drivers near each other share one check.
// Deploy: Supabase → Edge Functions → Deploy a new function → Via editor → name it  camscan  → paste → Deploy.
// Then turn OFF "Verify JWT" for it (this code checks the sign-in itself).
// Secret it needs (Edge Functions → Secrets): GEMINI_API_KEY.  Optional: GEMINI_MODEL.
// Needs setup7.sql + setup8.sql (daily limits so you stay inside Gemini's free tier, and the saved results).
import { createClient } from "npm:@supabase/supabase-js@2";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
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
// ---- end switches ----

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });

let CFG = { at: 0, v: {} as Record<string, any> };          // Admin settings (setup29.sql app_config), re-read every minute
async function cfg() {
  if (Date.now() - CFG.at < 60000) return CFG.v;
  const SBU = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/rest/v1/app_config?select=k,v`, { headers: { apikey: SK, Authorization: `Bearer ${SK}` } });
    if (r.ok) CFG.v = Object.fromEntries((await r.json()).map((x: { k: string; v: unknown }) => [x.k, x.v])); } catch { /* */ }
  CFG.at = Date.now(); return CFG.v;
}

const PROMPT = `This is one still frame from a public highway / street traffic camera.
Is a POLICE vehicle visible? Count it if you see: a marked police car or SUV, police light bars (on or off), flashing red/blue lights,
or a traffic stop (a car pulled over with a police vehicle behind it). Also notice other emergency scenes (fire truck, ambulance, crash with responders).
If the picture is too dark, blurry, tiny, frozen, a "camera offline" card, or the road is too far to judge, say "unclear".
Answer ONLY with JSON: {"verdict": "police" | "emergency" | "none" | "unclear", "confidence": 0-100, "note": "one short sentence, max 18 words, saying what and where in the picture"}`;

// only real public camera pictures: https, a normal host name (no IPs / local names), an image, not huge
function okUrl(u: string): URL | null {
  try {
    const x = new URL(u);
    if (x.protocol !== "https:" || x.username || x.password) return null;
    const h = x.hostname;
    if (!h.includes(".") || /^[\d.]+$/.test(h) || h.includes(":") || /(^|\.)(localhost|local|internal|supabase\.co)$/.test(h)) return null;
    return x;
  } catch { return null; }
}

async function scan(url: URL, key: string): Promise<{ verdict?: string; confidence?: number; note?: string; error?: string; buf?: Uint8Array; type?: string }> {
  try {
    const ac = new AbortController(), t = setTimeout(() => ac.abort(), 9000);
    const img = await fetch(url, { signal: ac.signal, headers: { "User-Agent": "LI-Heat-camscan/1.0", Accept: "image/*" } }).finally(() => clearTimeout(t));
    const type = (img.headers.get("content-type") || "").split(";")[0].trim();
    if (!img.ok || !type.startsWith("image/")) return { error: "camera offline" };
    const buf = new Uint8Array(await img.arrayBuffer());
    if (buf.length < 800 || buf.length > 4_000_000) return { error: "empty picture" };
    const models = [Deno.env.get("GEMINI_MODEL"), "gemini-3.6-flash", "gemini-2.5-flash", "gemini-2.5-flash-lite"].filter(Boolean) as string[];
    let busy = false;                                                         // each model has its own free quota: if one is busy, try the next
    for (const m of [...new Set(models)]) {
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent`, {
        method: "POST", headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify({
          contents: [{ parts: [{ inline_data: { mime_type: type === "image/jpg" ? "image/jpeg" : type, data: encodeBase64(buf) } }, { text: PROMPT }] }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 2048, responseMimeType: "application/json",   // room for the model's thinking + the answer
            responseSchema: { type: "OBJECT", properties: { verdict: { type: "STRING", enum: ["police", "emergency", "none", "unclear"] },
              confidence: { type: "INTEGER" }, note: { type: "STRING" } }, required: ["verdict", "confidence", "note"] } },
        }),
      });
      if (r.status === 404 || r.status === 400) continue;                       // model name not available: try the next
      if (r.status === 429) { busy = true; continue; }
      if (!r.ok) return { error: "Gemini HTTP " + r.status };
      const j = await r.json();
      const text = j?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text || "").join("") || "";
      let o: { verdict?: string; confidence?: number; note?: string } = {};
      const m2 = text.match(/\{[\s\S]*\}/);                                    // the JSON part, even if the model added words around it
      try { o = JSON.parse(m2 ? m2[0] : text); } catch { o = { verdict: "unclear", confidence: 0, note: "unreadable answer: " + text.slice(0, 60) }; }
      return { verdict: ["police", "emergency", "none", "unclear"].includes(String(o.verdict)) ? o.verdict : "unclear",
        confidence: Math.max(0, Math.min(100, Math.round(Number(o.confidence) || 0))), note: String(o.note || "").slice(0, 160), buf, type };
    }
    return { error: busy ? "Gemini busy" : "no Gemini model available" };
  } catch (e) { return { error: String(e).slice(0, 80) }; }
}

const who = new Map<string, { at: number; id: string }>();
function precFor(cal: any, s: number): number | null { let best = null; for (const [t, p, n] of cal?.bins || []) if (s >= t && n >= 5) best = p; return best; }

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: { ...CORS, "Access-Control-Allow-Methods": "GET, POST, OPTIONS" } });
  try {
    const imgUrl = new URL(req.url).searchParams.get("img");
    if (req.method === "GET" && imgUrl) {                     // the picture for the phone's YOLO (signed-in people only)
      const a = req.headers.get("authorization") || "", c = who.get(a);
      if (!c || Date.now() - c.at > 6e5) {
        const ad = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
        const { data, error } = await ad.auth.getUser(a.replace(/^Bearer\s+/i, "")); if (error || !data?.user) return json({ error: "not signed in" }, 401);
        if (who.size > 3000) who.clear(); who.set(a, { at: Date.now(), id: data.user.id });
      }
      const u = okUrl(imgUrl); if (!u) return json({ error: "not a camera picture" }, 400);
      const r = await fetch(u, { signal: AbortSignal.timeout(9000), headers: { "User-Agent": "Scout-camscan/1.0", Accept: "image/*" } }).catch(() => null);
      const type = (r?.headers.get("content-type") || "").split(";")[0].trim();
      if (!r || !r.ok || !type.startsWith("image/")) return json({ error: "camera offline" }, 502);
      const buf = new Uint8Array(await r.arrayBuffer()); if (buf.length > 4_000_000) return json({ error: "too big" }, 413);
      return new Response(buf, { headers: { ...CORS, "Content-Type": type, "Cache-Control": "public, max-age=30" } });
    }
    if (!(await approvedUid(req))) return json(NOT_APPROVED, 403);
    const key = Deno.env.get("GEMINI_API_KEY");
    if (!key) return json({ error: "GEMINI_API_KEY isn't set in Supabase → Edge Functions → Secrets" }, 500);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error: ue } = await admin.auth.getUser(token);
    if (ue || !u?.user) return json({ error: "not signed in" }, 401);
    const C = await cfg(), lim = Number(C.limits?.camscan) || 0;
    const body = await req.json().catch(() => ({}));
    let gemOff = body.noGemini === true || C.switches?.camscan === false || (await offFor(u.user.id)).includes("gemini");
    if (!gemOff && lim) { const { data: cu } = await admin.from("camscan_use").select("n").eq("user_id", u.user.id).eq("day", new Date().toISOString().slice(0, 10)).maybeSingle();
      if ((cu?.n || 0) >= lim) gemOff = true; }
    const list = (Array.isArray(body.cams) ? body.cams : body.url ? [body] : []).slice(0, 6)
      .map((c: { url?: string; lat?: number; lon?: number; name?: string; yolo?: { s?: number; boxes?: number[][] } }) => ({ u: okUrl(String(c.url || "")), lat: Number(c.lat), lon: Number(c.lon), name: String(c.name || "").slice(0, 80),
        ys: c.yolo && isFinite(Number(c.yolo.s)) ? Math.max(0, Math.min(1, Number(c.yolo.s))) : null, boxes: Array.isArray(c.yolo?.boxes) ? c.yolo!.boxes!.slice(0, 10) : null }))
      .filter((c: { u: URL | null; lat: number; lon: number }) => c.u && isFinite(c.lat) && isFinite(c.lon));
    if (!list.length) return json({ error: "no usable cameras" }, 400);

    // reuse checks from the last 5 minutes
    const urls = list.map((c: { u: URL }) => c.u.href);
    const { data: fresh } = await admin.from("cam_ai").select("url, verdict, conf, note, at").in("url", urls).gt("at", new Date(Date.now() - 5 * 60e3).toISOString());
    const done = new Map((fresh || []).map((r: { url: string }) => [r.url, r]));
    const results: unknown[] = [], todo = list.filter((c: { u: URL }) => !done.has(c.u.href));
    for (const c of list) if (done.has(c.u.href)) results.push({ ...(done.get(c.u.href) as object), cached: true });

    let left: number | null = null, stopped = gemOff ? "daily AI limit reached" : "";
    const pairs: { score: number; police: boolean; src: string }[] = [], yoloOnly: typeof todo = [];
    await Promise.all(todo.map(async (c: { u: URL; lat: number; lon: number; name: string; ys: number | null; boxes: number[][] | null }) => {
      if (stopped) { if (c.ys != null) yoloOnly.push(c); return; }
      const { data: l, error: le } = await admin.rpc("camscan_take", { p_uid: u.user.id });
      if (le) { stopped = "run setup7.sql + setup8.sql first (" + le.message + ")"; return; }
      if (l < 0) { stopped = "daily AI limit reached"; if (c.ys != null) yoloOnly.push(c); return; }
      left = l;
      const r = await scan(c.u, key);
      if (r.error) { results.push({ url: c.u.href, error: r.error }); if (/busy|no Gemini/.test(r.error) && c.ys != null) yoloOnly.push(c); return; }
      if (c.ys != null && (r.verdict === "police" || r.verdict === "none") && (r.confidence ?? 0) >= 60) pairs.push({ score: Math.round(c.ys * 1000) / 1000, police: r.verdict === "police", src: "phone" });
      // police / emergency: keep the picture the AI looked at (setup23.sql bucket), so the alert can show it under the live feed
      let snap: string | null = null;
      if ((r.verdict === "police" || r.verdict === "emergency") && r.buf) {
        const path = new Date().toISOString().slice(0, 10).replace(/-/g, "") + "/g" + crypto.randomUUID().slice(0, 16) + (r.type === "image/png" ? ".png" : ".jpg");
        const { error: se } = await admin.storage.from("camsnaps").upload(path, r.buf, { contentType: r.type || "image/jpeg", upsert: true });
        if (!se) snap = admin.storage.from("camsnaps").getPublicUrl(path).data.publicUrl;
      }
      const row = { url: c.u.href, lat: c.lat, lon: c.lon, name: c.name, verdict: r.verdict, conf: r.confidence, note: r.note, at: new Date().toISOString(), ...(snap ? { snap } : {}) };
      await admin.from("cam_ai").upsert(row);
      results.push({ ...row, ...(c.ys != null ? { yolo: c.ys } : {}) });
    }));
    if (pairs.length) admin.from("yolo_pairs").insert(pairs).then(() => {}, () => {});        // setup30.sql; teaches the YOLO-alone bar
    // Gemini out of checks: YOLO decides alone, with the bar learned from Gemini's past answers
    let fallback = false;
    if (yoloOnly.length) {
      fallback = true;
      const cal = (C.yolo_cal && typeof C.yolo_cal === "object") ? C.yolo_cal : {}, thr = Number(cal.t) || 0.6;
      for (const c of yoloOnly) {
        if ((c.ys ?? 0) < thr) { results.push({ url: c.u.href, verdict: "none", conf: Math.round((1 - (c.ys ?? 0)) * 100), yolo: c.ys, yoloOnly: true }); continue; }
        const p = precFor(cal, c.ys!), why = p != null ? `about ${Math.round(p * 100)}% of matches like this were real police in ${cal.total || 0} past Gemini checks` : `YOLO ${Math.round(c.ys! * 100)}% sure`;
        const row = { url: c.u.href, lat: c.lat, lon: c.lon, name: c.name, verdict: "police", conf: Math.round((p ?? Math.min(0.75, c.ys!)) * 100),
          note: `Unconfirmed, YOLO only (Gemini is out of checks): ${why}. May be wrong.`, at: new Date().toISOString() };
        await admin.from("cam_ai").upsert(row);
        results.push({ ...row, yolo: c.ys, yoloOnly: true });
      }
    }
    admin.from("cam_ai").delete().lt("at", new Date(Date.now() - 864e5).toISOString()).then(() => {}, () => {});   // keep the table small
    if (!results.length && stopped) return json({ error: stopped }, stopped.includes("limit") ? 429 : 500);
    return json({ results, left, note: stopped || undefined, fallback, geminiOut: !!stopped && stopped.includes("limit") });
  } catch (e) {
    return json({ error: String(e).slice(0, 200) }, 500);
  }
});
