// Scout "yoloscan" Edge Function: Settings → "YOLO camera scan" → starts the GitHub "Camera watch" job in YOLO-only mode
// (no Gemini double-check, only high-confidence matches). GET tells the app whether that run has finished.
// Uses the same GH_TOKEN secret as "rundata" (fine-grained token: only Cop-tracker, "Actions: Read and write").
// Deploy: Supabase → Edge Functions → yoloscan → paste → Deploy. It checks who you are with Supabase Auth itself (Verify JWT can stay off).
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
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };
const J = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
let lastRun = 0, lastGem = 0;
let CFG = { at: 0, v: {} as Record<string, any> };          // Admin settings (setup29.sql app_config), re-read every minute
async function cfg() {
  if (Date.now() - CFG.at < 60000) return CFG.v;
  const SBU = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  try { const r = await fetch(`${SBU}/rest/v1/app_config?select=k,v`, { headers: { apikey: SK, Authorization: `Bearer ${SK}` } });
    if (r.ok) CFG.v = Object.fromEntries((await r.json()).map((x: { k: string; v: unknown }) => [x.k, x.v])); } catch { /* */ }
  CFG.at = Date.now(); return CFG.v;
}
const MIN_CONF = 0.4;                                     // manual scan: lower bar so real cops at 40–60% still show (more false alarms; you can dismiss them)

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (!(await approvedUid(req))) return J(NOT_APPROVED, 403);
  const tok = Deno.env.get("GH_TOKEN"); if (!tok) return J({ error: "Set the GH_TOKEN secret in Supabase first (same one rundata uses)." }, 500);
  const repo = Deno.env.get("GH_REPO") || "sebas2007/Cop-tracker", ref = Deno.env.get("GH_REF") || "main";
  const gh = (path: string, init: RequestInit = {}) => fetch(`https://api.github.com/repos/${repo}/actions/workflows/camwatch.yml/${path}`, { ...init,
    headers: { Authorization: `Bearer ${tok}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "LI-Heat", "Content-Type": "application/json" } });
  // only the manual YOLO scans (named "YOLO scan"); the regular 15-min watch is also started by hand now (drivewatch)
  const latest = async () => { const r = await gh("runs?event=workflow_dispatch&per_page=15"); if (!r.ok) return null; const j = await r.json();
    return (j.workflow_runs || []).find((x: { display_title?: string }) => x.display_title === "YOLO scan") || null; };

  if (req.method === "GET") {                             // has the scan finished?
    const run = await latest(); if (!run) return J({ status: "unknown" });
    return J({ status: run.status, conclusion: run.conclusion, started: run.run_started_at || run.created_at, updated: run.updated_at });
  }
  if (req.method !== "POST") return J({ error: "GET or POST" }, 405);
  const now = Date.now();
  const q = await req.json().catch(() => ({}));
  const la = Number(q.lat), lo = Number(q.lon), mi = Math.min(50, Math.max(5, Number(q.mi) || 25));
  // or a route (the app while navigating): [[lat, lon], …] → "R:lat,lon;…|0.35"
  const route = Array.isArray(q.route) ? (q.route as unknown[]).slice(0, 100).filter((p): p is number[] => Array.isArray(p) && p.length === 2 && p.every(v => isFinite(Number(v)))) : [];
  const rmi = Math.min(1, Math.max(.1, Number(q.mi) || .35));
  const near = route.length >= 2 ? "R:" + route.map(p => `${(+p[0]).toFixed(4)},${(+p[1]).toFixed(4)}`).join(";") + "|" + rmi
    : isFinite(la) && isFinite(lo) && Math.abs(la) <= 90 && Math.abs(lo) <= 180 && (la || lo) ? `${la.toFixed(3)},${lo.toFixed(3)},${mi}` : "";
  const gem = (q.mode === "gemini" && near.startsWith("R:")) || (q.mode === "yolofb" && !!near);   // route watch (YOLO screens, Gemini confirms) or the Gemini-out YOLO fallback: results arrive as AI police alerts
  // limits are kept in the database (setup26.sql) so they hold across server restarts and phones; memory is only the fallback
  const SBU = Deno.env.get("SUPABASE_URL")!, SKY = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  // who is asking: checked with Supabase Auth (not just read out of the token), so nobody can pose as someone else
  let who = ""; try { const u = await fetch(`${SBU}/auth/v1/user`, { headers: { apikey: SKY, Authorization: req.headers.get("authorization") || "" } });
    if (u.ok) who = (await u.json()).id || ""; } catch { /* */ }
  if (!who) return J({ error: "Sign in to the app first." }, 401);
  const C = await cfg(), L = C.limits || {};
  if (C.switches?.yolo === false) return J({ error: "YOLO camera scans are switched off right now." }, 503);
  if ((await offFor(who)).includes("yolo")) return J({ error: "YOLO camera scans are switched off for this account." }, 503);
  const take = async (kind: string, gapS: number, perDay: number): Promise<string | null> => {
    try { const r = await fetch(`${SBU}/rest/v1/rpc/fn_take`, { method: "POST", headers: { apikey: SKY, Authorization: `Bearer ${SKY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ p_kind: kind, p_uid: who || null, p_gap_s: gapS, p_user_day: perDay }) });
      if (!r.ok) return null; return await r.json(); } catch { return null; } };
  if (gem) {                                              // no progress bar / push for these: results arrive as normal AI police alerts
    const t = await take("route", 4 * 60, Number(L.route) || 60);
    if (t && t !== "ok") return J({ error: t === "daily limit" ? "Route watch daily limit reached." : "Route watch ran less than 4 minutes ago." }, 429);
    if (t === null && now - lastGem < 4 * 6e4) return J({ error: "Route watch ran less than 4 minutes ago." }, 429);
    const fb = q.mode === "yolofb";
    const r = await gh("dispatches", { method: "POST", body: JSON.stringify({ ref, inputs: { mode: fb ? "yolofb" : "gemini", near } }) });
    if (r.status === 204) { lastGem = now; return J({ ok: true, route: near.startsWith("R:"), gemini: !fb, fallback: fb }); }
    return J({ error: "GitHub error " + r.status }, 502);
  }
  const run = await latest();
  if (run && (run.status === "queued" || run.status === "in_progress") && now - Date.parse(run.created_at) < 20 * 6e4)
    return J({ error: "A scan is already running. Results show up in a few minutes." }, 429);
  { const yd = Number(L.yolo) || 12, t = await take("yolo", 10 * 60, yd);              // 10 min between scans (anyone), 12 a day per person
    if (t && t !== "ok") return J({ error: t === "daily limit" ? `You've used today's ${yd} YOLO scans. Try again tomorrow.` : `A YOLO scan was started recently: ${t}. Its results will show up on your map.` }, 429);
    if (t === null && now - lastRun < 10 * 6e4) return J({ error: "A YOLO scan was started less than 10 minutes ago. Its results will show up on your map." }, 429); }
  // a row in yolo_scans (setup24.sql) for the progress bar + the "scan done" push; camwatch.py fills it in as it goes
  const SB = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const sbh = { apikey: SK, Authorization: `Bearer ${SK}`, "Content-Type": "application/json" };
  const uid = who;
  let scan: number | null = null;
  if (uid && SK) try {
    const ins = await fetch(`${SB}/rest/v1/yolo_scans`, { method: "POST", headers: { ...sbh, Prefer: "return=representation" }, body: JSON.stringify({ uid }) });
    if (ins.ok) scan = (await ins.json())[0]?.id ?? null;
  } catch { /* setup24.sql not run yet: scan still works, just without the progress bar */ }
  const dispatch = (inputs: Record<string, string>) => gh("dispatches", { method: "POST", body: JSON.stringify({ ref, inputs }) });
  let r = await dispatch({ mode: "yolo", conf: String(MIN_CONF), ...(scan ? { scan: String(scan) } : {}), ...(near ? { near } : {}) });
  if (r.status === 422) return J({ error: "Upload the new camwatch.yml to GitHub first (it needs the scan/near inputs)." }, 502);
  if (r.status === 204) { lastRun = now; return J({ ok: true, started: new Date(now).toISOString(), minConf: MIN_CONF, scan }); }
  if (scan) await fetch(`${SB}/rest/v1/yolo_scans?id=eq.${scan}`, { method: "DELETE", headers: sbh }).catch(() => {});
  const t = (await r.text()).slice(0, 200);
  return J({ error: r.status === 401 || r.status === 403 ? "GitHub refused the token (GH_TOKEN needs Actions: Read and write on Cop-tracker)."
    : r.status === 422 ? "GitHub says camwatch.yml has no mode/conf inputs yet: upload the new camwatch.yml." : "GitHub error " + r.status, detail: t }, 502);
});
