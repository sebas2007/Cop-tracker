-- LI Heat setup 15: OwnTracks health checks in the app (Friends → OwnTracks)
--   OwnTracks reports its own status when asked: location permission (Always / While Using), Background App Refresh,
--   app version. The server asks for it now and then, stores it, and the app shows a green/red checklist.
-- Run once in Supabase → SQL Editor. Safe to run again. Then deploy the new "owntracks" function.

alter table ot_tokens add column if not exists ot_status jsonb;
alter table ot_tokens add column if not exists ot_status_at timestamptz;
alter table ot_tokens add column if not exists status_ask timestamptz;

-- the edge function stores OwnTracks' answer here
create or replace function ot_status_save(p_token text, p_status jsonb) returns void
language sql security definer set search_path = public as $$
  update ot_tokens set ot_status = p_status, ot_status_at = now() where token = p_token;
$$;
-- should we ask this phone for its status? (never asked, or the last answer is 6+ hours old; at most once every 10 minutes)
create or replace function ot_status_due(p_token text) returns boolean
language plpgsql security definer set search_path = public as $$
declare due boolean;
begin
  select (ot_status_at is null or ot_status_at < now() - interval '6 hours') and (status_ask is null or status_ask < now() - interval '10 minutes')
    into due from ot_tokens where token = p_token;
  if coalesce(due, false) then update ot_tokens set status_ask = now() where token = p_token; end if;
  return coalesce(due, false);
end $$;
-- "Check now" in the app: ask for a fresh status at the next check-in
create or replace function ot_check_request() returns void
language sql security definer set search_path = public as $$ update ot_tokens set status_ask = null, ot_status_at = null where user_id = auth.uid(); $$;
-- everything the app's checklist needs for YOUR OwnTracks
create or replace function my_ot_check() returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object('last_ping', last_ping, 'status', ot_status, 'status_at', ot_status_at, 'circle', park_lat is not null)
  from ot_tokens where user_id = auth.uid() order by last_ping desc nulls last limit 1;
$$;

do $$ begin
  execute 'revoke all on function ot_status_save(text, jsonb) from public, anon, authenticated';
  execute 'grant execute on function ot_status_save(text, jsonb) to service_role';
  execute 'revoke all on function ot_status_due(text) from public, anon, authenticated';
  execute 'grant execute on function ot_status_due(text) to service_role';
  execute 'revoke all on function ot_check_request() from public, anon';
  execute 'grant execute on function ot_check_request() to authenticated';
  execute 'revoke all on function my_ot_check() from public, anon';
  execute 'grant execute on function my_ot_check() to authenticated';
end $$;

-- 🛰 badges for your groups, now with what's wrong (so you can tell a friend to fix it)
drop function if exists ot_backup();
create or replace function ot_backup() returns table (id uuid, on_ boolean, last_ping timestamptz, warn text)
language sql stable security definer set search_path = public as $$
  select u.id, coalesce(t.last_ping > now() - interval '2 days', false), t.last_ping,
    case when t.last_ping is null then null
         when t.ot_status->>'os' = 'ios' and (t.ot_status->>'auth' ~* 'wheninuse|when.?in.?use' or t.ot_status->>'auth' = '4') then 'While Using'
         when t.ot_status->>'os' = 'ios' and (t.ot_status->>'auth' ~* 'denied|restricted' or t.ot_status->>'auth' in ('1', '2')) then 'location off'
         when t.ot_status->>'os' = 'ios' and t.ot_status->>'bg' in ('false', '0') then 'Background App Refresh off'
         when t.last_ping < now() - interval '2 days' then 'asleep'
    end
  from (select my_people() as id union select auth.uid()) u
  left join lateral (select * from ot_tokens x where x.user_id = u.id order by x.last_ping desc nulls last limit 1) t on true;
$$;
do $$ begin
  execute 'revoke all on function ot_backup() from public, anon';
  execute 'grant execute on function ot_backup() to authenticated';
end $$;
