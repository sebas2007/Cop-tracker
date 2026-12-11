-- LI Heat setup 14: drives end on time, with the "finished a drive" notification, even when the phone goes quiet
--   Problem: a drive only ended when OwnTracks sent one more update after you'd been parked 5 minutes. iPhone often
--   pauses OwnTracks once you stop, so that update never came: no "finished" notification, and the drive stayed open.
--   Fix: the "drivewatch" function runs every minute (Supabase Cron), closes drives with no movement for 6+ minutes,
--   saves them to the drive history and tells your groups.
-- Run once in Supabase → SQL Editor. Safe to run again.

create or replace function close_stale_drives() returns table (uid uuid, mi double precision, mins int, top int, dest text)
language plpgsql security definer set search_path = public as $$
declare r presence; tk ot_tokens; m double precision;
begin
  for r in select * from presence where driving and (
        (coalesce(src, 'app') = 'ot' and coalesce(last_move, updated_at) < now() - interval '6 minutes')
     or (coalesce(src, 'app') = 'app' and updated_at < now() - interval '10 minutes'))       -- LI Heat closed mid-drive, no OwnTracks
  loop
    select * into tk from ot_tokens where user_id = r.user_id order by last_ping desc nulls last limit 1;
    m := coalesce((r.nav->>'mi')::float8, 0);
    if r.src = 'ot' and m >= 0.3 then                      -- OwnTracks drives go to the Drives history here (the app saves its own)
      insert into my_drives (user_id, t0, t1, mi, top_mph, path, src)
      values (r.user_id, to_timestamp(coalesce((r.nav->>'since')::float8, extract(epoch from r.updated_at) * 1000) / 1000), coalesce(r.last_move, r.updated_at),
              round(m::numeric, 1), round(coalesce((r.nav->>'top')::float8, 0) * 0.621)::int, coalesce(tk.trip_path, '[]'::jsonb), 'ot');
    end if;
    if tk.token is not null then update ot_tokens set trip_path = null where token = tk.token; end if;
    update presence set driving = false, lat = null, lon = null, heading = null, speed = null, nav = null, ot_mode = 'street', updated_at = now(),
      last_trip = coalesce(r.nav, '{}'::jsonb) || jsonb_build_object('end', (extract(epoch from coalesce(r.last_move, r.updated_at)) * 1000)::bigint)
      where user_id = r.user_id;
    -- notify only for drives that just ended (old stuck ones are closed quietly)
    if r.nav->>'since' is not null and coalesce(r.nav->>'demo', '') <> 'true' and coalesce(r.last_move, r.updated_at) > now() - interval '30 minutes' then
      uid := r.user_id; mi := m; dest := r.nav->>'dest';
      mins := greatest(1, round((extract(epoch from coalesce(r.last_move, r.updated_at)) * 1000 - (r.nav->>'since')::float8) / 60000))::int;
      top := round(coalesce((r.nav->>'top')::float8, 0) / 1.609)::int;
      return next;
    end if;
  end loop;
end $$;

do $$ begin
  execute 'revoke all on function close_stale_drives() from public, anon, authenticated';
  execute 'grant execute on function close_stale_drives() to service_role';
end $$;
