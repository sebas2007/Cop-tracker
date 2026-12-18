// Scout "aistats" Edge Function: the admin page's "AI & data" tab. Same password as the admin page (RUN_PASS secret).
// Read-only: how the camera AI, the training and the predictions are doing, and whether the GitHub data jobs are healthy.
//   camwatch runs (camwatch_runs) · training labels (yolo_labels) · YOLO calibration + training status (app_config)
//   prediction accuracy (pred_eval.json on the data branch) · last trained model (report.json on the model branch) · GitHub jobs
// Deploy as  aistats  (Verify JWT off: it checks the password itself).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
let fails: number[] = [];
async function same(a: string, b: string) {
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0;
}
const WORKFLOWS: [string, string, number][] = [            // file, name, hours after which a missing run is a problem
  ["camwatch.yml", "Camera watch (every 15 min)", 2], ["data.yml", "Hotspots + cameras (every 6 h)", 14], ["transit.yml", "Transit (daily)", 30],
  ["cams.yml", "NY official cameras (weekly)", 192], ["aero.yml", "Flight data (weekly)", 192], ["nas.yml", "Flight delays (15 min)", 2],
  ["admaps.yml", "Airport maps (monthly)", 800], ["train-yolo.yml", "Train police detector (weekly)", 192], ["fetch.yml", "Deploy map", 99999],
];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const pass = Deno.env.get("RUN_PASS"); if (!pass) return J({ error: "Set the RUN_PASS secret first." }, 500);
  const now = Date.now(); fails = fails.filter(t => now - t < 15 * 6e4);
  if (fails.length >= 5) return J({ error: "Too many wrong passwords. Try again in 15 minutes." }, 429);
  let b: Record<string, any> = {}; try { b = await req.json(); } catch { /* empty */ }
  if (!(await same(String(b.pass ?? ""), pass))) { fails.push(now); return J({ error: "Wrong password" }, 401); }

  const SBU = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const H = { apikey: SK, Authorization: `Bearer ${SK}` };
  const db = async (path: string) => { try { const r = await fetch(`${SBU}/rest/v1/${path}`, { headers: H, signal: AbortSignal.timeout(10000) }); return r.ok ? await r.json() : []; } catch { return []; } };
  const repo = Deno.env.get("GH_REPO") || "sebas2007/Cop-tracker", tok = Deno.env.get("GH_TOKEN");
  const raw = async (branch: string, file: string) => { try { const r = await fetch(`https://raw.githubusercontent.com/${repo}/${branch}/${file}`, { signal: AbortSignal.timeout(8000) }); return r.ok ? await r.json() : null; } catch { return null; } };
  const gh = async (wf: string) => {
    try { const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/runs?per_page=12`, { signal: AbortSignal.timeout(8000),
        headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), Accept: "application/vnd.github+json", "User-Agent": "scout-admin" } });
      if (!r.ok) return { wf, error: "GitHub " + r.status };
      const runs = ((await r.json()).workflow_runs || []) as any[];
      const done = runs.filter(x => x.status === "completed");
      return { wf, last: runs[0] ? { status: runs[0].status, result: runs[0].conclusion, at: runs[0].run_started_at || runs[0].created_at, url: runs[0].html_url } : null,
        ok: done.filter(x => x.conclusion === "success").length, n: done.length,
        lastOk: done.find(x => x.conclusion === "success")?.run_started_at || null };
    } catch { return { wf, error: "offline" }; }
  };
  const since14 = new Date(now - 14 * 864e5).toISOString(), since30 = new Date(now - 30 * 864e5).toISOString();
  const [runs, labels, cfg, camAi, pairs, pred, model, jobs] = await Promise.all([
    db(`camwatch_runs?at=gte.${since14}&select=at,mode,cams,frames,flagged,checked,police,taught,teach_police,labels,gemini_out,secs,model&order=at.desc&limit=2000`),
    db(`yolo_labels?select=created_at,label,src,uid&order=created_at.desc&limit=20000`),
    db(`app_config?k=in.(yolo_cal,train_status,train_history)&select=k,v`),
    db(`cam_ai?at=gte.${since30}&select=at,verdict,conf&limit=20000`),
    db(`yolo_pairs?at=gte.${since30}&select=at,score,police&limit=20000`),
    raw("data", "pred_eval.json"), raw("model", "report.json"),
    Promise.all(WORKFLOWS.map(([f]) => gh(f))),
  ]);
  const C = Object.fromEntries((cfg as any[]).map(x => [x.k, x.v]));
  // labels per day (last 30 days) by where they came from, plus all-time totals
  const lab = { total: 0, police: 0, not: 0, bySrc: {} as Record<string, number>, days: {} as Record<string, Record<string, number>> };
  for (const x of labels as any[]) {
    const src = x.uid ? "you" : (x.src || "gemini"); lab.total++; lab[x.label === "police" ? "police" : "not"]++; lab.bySrc[src] = (lab.bySrc[src] || 0) + 1;
    if (x.created_at >= since30) { const d = x.created_at.slice(0, 10); (lab.days[d] ||= {})[x.label === "police" ? "police" : "not"] = ((lab.days[d] ||= {})[x.label === "police" ? "police" : "not"] || 0) + 1; }
  }
  const ai = { days: {} as Record<string, Record<string, number>> };
  for (const x of camAi as any[]) { const d = String(x.at).slice(0, 10), v = x.verdict === "police" ? "police" : x.verdict === "yolo" ? "yolo" : "other"; (ai.days[d] ||= {})[v] = (ai.days[d][v] || 0) + 1; }
  return J({ ok: true, now, runs, labels: lab, ai, cal: C.yolo_cal || null, train: C.train_status || null, trainHistory: C.train_history || [],
    pairs: { n: (pairs as any[]).length, police: (pairs as any[]).filter(p => p.police).length }, pred, model,
    jobs: jobs.map((j, i) => ({ ...j, name: WORKFLOWS[i][1], warnH: WORKFLOWS[i][2] })) });
});
