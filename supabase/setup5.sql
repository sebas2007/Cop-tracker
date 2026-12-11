-- LI Heat setup part 5 (v35): OwnTracks drives start reliably even in iPhone battery-saving mode.
-- Paste the whole thing into Supabase → SQL Editor → Run. Safe to run more than once.
alter table ot_tokens add column if not exists last_lat double precision;   -- last OwnTracks position (to work out speed)
alter table ot_tokens add column if not exists last_lon double precision;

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
  if p.user_id is not null and p.src = 'app' and p.driving and p.updated_at > now() - interval '25 seconds' then return 'app is live'; end if;

  if not moving then
    if p.user_id is not null and p.driving and coalesce(p.last_move, p.updated_at) < now() - interval '5 minutes' then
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
  nav := nav || jsonb_build_object('trail', tr, 'mi', round(mi::numeric, 2), 'top', greatest(coalesce((nav->>'top')::float8, 0), least(kmh, 250)));
  insert into presence (user_id, driving, lat, lon, heading, speed, nav, src, last_move, ot_mode, updated_at)
  values (uid, true, p_lat, p_lon, p_cog, kmh / 3.6, nav, 'ot', now(), want, now())
  on conflict (user_id) do update set driving = true, lat = excluded.lat, lon = excluded.lon,
    heading = coalesce(excluded.heading, presence.heading), speed = excluded.speed, nav = excluded.nav, src = 'ot', last_move = now(), ot_mode = want, updated_at = now();
  return 'driving' || case when not coalesce(p.driving, false) then '+start' || case when sw = '' then '|' || want else '' end else '' end || sw;
end $$;
