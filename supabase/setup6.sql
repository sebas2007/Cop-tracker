-- LI Heat setup part 6 (v38): hotspots only count as hotspots when reports repeat
-- (5+ a month on average, or 5+ in the last 30 days, or 2+ in the last 7 days). The app does the filtering;
-- this just adds those counts to what the Predict tab gets for your groups' cop reports.
-- Paste the whole thing into Supabase → SQL Editor → Run. Safe to run more than once.
create or replace function hotspots_near(p_lat double precision, p_lon double precision, p_km real) returns jsonb
language sql stable security definer set search_path = public as $$
  with box as (select p_km / 111.0 as dl, p_km / (111.0 * cos(radians(p_lat))) as dn),
  s as (select x.*, extract(hour from to_timestamp(first / 1000.0) at time zone 'America/New_York')::int as h,
               extract(isodow from to_timestamp(first / 1000.0) at time zone 'America/New_York') >= 6 as we,
               round(x.lat / 0.004) as ci, round(x.lon / 0.004) as cj
        from sightings x, box where x.lat between p_lat - box.dl and p_lat + box.dl and x.lon between p_lon - box.dn and p_lon + box.dn
          and x.first > (extract(epoch from now() - interval '90 days') * 1000)::bigint),
  c as (select ci, cj, avg(lat) lat, avg(lon) lon, mode() within group (order by street) street, mode() within group (order by city) city,
               avg(0.5 + least(120, greatest(5, (seen - first) / 60000.0)) / 60 + thumbs * 0.3) aw,
               count(*) / 2.96 pm,                                                                         -- reports per month (90 days)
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
