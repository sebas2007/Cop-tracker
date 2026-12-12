// Scout "camscan" edge function: the AI camera watch. The app sends the few public traffic cameras nearest a driver;
// each picture goes to Google Gemini: "possible police / emergency scene / nothing / can't tell".
// A camera checked in the last 5 minutes (by anyone) is reused, so drivers near each other share one check.
// Deploy: Supabase → Edge Functions → Deploy a new function → Via editor → name it  camscan  → paste → Deploy.
// Then turn OFF "Verify JWT" for it (this code checks the sign-in itself).
// Secret it needs (Edge Functions → Secrets): GEMINI_API_KEY.  Optional: GEMINI_MODEL.
// Needs setup7.sql + setup8.sql (daily limits so you stay inside Gemini's free tier, and the saved results).
import { createClient } from "npm:@supabase/supabase-js@2";
import { encodeBase64 } from "jsr:@std/encoding@1/base64";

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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const key = Deno.env.get("GEMINI_API_KEY");
    if (!key) return json({ error: "GEMINI_API_KEY isn't set in Supabase → Edge Functions → Secrets" }, 500);
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
    const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error: ue } = await admin.auth.getUser(token);
    if (ue || !u?.user) return json({ error: "not signed in" }, 401);
    const C = await cfg(), lim = Number(C.limits?.camscan) || 0;
    if (C.switches?.camscan === false) return json({ error: "AI camera check switched off by admin (limit)" }, 429);   // the app falls back to YOLO
    if (lim) { const { data: cu } = await admin.from("camscan_use").select("n").eq("user_id", u.user.id).eq("day", new Date().toISOString().slice(0, 10)).maybeSingle();
      if ((cu?.n || 0) >= lim) return json({ error: "daily AI limit reached" }, 429); }

    const body = await req.json().catch(() => ({}));
    const list = (Array.isArray(body.cams) ? body.cams : body.url ? [body] : []).slice(0, 6)
      .map((c: { url?: string; lat?: number; lon?: number; name?: string }) => ({ u: okUrl(String(c.url || "")), lat: Number(c.lat), lon: Number(c.lon), name: String(c.name || "").slice(0, 80) }))
      .filter((c: { u: URL | null; lat: number; lon: number }) => c.u && isFinite(c.lat) && isFinite(c.lon));
    if (!list.length) return json({ error: "no usable cameras" }, 400);

    // reuse checks from the last 5 minutes
    const urls = list.map((c: { u: URL }) => c.u.href);
    const { data: fresh } = await admin.from("cam_ai").select("url, verdict, conf, note, at").in("url", urls).gt("at", new Date(Date.now() - 5 * 60e3).toISOString());
    const done = new Map((fresh || []).map((r: { url: string }) => [r.url, r]));
    const results: unknown[] = [], todo = list.filter((c: { u: URL }) => !done.has(c.u.href));
    for (const c of list) if (done.has(c.u.href)) results.push({ ...(done.get(c.u.href) as object), cached: true });

    let left: number | null = null, stopped = "";
    await Promise.all(todo.map(async (c: { u: URL; lat: number; lon: number; name: string }) => {
      if (stopped) return;
      const { data: l, error: le } = await admin.rpc("camscan_take", { p_uid: u.user.id });
      if (le) { stopped = "run setup7.sql + setup8.sql first (" + le.message + ")"; return; }
      if (l < 0) { stopped = "daily AI limit reached"; return; }
      left = l;
      const r = await scan(c.u, key);
      if (r.error) { results.push({ url: c.u.href, error: r.error }); return; }
      // police / emergency: keep the picture the AI looked at (setup23.sql bucket), so the alert can show it under the live feed
      let snap: string | null = null;
      if ((r.verdict === "police" || r.verdict === "emergency") && r.buf) {
        const path = new Date().toISOString().slice(0, 10).replace(/-/g, "") + "/g" + crypto.randomUUID().slice(0, 16) + (r.type === "image/png" ? ".png" : ".jpg");
        const { error: se } = await admin.storage.from("camsnaps").upload(path, r.buf, { contentType: r.type || "image/jpeg", upsert: true });
        if (!se) snap = admin.storage.from("camsnaps").getPublicUrl(path).data.publicUrl;
      }
      const row = { url: c.u.href, lat: c.lat, lon: c.lon, name: c.name, verdict: r.verdict, conf: r.confidence, note: r.note, at: new Date().toISOString(), ...(snap ? { snap } : {}) };
      await admin.from("cam_ai").upsert(row);
      results.push({ ...row });
    }));
    admin.from("cam_ai").delete().lt("at", new Date(Date.now() - 864e5).toISOString()).then(() => {}, () => {});   // keep the table small
    if (!results.length && stopped) return json({ error: stopped }, stopped.includes("limit") ? 429 : 500);
    return json({ results, left, note: stopped || undefined });
  } catch (e) {
    return json({ error: String(e).slice(0, 200) }, 500);
  }
});
