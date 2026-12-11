-- LI Heat setup part 4 (v29): "🏁 Sebas finished a drive · 12.4 mi · 23 min · top 61 mph" notifications for friends.
-- Paste the whole thing into Supabase → SQL Editor → Run. Safe to run more than once.
alter table presence add column if not exists last_trip jsonb;            -- stats of the drive that just ended (OwnTracks)
alter table presence add column if not exists last_done_push timestamptz;

-- same as before, plus: remembers top speed during the drive, and saves the drive's stats when it ends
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
      update presence set driving = false, lat = null, lon = null, heading = null, speed = null, nav = null, src = 'ot', ot_mode = 'street', updated_at = now(),
        last_trip = coalesce(p.nav, '{}'::jsonb) || jsonb_build_object('end', (extract(epoch from coalesce(p.last_move, p.updated_at)) * 1000)::bigint)
        where user_id = uid;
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
  nav := nav || jsonb_build_object('trail', tr, 'mi', round(mi::numeric, 2), 'top', greatest(coalesce((nav->>'top')::float8, 0), least(p_kmh, 250)));
  insert into presence (user_id, driving, lat, lon, heading, speed, nav, src, last_move, ot_mode, updated_at)
  values (uid, true, p_lat, p_lon, p_cog, p_kmh / 3.6, nav, 'ot', now(), want, now())
  on conflict (user_id) do update set driving = true, lat = excluded.lat, lon = excluded.lon,
    heading = coalesce(excluded.heading, presence.heading), speed = excluded.speed, nav = excluded.nav, src = 'ot', last_move = now(), ot_mode = want, updated_at = now();
  return 'driving' || case when not coalesce(p.driving, false) then '+start' else '' end || sw;
end $$;

drop function if exists drive_done_targets_tok(text);
drop function if exists drive_done_targets(uuid, double precision, int, int, text, boolean);
create or replace function drive_done_targets(p_uid uuid, p_mi double precision, p_mins int, p_top int, p_to text, p_demo boolean default false)
returns table (endpoint text, p256dh text, auth text, title text, body text, follow uuid)
language plpgsql security definer set search_path = public as $$
declare who text; info text;
begin
  if p_uid is null or coalesce(p_mi, 0) < 0.3 then return; end if;                     -- skip tiny "drives" (parking lot moves)
  if exists (select 1 from presence where user_id = p_uid and last_done_push > now() - interval '2 minutes') then return; end if;
  update presence set last_done_push = now() where user_id = p_uid;
  select coalesce(name, 'A friend') into who from profiles where id = p_uid;
  info := concat_ws(' · ', round(p_mi::numeric, 1) || ' mi',
    case when p_mins > 0 then p_mins || ' min' end,
    case when p_top > 0 then 'top ' || least(p_top, 160) || ' mph' end,
    case when coalesce(p_to, '') <> '' then 'to ' || left(p_to, 40) end);
  return query select s.endpoint, s.p256dh, s.auth,
    '🏁 ' || coalesce(who, 'A friend') || ' finished a drive' || case when p_demo then ' (demo)' else '' end, info, p_uid
  from push_subs s where s.user_id in (select people_of(p_uid)) and s.user_id <> p_uid and coalesce(s.drive_alerts, true);
end $$;
create or replace function drive_done_targets_tok(p_token text)
returns table (endpoint text, p256dh text, auth text, title text, body text, follow uuid)
language plpgsql security definer set search_path = public as $$
declare uid uuid; t jsonb;
begin
  select user_id into uid from ot_tokens where token = p_token;
  select last_trip into t from presence where user_id = uid;
  if t is null or t->>'since' is null then return; end if;
  return query select * from drive_done_targets(uid, coalesce((t->>'mi')::float8, 0),
    greatest(1, round(((t->>'end')::float8 - (t->>'since')::float8) / 60000))::int,
    round(coalesce((t->>'top')::float8, 0) / 1.609)::int, t->>'dest', coalesce(t->>'demo', '') = 'true');
end $$;
do $$ begin
  execute 'revoke all on function drive_done_targets(uuid, double precision, int, int, text, boolean) from public, anon, authenticated';
  execute 'revoke all on function drive_done_targets_tok(text) from public, anon, authenticated';
  begin
    execute 'grant execute on function drive_done_targets(uuid, double precision, int, int, text, boolean) to service_role';
    execute 'grant execute on function drive_done_targets_tok(text) to service_role';
  exception when undefined_object then null; end;
end $$;
