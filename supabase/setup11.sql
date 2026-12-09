-- LI Heat setup 11: LI Heat + OwnTracks work together
-- Fixes "friend shows as driving at the start of the trip at 0 mph" when LI Heat stays open but its GPS freezes:
--   1. OwnTracks takes over when the app keeps sending an old spot (ot_ingest)
--   2. while OwnTracks has taken over, the stuck app can't overwrite it, until its GPS catches up (push_presence)
--   3. "last moved" only counts real movement, so a drive that has stopped really ends
--   4. ot_backup(): who in your groups has OwnTracks as a backup (for the 🛰 badges)
-- Run once in Supabase → SQL Editor. Safe to run again.

alter table presence add column if not exists app_hold timestamptz;

create or replace function ot_ingest(p_token text, p_lat double precision, p_lon double precision, p_kmh real, p_cog real) returns text
language plpgsql security definer set search_path = public as $$
declare uid uuid; p presence; tk ot_tokens; est real; gap double precision; dmv double precision; kmh real := coalesce(p_kmh, 0); moving boolean; nav jsonb; tr jsonb; mi double precision; last jsonb; d double precision; want text; sw text := '';
begin
  select * into tk from ot_tokens where token = p_token;
  uid := tk.user_id;
  if uid is null then return 'unknown token'; end if;
  -- iPhones in battery-saving mode often send no speed (or 0): work it out from the last update
  if tk.last_lat is not null and tk.last_ping is not null then
    gap := extract(epoch from now() - tk.last_ping); dmv := miles_between(tk.last_lat, tk.last_lon, p_lat, p_lon) * 1.609344;   -- km
    if gap between 20 and 1200 and dmv >= 0.15 then est := dmv / (gap / 3600); if est > kmh and est < 250 then kmh := est; end if; end if;
  end if;
  update ot_tokens set last_ping = now(), last_lat = p_lat, last_lon = p_lon where token = p_token;
  moving := kmh >= 11;
  select * into p from presence where user_id = uid;
  -- LI Heat is open and sharing live right now: it's more accurate, so leave it alone
  -- ...unless the app is stuck: its GPS froze (or the phone throttled it) but it keeps sending the same old spot. Signs:
  -- OwnTracks is moving and 0.25+ mi from where the app says you are, or nobody has really moved for 5 min. Then OwnTracks
  -- takes over, and the app's updates are ignored until its GPS catches up with OwnTracks (see push_presence).
  if p.user_id is not null and p.src = 'app' and p.driving and p.updated_at > now() - interval '25 seconds' then
    if (moving and p.lat is not null and miles_between(p.lat, p.lon, p_lat, p_lon) > 0.25)
       or (not moving and coalesce(p.last_move, p.updated_at) < now() - interval '5 minutes') then
      update presence set app_hold = now() + interval '15 minutes' where user_id = uid;
    else return 'app is live'; end if;
  end if;

  if not moving then
    if p.user_id is not null and p.driving and coalesce(p.last_move, p.updated_at) < now() - interval '5 minutes' then
      -- save the finished drive to your history (Drives screen), then close it
      if coalesce((p.nav->>'mi')::float8, 0) >= 0.3 then
        insert into my_drives (user_id, t0, t1, mi, top_mph, path, src)
        values (uid, to_timestamp(coalesce((p.nav->>'since')::float8, extract(epoch from p.updated_at) * 1000) / 1000), coalesce(p.last_move, p.updated_at),
                round(((p.nav->>'mi')::float8)::numeric, 1), round(coalesce((p.nav->>'top')::float8, 0) * 0.621)::int, coalesce(tk.trip_path, '[]'::jsonb), 'ot');
      end if;
      update ot_tokens set trip_path = null where token = p_token;
      update presence set driving = false, lat = null, lon = null, heading = null, speed = null, nav = null, src = 'ot', ot_mode = 'street', updated_at = now(),
        last_trip = coalesce(p.nav, '{}'::jsonb) || jsonb_build_object('end', (extract(epoch from coalesce(p.last_move, p.updated_at)) * 1000)::bigint)
        where user_id = uid;
      return 'drive ended|idle';
    elsif p.user_id is not null and p.driving then       -- red light / traffic: keep the drive going
      update presence set lat = p_lat, lon = p_lon, speed = 0, src = 'ot', updated_at = now() where user_id = uid;
      return 'stopped';
    end if;
    return 'not driving';                                  -- nothing stored
  end if;

  want := case when kmh >= 80 then 'hwy' when kmh < 60 then 'street' else coalesce(p.ot_mode, 'street') end;
  if want <> coalesce(p.ot_mode, 'street') then sw := '|' || want; end if;
  -- not driving yet: one fast GPS reading can be jitter. Start only when a 2nd moving update is 150+ m from the 1st (within 6 min).
  if p.user_id is null or not p.driving then
    declare c ot_tokens;
    begin
      select * into c from ot_tokens where token = p_token;
      if not (est is not null and est >= 11 and dmv >= 0.3) and
         (c.cand_at is null or c.cand_at < now() - interval '6 minutes' or miles_between(c.cand_lat, c.cand_lon, p_lat, p_lon) < 0.093) then
        if c.cand_at is null or c.cand_at < now() - interval '6 minutes' then
          update ot_tokens set cand_lat = p_lat, cand_lon = p_lon, cand_at = now() where token = p_token;
        end if;
        return 'pending|move';                             -- looks like moving: ask the phone for frequent updates to confirm fast
      end if;
      update ot_tokens set cand_lat = null, cand_lon = null, cand_at = null where token = p_token;
    end;
  end if;
  -- taking over from the app (it went to the background / closed): its route, destination and demo tag are out of date now
  nav := case when p.driving and p.nav is not null then (case when p.src = 'app' then p.nav - 'route' - 'dest' - 'eta' - 'demo' else p.nav end) else '{}'::jsonb end;
  if not p.driving or p.nav is null or nav->>'since' is null then
    nav := jsonb_build_object('since', (extract(epoch from now()) * 1000)::bigint, 'trail', '[]'::jsonb, 'mi', 0);
    update ot_tokens set trip_path = '[]'::jsonb where token = p_token; tk.trip_path := '[]'::jsonb;
  end if;
  -- full path for the drive history: [lat, lon, mph], thinned out if it gets long
  declare tp jsonb := coalesce(tk.trip_path, '[]'::jsonb); lp jsonb := tp -> (jsonb_array_length(tp) - 1);
  begin
    if lp is null or miles_between((lp->>0)::float8, (lp->>1)::float8, p_lat, p_lon) > 0.015 then
      tp := tp || jsonb_build_array(jsonb_build_array(round(p_lat::numeric, 5), round(p_lon::numeric, 5), round(kmh * 0.621)));
      if jsonb_array_length(tp) > 1500 then
        select jsonb_agg(e order by o) into tp from jsonb_array_elements(tp) with ordinality as x(e, o) where o % 2 = 1 or o = jsonb_array_length(tp);
      end if;
      update ot_tokens set trip_path = tp where token = p_token;
    end if;
  end;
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
  nav := nav || jsonb_build_object('trail', tr, 'mi', round(mi::numeric, 2), 'top', greatest(coalesce((nav->>'top')::float8, 0), least(kmh, 250)));
  insert into presence (user_id, driving, lat, lon, heading, speed, nav, src, last_move, ot_mode, updated_at)
  values (uid, true, p_lat, p_lon, p_cog, kmh / 3.6, nav, 'ot', now(), want, now())
  on conflict (user_id) do update set driving = true, lat = excluded.lat, lon = excluded.lon,
    heading = coalesce(excluded.heading, presence.heading), speed = excluded.speed, nav = excluded.nav, src = 'ot', last_move = now(), ot_mode = want, updated_at = now();
  return 'driving' || case when not coalesce(p.driving, false) then '+start' || case when sw = '' then '|' || want else '' end else '' end || sw;
