// Scout "delete-me" Edge Function: Settings → Delete my account.
// Deletes the signed-in person's account and everything tied to it on the server:
// name, approval request, group memberships, reports and votes, shared drives, push sign-ups, reminders, OwnTracks link, usage counters.
// Groups they made stay for the other members (the oldest remaining member becomes the admin).
// Deploy as  delete-me  (Verify JWT off: it checks the sign-in itself, like the tomtom function).
import { createRemoteJWKSet, jwtVerify } from "npm:jose@5.9.6";

const CORS = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const J = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { ...CORS, "Content-Type": "application/json" } });
const SBU = Deno.env.get("SUPABASE_URL")!;
const JWKS = createRemoteJWKSet(new URL(`${SBU}/auth/v1/.well-known/jwks.json`));

// every table with a column pointing at the person
const BY_USER: [string, string][] = [
  ["report_votes", "user_id"], ["reports", "user_id"], ["fish_reports", "user_id"], ["presence", "user_id"], ["shares", "user_id"],
  ["my_drives", "user_id"], ["stats", "user_id"], ["push_subs", "user_id"], ["trip_alerts", "user_id"], ["ot_tokens", "user_id"],
  ["ot_watch", "user_id"], ["cop_pushed", "user_id"], ["meetup_status", "user_id"], ["meetups", "created_by"], ["app_seen", "user_id"],
  ["camscan_use", "user_id"], ["fn_uses", "uid"], ["yolo_scans", "uid"], ["blocked", "user_id"], ["members", "user_id"], ["access", "user_id"], ["profiles", "id"],
];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return J({ error: "POST only" }, 405);
  const a = req.headers.get("authorization") || "";
  let uid = "";
  try { const { payload } = await jwtVerify(a.replace(/^Bearer\s+/i, "").trim(), JWKS); uid = String(payload.sub || ""); } catch { /* bad token */ }
  if (!/^[0-9a-f-]{36}$/.test(uid)) return J({ error: "Not signed in" }, 401);
  let b: Record<string, unknown> = {}; try { b = await req.json(); } catch { /* empty */ }
  if (b.confirm !== "DELETE") return J({ error: "Missing confirmation" }, 400);

  const SK = Deno.env.get("SB_SECRET_KEY") ?? Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const H = { apikey: SK, Authorization: `Bearer ${SK}`, "Content-Type": "application/json", Prefer: "return=minimal" };
  const db = (path: string, init: RequestInit = {}) => fetch(`${SBU}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });

  // groups they created: hand them to the oldest other member (or leave them without an admin)
  const mine = await (await db(`groups?created_by=eq.${uid}&select=code`)).json().catch(() => []);
  for (const g of Array.isArray(mine) ? mine : []) {
    const m = await (await db(`members?group_code=eq.${g.code}&user_id=neq.${uid}&select=user_id&order=joined_at&limit=1`)).json().catch(() => []);
    await db(`groups?code=eq.${g.code}`, { method: "PATCH", body: JSON.stringify({ created_by: m?.[0]?.user_id ?? null }) });
  }
  const failed: string[] = [];
  for (const [t, c] of BY_USER) {
    const r = await db(`${t}?${c}=eq.${uid}`, { method: "DELETE" });
    if (!r.ok) { const txt = await r.text(); if (!/does not exist|42P01|PGRST20[25]/.test(txt)) failed.push(t); } else await r.text();
  }
  // finally the account itself
  const r = await fetch(`${SBU}/auth/v1/admin/users/${uid}`, { method: "DELETE", headers: { apikey: SK, Authorization: `Bearer ${SK}` } });
  if (!r.ok) return J({ error: "Couldn't delete the account (" + r.status + "). Try again.", failed }, 500);
  return J({ ok: true, failed });
});
