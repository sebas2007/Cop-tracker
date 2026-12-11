-- LI Heat part 3: auto-share drives through the free OwnTracks app (works with the phone locked).
-- Run ONCE in Supabase → SQL Editor → New query → paste → Run (after setup.sql and setup2.sql). Safe to run again.

alter table presence add column if not exists src text default 'app';          -- 'app' = LI Heat open, 'ot' = OwnTracks in the background
alter table presence add column if not exists last_move timestamptz;
alter table presence add column if not exists ot_mode text default 'street';   -- 'hwy' = update every ~3 min, 'street' = ~1 min / 200 m
create table if not exists ot_tokens (token text primary key, user_id uuid unique references auth.users on delete cascade, created_at timestamptz default now());
alter table ot_tokens enable row level security;
alter table ot_tokens add column if not exists last_ping timestamptz;
alter table ot_tokens add column if not exists cand_lat double precision;      -- first "moving" update, waiting for a 2nd one to confirm a real drive
alter table ot_tokens add column if not exists cand_lon double precision;
alter table ot_tokens add column if not exists cand_at timestamptz;          -- last time OwnTracks reached us (for the ✓ Connected check)

-- your personal OwnTracks link token (made once, reused)
create or replace function my_ot_token() returns text
language plpgsql security definer set search_path = public as $$
declare t text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select token into t from ot_tokens where user_id = auth.uid();
  if t is null then
    t := md5(random()::text || clock_timestamp()::text) || substr(md5(random()::text), 1, 8);
    insert into ot_tokens (token, user_id) values (t, auth.uid());
  end if;
  return t;
end $$;
create or replace function my_ot_status() returns timestamptz
language sql stable security definer set search_path = public as $$ select last_ping from ot_tokens where user_id = auth.uid(); $$;
create or replace function reset_ot_token() returns void
language sql security definer set search_path = public as $$ delete from ot_tokens where user_id = auth.uid(); $$;

-- called by the "owntracks" edge function for every location OwnTracks sends.
-- Returns 'status' or 'status|hwy' / 'status|street' when the phone should switch how often it reports
-- (highway ≥ 80 km/h ≈ 50 mph → every ~3 min; back under 60 km/h ≈ 37 mph → every ~1 min / 200 m).
-- Moving (≥ 11 km/h = 7 mph) → you show as driving. Stopped for 5+ minutes → driving ends and your location is wiped.
-- Locations while you're NOT driving are never stored.
create or replace function ot_ingest(p_token text, p_lat double precision, p_lon double precision, p_kmh real, p_cog real) returns text
language plpgsql security definer set search_path = public as $$
declare uid uuid; p presence; moving boolean := coalesce(p_kmh, 0) >= 11; nav jsonb; tr jsonb; mi double precision; last jsonb; d double precision; want text; sw text := '';
begin
  select user_id into uid from ot_tokens where token = p_token;
  if uid is null then return 'unknown token'; end if;
  update ot_tokens set last_ping = now() where token = p_token;
  select * into p from presence where user_id = uid;
  -- LI Heat is open and sharing live right now: it's more accurate, so leave it alone
  if p.user_id is not null and p.src = 'app' and p.driving and p.updated_at > now() - interval '25 seconds' then return 'app is live'; end if;

  if not moving then
    if p.user_id is not null and p.driving and coalesce(p.last_move, p.updated_at) < now() - interval '5 minutes' then
      update presence set driving = false, lat = null, lon = null, heading = null, speed = null, nav = null, src = 'ot', ot_mode = 'street', updated_at = now() where user_id = uid;
      return 'drive ended' || case when coalesce(p.ot_mode, 'street') <> 'street' then '|street' else '' end;
    elsif p.user_id is not null and p.driving then       -- red light / traffic: keep the drive going
      update presence set lat = p_lat, lon = p_lon, speed = 0, src = 'ot', updated_at = now() where user_id = uid;
      return 'stopped';
    end if;
    return 'not driving';                                  -- nothing stored
  end if;

  want := case when p_kmh >= 80 then 'hwy' when p_kmh < 60 then 'street' else coalesce(p.ot_mode, 'street') end;
  if want <> coalesce(p.ot_mode, 'street') then sw := '|' || want; end if;
  -- not driving yet: one fast GPS reading can be jitter. Start only when a 2nd moving update is 150+ m from the 1st (within 6 min).
  if p.user_id is null or not p.driving then
    declare c ot_tokens;
    begin
      select * into c from ot_tokens where token = p_token;
      if c.cand_at is null or c.cand_at < now() - interval '6 minutes' or miles_between(c.cand_lat, c.cand_lon, p_lat, p_lon) < 0.093 then
        if c.cand_at is null or c.cand_at < now() - interval '6 minutes' then
          update ot_tokens set cand_lat = p_lat, cand_lon = p_lon, cand_at = now() where token = p_token;
        end if;
        return 'pending';
      end if;
      update ot_tokens set cand_lat = null, cand_lon = null, cand_at = null where token = p_token;
    end;
  end if;
  nav := case when p.driving and p.nav is not null then p.nav else '{}'::jsonb end;
  if not p.driving or p.nav is null or nav->>'since' is null then
    nav := jsonb_build_object('since', (extract(epoch from now()) * 1000)::bigint, 'trail', '[]'::jsonb, 'mi', 0);
  end if;
  tr := coalesce(nav->'trail', '[]'::jsonb); mi := coalesce((nav->>'mi')::float8, 0);
  last := tr -> (jsonb_array_length(tr) - 1);
  if last is null then tr := tr || jsonb_build_array(jsonb_build_array(round(p_lat::numeric, 5), round(p_lon::numeric, 5)));
  else
    d := miles_between((last->>0)::float8, (last->>1)::float8, p_lat, p_lon);
    if d > 0.02 and d < 5 then
      mi := mi + d; tr := tr || jsonb_build_array(jsonb_build_array(round(p_lat::numeric, 5), round(p_lon::numeric, 5)));
      if jsonb_array_length(tr) > 60 then tr := tr - 0; end if;
    end if;
  end if;
  nav := nav || jsonb_build_object('trail', tr, 'mi', round(mi::numeric, 2));
  insert into presence (user_id, driving, lat, lon, heading, speed, nav, src, last_move, ot_mode, updated_at)
  values (uid, true, p_lat, p_lon, p_cog, p_kmh / 3.6, nav, 'ot', now(), want, now())
  on conflict (user_id) do update set driving = true, lat = excluded.lat, lon = excluded.lon,
    heading = coalesce(excluded.heading, presence.heading), speed = excluded.speed, nav = excluded.nav, src = 'ot', last_move = now(), ot_mode = want, updated_at = now();
  return 'driving' || case when not coalesce(p.driving, false) then '+start' else '' end || sw;
