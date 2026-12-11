-- LI Heat setup26: limits that survive server restarts (bug review #6) + a daily limit per person.
-- The YOLO scan / route watch limits used to live in the function's memory, so a new server copy started at zero.
-- Now each start is recorded here. Run once: Supabase → SQL Editor → paste → Run. Safe to run again.
create table if not exists fn_uses (
  id bigint generated always as identity primary key,
  kind text not null,               -- 'yolo' (manual YOLO scan) | 'route' (route watch) | anything else later
  uid uuid,
  at timestamptz not null default now()
);
create index if not exists fn_uses_kind_at on fn_uses (kind, at desc);
create index if not exists fn_uses_uid_at on fn_uses (uid, kind, at desc);
alter table fn_uses enable row level security;      -- no policies: only the server (service key) uses it

-- 'ok' and records the use, or a short reason it's refused:
--   p_gap_s: seconds since the last use by ANYONE of this kind (shared GitHub job)
--   p_user_day: uses per person per day
create or replace function fn_take(p_kind text, p_uid uuid, p_gap_s int, p_user_day int) returns text
language plpgsql security definer set search_path = public as $$
declare last timestamptz; n int;
begin
  perform pg_advisory_xact_lock(hashtext('fn_take:' || p_kind));          -- two phones at the same moment: one wins
  select max(at) into last from fn_uses where kind = p_kind;
  if last is not null and last > now() - make_interval(secs => p_gap_s) then
    return 'wait ' || ceil(extract(epoch from (last + make_interval(secs => p_gap_s) - now())) / 60)::int || ' min';
  end if;
  if p_uid is not null and p_user_day > 0 then
    select count(*) into n from fn_uses where uid = p_uid and kind = p_kind and at > now() - interval '24 hours';
    if n >= p_user_day then return 'daily limit'; end if;
  end if;
  insert into fn_uses (kind, uid) values (p_kind, p_uid);
  delete from fn_uses where at < now() - interval '3 days';
  return 'ok';
end $$;

do $$ begin
  execute 'revoke all on function fn_take(text, uuid, int, int) from public, anon, authenticated';
  begin execute 'grant execute on function fn_take(text, uuid, int, int) to service_role'; exception when undefined_object then null; end;
end $$;

-- the drivewatch function (Supabase name: drive-watch) every minute: ends quiet drives + "finished a drive" pushes,
-- "YOLO scan done" pushes, and starts the GitHub camera watch every 15 min. (It had no schedule, so none of that ran.)
create extension if not exists pg_cron;
create extension if not exists pg_net;
do $$ begin perform cron.unschedule('drivewatch'); exception when others then null; end $$;
select cron.schedule('drivewatch', '* * * * *', $$
  select net.http_post(
    url := 'https://gmzdyqtwllghmoflohyt.supabase.co/functions/v1/drive-watch',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 20000);
$$);
