// Scout "admin" Edge Function: the password-protected tools in Settings → Admin.
// Same password as "Update data now" (the RUN_PASS secret). Never stored in the app; the app keeps it in memory while open.
// Needs setup29.sql for: switches, limits, announcement, force update, blocking, who's online, server health.
//   check · config · list · remove · makeadmin · moveot · block
//   reports · delreport · online · usage · setlimits · health · announce · unannounce
//   grename · gdelete · gnewcode · cleanlist · cleando · switches · forceupdate
// Deploy as  admin  (Verify JWT off).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, CODE = /^[A-Z2-9]{6}$/;
const LIMITS = { tomtom_api: 400, tomtom_tiles: 4000, yolo: 12, route: 60, camscan: 40 };     // defaults: per person per day
const SWITCHES = { tomtom: true, camscan: true, yolo: true };
let fails: number[] = [];

async function same(a: string, b: string) {
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0;
}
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
  const names = async () => new Map(((await db("profiles?select=id,name,color")) || []).map((p: any) => [p.id, p]));
  const gh = async (wf: string) => {                                                      // latest run of a GitHub workflow (GH_TOKEN)
    const tok = Deno.env.get("GH_TOKEN"); if (!tok) return null;
    const repo = Deno.env.get("GH_REPO") || "sebas2007/Cop-tracker";
    try { const r = await fetch(`https://api.github.com/repos/${repo}/actions/workflows/${wf}/runs?per_page=1`, { headers: { Authorization: `Bearer ${tok}`, Accept: "application/vnd.github+json", "User-Agent": "Scout" } });
      if (!r.ok) return { wf, error: "GitHub " + r.status }; const x = (await r.json()).workflow_runs?.[0];
      return x ? { wf, status: x.status, result: x.conclusion, at: x.run_started_at || x.created_at, title: x.display_title } : { wf, status: "never" }; } catch { return { wf, error: "offline" }; }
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

    // ---- cop reports (last 48 h) ----
    if (op === "reports") {
      const since = new Date(now - 48 * 36e5).toISOString();
      const [rows, P, blk] = await Promise.all([db(`reports?select=id,user_id,lat,lon,street,created_at,confirms,gones&created_at=gte.${since}&order=created_at.desc&limit=200`), names(), opt("blocked?select=user_id")]);
      const B = new Set((blk || []).map((x: any) => x.user_id));
      return J({ ok: true, reports: rows.map((r: any) => ({ ...r, name: (P.get(r.user_id) as any)?.name || "(no name)", blocked: B.has(r.user_id) })) });
    }
    if (op === "delreport") {
      const id = Math.floor(Number(b.id)); if (!(id > 0)) return J({ error: "bad request" }, 400);
      await db(`reports?id=eq.${id}`, { method: "DELETE" }); await db(`sightings?id=eq.f${id}`, { method: "DELETE" }).catch(() => {});
      return J({ ok: true });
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

    // ---- server health ----
    if (op === "health") {
      const cron = await fetch(`${SBU}/rest/v1/rpc/admin_health`, { method: "POST", headers: H, body: "{}" }).then(async r => r.ok ? r.json() : null).catch(() => null);
      const runs = await Promise.all(["data.yml", "camwatch.yml", "transit.yml", "fetch.yml"].map(gh));
      return J({ ok: true, cron, runs, setup29: cron !== null });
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
      const inGroup = new Set(mem.map((m: any) => m.user_id)), last = new Map<string, number>();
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