end $$;

-- the app's own updates mark the source as 'app' again
create or replace function push_presence(p_driving boolean, p_lat double precision, p_lon double precision,
  p_heading real, p_speed real, p_nav jsonb) returns void
language sql security definer set search_path = public as $$
  insert into presence (user_id, driving, lat, lon, heading, speed, nav, src, last_move, updated_at)
  values (auth.uid(), p_driving,
          case when p_driving then p_lat end, case when p_driving then p_lon end,
          case when p_driving then p_heading end, case when p_driving then p_speed end,
          case when p_driving and octet_length(coalesce(p_nav::text, '')) < 20000 then p_nav end, 'app', case when p_driving then now() end, now())
  on conflict (user_id) do update set driving = excluded.driving, lat = excluded.lat, lon = excluded.lon,
    heading = excluded.heading, speed = excluded.speed, nav = excluded.nav, src = 'app', last_move = coalesce(excluded.last_move, presence.last_move), updated_at = now();
$$;

-- friends driving now. OwnTracks updates come less often, so they count as "driving" for up to 6 minutes.
drop function if exists friends_live();
create or replace function friends_live() returns table (id uuid, name text, color text, lat double precision,
  lon double precision, heading real, speed real, nav jsonb, updated_at timestamptz, src text, ot_mode text)
language sql stable security definer set search_path = public as $$
  select p.user_id, coalesce(pr.name, 'Driver'), coalesce(pr.color, '#3d7bff'), p.lat, p.lon, p.heading, p.speed, p.nav, p.updated_at, coalesce(p.src, 'app'), coalesce(p.ot_mode, 'street')
  from presence p left join profiles pr on pr.id = p.user_id
  where p.user_id in (select my_people()) and p.user_id <> auth.uid() and p.driving and p.lat is not null
    -- OwnTracks only reports after you move, so a parked phone goes quiet: drop anyone who hasn't moved in 6 minutes
    and (case when p.src = 'ot' then p.updated_at > now() - interval '7 minutes' and coalesce(p.last_move, p.updated_at) > now() - interval '6 minutes'
              else p.updated_at > now() - interval '2 minutes' end);
$$;

