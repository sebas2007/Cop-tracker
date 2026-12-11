// LI Heat "rundata" Edge Function: Settings → "Update data now" → starts the GitHub "Update data" job.
// The password and the GitHub token live ONLY here as Supabase secrets (the app's code is public, so never put them there):
//   RUN_PASS   the password you type in Settings
//   GH_TOKEN   a GitHub fine-grained token: only the Cop-tracker repo, permission "Actions: Read and write"
//   GH_REPO    optional, default "sebas2007/Cop-tracker"     GH_REF optional, default "main"
// Deploy: Supabase → Edge Functions → Deploy new function → name it  rundata  → paste → Deploy (Verify JWT off).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const J = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...CORS, "Content-Type": "application/json" } });
let lastRun = 0, fails: number[] = [];

async function same(a: string, b: string) {          // compare hashes, so the check takes the same time for any guess
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return J({ error: "POST only" }, 405);
  const pass = Deno.env.get("RUN_PASS"), tok = Deno.env.get("GH_TOKEN");
  if (!pass || !tok) return J({ error: "Set the RUN_PASS and GH_TOKEN secrets in Supabase first." }, 500);
  const now = Date.now(); fails = fails.filter(t => now - t < 15 * 6e4);
  if (fails.length >= 5) return J({ error: "Too many wrong passwords. Try again in 15 minutes." }, 429);
  let body: { pass?: string; force?: boolean } = {}; try { body = await req.json(); } catch { /* empty */ }
  if (!(await same(String(body.pass ?? ""), pass))) { fails.push(now); return J({ error: "Wrong password" }, 401); }
  if (now - lastRun < 5 * 6e4) return J({ error: "Already started less than 5 minutes ago. The new data shows up when that run finishes." }, 429);
  const repo = Deno.env.get("GH_REPO") || "sebas2007/Cop-tracker", ref = Deno.env.get("GH_REF") || "main";
  const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/data.yml/dispatches`, {
    method: "POST", body: JSON.stringify({ ref }),
    headers: { Authorization: `Bearer ${tok}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "LI-Heat" } });
  if (r.status === 204) { lastRun = now; return J({ ok: true, started: new Date(now).toISOString() }); }
  const t = (await r.text()).slice(0, 200);
  return J({ error: r.status === 401 || r.status === 403 ? "GitHub refused the token (check GH_TOKEN has Actions: Read and write on Cop-tracker)." : r.status === 404 ? "GitHub couldn't find the repo or data.yml (check GH_REPO / GH_REF)." : "GitHub error " + r.status, detail: t }, 502);
});