end $$;

-- friends driving now. If someone's app just went quiet (phone locked) they stay on the map, marked "x min ago",
-- for up to 6 minutes, so OwnTracks has time to take over instead of them blinking off the map.
drop function if exists friends_live();
create or replace function friends_live() returns table (id uuid, name text, color text, lat double precision,
  lon double precision, heading real, speed real, nav jsonb, updated_at timestamptz, src text, ot_mode text, age_s int)
language sql stable security definer set search_path = public as $$
  select p.user_id, coalesce(pr.name, 'Driver'), coalesce(pr.color, '#3d7bff'), p.lat, p.lon, p.heading, p.speed, p.nav, p.updated_at,
         coalesce(p.src, 'app'), coalesce(p.ot_mode, 'street'), extract(epoch from now() - p.updated_at)::int
  from presence p left join profiles pr on pr.id = p.user_id
  where p.user_id in (select my_people()) and p.user_id <> auth.uid() and p.driving and p.lat is not null
    and (case when p.src = 'ot' then p.updated_at > now() - interval '7 minutes' and coalesce(p.last_move, p.updated_at) > now() - interval '6 minutes'
              else p.updated_at > now() - interval '6 minutes' end);
$$;

create or replace function push_presence(p_driving boolean, p_lat double precision, p_lon double precision,
  p_heading real, p_speed real, p_nav jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare p presence; tk ot_tokens;
begin
  select * into p from presence where user_id = auth.uid();
  if p.app_hold is not null and p.app_hold > now() then
    select * into tk from ot_tokens where user_id = auth.uid() order by last_ping desc nulls last limit 1;
    -- OwnTracks is in charge: only let the app back in once its spot matches OwnTracks' latest (its GPS works again)
    if not (p_driving and tk.last_lat is not null and miles_between(tk.last_lat, tk.last_lon, p_lat, p_lon) < 0.2) then return; end if;
  end if;
  insert into presence (user_id, driving, lat, lon, heading, speed, nav, src, last_move, updated_at, app_hold)
  values (auth.uid(), p_driving,
          case when p_driving then p_lat end, case when p_driving then p_lon end,
          case when p_driving then p_heading end, case when p_driving then p_speed end,
          case when p_driving and octet_length(coalesce(p_nav::text, '')) < 20000 then p_nav end, 'app',
          case when p_driving and coalesce(p_speed, 0) >= 2 then now() end, now(), null)
  on conflict (user_id) do update set driving = excluded.driving, lat = excluded.lat, lon = excluded.lon,
    heading = excluded.heading, speed = excluded.speed, nav = excluded.nav, src = 'app',
    -- "last moved" = last time you were actually moving (2+ m/s), or when the drive started
    last_move = case when not excluded.driving then presence.last_move
                     when coalesce(excluded.speed, 0) >= 2 or not presence.driving or presence.last_move is null then now() else presence.last_move end,
    updated_at = now(), app_hold = null;
end $$;

-- friends driving now: a friend whose app keeps sending but who hasn't moved for 6+ min is no longer "driving"
create or replace function friends_live() returns table (id uuid, name text, color text, lat double precision,
  lon double precision, heading real, speed real, nav jsonb, updated_at timestamptz, src text, ot_mode text, age_s int)
language sql stable security definer set search_path = public as $$
  select p.user_id, coalesce(pr.name, 'Driver'), coalesce(pr.color, '#3d7bff'), p.lat, p.lon, p.heading, p.speed, p.nav, p.updated_at,
         coalesce(p.src, 'app'), coalesce(p.ot_mode, 'street'), extract(epoch from now() - p.updated_at)::int
  from presence p left join profiles pr on pr.id = p.user_id
  where p.user_id in (select my_people()) and p.user_id <> auth.uid() and p.driving and p.lat is not null
    and coalesce(p.last_move, p.updated_at) > now() - interval '6 minutes'
    and (case when p.src = 'ot' then p.updated_at > now() - interval '7 minutes' else p.updated_at > now() - interval '6 minutes' end);
$$;

-- who in your groups has OwnTracks set up as a backup (checked in within 2 days)
create or replace function ot_backup() returns table (id uuid, on_ boolean, last_ping timestamptz)
language sql stable security definer set search_path = public as $$
  select u.id, coalesce(max(t.last_ping) > now() - interval '2 days', false), max(t.last_ping)
  from (select my_people() as id union select auth.uid()) u left join ot_tokens t on t.user_id = u.id group by u.id;
$$;

do $$ begin
  execute 'revoke all on function ot_ingest(text,double precision,double precision,real,real) from public, anon, authenticated';
  execute 'grant execute on function ot_ingest(text,double precision,double precision,real,real) to service_role';
  execute 'revoke all on function push_presence(boolean,double precision,double precision,real,real,jsonb) from public, anon';
  execute 'grant execute on function push_presence(boolean,double precision,double precision,real,real,jsonb) to authenticated';
  execute 'revoke all on function friends_live() from public, anon';
  execute 'grant execute on function friends_live() to authenticated';
  execute 'revoke all on function ot_backup() from public, anon';
  execute 'grant execute on function ot_backup() to authenticated';
end $$;