do $$ declare f text; begin
  foreach f in array array['my_ot_token()','my_ot_status()','reset_ot_token()','friends_live()',
    'push_presence(boolean,double precision,double precision,real,real,jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  execute 'revoke all on function ot_ingest(text,double precision,double precision,real,real) from public, anon, authenticated';
end $$;
do $$ begin execute 'grant execute on function ot_ingest(text,double precision,double precision,real,real) to service_role';
exception when undefined_object then null; end $$;

-- ===== "Elise started driving" notifications =====
alter table push_subs add column if not exists drive_alerts boolean default true;
alter table presence add column if not exists last_start_push timestamptz;
create or replace function set_drive_alerts(p_on boolean) returns void
language sql security definer set search_path = public as $$ update push_subs set drive_alerts = p_on where user_id = auth.uid(); $$;
-- server only (edge functions): who to tell that p_uid just started driving. At most once per 5 minutes per driver.
drop function if exists drive_start_targets_tok(text);
drop function if exists drive_start_targets(uuid);
create or replace function drive_start_targets(p_uid uuid) returns table (endpoint text, p256dh text, auth text, title text, body text)
language plpgsql security definer set search_path = public as $$
declare p presence; who text; d text;
begin
  select * into p from presence where user_id = p_uid;
  if p.user_id is null or not p.driving then return; end if;
  if p.last_start_push is not null and p.last_start_push > now() - interval '5 minutes' then return; end if;
  update presence set last_start_push = now() where user_id = p_uid;
  select coalesce(name, 'A friend') into who from profiles where id = p_uid;
  d := p.nav->>'dest';
  return query select s.endpoint, s.p256dh, s.auth,
    '🚗 ' || coalesce(who, 'A friend') || ' started driving' || case when p.nav->>'demo' = 'true' then ' (demo)' else '' end,
    case when d is not null then 'Heading to ' || d || ' · tap to follow' else 'Tap to follow their drive' end
  from push_subs s where s.user_id in (select people_of(p_uid)) and s.user_id <> p_uid and coalesce(s.drive_alerts, true);
end $$;
create or replace function drive_start_targets_tok(p_token text) returns table (endpoint text, p256dh text, auth text, title text, body text)
language sql security definer set search_path = public as $$
  select * from drive_start_targets((select user_id from ot_tokens where token = p_token));
$$;
do $$ begin
  execute 'revoke all on function set_drive_alerts(boolean) from public, anon';
  execute 'grant execute on function set_drive_alerts(boolean) to authenticated';
  execute 'revoke all on function drive_start_targets(uuid) from public, anon, authenticated';
  execute 'revoke all on function drive_start_targets_tok(text) from public, anon, authenticated';
  begin
    execute 'grant execute on function drive_start_targets(uuid) to service_role';
    execute 'grant execute on function drive_start_targets_tok(text) to service_role';
  exception when undefined_object then null; end;
end $$;

-- ===== v26: notifications carry what to open when tapped (who to follow / where the cop is) =====
drop function if exists drive_start_targets_tok(text);
drop function if exists drive_start_targets(uuid);
create or replace function drive_start_targets(p_uid uuid) returns table (endpoint text, p256dh text, auth text, title text, body text, follow uuid)
language plpgsql security definer set search_path = public as $$
declare p presence; who text; d text;
begin
  select * into p from presence where user_id = p_uid;
  if p.user_id is null or not p.driving then return; end if;
  if p.last_start_push is not null and p.last_start_push > now() - interval '5 minutes' then return; end if;
  update presence set last_start_push = now() where user_id = p_uid;
  select coalesce(name, 'A friend') into who from profiles where id = p_uid;
  d := p.nav->>'dest';
  return query select s.endpoint, s.p256dh, s.auth,
    '🚗 ' || coalesce(who, 'A friend') || ' started driving' || case when p.nav->>'demo' = 'true' then ' (demo)' else '' end,
    case when d is not null then 'Heading to ' || d || ' · tap to follow' else 'Tap to follow their drive' end, p_uid
  from push_subs s where s.user_id in (select people_of(p_uid)) and s.user_id <> p_uid and coalesce(s.drive_alerts, true);
end $$;
create or replace function drive_start_targets_tok(p_token text) returns table (endpoint text, p256dh text, auth text, title text, body text, follow uuid)
language sql security definer set search_path = public as $$
  select * from drive_start_targets((select user_id from ot_tokens where token = p_token));
$$;
drop function if exists push_targets(bigint, uuid);
create or replace function push_targets(p_report bigint, p_uid uuid) returns table (endpoint text, p256dh text, auth text, title text, body text, lat double precision, lon double precision)
language plpgsql security definer set search_path = public as $$
declare r reports; who text;
begin
  select * into r from reports where id = p_report and user_id = p_uid and created_at > now() - interval '10 minutes' and not notified;
  if r.id is null then return; end if;
  update reports set notified = true where id = r.id;
  select coalesce(name, 'A friend') into who from profiles where id = p_uid;
  return query select s.endpoint, s.p256dh, s.auth, '🚨 ' || coalesce(who, 'A friend') || ' spotted police',
    (case when r.street <> '' then r.street || ' · ' else '' end) || round(miles_between(s.lat, s.lon, r.lat, r.lon)::numeric, 1) || ' mi from you · tap to see',
    r.lat, r.lon
  from push_subs s
  where s.user_id in (select people_of(p_uid)) and s.user_id <> p_uid and s.lat is not null
    and miles_between(s.lat, s.lon, r.lat, r.lon) <= s.radius_mi;
end $$;
do $$ begin
  execute 'revoke all on function drive_start_targets(uuid) from public, anon, authenticated';
  execute 'revoke all on function drive_start_targets_tok(text) from public, anon, authenticated';
  execute 'revoke all on function push_targets(bigint,uuid) from public, anon, authenticated';
  begin
    execute 'grant execute on function drive_start_targets(uuid) to service_role';
    execute 'grant execute on function drive_start_targets_tok(text) to service_role';
    execute 'grant execute on function push_targets(bigint,uuid) to service_role';
  exception when undefined_object then null; end;
end $$;
