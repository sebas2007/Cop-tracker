-- LI Heat setup 13: OwnTracks picks up EVERY drive, not just some
--   Problem: the invisible "parked" circle only moved to where you parked once OwnTracks reported "not moving for 5 minutes".
--   iPhone often pauses OwnTracks' frequent updates after you stop, so that report sometimes never came: the circle stayed at
--   the old spot, the drive stayed "open", and the next drive from home wasn't noticed.
--   Fix: (1) the circle moves to wherever you stop during a drive (lights, traffic, the final stop), so it's already in place;
--        (2) a drive with no real movement for 10+ minutes is closed (and saved) the next time OwnTracks reports.
-- Run once in Supabase → SQL Editor (after setup12.sql). Safe to run again. Then deploy the new "owntracks" function.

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
  -- just left the parked circle (or another recent "looks like moving"): speed from there to here
  if tk.cand_at is not null and tk.cand_lat is not null then
    declare gc double precision := extract(epoch from now() - tk.cand_at); dc double precision := miles_between(tk.cand_lat, tk.cand_lon, p_lat, p_lon) * 1.609344; ec real;
    begin
      if gc between 10 and 600 and dc >= 0.12 then ec := dc / (gc / 3600); if ec > kmh and ec < 250 then kmh := ec; est := greatest(coalesce(est, 0), ec); dmv := greatest(coalesce(dmv, 0), dc); end if; end if;
    end;
  end if;
  update ot_tokens set last_ping = now(), last_lat = p_lat, last_lon = p_lon where token = p_token;
  moving := kmh >= 11;
  select * into p from presence where user_id = uid;
  if p.user_id is not null and p.driving and p.src = 'ot' and coalesce(p.last_move, p.updated_at) < now() - interval '10 minutes' then
    if coalesce((p.nav->>'mi')::float8, 0) >= 0.3 then
      insert into my_drives (user_id, t0, t1, mi, top_mph, path, src)
      values (uid, to_timestamp(coalesce((p.nav->>'since')::float8, extract(epoch from p.updated_at) * 1000) / 1000), coalesce(p.last_move, p.updated_at),
              round(((p.nav->>'mi')::float8)::numeric, 1), round(coalesce((p.nav->>'top')::float8, 0) * 0.621)::int, coalesce(tk.trip_path, '[]'::jsonb), 'ot');
    end if;
    update ot_tokens set trip_path = null where token = p_token; tk.trip_path := null;
    update presence set driving = false, lat = null, lon = null, heading = null, speed = null, nav = null, src = 'ot', ot_mode = 'street',
      last_trip = coalesce(p.nav, '{}'::jsonb) || jsonb_build_object('end', (extract(epoch from coalesce(p.last_move, p.updated_at)) * 1000)::bigint)
      where user_id = uid;
    select * into p from presence where user_id = uid;
  end if;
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
      update ot_tokens set park_lat = p_lat, park_lon = p_lon, cand_lat = null, cand_lon = null, cand_at = null where token = p_token;
      return 'drive ended|idle+park';                       -- low-power again, with a fresh "parked" circle right here
    elsif p.user_id is not null and p.driving then       -- red light / traffic: keep the drive going
      update presence set lat = p_lat, lon = p_lon, speed = 0, src = 'ot', updated_at = now() where user_id = uid;
      -- stopped (light, traffic, or parked for good): move the "parked" circle here now. iPhone often pauses OwnTracks' frequent
      -- updates once you stop, so the "drive ended" update may never come; with the circle already here, leaving still wakes it.
      if tk.park_lat is null or miles_between(tk.park_lat, tk.park_lon, p_lat, p_lon) > 0.05 then
        update ot_tokens set park_lat = p_lat, park_lon = p_lon where token = p_token;
        return 'stopped|' || coalesce(p.ot_mode, 'street') || '+park';
      end if;
      return 'stopped|' || coalesce(p.ot_mode, 'street');
    end if;
    -- not driving. Two housekeeping jobs:
    --  * we asked for frequent updates (looked like a drive) but it wasn't one (walking, jitter): back to low-power after 4 min
    --  * keep the invisible "parked" circle (OwnTracks region) centred where the phone is, so leaving it wakes OwnTracks at once
    if tk.cand_at is not null and tk.cand_at < now() - interval '4 minutes' then
      update ot_tokens set cand_lat = null, cand_lon = null, cand_at = null, park_lat = p_lat, park_lon = p_lon where token = p_token;
      return 'not driving|idle+park';
    end if;
    if tk.cand_at is null and (tk.park_lat is null or miles_between(tk.park_lat, tk.park_lon, p_lat, p_lon) > 0.1) then
      update ot_tokens set park_lat = p_lat, park_lon = p_lon where token = p_token;
      return 'not driving|park';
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
      if not ((est is not null and est >= 11 and dmv >= 0.3) or (coalesce(p_kmh, 0) >= 15 and coalesce(dmv, 0) >= 0.25)) and
         (c.cand_at is null or c.cand_at < now() - interval '6 minutes' or miles_between(c.cand_lat, c.cand_lon, p_lat, p_lon) < 0.093) then
        if c.cand_at is null or c.cand_at < now() - interval '6 minutes' then
          update ot_tokens set cand_lat = p_lat, cand_lon = p_lon, cand_at = now() where token = p_token;
        end if;
        return 'pending|move';                             -- looks like moving: ask the phone for frequent updates to confirm fast
      end if;
      update ot_tokens set cand_lat = null, cand_lon = null, cand_at = null, park_lat = null, park_lon = null where token = p_token;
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
  -- always repeat the update speed while driving: if the phone missed the command once (it gets only a few seconds when iPhone wakes it),
  -- it would otherwise stay in low-power mode (one update every ~5 min) for the whole drive
  return 'driving' || case when not coalesce(p.driving, false) then '+start' else '' end || '|' || want;
end $$;

do $$ begin
  execute 'revoke all on function ot_ingest(text,double precision,double precision,real,real) from public, anon, authenticated';
  execute 'grant execute on function ot_ingest(text,double precision,double precision,real,real) to service_role';
end $$;
