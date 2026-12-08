-- LI Heat part 3: auto-share drives through the free OwnTracks app (works with the phone locked).
-- Run ONCE in Supabase → SQL Editor → New query → paste → Run (after setup.sql and setup2.sql). Safe to run again.

alter table presence add column if not exists src text default 'app';          -- 'app' = LI Heat open, 'ot' = OwnTracks in the background
alter table presence add column if not exists last_move timestamptz;
alter table presence add column if not exists ot_mode text default 'street';   -- 'hwy' = update every ~3 min, 'street' = ~1 min / 200 m
create table if not exists ot_tokens (token text primary key, user_id uuid unique references auth.users on delete cascade, created_at timestamptz default now());
alter table ot_tokens enable row level security;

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
create or replace function reset_ot_token() returns void
language sql security definer set search_path = public as $$ delete from ot_tokens where user_id = auth.uid(); $$;

-- called by the "owntracks" edge function for every location OwnTracks sends.
-- Returns 'status' or 'status|hwy' / 'status|street' when the phone should switch how often it reports
-- (highway ≥ 80 km/h ≈ 50 mph → every ~3 min; back under 60 km/h ≈ 37 mph → every ~1 min / 200 m).
-- Moving (≥ 12 km/h) → you show as driving. Stopped for 4+ minutes → driving ends and your location is wiped.
-- Locations while you're NOT driving are never stored.
create or replace function ot_ingest(p_token text, p_lat double precision, p_lon double precision, p_kmh real, p_cog real) returns text
language plpgsql security definer set search_path = public as $$
declare uid uuid; p presence; moving boolean := coalesce(p_kmh, 0) >= 12; nav jsonb; tr jsonb; mi double precision; last jsonb; d double precision; want text; sw text := '';
begin
  select user_id into uid from ot_tokens where token = p_token;
  if uid is null then return 'unknown token'; end if;
  select * into p from presence where user_id = uid;
  -- LI Heat is open and sharing live right now: it's more accurate, so leave it alone
  if p.user_id is not null and p.src = 'app' and p.driving and p.updated_at > now() - interval '25 seconds' then return 'app is live'; end if;

  if not moving then
    if p.user_id is not null and p.driving and coalesce(p.last_move, p.updated_at) < now() - interval '4 minutes' then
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
  return 'driving' || sw;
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
  where p.user_id in (select my_people()) and p.user_id <> auth.uid()
    and p.driving and p.lat is not null
    and p.updated_at > now() - case when p.src = 'ot' then interval '7 minutes' else interval '2 minutes' end;
$$;

do $$ declare f text; begin
  foreach f in array array['my_ot_token()','reset_ot_token()','friends_live()',
    'push_presence(boolean,double precision,double precision,real,real,jsonb)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  execute 'revoke all on function ot_ingest(text,double precision,double precision,real,real) from public, anon, authenticated';
end $$;
do $$ begin execute 'grant execute on function ot_ingest(text,double precision,double precision,real,real) to service_role';
exception when undefined_object then null; end $$;
