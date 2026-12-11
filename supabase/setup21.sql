-- LI Heat setup21: fishing reports for Fish mode (shared with everyone, exact spots private by default)
-- Run once: Supabase → SQL Editor → New query → paste → Run.
create table if not exists fish_reports (
  id bigserial primary key,
  user_id uuid not null default auth.uid(),
  lat double precision not null,
  lon double precision not null,
  t timestamptz not null default now(),
  species text not null,
  n int not null default 0,
  method text,
  spot text,
  priv boolean not null default true,
  notes text
);
create index if not exists fish_reports_t on fish_reports (t);
create index if not exists fish_reports_ll on fish_reports (lat, lon);
alter table fish_reports enable row level security;   -- no direct access: only through the functions below

create or replace function fish_report(p_lat float8, p_lon float8, p_species text, p_n int, p_method text, p_spot text, p_priv boolean, p_notes text)
returns bigint language plpgsql security definer set search_path = public as $$
declare i bigint;
begin
  if auth.uid() is null then raise exception 'sign in first'; end if;
  if p_lat is null or p_lon is null or abs(p_lat) > 90 or abs(p_lon) > 180 then raise exception 'bad location'; end if;
  if (select count(*) from fish_reports where user_id = auth.uid() and t > now() - interval '1 hour') >= 12 then raise exception 'too many reports, try later'; end if;
  insert into fish_reports (user_id, lat, lon, species, n, method, spot, priv, notes)
  values (auth.uid(), p_lat, p_lon, left(coalesce(nullif(trim(p_species), ''), 'Other'), 30), greatest(0, least(coalesce(p_n, 0), 200)),
          left(p_method, 20), left(p_spot, 20), coalesce(p_priv, true), left(nullif(trim(p_notes), ''), 200))
  returning id into i;
  return i;
end $$;

-- reports near a spot (last 3 years). Someone else's private report is moved to the middle of a ~1 km square and loses its notes.
create or replace function fish_near(p_lat float8, p_lon float8, p_km float8 default 50)
returns table (id bigint, lat float8, lon float8, t timestamptz, species text, n int, method text, spot text, mine boolean, notes text)
language sql stable security definer set search_path = public as $$
  select f.id,
         case when f.priv and f.user_id is distinct from auth.uid() then round(f.lat::numeric * 100) / 100.0 else f.lat end,
         case when f.priv and f.user_id is distinct from auth.uid() then round(f.lon::numeric * 100) / 100.0 else f.lon end,
         f.t, f.species, f.n, f.method, f.spot, f.user_id = auth.uid(),
         case when f.user_id = auth.uid() or not f.priv then f.notes end
  from fish_reports f
  where f.t > now() - interval '3 years'
    and abs(f.lat - p_lat) < least(p_km, 150) / 111.0
    and abs(f.lon - p_lon) < least(p_km, 150) / (111.0 * cos(radians(p_lat)))
  order by f.t desc
  limit 4000
$$;

create or replace function fish_delete(p_id bigint) returns void
language sql security definer set search_path = public as $$
  delete from fish_reports where id = p_id and user_id = auth.uid()
$$;

do $$ begin
  execute 'revoke all on function fish_report(float8, float8, text, int, text, text, boolean, text) from public, anon';
  execute 'revoke all on function fish_near(float8, float8, float8) from public, anon';
  execute 'revoke all on function fish_delete(bigint) from public, anon';
  execute 'grant execute on function fish_report(float8, float8, text, int, text, text, boolean, text) to authenticated';
  execute 'grant execute on function fish_near(float8, float8, float8) to authenticated';
  execute 'grant execute on function fish_delete(bigint) to authenticated';
end $$;
