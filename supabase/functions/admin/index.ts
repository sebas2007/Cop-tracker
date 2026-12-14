// Scout "admin" Edge Function: the password-protected tools in Settings → Admin.
// Same password as "Update data now" (the RUN_PASS secret). Never stored in the app; the app keeps it in memory while open.
// Needs setup29.sql for: switches, limits, announcement, force update, blocking, who's online, server health.
//   check · config · list · remove · makeadmin · moveot · block
//   reports · delreport · online · usage · setlimits · health · announce · unannounce
//   grename · gdelete · gnewcode · cleanlist · cleando · switches · forceupdate
//   ureports · ureportdone · ualert   (setup31.sql + setup32.sql: reports about people and the alert to the admin's phone)
//   access · decide · approver · review   (setup33.sql: the approval gate; setup36.sql adds the facts per account)
//   api · setcaps · useroff · testalert · growth · delreports   (setup37.sql: API use per service and person, switches per person, alerts, growth)
//   recovercode · delaccount   (setup40.sql: a one-time code that gets a lost account back on a new phone; deleting one account)
// Used by Settings → Admin in the app and by the admin page (admin.html).
// Deploy as  admin  (Verify JWT off).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, CODE = /^[A-Z2-9]{6}$/;
const LIMITS = { tomtom_api: 400, tomtom_tiles: 4000, ttsearch: 25, yolo: 12, route: 60, camscan: 40 };     // defaults: per person per day
const SWITCHES = { tomtom: true, ttsearch: true, ny511: true, google: true, camscan: true, events: true, yolo: true };   // camscan = Gemini (older name)
const KINDS = ["tomtom", "ttsearch", "ny511", "google", "gemini", "events", "yolo"];                                      // services that can be off for one person
const CAPS = { tomtom: 2500, ttsearch: 80, gemini: 1500, google: 70, events: 5000, ny511: 0, yolo: 0, route: 0 };          // whole-app daily alert limits (0 = just count)
const NOBODY = "00000000-0000-0000-0000-000000000000";
let fails: number[] = [];

