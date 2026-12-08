-- LI Heat friends: run this ONCE in Supabase → SQL Editor → New query → paste → Run.
-- Safe to run again (it replaces the functions, keeps your data).
--
-- Privacy model
--   * Nobody can read the tables directly (row level security is on, with no policies).
--   * Everything goes through the functions below, which only ever return people
--     who share a group with you.
--   * Your location is stored ONLY while you're driving. When you stop driving,
--     the app clears it. Friends only see drives updated in the last 2 minutes.

create table if not exists profiles (
  id uuid primary key references auth.users on delete cascade,
  name text not null default 'Driver' check (char_length(name) between 1 and 24),
  color text not null default '#3d7bff' check (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at timestamptz default now()
);
create table if not exists groups (
  code text primary key,
  name text not null check (char_length(name) between 1 and 32),
  created_by uuid references auth.users on delete set null,
  created_at timestamptz default now()
);
create table if not exists members (
  group_code text references groups on delete cascade,
  user_id uuid references auth.users on delete cascade,
  joined_at timestamptz default now(),
  primary key (group_code, user_id)
);
create table if not exists presence (
  user_id uuid primary key references auth.users on delete cascade,
  driving boolean not null default false,
  lat double precision, lon double precision, heading real, speed real,
  nav jsonb,                                   -- { dest, eta, route: [[lat,lon],...] } while navigating
  updated_at timestamptz default now()
);
create table if not exists stats (
  user_id uuid references auth.users on delete cascade,
  week text not null,                          -- e.g. 2026-W50
  miles real default 0, cops int default 0, smooth int default 100, streak int default 0,
  updated_at timestamptz default now(),
  primary key (user_id, week)
);
alter table profiles enable row level security;
alter table groups   enable row level security;
alter table members  enable row level security;
alter table presence enable row level security;
alter table stats    enable row level security;

-- people who share at least one group with me (including me)
create or replace function my_people() returns setof uuid
language sql stable security definer set search_path = public as $$
  select distinct m2.user_id from members m1 join members m2 on m1.group_code = m2.group_code
  where m1.user_id = auth.uid()
  union select auth.uid();
$$;

create or replace function set_profile(p_name text, p_color text) returns void
language sql security definer set search_path = public as $$
  insert into profiles (id, name, color) values (auth.uid(), left(trim(p_name), 24), p_color)
  on conflict (id) do update set name = excluded.name, color = excluded.color;
$$;

create or replace function create_group(p_name text) returns text
language plpgsql security definer set search_path = public as $$
declare c text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if (select count(*) from groups where created_by = auth.uid()) >= 10 then raise exception 'too many groups'; end if;
  loop
    c := upper(substr(translate(md5(random()::text || clock_timestamp()::text), '01', ''), 1, 6));   -- no 0/1 (look like O/I)
    exit when char_length(c) = 6 and not exists (select 1 from groups where code = c);
  end loop;
  insert into groups (code, name, created_by) values (c, left(trim(p_name), 32), auth.uid());
  insert into members (group_code, user_id) values (c, auth.uid());
  return c;
end $$;

create or replace function join_group(p_code text) returns text
language plpgsql security definer set search_path = public as $$
declare g text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select name into g from groups where code = upper(trim(p_code));
  if g is null then raise exception 'no group with that code'; end if;
  if (select count(*) from members where group_code = upper(trim(p_code))) >= 50 then raise exception 'group is full'; end if;
  insert into members (group_code, user_id) values (upper(trim(p_code)), auth.uid()) on conflict do nothing;
  return g;
end $$;

create or replace function leave_group(p_code text) returns void
language sql security definer set search_path = public as $$
  delete from members where group_code = upper(trim(p_code)) and user_id = auth.uid();
$$;

create or replace function my_groups() returns table (code text, name text, members bigint)
language sql stable security definer set search_path = public as $$
  select g.code, g.name, (select count(*) from members x where x.group_code = g.code)
  from groups g join members m on m.group_code = g.code where m.user_id = auth.uid() order by g.created_at;
$$;

-- called every few seconds while driving; p_driving = false wipes your location
create or replace function push_presence(p_driving boolean, p_lat double precision, p_lon double precision,
  p_heading real, p_speed real, p_nav jsonb) returns void
language sql security definer set search_path = public as $$
  insert into presence (user_id, driving, lat, lon, heading, speed, nav, updated_at)
  values (auth.uid(), p_driving,
          case when p_driving then p_lat end, case when p_driving then p_lon end,
          case when p_driving then p_heading end, case when p_driving then p_speed end,
          case when p_driving and octet_length(coalesce(p_nav::text, '')) < 20000 then p_nav end, now())
  on conflict (user_id) do update set driving = excluded.driving, lat = excluded.lat, lon = excluded.lon,
    heading = excluded.heading, speed = excluded.speed, nav = excluded.nav, updated_at = now();
$$;

-- friends who are driving right now (never you, never stale)
create or replace function friends_live() returns table (id uuid, name text, color text, lat double precision,
  lon double precision, heading real, speed real, nav jsonb, updated_at timestamptz)
language sql stable security definer set search_path = public as $$
  select p.user_id, coalesce(pr.name, 'Driver'), coalesce(pr.color, '#3d7bff'), p.lat, p.lon, p.heading, p.speed, p.nav, p.updated_at
  from presence p left join profiles pr on pr.id = p.user_id
  where p.user_id in (select my_people()) and p.user_id <> auth.uid()
    and p.driving and p.lat is not null and p.updated_at > now() - interval '2 minutes';
$$;

create or replace function push_stats(p_week text, p_miles real, p_cops int, p_smooth int, p_streak int) returns void
language sql security definer set search_path = public as $$
  insert into stats (user_id, week, miles, cops, smooth, streak, updated_at)
  values (auth.uid(), left(p_week, 10), least(greatest(p_miles, 0), 5000), least(greatest(p_cops, 0), 2000),
          least(greatest(p_smooth, 0), 100), least(greatest(p_streak, 0), 366), now())
  on conflict (user_id, week) do update set miles = excluded.miles, cops = excluded.cops,
    smooth = excluded.smooth, streak = excluded.streak, updated_at = now();
$$;

create or replace function leaderboard(p_week text) returns table (id uuid, name text, color text, me boolean,
  miles real, cops int, smooth int, streak int)
language sql stable security definer set search_path = public as $$
  select u.id, coalesce(pr.name, 'Driver'), coalesce(pr.color, '#3d7bff'), u.id = auth.uid(),
         coalesce(s.miles, 0), coalesce(s.cops, 0), coalesce(s.smooth, 100), coalesce(s.streak, 0)
  from (select my_people() as id) u
  left join profiles pr on pr.id = u.id
  left join stats s on s.user_id = u.id and s.week = p_week;
$$;

-- only signed-in app users may call these
do $$ declare f text; begin
  foreach f in array array['my_people()','set_profile(text,text)','create_group(text)','join_group(text)','leave_group(text)',
    'my_groups()','push_presence(boolean,double precision,double precision,real,real,jsonb)','friends_live()',
    'push_stats(text,real,int,int,int)','leaderboard(text)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;
