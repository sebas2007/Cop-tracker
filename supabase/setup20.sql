-- LI Heat setup 20: more police predictions.
-- 1. event_log: every crash and police event from the 511 feeds (NY, and any state whose 511 key is set), recorded every
--    5 minutes by the ny511 function (Supabase Cron, see the steps). Kept 400 days. It becomes history for predictions,
--    so places without city crash data (like Long Island's local roads) fill in over the weeks.
-- 2. hotspots_near now uses that history next to your groups' cop reports, and files each report under its LOCAL hour
--    (Eastern / Central / Mountain / Pacific by longitude), not always New York time.
-- Run once in Supabase → SQL Editor. Safe to run again.
create table if not exists event_log (id text primary key, type text not null, lat double precision not null, lon double precision not null,
  first bigint not null, street text default '', city text default '', src text default '');
create index if not exists event_log_geo on event_log (lat, lon);
create index if not exists event_log_first on event_log (first);
alter table event_log enable row level security;     -- no policies: only these functions touch it

-- rows: [{id, type, lat, lon, pub (ms), road, src}]; the same crash seen again (or by two feeds) is kept once
create or replace function log_events(p_rows jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare n int := 0; e jsonb; ty text; la double precision; lo double precision; t bigint;
begin
  for e in select * from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) loop
    ty := e->>'type'; la := (e->>'lat')::double precision; lo := (e->>'lon')::double precision; t := coalesce((e->>'pub')::bigint, (extract(epoch from now()) * 1000)::bigint);
    if ty not in ('ACCIDENT', 'POLICE') or la is null or lo is null then continue; end if;
    if exists (select 1 from event_log where id = e->>'id') then continue; end if;
    if exists (select 1 from event_log where type = ty and abs(lat - la) < 0.0015 and abs(lon - lo) < 0.002 and abs(first - t) < 6 * 3600000) then continue; end if;
    insert into event_log (id, type, lat, lon, first, street, src) values (e->>'id', ty, la, lo, t, left(coalesce(e->>'road', ''), 60), left(coalesce(e->>'src', ''), 30))
    on conflict (id) do nothing;
    n := n + 1;
  end loop;
  delete from event_log where first < (extract(epoch from now() - interval '400 days') * 1000)::bigint;
  return n;
end $$;

-- local time zone from longitude (good enough for the lower 48)
create or replace function tz_of(p_lon double precision) returns text language sql immutable as $$
  select case when p_lon > -85.5 then 'America/New_York' when p_lon > -101 then 'America/Chicago' when p_lon > -114.5 then 'America/Denver' else 'America/Los_Angeles' end;
$$;

create or replace function hotspots_near(p_lat double precision, p_lon double precision, p_km real) returns jsonb
language sql stable security definer set search_path = public as $$
  with box as (select p_km / 111.0 as dl, p_km / (111.0 * cos(radians(p_lat))) as dn),
  raw as (
    select x.lat, x.lon, x.first, x.seen, coalesce(x.thumbs, 0) as thumbs, x.street, x.city, 1.0 as k, 2.96 as months       -- your groups' cop reports (90 days)
      from sightings x, box where x.lat between p_lat - box.dl and p_lat + box.dl and x.lon between p_lon - box.dn and p_lon + box.dn
        and x.first > (extract(epoch from now() - interval '90 days') * 1000)::bigint
    union all
    select e.lat, e.lon, e.first, e.first + 1800000, 0, e.street, e.city, case when e.type = 'POLICE' then 1.0 else 0.6 end, 12.0  -- 511 police / crashes (a year)
      from event_log e, box where e.lat between p_lat - box.dl and p_lat + box.dl and e.lon between p_lon - box.dn and p_lon + box.dn
        and e.first > (extract(epoch from now() - interval '365 days') * 1000)::bigint),
  s as (select r.*, extract(hour from to_timestamp(first / 1000.0) at time zone tz_of(r.lon))::int as h,
               extract(isodow from to_timestamp(first / 1000.0) at time zone tz_of(r.lon)) >= 6 as we,
               round(r.lat / 0.004) as ci, round(r.lon / 0.004) as cj from raw r),
  c as (select ci, cj, avg(lat) lat, avg(lon) lon, mode() within group (order by street) street, mode() within group (order by city) city,
               avg((0.5 + least(120, greatest(5, (seen - first) / 60000.0)) / 60 + thumbs * 0.3) * k) aw,
               sum(1.0 / months) pm,                                                                       -- reports per month
               count(*) filter (where first > (extract(epoch from now() - interval '30 days') * 1000)::bigint) n30,
               count(*) filter (where first > (extract(epoch from now() - interval '7 days') * 1000)::bigint) n7
        from s group by ci, cj),
  h as (select ci, cj, we, h, count(*) n from s group by ci, cj, we, h)
  select coalesce(jsonb_agg(jsonb_build_array(round(c.lat::numeric, 5), round(c.lon::numeric, 5), c.street, c.city,
      (select jsonb_agg(coalesce((select n from h where h.ci = c.ci and h.cj = c.cj and not h.we and h.h = g), 0) order by g) from generate_series(0, 23) g),
      (select jsonb_agg(coalesce((select n from h where h.ci = c.ci and h.cj = c.cj and h.we and h.h = g), 0) order by g) from generate_series(0, 23) g),
      round(c.aw::numeric, 2), jsonb_build_array(round(c.pm::numeric, 2), c.n30, c.n7))), '[]'::jsonb)
  from c;
$$;

do $$ begin
  execute 'revoke all on function log_events(jsonb) from public, anon, authenticated';
  execute 'grant execute on function log_events(jsonb) to service_role';
end $$;
