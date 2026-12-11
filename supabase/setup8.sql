-- LI Heat setup part 8 (v42): AI camera watch.
-- The camscan function checks public traffic cameras near drivers every few minutes and saves what it saw here.
-- Cameras checked in the last 5 minutes are reused (one check serves every driver nearby).
-- "Possible police" results show on the map as police markers for 20 minutes. They are NOT added to hotspots.
-- Paste the whole thing into Supabase → SQL Editor → Run. Safe to run more than once.
create table if not exists cam_ai (
  url text primary key, lat double precision not null, lon double precision not null, name text default '',
  verdict text not null, conf int not null default 0, note text default '', at timestamptz not null default now());
alter table cam_ai enable row level security;
create index if not exists cam_ai_at on cam_ai (at);

-- more room for the background watch (it needs more scans than tapping a button did)
create or replace function camscan_take(p_uid uuid) returns int
language plpgsql security definer set search_path = public as $$
declare per_user int := 250; everyone int := 1400; used int; total int;
begin
  select coalesce(sum(n), 0) into total from camscan_use where day = current_date;
  select n into used from camscan_use where user_id = p_uid and day = current_date;
  if coalesce(used, 0) >= per_user or total >= everyone then return -1; end if;
  insert into camscan_use (user_id, day, n) values (p_uid, current_date, 1)
  on conflict (user_id, day) do update set n = camscan_use.n + 1 returning n into used;
  delete from camscan_use where day < current_date - 7;
  return per_user - used;
end $$;

-- recent "possible police" from the AI near a spot (what the app draws as police markers)
create or replace function ai_police_near(p_lat double precision, p_lon double precision, p_km real)
returns table (url text, lat double precision, lon double precision, name text, conf int, note text, at timestamptz)
language sql stable security definer set search_path = public as $$
  select url, lat, lon, name, conf, note, at from cam_ai
  where verdict = 'police' and conf >= 55 and at > now() - interval '20 minutes'
    and lat between p_lat - p_km / 111.0 and p_lat + p_km / 111.0
    and lon between p_lon - p_km / (111.0 * cos(radians(p_lat))) and p_lon + p_km / (111.0 * cos(radians(p_lat)));
$$;
-- last AI check of one camera (shown in the camera viewer)
create or replace function ai_cam_status(p_url text) returns table (verdict text, conf int, note text, at timestamptz)
language sql stable security definer set search_path = public as $$
  select verdict, conf, note, at from cam_ai where url = p_url and at > now() - interval '2 hours';
$$;
do $$ begin
  execute 'revoke all on function ai_police_near(double precision, double precision, real) from public, anon';
  execute 'grant execute on function ai_police_near(double precision, double precision, real) to authenticated';
  execute 'revoke all on function ai_cam_status(text) from public, anon';
  execute 'grant execute on function ai_cam_status(text) to authenticated';
  execute 'revoke all on function camscan_take(uuid) from public, anon, authenticated';
  begin execute 'grant execute on function camscan_take(uuid) to service_role'; exception when undefined_object then null; end;
end $$;
-- old results are cleaned up by the function itself (anything older than a day)