async function same(a: string, b: string) {
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0;
}
// recovery codes: 10 letters/digits (no 0/O/1/I), shown as ABCDE-FGHJK. Only the SHA-256 is stored (recover_account() in setup40.sql hashes the same way).
const recCode = () => { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let c = ""; for (const x of crypto.getRandomValues(new Uint8Array(10))) c += A[x % 32]; return c.slice(0, 5) + "-" + c.slice(5); };
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s.toUpperCase().replace(/[^A-Z0-9]/g, ""))))].map(x => x.toString(16).padStart(2, "0")).join("");
// every table with a column pointing at the person (same list as the delete-me function), for Delete account
const BY_USER: [string, string][] = [
  ["report_votes", "user_id"], ["reports", "user_id"], ["fish_reports", "user_id"], ["presence", "user_id"], ["shares", "user_id"],
  ["my_drives", "user_id"], ["stats", "user_id"], ["push_subs", "user_id"], ["trip_alerts", "user_id"], ["ot_tokens", "user_id"],
  ["ot_watch", "user_id"], ["cop_pushed", "user_id"], ["meetup_status", "user_id"], ["meetups", "created_by"], ["app_seen", "user_id"],
  ["camscan_use", "user_id"], ["fn_uses", "uid"], ["yolo_scans", "uid"], ["blocked", "user_id"], ["api_user_off", "user_id"], ["user_blocks", "blocker"], ["user_blocks", "blocked"],
  ["recover_codes", "user_id"], ["members", "user_id"], ["access", "user_id"], ["profiles", "id"],
];
const newCode = () => { const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; let c = ""; const r = crypto.getRandomValues(new Uint8Array(6)); for (const x of r) c += A[x % A.length]; return c; };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return J({ error: "POST only" }, 405);
  const pass = Deno.env.get("RUN_PASS"); if (!pass) return J({ error: "Set the RUN_PASS secret first." }, 500);
  const now = Date.now(); fails = fails.filter(t => now - t < 15 * 6e4);
  if (fails.length >= 5) return J({ error: "Too many wrong passwords. Try again in 15 minutes." }, 429);
  let b: Record<string, any> = {}; try { b = await req.json(); } catch { /* empty */ }
  if (!(await same(String(b.pass ?? ""), pass))) { fails.push(now); return J({ error: "Wrong password" }, 401); }

  const SBU = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const H = { apikey: SK, Authorization: `Bearer ${SK}`, "Content-Type": "application/json", Prefer: "return=minimal" };
  const db = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(`${SBU}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
    if (!r.ok) { const t = await r.text(); throw new Error(/does not exist|PGRST20[25]|42P01|42883/.test(t) ? "Run setup29.sql in Supabase first" : `${r.status} ${t.slice(0, 160)}`); }
    const t = await r.text(); return t ? JSON.parse(t) : null;
  };
  const opt = (p: string) => db(p).catch(() => []);                                        // tables from setup29.sql may not exist yet
  const getCfg = async () => Object.fromEntries(((await opt("app_config?select=k,v")) || []).map((x: any) => [x.k, x.v]));
  const setCfg = (k: string, v: unknown) => db("app_config", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ k, v, at: new Date().toISOString() }) });
  const names = async () => { const m = new Map(((await db("profiles?select=id,name,color")) || []).map((p: any) => [p.id, p]));
    // accounts that never picked a name (another browser or app on someone's phone): "Unnamed #b586" so they can be told apart
    return { get: (id: string) => m.get(id) || (id && id !== "?" ? { name: "Unnamed #" + id.slice(0, 4), color: "#6b7280", unnamed: true } : undefined) } as Map<string, any>; };
  const gh = async (wf: string) => {                                                      // latest run of a GitHub workflow (GH_TOKEN)
    const tok = Deno.env.get("GH_TOKEN"); if (!tok) return null;
    const repo = Deno.env.get("GH_REPO") || "sebas2007/Cop-tracker";
    try { const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/runs?per_page=1`, { headers: { Authorization: `Bearer ${tok}`, Accept: "application/vnd.github+json", "User-Agent": "Scout" } });
      if (!r.ok) return { wf, error: "GitHub " + r.status }; const x = (await r.json()).workflow_runs?.[0];
      return x ? { wf, status: x.status, result: x.conclusion, at: x.run_started_at || x.created_at, title: x.display_title } : { wf, status: "never" }; } catch { return { wf, error: "offline" }; }
  };
  const rpc = async (fn: string, args: Record<string, unknown> = {}) => {
    const r = await fetch(`${SBU}/rest/v1/rpc/${fn}`, { method: "POST", headers: H, body: JSON.stringify(args) });
    if (!r.ok) { const t = await r.text(); throw new Error(/PGRST202|42883|does not exist/.test(t) ? "Run setup37.sql in Supabase first" : `${r.status} ${t.slice(0, 160)}`); }
    return r.json();
  };
  const op = b.op;
  try {
    if (op === "check") return J({ ok: true });

    if (op === "config") { const c = await getCfg();
      return J({ ok: true, switches: { ...SWITCHES, ...(c.switches || {}) }, limits: { ...LIMITS, ...(c.limits || {}) }, announce: c.announce || null, minVer: Number(c.min_ver) || 0, setup29: !!(await db("app_config?select=k&limit=1").then(() => true, () => false)) }); }

    if (op === "list") {
      const [groups, members, P, pres, ot, blk] = await Promise.all([
        db("groups?select=code,name,created_by,created_at&order=created_at"), db("members?select=group_code,user_id,joined_at&order=joined_at"),
        names(), db("presence?select=user_id,updated_at"), db("ot_tokens?select=user_id,last_ping"), opt("blocked?select=user_id")]);
      const S = new Map(pres.map((p: any) => [p.user_id, p.updated_at])), O = new Map(ot.map((o: any) => [o.user_id, o.last_ping])), B = new Set((blk || []).map((x: any) => x.user_id));
      return J({ ok: true, groups: groups.map((g: any) => ({ code: g.code, name: g.name,
        members: members.filter((m: any) => m.group_code === g.code).map((m: any) => {
          const p: any = P.get(m.user_id) || {}, seen = [S.get(m.user_id), O.get(m.user_id)].filter(Boolean).map(t => Date.parse(t as string));
          return { user: m.user_id, name: p.name || "(no name)", color: p.color || "#888", joined: m.joined_at, seen: seen.length ? Math.max(...seen) : null,
            ot: !!O.get(m.user_id) && now - Date.parse(O.get(m.user_id) as string) < 14 * 864e5, admin: g.created_by === m.user_id, blocked: B.has(m.user_id) };
        }) })) });
    }
    if (op === "remove" || op === "makeadmin") {
      if (!CODE.test(b.code || "") || !UUID.test(b.user || "")) return J({ error: "bad request" }, 400);
      if (op === "remove") {
        await db(`members?group_code=eq.${b.code}&user_id=eq.${b.user}`, { method: "DELETE" });
        const g = await db(`groups?code=eq.${b.code}&select=created_by`);
        if (g?.[0]?.created_by === b.user) { const m = await db(`members?group_code=eq.${b.code}&select=user_id&order=joined_at&limit=1`);
          await db(`groups?code=eq.${b.code}`, { method: "PATCH", body: JSON.stringify({ created_by: m?.[0]?.user_id ?? null }) }); }
      } else {
        const m = await db(`members?group_code=eq.${b.code}&user_id=eq.${b.user}&select=user_id`); if (!m?.length) return J({ error: "not in that group" }, 400);
        await db(`groups?code=eq.${b.code}`, { method: "PATCH", body: JSON.stringify({ created_by: b.user }) });
      }
      return J({ ok: true });
    }
    if (op === "moveot") {
      if (!UUID.test(b.from || "") || !UUID.test(b.to || "") || b.from === b.to) return J({ error: "bad request" }, 400);
      const src = await db(`ot_tokens?user_id=eq.${b.from}&select=token`); if (!src?.length) return J({ error: "That account has no OwnTracks connection" }, 400);
      await db(`ot_tokens?user_id=eq.${b.to}`, { method: "DELETE" });
      await db(`ot_tokens?user_id=eq.${b.from}`, { method: "PATCH", body: JSON.stringify({ user_id: b.to }) });
      await db(`my_drives?user_id=eq.${b.from}`, { method: "PATCH", body: JSON.stringify({ user_id: b.to }) });
      return J({ ok: true });
    }
    if (op === "block") {
      if (!UUID.test(b.user || "")) return J({ error: "bad request" }, 400);
      if (b.on) await db("blocked", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify({ user_id: b.user }) });
      else await db(`blocked?user_id=eq.${b.user}`, { method: "DELETE" });
      return J({ ok: true });
    }

    // ---- the approval gate (setup33.sql): who may use the services behind your keys ----
    if (op === "access") {
      const [rows, apv, seen, rv] = await Promise.all([db("access?select=user_id,name,state,note,reason,resends,asked_at,decided_at&order=asked_at.desc"), db("approvers?select=user_id,at"),
        opt("app_seen?select=user_id,ver,at"), opt("access_cfg?select=v&k=eq.review_name")]);
      const S = new Map((seen || []).map((x: any) => [x.user_id, x])), A = new Set(apv.map((x: any) => x.user_id)), P = await names();
      const people = rows.map((r: any) => ({ user: r.user_id, name: r.name, state: A.has(r.user_id) ? "approved" : r.state, note: r.note, reason: r.reason || "", resends: r.resends || 0, asked: r.asked_at, decided: r.decided_at,
        approver: A.has(r.user_id), seen: (S.get(r.user_id) as any)?.at || null, ver: (S.get(r.user_id) as any)?.ver || null }));
      for (const a of apv) if (!rows.some((r: any) => r.user_id === a.user_id))
        people.push({ user: a.user_id, name: (P.get(a.user_id) as any)?.name || "(no name)", state: "approved", note: "", asked: a.at, decided: a.at, approver: true,
          seen: (S.get(a.user_id) as any)?.at || null, ver: (S.get(a.user_id) as any)?.ver || null });
      // setup36.sql: one card of facts per account (device, activity, groups, use), named or not
      const facts = await fetch(`${SBU}/rest/v1/rpc/admin_people`, { method: "POST", headers: H, body: "{}" }).then(async r => r.ok ? r.json() : null).catch(() => null);
      const rc = await opt("recover_codes?select=user_id,made_at,expires_at");                           // setup40.sql: open recovery codes (when made, until when)
      const recover = Object.fromEntries((rc || []).map((x: any) => [x.user_id, { made: x.made_at, expires: x.expires_at }]));
      return J({ ok: true, people, review: rv?.[0]?.v || "", facts, recover });
    }
    // ---- recovery codes and deleting one account (setup40.sql) ----
    if (op === "recovercode") {                                                            // a new one-time code; shown once here, only its hash is kept
      if (!UUID.test(b.user || "")) return J({ error: "bad request" }, 400);
      const u = await fetch(`${SBU}/auth/v1/admin/users/${b.user}`, { headers: { apikey: SK, Authorization: `Bearer ${SK}` } }); await u.text();
      if (!u.ok) return J({ error: "That account doesn't exist any more." }, 404);
      const code = recCode(), expires = new Date(now + 2 * 864e5).toISOString();
      const r = await fetch(`${SBU}/rest/v1/recover_codes`, { method: "POST", headers: { ...H, Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify({ user_id: b.user, code_hash: await sha(code), made_at: new Date().toISOString(), expires_at: expires }) });
      if (!r.ok) { const t = await r.text(); return J({ error: /does not exist|42P01|PGRST20[25]/.test(t) ? "Run setup40.sql in Supabase first" : `${r.status} ${t.slice(0, 160)}` }, 500); }
      return J({ ok: true, code, expires });
    }
    if (op === "recoverstop") {                                                            // cancel an unused code
      if (!UUID.test(b.user || "")) return J({ error: "bad request" }, 400);
      await db(`recover_codes?user_id=eq.${b.user}`, { method: "DELETE" }); return J({ ok: true });
    }
    if (op === "delaccount") {                                                             // same clean-up as Settings → Delete my account, for one account
      if (!UUID.test(b.user || "") || b.confirm !== "DELETE") return J({ error: "bad request" }, 400);
      if ((await db(`approvers?user_id=eq.${b.user}&select=user_id`)).length) return J({ error: "That account is an approver. Tap Stop approving first." }, 400);
      const mine = await db(`groups?created_by=eq.${b.user}&select=code`);                 // groups they run go to the oldest other member
      for (const g of mine || []) {
        const m = await db(`members?group_code=eq.${g.code}&user_id=neq.${b.user}&select=user_id&order=joined_at&limit=1`);
        await db(`groups?code=eq.${g.code}`, { method: "PATCH", body: JSON.stringify({ created_by: m?.[0]?.user_id ?? null }) });
      }
      const failed: string[] = [];
      for (const [t, c] of BY_USER) {
        const r = await fetch(`${SBU}/rest/v1/${t}?${c}=eq.${b.user}`, { method: "DELETE", headers: H });
        if (!r.ok) { const txt = await r.text(); if (!/does not exist|42P01|PGRST20[25]/.test(txt)) failed.push(t); } else await r.text();
      }
      const r = await fetch(`${SBU}/auth/v1/admin/users/${b.user}`, { method: "DELETE", headers: { apikey: SK, Authorization: `Bearer ${SK}` } }); await r.text();
      if (!r.ok && r.status !== 404) return J({ error: "Couldn't delete the login (" + r.status + "). Try again.", failed }, 500);
      return J({ ok: true, failed });
    }
    if (op === "decide") {
      if (!UUID.test(b.user || "") || !["approved", "declined", "pending"].includes(b.state)) return J({ error: "bad request" }, 400);
      if (b.state !== "approved" && (await db(`approvers?user_id=eq.${b.user}&select=user_id`)).length) return J({ error: "That phone is an approver. Take it off the approvers first." }, 400);
      const got = await db(`access?user_id=eq.${b.user}&select=user_id`);
      if (got.length) await db(`access?user_id=eq.${b.user}`, { method: "PATCH", body: JSON.stringify({ state: b.state, decided_at: new Date().toISOString() }) });
      else { const P = await names(); const nm = String((P.get(b.user) as any)?.name || "Unnamed").slice(0, 24);
        await db("access", { method: "POST", body: JSON.stringify({ user_id: b.user, name: nm, state: b.state, decided_at: new Date().toISOString() }) }); }
      return J({ ok: true });
    }
    if (op === "approver") {                                                               // phones that see Friends → Pending and can accept people
      if (!UUID.test(b.user || "")) return J({ error: "bad request" }, 400);
      if (b.on) await db("approvers", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify({ user_id: b.user }) });
      else { const n = (await db("approvers?select=user_id")).length; if (n <= 1) return J({ error: "Keep at least one approver phone." }, 400);
        await db(`approvers?user_id=eq.${b.user}`, { method: "DELETE" }); }
      return J({ ok: true });
    }
    if (op === "review") {                                                                 // the name the App Store reviewer types (approved on the spot); "" turns it off
      const v = String(b.name || "").trim().slice(0, 24);
      await db("access_cfg", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ k: "review_name", v }) });
      return J({ ok: true, review: v });
    }

    // ---- cop reports (last 48 h) ----
    if (op === "reports") {
      const hours = [48, 168, 720].includes(Number(b.hours)) ? Number(b.hours) : 48, since = new Date(now - hours * 36e5).toISOString();
      const [rows, P, blk] = await Promise.all([db(`reports?select=id,user_id,lat,lon,street,created_at,confirms,gones&created_at=gte.${since}&order=created_at.desc&limit=200`), names(), opt("blocked?select=user_id")]);
      const B = new Set((blk || []).map((x: any) => x.user_id));
      return J({ ok: true, hours, reports: rows.map((r: any) => ({ ...r, name: (P.get(r.user_id) as any)?.name || "(no name)", blocked: B.has(r.user_id) })) });
    }
    if (op === "delreports") {                                                            // every cop report one person posted in the window
      if (!UUID.test(b.user || "")) return J({ error: "bad request" }, 400);
      const hours = [48, 168, 720].includes(Number(b.hours)) ? Number(b.hours) : 48, since = new Date(now - hours * 36e5).toISOString();
      const gone = (await db(`reports?user_id=eq.${b.user}&created_at=gte.${since}`, { method: "DELETE", headers: { Prefer: "return=representation" } })) || [];
      const ids = gone.map((r: any) => "f" + r.id); if (ids.length) await db(`sightings?id=in.(${ids.join(",")})`, { method: "DELETE" }).catch(() => {});
      return J({ ok: true, deleted: gone.length });
    }
    if (op === "delreport") {
      const id = Math.floor(Number(b.id)); if (!(id > 0)) return J({ error: "bad request" }, 400);
      await db(`reports?id=eq.${id}`, { method: "DELETE" }); await db(`sightings?id=eq.f${id}`, { method: "DELETE" }).catch(() => {});
      return J({ ok: true });
    }

    // ---- reports about people (Settings → Report or block someone, setup31.sql) and the admin alert (setup32.sql) ----
    if (op === "ureports") {
      const [rows, P, c, blk] = await Promise.all([db("user_reports?select=id,reporter,target,target_name,reason,note,created_at,handled&order=created_at.desc&limit=100"), names(), getCfg(), opt("blocked?select=user_id")]);
      const B = new Set((blk || []).map((x: any) => x.user_id)), nm = (id: string) => (P.get(id) as any)?.name || "(no name)";
      return J({ ok: true, alert: Array.isArray(c.report_alert) ? c.report_alert : [], reports: rows.map((r: any) => ({ id: r.id, reason: r.reason, note: r.note, at: r.created_at, handled: r.handled,
        reporter: r.reporter, reporterName: nm(r.reporter), target: r.target, targetName: r.target ? nm(r.target) : (r.target_name || ""), blocked: !!r.target && B.has(r.target) })) });
    }
    // ---- problems and ideas about the app itself (Settings → Help → Report a problem with Scout, setup39.sql). Private: never sent anywhere else ----
    if (op === "issues") {
      const [rows, P] = await Promise.all([opt("app_issues?select=id,user_id,kind,body,ver,device,created_at,status,admin_note&order=created_at.desc&limit=300"), names()]);
      return J({ ok: true, issues: (rows || []).map((r: any) => ({ id: r.id, user: r.user_id, name: (P.get(r.user_id) as any)?.name || "", kind: r.kind, body: r.body, ver: r.ver, device: r.device,
        at: r.created_at, status: r.status, note: r.admin_note || "" })) });
    }
    if (op === "issueset") {
      const id = Math.floor(Number(b.id)); if (!(id > 0)) return J({ error: "bad request" }, 400);
      const patch: Record<string, string> = {};
      if (b.status !== undefined) { if (!["open", "fixed", "wontfix"].includes(b.status)) return J({ error: "bad request" }, 400); patch.status = b.status; }
      if (b.note !== undefined) patch.admin_note = String(b.note).slice(0, 500);
      if (b.del) { await db(`app_issues?id=eq.${id}`, { method: "DELETE" }); return J({ ok: true }); }
      if (!Object.keys(patch).length) return J({ error: "bad request" }, 400);
      await db(`app_issues?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(patch) });
      return J({ ok: true });
    }
    if (op === "ureportdone") {
      const id = Math.floor(Number(b.id)); if (!(id > 0)) return J({ error: "bad request" }, 400);
      await db(`user_reports?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ handled: b.undo ? false : true }) });
      return J({ ok: true });
    }
    if (op === "ualert") {                                                                   // which accounts get a phone notification for a new report
      if (!UUID.test(b.user || "")) return J({ error: "bad request" }, 400);
      if (b.on && !((await db(`push_subs?user_id=eq.${b.user}&select=endpoint&limit=1`)) || []).length)
        return J({ error: "Turn on alerts in Scout on this phone first (Home Screen version), then try again." }, 400);
      const c = await getCfg(), list = new Set((Array.isArray(c.report_alert) ? c.report_alert : []).filter((x: string) => UUID.test(x)));
      if (b.on) list.add(b.user); else list.delete(b.user);
      await setCfg("report_alert", [...list].slice(0, 5));
      return J({ ok: true, alert: [...list] });
    }

    // ---- who's online ----
    if (op === "online") {
      const [seen, pres, P, ot] = await Promise.all([opt("app_seen?select=user_id,ver,at&order=at.desc&limit=300"), db("presence?select=user_id,driving,updated_at,src"), names(), db("ot_tokens?select=user_id,last_ping")]);
      const m = new Map<string, any>();
      for (const s of seen || []) m.set(s.user_id, { user: s.user_id, ver: s.ver, app: Date.parse(s.at) });
      for (const p of pres) { const x = m.get(p.user_id) || { user: p.user_id }; x.drive = p.driving && now - Date.parse(p.updated_at) < 10 * 6e4; x.src = p.src; x.pres = Date.parse(p.updated_at); m.set(p.user_id, x); }
      for (const o of ot) if (o.last_ping) { const x = m.get(o.user_id) || { user: o.user_id }; x.ot = Date.parse(o.last_ping); m.set(o.user_id, x); }
      const out = [...m.values()].map(x => ({ ...x, name: (P.get(x.user) as any)?.name || "(no name)", color: (P.get(x.user) as any)?.color || "#888", last: Math.max(x.app || 0, x.pres || 0, x.ot || 0) }))
        .filter(x => x.last && now - x.last < 7 * 864e5).sort((a, c) => c.last - a.last);
      return J({ ok: true, people: out, appSeen: (seen || []).length > 0 });
    }

    // ---- usage + limits ----
    if (op === "usage") {
      const day = new Date().toISOString().slice(0, 10);
      const [uses, cams, P, c] = await Promise.all([db(`fn_uses?select=kind,uid&at=gte.${day}T00:00:00Z&limit=20000`), db(`camscan_use?select=user_id,n&day=eq.${day}`), names(), getCfg()]);
      const by: Record<string, { total: number; people: Record<string, number> }> = {};
      const add = (k: string, u: string, n = 1) => { const x = by[k] ||= { total: 0, people: {} }; x.total += n; x.people[u] = (x.people[u] || 0) + n; };
      for (const u of uses) add(u.kind, u.uid || "?");
      for (const x of cams) add("camscan", x.user_id, x.n);
      const nm = (u: string) => (P.get(u) as any)?.name || "(no name)";
      return J({ ok: true, day, limits: { ...LIMITS, ...(c.limits || {}) }, usage: Object.fromEntries(Object.entries(by).map(([k, v]) => [k, { total: v.total,
        top: Object.entries(v.people).sort((a, z) => z[1] - a[1]).slice(0, 5).map(([u, n]) => ({ name: nm(u), user: u, n })) }])) });
    }
    if (op === "setlimits") {
      const l: Record<string, number> = {}; for (const k of Object.keys(LIMITS)) { const v = Math.round(Number(b.limits?.[k])); if (v >= 0 && v <= 100000) l[k] = v; }
      await setCfg("limits", l); return J({ ok: true, limits: { ...LIMITS, ...l } });
    }

    // ---- API use per service and per person, switches per person, alerts (setup37.sql) ----
    if (op === "api") {
      const days = Math.max(7, Math.min(90, Math.round(Number(b.days)) || 30));
      const [x, P, c] = await Promise.all([rpc("admin_api", { p_days: days }), names(), getCfg()]);
      const ids = new Set<string>([...(x.rows || []).map((r: any) => r[1]), ...(x.off || []).map((r: any) => r[0])]), people: Record<string, any> = {};
      for (const u of ids) { const p: any = u === NOBODY ? { name: "Not known (older counts)", color: "#6b7280", unnamed: true } : P.get(u) || {}; people[u] = { name: p.name || "(no name)", color: p.color || "#888", unnamed: !!p.unnamed }; }
      return J({ ok: true, days, ...x, people, caps: { ...CAPS, ...(c.api_caps || {}) }, alert: { on: true, pct: 80, ...(c.api_alert || {}) },
        switches: { ...SWITCHES, ...(c.switches || {}) }, kinds: KINDS });
    }
    if (op === "setcaps") {
      const l: Record<string, number> = {}; for (const k of Object.keys(CAPS)) { const v = Math.round(Number(b.caps?.[k])); if (v >= 0 && v <= 10_000_000) l[k] = v; }
      await setCfg("api_caps", l);
      if (b.alert) await setCfg("api_alert", { on: b.alert.on !== false, pct: Math.max(10, Math.min(99, Math.round(Number(b.alert.pct)) || 80)) });
      return J({ ok: true });
    }
    if (op === "useroff") {                                                                 // one service off (or back on) for one person
      if (!UUID.test(b.user || "") || !KINDS.includes(b.kind)) return J({ error: "bad request" }, 400);
      if (b.off) await db("api_user_off", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify({ user_id: b.user, kind: b.kind }) });
      else await db(`api_user_off?user_id=eq.${b.user}&kind=eq.${b.kind}`, { method: "DELETE" });
      return J({ ok: true });
    }
    if (op === "testalert") {                                                               // the usage alert, once, to the approvers' phones
      const [ap, ps] = await Promise.all([db("approvers?select=user_id"), db("push_subs?select=user_id")]);
      const have = new Set(ps.map((p: any) => p.user_id)), to = [...new Set(ap.map((a: any) => a.user_id))].filter(u => have.has(u)), at = new Date().toISOString();
      if (to.length) await db("trip_alerts", { method: "POST", body: JSON.stringify(to.map(u => ({ user_id: u, k: "api_cap", fire_at: at, title: "⚠️ Scout API use", body: "Test: this is how a usage alert looks.", url: "./" }))) });
      return J({ ok: true, sent: to.length });
    }
    if (op === "growth") return J({ ok: true, ...(await rpc("admin_growth", { p_days: Math.max(7, Math.min(180, Math.round(Number(b.days)) || 60)) })) });

    // ---- server health ----
    if (op === "health") {
      const T = async (name: string, group: string, fn: () => Promise<{ state: "ok" | "warn" | "bad"; detail: string; value?: string }>) => {
        const t0 = Date.now();
        try { const r = await Promise.race([fn(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("no answer in 8 s")), 8000))]); return { name, group, ...r, ms: Date.now() - t0 }; }
        catch (e) { return { name, group, state: "bad", detail: String((e as Error).message || e).slice(0, 100), ms: Date.now() - t0 }; }
      };
      const head = async (url: string, init: RequestInit = {}) => { const r = await fetch(url, { ...init, signal: AbortSignal.timeout(7000) }); const b = await r.arrayBuffer(); return { r, n: b.byteLength }; };
      const kb = (n: number) => n > 1e6 ? (n / 1e6).toFixed(1) + " MB" : Math.round(n / 1024) + " KB";
      const ago = (t: number) => { const m = Math.round((now - t) / 6e4); return m < 60 ? m + " min ago" : m < 2880 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " days ago"; };
      const count = async (path: string) => { const r = await fetch(`${SBU}/rest/v1/${path}${path.includes("?") ? "&" : "?"}select=*&limit=1`, { headers: { ...H, Prefer: "count=exact" } });
        if (!r.ok) throw new Error("HTTP " + r.status); await r.text(); return Number((r.headers.get("content-range") || "/0").split("/")[1]) || 0; };
      const tok = Deno.env.get("GH_TOKEN"), repo = Deno.env.get("GH_REPO") || "sebas2007/Cop-tracker";
      const ghApi = async (path: string) => { const r = await fetch(`https://api.github.com/${path}`, { headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), Accept: "application/vnd.github+json", "User-Agent": "Scout" }, signal: AbortSignal.timeout(7000) });
        if (!r.ok) throw new Error("GitHub " + r.status); return r.json(); };
      const lastData = async (path: string) => { const j = await ghApi(`repos/${repo}/commits?sha=data&per_page=1${path ? "&path=" + encodeURIComponent(path) : ""}`); const t = Date.parse(j?.[0]?.commit?.committer?.date || ""); if (!t) throw new Error("never"); return t; };
      const fresh = (t: number, okH: number, warnH: number) => (now - t) / 36e5 <= okH ? "ok" : (now - t) / 36e5 <= warnH ? "warn" : "bad";
      const day = new Date().toISOString().slice(0, 10), since24 = new Date(now - 864e5).toISOString(), since10 = new Date(now - 6e5).toISOString();
      const ttKey = (Deno.env.get("TOMTOM_KEY") || "").trim().replace(/^["']|["']$/g, ""), gem = Deno.env.get("GEMINI_API_KEY") || "";
      const c = await getCfg(), L = { ...LIMITS, ...(c.limits || {}) };
      const MTA = "https://api-endpoint.mta.info/Dataservice/mtagtfsfeeds/";
      const checks = await Promise.all([
        // outside services the app depends on
        T("TomTom traffic", "Outside services", async () => { if (!ttKey) return { state: "warn", detail: "no TOMTOM_KEY secret" };
          const { r, n } = await head(`https://api.tomtom.com/traffic/map/4/tile/flow/relative0-dark/10/301/384.png?key=${encodeURIComponent(ttKey)}`); return { state: r.ok ? "ok" : "bad", detail: r.ok ? `key works · test tile ${kb(n)}` : "TomTom says " + r.status }; }),
        T("Gemini (AI camera check)", "Outside services", async () => { if (!gem) return { state: "warn", detail: "no GEMINI_API_KEY secret" };
          const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=50`, { headers: { "x-goog-api-key": gem }, signal: AbortSignal.timeout(7000) });
          const j = await r.json().catch(() => ({})); const ms = (j.models || []).map((m: any) => m.name).filter((x: string) => /flash/.test(x)).length;
          return { state: r.ok ? "ok" : "bad", detail: r.ok ? `key works · ${ms} Flash models available` : "Google says " + r.status }; }),
        T("GitHub (data + YOLO jobs)", "Outside services", async () => { if (!tok) return { state: "warn", detail: "no GH_TOKEN secret" }; const j = await ghApi("rate_limit"); const cr = j.resources?.core || {};
          return { state: cr.remaining > 200 ? "ok" : "warn", detail: `token works · ${cr.remaining}/${cr.limit} API calls left this hour` }; }),
        T("MTA LIRR live feed", "Outside services", async () => { const { r, n } = await head(MTA + "lirr%2Fgtfs-lirr"); return { state: r.ok && n > 2000 ? "ok" : "warn", detail: r.ok ? `${kb(n)} of live train data` : "HTTP " + r.status }; }),
        T("MTA Metro-North live feed", "Outside services", async () => { const { r, n } = await head(MTA + "mnr%2Fgtfs-mnr"); return { state: r.ok && n > 2000 ? "ok" : "warn", detail: r.ok ? `${kb(n)} of live train data` : "HTTP " + r.status }; }),
        T("MTA subway live feed", "Outside services", async () => { const { r, n } = await head(MTA + "nyct%2Fgtfs"); return { state: r.ok && n > 2000 ? "ok" : "warn", detail: r.ok ? `${kb(n)} (1-7 lines)` : "HTTP " + r.status }; }),
        T("IndyGo live buses", "Outside services", async () => { const { r, n } = await head("https://realtime.indygo.net/infopoint/GTFS-Realtime.ashx?&Type=TripUpdate"); return { state: r.ok ? (n > 500 ? "ok" : "warn") : "bad", detail: r.ok ? (n > 500 ? `${kb(n)} of live bus data` : "answering, but no buses running right now") : "HTTP " + r.status }; }),
        T("Weather (NWS)", "Outside services", async () => { const { r } = await head("https://api.weather.gov/alerts/active/count", { headers: { "User-Agent": "Scout (github.com/sebas2007/Cop-tracker)", Accept: "application/geo+json" } }); return { state: r.ok ? "ok" : "bad", detail: r.ok ? "weather alerts answering" : "HTTP " + r.status }; }),
        T("Driving routes (OSRM)", "Outside services", async () => { const { r } = await head("https://router.project-osrm.org/route/v1/driving/-73.1,40.8;-73.0,40.8?overview=false"); return { state: r.ok ? "ok" : "bad", detail: r.ok ? "routing server answering" : "HTTP " + r.status }; }),
        T("Walking + 2nd routes (Valhalla)", "Outside services", async () => { const { r } = await head("https://valhalla1.openstreetmap.de/status"); return { state: r.ok ? "ok" : "bad", detail: r.ok ? "routing server answering" : "HTTP " + r.status }; }),
        T("Push notifications", "Outside services", async () => { const ok = !!(Deno.env.get("VAPID_PUBLIC") && Deno.env.get("VAPID_PRIVATE")); const n = await count("push_subs");
          return { state: ok ? "ok" : "bad", detail: ok ? `${n} phone${n === 1 ? "" : "s"} signed up for alerts` : "VAPID keys missing" }; }),
        // how fresh the data is
        T("Laptop logger (live police)", "Data freshness", async () => { const r = await fetch(`https://raw.githubusercontent.com/${repo}/data/live.json?t=${now}`, { signal: AbortSignal.timeout(7000) }); const j = await r.json(); const t = Number(j.updated) || 0, ev = Number(j.every) || 5;
          return { state: t && (now - t) / 6e4 <= ev * 2.5 ? "ok" : t && (now - t) / 36e5 < 24 ? "warn" : "bad", detail: t ? `last update ${ago(t)} (every ${ev >= 60 ? Math.round(ev / 60) + " h" : ev + " min"})` : "no updates yet" }; }),
        T("Hotspots", "Data freshness", async () => { const t = await lastData("hotspots.json"); return { state: fresh(t, 13, 48), detail: "rebuilt " + ago(t) }; }),
        T("Traffic cameras", "Data freshness", async () => { const t = await lastData("tc"); return { state: fresh(t, 30, 96), detail: "list updated " + ago(t) }; }),
        T("Transit schedules", "Data freshness", async () => { const t = await lastData("transit/cities.json"); return { state: fresh(t, 26, 72), detail: "11 areas, rebuilt " + ago(t) }; }),
        T("Police sightings", "Data freshness", async () => { const r = await db("sightings?select=seen&order=seen.desc&limit=1"); const t = Number(r?.[0]?.seen) || 0; const n = await count(`sightings?seen=gte.${now - 864e5}`);
          return { state: t && now - t < 864e5 ? "ok" : "warn", detail: t ? `newest ${ago(t)} · ${n} in the last 24 h` : "none yet" }; }),
        // the database
        T("Accounts", "Database", async () => { const r = await fetch(`${SBU}/auth/v1/admin/users?page=1&per_page=1`, { headers: { apikey: SK, Authorization: `Bearer ${SK}` } }); const j = await r.json().catch(() => ({}));
          const tot = Number(r.headers.get("x-total-count")) || j.total || 0; const named = await count("profiles"); return { state: "ok", value: String(tot), detail: `${named} with a name · ${Math.max(0, tot - named)} unnamed` }; }),
        T("Groups", "Database", async () => { const [g, m] = await Promise.all([count("groups"), count("members")]); return { state: "ok", value: String(g), detail: `${m} memberships` }; }),
        T("Driving right now", "Database", async () => { const n = await count(`presence?driving=eq.true&updated_at=gte.${since10}`); return { state: "ok", value: String(n), detail: "sharing their drive in the last 10 min" }; }),
        T("Opened the app today", "Database", async () => { const n = await count(`app_seen?at=gte.${since24}`); return { state: "ok", value: String(n), detail: "people in the last 24 h" }; }),
        T("Cop reports", "Database", async () => { const n = await count(`reports?created_at=gte.${since24}`); return { state: "ok", value: String(n), detail: "posted in the last 24 h" }; }),
        T("AI camera checks", "Database", async () => { const [a, p] = await Promise.all([count(`cam_ai?at=gte.${since24}`), count(`cam_ai?at=gte.${since24}&verdict=eq.police`)]); return { state: "ok", value: String(a), detail: `last 24 h · ${p} said police` }; }),
        T("Trip reminders waiting", "Database", async () => { const n = await count("trip_alerts?sent_at=is.null"); return { state: "ok", value: String(n), detail: "push reminders queued" }; }),
        // today's use against the free plans
        T("Gemini checks today", "Free plan use today", async () => { const rows = await db(`camscan_use?select=n&day=eq.${day}`); const n = rows.reduce((a: number, x: any) => a + x.n, 0);
          return { state: n < 1200 ? "ok" : n < 1500 ? "warn" : "bad", value: `${n} / 1500`, detail: "everyone together (the app's own cap)" }; }),
        T("TomTom calls today", "Free plan use today", async () => { const n = await count(`fn_uses?kind=eq.tomtom&at=gte.${day}T00:00:00Z`);
          return { state: n < 2000 ? "ok" : n < 2500 ? "warn" : "bad", value: `${n} / 2500`, detail: "routes + incidents (TomTom's free daily amount); map tiles are separate" }; }),
        T("Route watch today", "Free plan use today", async () => { const n = await count(`fn_uses?kind=eq.route&at=gte.${day}T00:00:00Z`); return { state: "ok", value: String(n), detail: `GitHub camera runs from drivers (each person max ${L.route})` }; }),
        T("YOLO alone (when Gemini is out)", "AI cameras", async () => { const cal = c.yolo_cal || {}; if (!cal.t) return { state: "warn", detail: "still learning: needs Gemini answers first (setup30.sql)" };
          return { state: "ok", value: `≥ ${Math.round(cal.t * 100)}%`, detail: cal.p != null ? `YOLO must be this sure · then ${Math.round(cal.p * 100)}% were real police · from ${cal.total} Gemini answers` : `safe default until there are 30 Gemini answers (${cal.total} so far)` }; }),
        T("Training pictures for YOLO", "AI cameras", async () => { const [all, pol, wk] = await Promise.all([count("yolo_labels"), count("yolo_labels?label=eq.police"), count(`yolo_labels?created_at=gte.${new Date(now - 7 * 864e5).toISOString()}`)]);
          return { state: "ok", value: String(all), detail: `${pol} police · ${all - pol} look-alikes · ${wk} new this week · retrains every Sunday` }; }),
        T("YOLO scans today", "Free plan use today", async () => { const n = await count(`fn_uses?kind=eq.yolo&at=gte.${day}T00:00:00Z`); return { state: "ok", value: String(n), detail: `manual scans (each person max ${L.yolo})` }; }),
      ]);
      const cron = await fetch(`${SBU}/rest/v1/rpc/admin_health`, { method: "POST", headers: H, body: "{}" }).then(async r => r.ok ? r.json() : null).catch(() => null);
      const runs = await Promise.all(["data.yml", "camwatch.yml", "transit.yml", "fetch.yml"].map(async wf => {
        if (!tok) return null;
        try { const j = await ghApi(`repos/${repo}/actions/workflows/${wf}/runs?per_page=10`); const rs = j.workflow_runs || [], x = rs[0];
          if (!x) return { wf, status: "never" };
          const done = rs.filter((r: any) => r.status === "completed"), okN = done.filter((r: any) => r.conclusion === "success").length;
          const dur = x.status === "completed" ? Math.round((Date.parse(x.updated_at) - Date.parse(x.run_started_at || x.created_at)) / 1000) : null;
          return { wf, status: x.status, result: x.conclusion, at: x.run_started_at || x.created_at, title: x.display_title, dur, okN, doneN: done.length }; }
        catch { return { wf, error: "GitHub didn't answer" }; } }));
      return J({ ok: true, checks, cron, runs, setup29: cron !== null, at: now });
    }

    // ---- announcement: banner in the app and/or a push notification ----
    if (op === "announce") {
      const text = String(b.text || "").trim().slice(0, 240); if (!text) return J({ error: "Write something first" }, 400);
      let pushed = 0;
      if (b.banner !== false) await setCfg("announce", { id: String(now), text, at: new Date().toISOString() });
      if (b.push) {
        let users: string[];
        if (b.code && CODE.test(b.code)) users = (await db(`members?group_code=eq.${b.code}&select=user_id`)).map((m: any) => m.user_id);
        else users = [...new Set((await db("push_subs?select=user_id")).map((p: any) => p.user_id))] as string[];
        const at = new Date().toISOString();
        if (users.length) await db("trip_alerts", { method: "POST", body: JSON.stringify(users.map(u => ({ user_id: u, k: "announce", fire_at: at, title: "📣 Scout", body: text, url: "./" }))) });
        pushed = users.length;                                                            // drive-watch sends them within a minute
      }
      return J({ ok: true, pushed });
    }
    if (op === "unannounce") { await setCfg("announce", {}); return J({ ok: true }); }

    // ---- group tools ----
    if (op === "grename") {
      const name = String(b.name || "").trim().slice(0, 32); if (!CODE.test(b.code || "") || !name) return J({ error: "bad request" }, 400);
      await db(`groups?code=eq.${b.code}`, { method: "PATCH", body: JSON.stringify({ name }) }); return J({ ok: true });
    }
    if (op === "gdelete") { if (!CODE.test(b.code || "")) return J({ error: "bad request" }, 400); await db(`groups?code=eq.${b.code}`, { method: "DELETE" }); return J({ ok: true }); }
    if (op === "gnewcode") {                                                              // same group and members, new invite code (old one stops working)
      if (!CODE.test(b.code || "")) return J({ error: "bad request" }, 400);
      const g = (await db(`groups?code=eq.${b.code}&select=name,created_by,created_at`))?.[0]; if (!g) return J({ error: "no such group" }, 400);
      let c = newCode(); for (let i = 0; i < 5 && (await db(`groups?code=eq.${c}&select=code`)).length; i++) c = newCode();
      await db("groups", { method: "POST", body: JSON.stringify({ code: c, ...g }) });
      await db(`members?group_code=eq.${b.code}`, { method: "PATCH", body: JSON.stringify({ group_code: c }) });
      await db(`meetups?group_code=eq.${b.code}`, { method: "PATCH", body: JSON.stringify({ group_code: c }) }).catch(() => {});
      await db(`groups?code=eq.${b.code}`, { method: "DELETE" });
      return J({ ok: true, code: c });
    }

    // ---- clean up unused accounts: in no group and not seen for N days ----
    if (op === "cleanlist" || op === "cleando") {
      const days = Math.max(1, Math.min(365, Number(b.days) || 14)), cut = now - days * 864e5;
      const all: any[] = [];
      for (let page = 1; page <= 10; page++) {
        const r = await fetch(`${SBU}/auth/v1/admin/users?page=${page}&per_page=500`, { headers: { apikey: SK, Authorization: `Bearer ${SK}` } });
        if (!r.ok) throw new Error("auth " + r.status); const j = await r.json(); const us = j.users || []; all.push(...us); if (us.length < 500) break;
      }
      const [mem, pres, ot, seen, P] = await Promise.all([db("members?select=user_id"), db("presence?select=user_id,updated_at"), db("ot_tokens?select=user_id,last_ping"), opt("app_seen?select=user_id,at"), names()]);
      const kept = [...((await opt("access?select=user_id&state=eq.approved")) || []), ...((await opt("approvers?select=user_id")) || [])].map((x: any) => x.user_id);
      const inGroup = new Set([...mem.map((m: any) => m.user_id), ...kept]), last = new Map<string, number>();   // approved people are never cleaned up
      const bump = (u: string, t?: string | null) => { if (t) last.set(u, Math.max(last.get(u) || 0, Date.parse(t))); };
      pres.forEach((p: any) => bump(p.user_id, p.updated_at)); ot.forEach((o: any) => bump(o.user_id, o.last_ping)); (seen || []).forEach((s: any) => bump(s.user_id, s.at));
      const stale = all.filter(u => !inGroup.has(u.id)).map(u => ({ user: u.id, name: (P.get(u.id) as any)?.name || "(no name)",
        last: Math.max(last.get(u.id) || 0, Date.parse(u.last_sign_in_at || u.created_at || 0) || 0) })).filter(u => u.last < cut).sort((a, z) => a.last - z.last);
      if (op === "cleanlist") return J({ ok: true, days, total: all.length, stale });
      const want = new Set((Array.isArray(b.users) ? b.users : []).filter((u: string) => UUID.test(u)));
      let n = 0; for (const u of stale.filter(s => want.has(s.user)).slice(0, 300)) {
        const r = await fetch(`${SBU}/auth/v1/admin/users/${u.user}`, { method: "DELETE", headers: { apikey: SK, Authorization: `Bearer ${SK}` } }); if (r.ok) n++; }
      return J({ ok: true, deleted: n });
    }

    // ---- feature switches + force update ----
    if (op === "switches") {
      const s: Record<string, boolean> = {}; for (const k of Object.keys(SWITCHES)) if (typeof b.switches?.[k] === "boolean") s[k] = b.switches[k];
      const c = await getCfg(); await setCfg("switches", { ...(c.switches || {}), ...s }); return J({ ok: true });
    }
    if (op === "forceupdate") {
      const v = Math.round(Number(b.ver)); if (!(v > 0 && v < 100000)) return J({ error: "bad version" }, 400);
      await setCfg("min_ver", v); return J({ ok: true, minVer: v });
    }
    return J({ error: "op?" }, 400);
  } catch (e) { return J({ error: String((e as Error).message || e).slice(0, 200) }, 500); }
});
