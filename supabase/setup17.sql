-- LI Heat setup 17: counter for Google reviews/photos lookups, so the app never goes past Google's free monthly amount.
-- Run once in Supabase → SQL Editor. Safe to run again.
create table if not exists places_usage (day date not null, kind text not null, n int not null default 0, primary key (day, kind));
alter table places_usage enable row level security;      -- no policies: only the places function (server key) can touch it

-- Ask for p_n lookups of one kind; returns how many are allowed (0 = limit reached). Limits per day and per month.
create or replace function places_take(p_kind text, p_n int, p_day int, p_month int) returns int
language plpgsql security definer set search_path = public as $$
declare d int; m int; ok int;
begin
  perform pg_advisory_xact_lock(hashtext('places_' || p_kind));
  select coalesce(sum(n) filter (where day = current_date), 0), coalesce(sum(n), 0) into d, m
    from places_usage where kind = p_kind and day >= date_trunc('month', current_date)::date;
  ok := greatest(0, least(p_n, p_day - d, p_month - m));
  if ok > 0 then
    insert into places_usage(day, kind, n) values (current_date, p_kind, ok)
    on conflict (day, kind) do update set n = places_usage.n + excluded.n;
  end if;
  return ok;
end $$;
do $$ begin
  execute 'revoke all on function places_take(text, int, int, int) from public, anon, authenticated';
end $$;
