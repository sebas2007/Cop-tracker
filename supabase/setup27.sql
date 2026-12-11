-- LI Heat setup27.sql: tracking keeps going when you quit LI Heat in the middle of a drive.
-- Run once: Supabase → SQL Editor → New query → paste all of this → Run. Safe to run again.

-- 1) While LI Heat is open and sharing your drive, OwnTracks was told nothing ("app is live"), so if it was in low-power mode it
--    stayed there. When you quit LI Heat mid-drive, OwnTracks then sent a spot only every few minutes and friends saw you freeze.
--    Now OwnTracks is switched to frequent updates during the drive too, so it takes over right away when the app closes.
do $$ declare d text; begin
  select pg_get_functiondef('public.ot_ingest(text,double precision,double precision,real,real)'::regprocedure) into d;
  if position('app is live|' in d) = 0 then
    d := replace(d, 'else return ''app is live''; end if;',
                    'else return ''app is live|'' || (case when kmh >= 80 then ''hwy'' else ''street'' end); end if;');
    if position('app is live|' in d) = 0 then raise exception 'ot_ingest looks different than expected: nothing changed'; end if;
    execute d;
  end if;
end $$;

-- 2) close_stale_drives was missing, so a drive whose phone went quiet never ended (friends saw your car stuck, no "finished a drive").
--    drive-watch runs it every minute.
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

select 'setup27 done' as ok, exists(select 1 from pg_proc where proname = 'close_stale_drives') as stale_fn,
  position('app is live|' in pg_get_functiondef('public.ot_ingest(text,double precision,double precision,real,real)'::regprocedure)) > 0 as handoff;
