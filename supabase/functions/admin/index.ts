// Scout "admin" Edge Function: the password-protected admin tools in Settings → Admin.
// Same password as "Update data now" (the RUN_PASS secret). Never stored in the app; the app only keeps it in memory while open.
//   op=check                         is the password right?
//   op=list                          every group with its members (name, last seen, OwnTracks connected, who's the group admin)
//   op=remove     code, user         take someone out of a group
//   op=makeadmin  code, user         make someone the group's admin
//   op=moveot     from, to           move an OwnTracks connection (and drive history) from an old account to a new one
// Deploy as  admin  (Verify JWT off).
const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, CODE = /^[A-Z2-9]{6}$/;
let fails: number[] = [];

async function same(a: string, b: string) {
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return J({ error: "POST only" }, 405);
  const pass = Deno.env.get("RUN_PASS"); if (!pass) return J({ error: "Set the RUN_PASS secret first." }, 500);
  const now = Date.now(); fails = fails.filter(t => now - t < 15 * 6e4);
  if (fails.length >= 5) return J({ error: "Too many wrong passwords. Try again in 15 minutes." }, 429);
  let b: Record<string, string> = {}; try { b = await req.json(); } catch { /* empty */ }
  if (!(await same(String(b.pass ?? ""), pass))) { fails.push(now); return J({ error: "Wrong password" }, 401); }

  const SBU = Deno.env.get("SUPABASE_URL")!, SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const H = { apikey: SK, Authorization: `Bearer ${SK}`, "Content-Type": "application/json", Prefer: "return=minimal" };
  const db = async (path: string, init: RequestInit = {}) => {
    const r = await fetch(`${SBU}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
    if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 160)}`);
    const t = await r.text(); return t ? JSON.parse(t) : null;
  };
  const op = b.op;
  try {
    if (op === "check") return J({ ok: true });
    if (op === "list") {
      const [groups, members, profiles, pres, ot] = await Promise.all([
        db("groups?select=code,name,created_by,created_at&order=created_at"), db("members?select=group_code,user_id,joined_at&order=joined_at"),
        db("profiles?select=id,name,color"), db("presence?select=user_id,updated_at"), db("ot_tokens?select=user_id,last_ping")]);
      const P = new Map(profiles.map((p: any) => [p.id, p])), S = new Map(pres.map((p: any) => [p.user_id, p.updated_at])), O = new Map(ot.map((o: any) => [o.user_id, o.last_ping]));
      return J({ ok: true, groups: groups.map((g: any) => ({ code: g.code, name: g.name,
        members: members.filter((m: any) => m.group_code === g.code).map((m: any) => {
          const p: any = P.get(m.user_id) || {}, seen = [S.get(m.user_id), O.get(m.user_id)].filter(Boolean).map(t => Date.parse(t as string));
          return { user: m.user_id, name: p.name || "(no name)", color: p.color || "#888", joined: m.joined_at, seen: seen.length ? Math.max(...seen) : null,
            ot: !!O.get(m.user_id) && now - Date.parse(O.get(m.user_id) as string) < 14 * 864e5, admin: g.created_by === m.user_id };
        }) })) });
    }
    if (op === "remove" || op === "makeadmin") {
      if (!CODE.test(b.code || "") || !UUID.test(b.user || "")) return J({ error: "bad request" }, 400);
      if (op === "remove") {
        await db(`members?group_code=eq.${b.code}&user_id=eq.${b.user}`, { method: "DELETE" });
        const g = await db(`groups?code=eq.${b.code}&select=created_by`);                // removed the admin: the longest-standing member takes over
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
      await db(`ot_tokens?user_id=eq.${b.to}`, { method: "DELETE" });                    // the new account's unused setup link
      await db(`ot_tokens?user_id=eq.${b.from}`, { method: "PATCH", body: JSON.stringify({ user_id: b.to }) });
      await db(`my_drives?user_id=eq.${b.from}`, { method: "PATCH", body: JSON.stringify({ user_id: b.to }) });
      return J({ ok: true });
    }
    return J({ error: "op?" }, 400);
  } catch (e) { return J({ error: String(e).slice(0, 200) }, 500); }
});
