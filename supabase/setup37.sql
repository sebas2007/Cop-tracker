-- Scout setup37.sql: the admin page's API use, per-person switches, usage alerts and growth charts.
-- Run once: Supabase → SQL Editor → New query → paste all of this → Run. Safe to run again.
--   api_daily      requests per day, per person, per service (kept 400 days; fn_uses only keeps 3)
--   api_user_off   a service turned off for one person (admin page → Per person)
--   app_days       which days each account opened Scout (growth charts)
--   api_hit()      the edge functions count a request          (server key only)
--   api_off()      which services are off for this person       (server key only; switches for everyone + their own)
--   admin_api(), admin_growth(), api_alert_check()                (server key only)
--   cron job "api-alert" every 10 min: phone alert to the approvers when a service passes the alert line

create table if not exists api_daily (
  day date not null default current_date,
  uid uuid not null default '00000000-0000-0000-0000-000000000000',   -- all zeros = nobody known (older Google counts)
  kind text not null,                                                    -- tomtom · ny511 · google · gemini · events · yolo · route
  n int not null default 0,
  primary key (day, uid, kind)
);
create index if not exists api_daily_uid on api_daily (uid, day);
alter table api_daily enable row level security;                         -- no policies: only the server

create table if not exists api_user_off (user_id uuid not null references auth.users on delete cascade, kind text not null, at timestamptz default now(), primary key (user_id, kind));
alter table api_user_off enable row level security;

create table if not exists app_days (day date not null, user_id uuid not null references auth.users on delete cascade, primary key (day, user_id));
alter table app_days enable row level security;

create or replace function api_add(p_day date, p_kind text, p_uid uuid, p_n int) returns void
language sql security definer set search_path = public as $$
  insert into api_daily (day, uid, kind, n) values (p_day, coalesce(p_uid, '00000000-0000-0000-0000-000000000000'), left(p_kind, 20), greatest(p_n, 0))
  on conflict (day, uid, kind) do update set n = api_daily.n + excluded.n;
$$;
create or replace function api_hit(p_kind text, p_uid uuid, p_n int default 1) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform api_add(current_date, p_kind, p_uid, p_n);
  if random() < 0.002 then delete from api_daily where day < current_date - 400; end if;
end $$;

-- the switches: app_config "switches" (everyone) + api_user_off (one person). camscan is the older name of the Gemini switch.
create or replace function api_off(p_uid uuid) returns text[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(distinct k), '{}') from (
    select case when e.key = 'camscan' then 'gemini' else e.key end k
      from app_config c, jsonb_each(c.v) e where c.k = 'switches' and e.value = 'false'::jsonb
    union all select kind from api_user_off where user_id = p_uid) x;
$$;

-- TomTom, route watch and YOLO already write fn_uses; Gemini camera checks already write camscan_use. Both now also count here.
create or replace function api_from_fn_uses() returns trigger
language plpgsql security definer set search_path = public as $$
begin perform api_add((new.at at time zone 'utc')::date, new.kind, new.uid, 1); return new; end $$;
drop trigger if exists fn_uses_api on fn_uses;
create trigger fn_uses_api after insert on fn_uses for each row execute function api_from_fn_uses();

create or replace function api_from_camscan() returns trigger
language plpgsql security definer set search_path = public as $$
declare d int := new.n - case when tg_op = 'UPDATE' then coalesce(old.n, 0) else 0 end;
begin if d > 0 then perform api_add(new.day, 'gemini', new.user_id, d); end if; return new; end $$;
drop trigger if exists camscan_use_api on camscan_use;
create trigger camscan_use_api after insert or update on camscan_use for each row execute function api_from_camscan();

-- opening the app also marks today for that account (growth: active people per day)
create or replace function seen_app(p_ver text) returns void
language sql security definer set search_path = public as $$
  insert into app_seen (user_id, ver, at) values (auth.uid(), left(p_ver, 12), now())
  on conflict (user_id) do update set ver = excluded.ver, at = now();
  insert into app_days (day, user_id) select current_date, auth.uid() where auth.uid() is not null on conflict do nothing;
$$;

-- what's already known, once (only when api_daily is still empty)
do $$ begin
  if not exists (select 1 from api_daily) then
    insert into api_daily (day, uid, kind, n)
      select (at at time zone 'utc')::date, coalesce(uid, '00000000-0000-0000-0000-000000000000'), kind, count(*) from fn_uses group by 1, 2, 3;
    insert into api_daily (day, uid, kind, n) select day, user_id, 'gemini', sum(n) from camscan_use group by 1, 2
      on conflict (day, uid, kind) do update set n = api_daily.n + excluded.n;
    insert into api_daily (day, uid, kind, n) select day, '00000000-0000-0000-0000-000000000000', 'google', sum(n) from places_usage where day < current_date group by 1
      on conflict (day, uid, kind) do update set n = api_daily.n + excluded.n;
  end if;
  if not exists (select 1 from app_days) then                 -- earlier days: from sign-ins, reports, drives, use and the last open
    insert into app_days (day, user_id)
      select distinct d, u from (
        select (created_at at time zone 'utc')::date d, id u from auth.users
        union all select (s.created_at at time zone 'utc')::date, s.user_id from auth.sessions s
        union all select (coalesce(s.refreshed_at, s.updated_at) at time zone 'utc')::date, s.user_id from auth.sessions s
        union all select (at at time zone 'utc')::date, user_id from app_seen
        union all select (created_at at time zone 'utc')::date, user_id from reports
        union all select (t0 at time zone 'utc')::date, user_id from my_drives
        union all select (at at time zone 'utc')::date, uid from fn_uses
        union all select day, user_id from camscan_use) x
      where d is not null and u is not null and exists (select 1 from auth.users w where w.id = u)
      on conflict do nothing;
  end if;
