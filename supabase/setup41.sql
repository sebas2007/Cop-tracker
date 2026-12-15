-- Scout setup41.sql: the car list (makes, models, versions, MPG) kept on our own server, so adding a car works even when
-- the EPA's fueleconomy.gov is down. Filled from the EPA's full download by .github/workflows/cars.yml (checks daily,
-- refreshes every 30 days; if the EPA site is down the old list simply stays). The fuel function reads it first and
-- only asks fueleconomy.gov live while this table is still empty.
-- Private: only the fuel function and the GitHub job (secret key) use it.
-- Run once: Supabase → SQL Editor → New query → paste all of this → Run. Safe to run again.
create table if not exists epa_cars (
  id int primary key,                 -- the EPA's vehicle id (same one the live site uses)
  year int not null, make text not null, model text not null,
  opt text not null default '',       -- version: "Auto (S8), 6 cyl, 3.6 L, Turbo"
  city real, hwy real, comb real,
  fuel text default '', ev boolean default false, phev boolean default false,
  range real, kwh100 real, vclass text default '');
create index if not exists epa_cars_ymm on epa_cars (year, make, model);
create index if not exists epa_cars_mm on epa_cars (make, model);
alter table epa_cars enable row level security;   -- no policies: only the secret key reads or writes

create table if not exists epa_meta (k text primary key, at timestamptz default now(), n int default 0);
alter table epa_meta enable row level security;

-- one call answers each step of the car picker; null = the list isn't filled yet (the function then asks the EPA live)
create or replace function epa_list(p_what text, p_year int default null, p_make text default null, p_model text default null) returns jsonb
language sql stable security definer set search_path = public as $$
  select case when not exists (select 1 from epa_cars) then null
  when p_what = 'years' then coalesce((select jsonb_agg(y order by y desc) from (select distinct year y from epa_cars) s), '[]')
  when p_what = 'makes_year' then coalesce((select jsonb_agg(m order by m) from (select distinct make m from epa_cars where year = p_year) s), '[]')
  when p_what = 'models_year' then coalesce((select jsonb_agg(m order by m) from (select distinct model m from epa_cars where year = p_year and make = p_make) s), '[]')
  when p_what = 'options' then coalesce((select jsonb_agg(jsonb_build_object('t', opt, 'v', id::text) order by opt, id) from epa_cars where year = p_year and make = p_make and model = p_model), '[]')
  when p_what = 'makes' then coalesce((select jsonb_agg(m order by m) from (select distinct make m from epa_cars where year >= 1995) s), '[]')
  when p_what = 'models' then coalesce((select jsonb_agg(jsonb_build_object('m', model, 'ys', ys) order by model) from
      (select model, jsonb_agg(distinct year order by year desc) ys from epa_cars where make = p_make and year >= 1995 group by model) s), '[]')
  end $$;
do $$ begin
  execute 'revoke all on function epa_list(text, int, text, text) from public, anon, authenticated';
end $$;