end $$;

-- the admin page: every count for the last p_days days, and the person switches
create or replace function admin_api(p_days int default 30) returns jsonb
language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'rows', coalesce((select jsonb_agg(jsonb_build_array(day, uid, kind, n) order by day) from api_daily where day > current_date - least(greatest(p_days, 1), 400)), '[]'),
    'off', coalesce((select jsonb_agg(jsonb_build_array(user_id, kind)) from api_user_off), '[]'),
    'google', coalesce((select jsonb_object_agg(kind, s) from (select kind, sum(n) s from places_usage where day >= date_trunc('month', current_date)::date group by 1) g), '{}'),
    'alertTo', (select count(distinct a.user_id) from approvers a join push_subs p on p.user_id = a.user_id),
    'today', current_date);
$$;

create or replace function admin_growth(p_days int default 60) returns jsonb
language sql stable security definer set search_path = public as $$
  with d as (select generate_series(current_date - least(greatest(p_days, 7), 400) + 1, current_date, interval '1 day')::date as day)
  select jsonb_build_object(
    'days', (select jsonb_agg(jsonb_build_object('d', d.day,
        'new', (select count(*) from auth.users u where (u.created_at at time zone 'utc')::date = d.day),
        'total', (select count(*) from auth.users u where (u.created_at at time zone 'utc')::date <= d.day),
        'active', (select count(*) from app_days a where a.day = d.day),
        'asked', (select count(*) from access x where (x.asked_at at time zone 'utc')::date = d.day),
        'ok', (select count(*) from access x where x.state = 'approved' and (x.decided_at at time zone 'utc')::date = d.day)) order by d.day) from d),
    'versions', coalesce((select jsonb_agg(jsonb_build_array(ver, n) order by n desc) from (select split_part(ver, ' ', 1) ver, count(*) n from app_seen where at > now() - interval '30 days' group by 1) v), '[]'),
    'how', coalesce((select jsonb_object_agg(h, n) from (select coalesce(nullif(split_part(ver, ' ', 2), ''), 'older') h, count(*) n from app_seen where at > now() - interval '30 days' group by 1) w), '{}'),
    'week', (select count(distinct user_id) from app_days where day > current_date - 7),
    'month', (select count(distinct user_id) from app_days where day > current_date - 30),
    'exactFrom', '2026-12-15');
$$;

-- every 10 min: a service past the alert line today → one phone alert to the approvers (once per line per day)
create or replace function api_alert_check() returns int
language plpgsql security definer set search_path = public as $$
declare
  caps jsonb := '{"tomtom":2500,"gemini":1500,"google":70,"events":5000,"ny511":0,"yolo":0,"route":0}'::jsonb
                || coalesce((select v from app_config where k = 'api_caps'), '{}'::jsonb);
  al jsonb := '{"on":true,"pct":80}'::jsonb || coalesce((select v from app_config where k = 'api_alert'), '{}'::jsonb);
  st jsonb := coalesce((select v from app_config where k = 'api_alerted'), '{}'::jsonb);
  sent text[]; r record; line int; key text; cnt int := 0;
  names jsonb := '{"tomtom":"TomTom","gemini":"Gemini","google":"Google Places","events":"Events","ny511":"511 traffic","yolo":"YOLO scans","route":"Route watch"}';
begin
  if not coalesce((al->>'on')::boolean, true) then return 0; end if;
  if st->>'day' is distinct from current_date::text then st := jsonb_build_object('day', current_date::text, 'sent', '[]'::jsonb); end if;
  select coalesce(array_agg(x), '{}') into sent from jsonb_array_elements_text(st->'sent') x;
  for r in select kind, sum(n)::int n from api_daily where day = current_date group by kind loop
    if coalesce((caps->>r.kind)::int, 0) <= 0 then continue; end if;
    foreach line in array array[least(greatest(coalesce((al->>'pct')::int, 80), 10), 99), 100] loop
      key := r.kind || ':' || line;
      if r.n * 100 >= line * (caps->>r.kind)::int and not key = any(sent) then
        insert into trip_alerts (user_id, k, fire_at, title, body, url)
          select distinct a.user_id, 'api_cap', now(), '⚠️ Scout API use',
                 coalesce(names->>r.kind, r.kind) || case when line >= 100 then ' passed its daily limit: ' else ' is at ' || line || '% of its daily limit: ' end
                 || r.n || ' of ' || (caps->>r.kind) || ' today (UTC day).', './'
          from approvers a join push_subs p on p.user_id = a.user_id;
        sent := sent || key; cnt := cnt + 1;
      end if;
    end loop;
  end loop;
  insert into app_config (k, v, at) values ('api_alerted', jsonb_build_object('day', current_date::text, 'sent', to_jsonb(sent)), now())
    on conflict (k) do update set v = excluded.v, at = now();
  return cnt;
end $$;

do $$ begin
  execute 'revoke all on function api_add(date, text, uuid, int) from public, anon, authenticated';
  execute 'revoke all on function api_hit(text, uuid, int) from public, anon, authenticated';
  execute 'revoke all on function api_off(uuid) from public, anon, authenticated';
  execute 'revoke all on function admin_api(int) from public, anon, authenticated';
  execute 'revoke all on function admin_growth(int) from public, anon, authenticated';
  execute 'revoke all on function api_alert_check() from public, anon, authenticated';
  execute 'grant execute on function api_hit(text, uuid, int), api_off(uuid), admin_api(int), admin_growth(int), api_alert_check() to service_role';
end $$;

do $$ begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.unschedule(jobid) from cron.job where jobname = 'api-alert';
    perform cron.schedule('api-alert', '*/10 * * * *', 'select public.api_alert_check()');
  end if;
end $$;
