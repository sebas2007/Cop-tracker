-- LI Heat setup part 7 (v41): daily limits for the AI camera scan, so it stays inside Gemini's free tier.
-- 40 scans per person per day, 1500 for everyone together. Change the numbers below if you like.
-- Paste the whole thing into Supabase → SQL Editor → Run. Safe to run more than once.
create table if not exists camscan_use (user_id uuid not null, day date not null, n int not null default 0, primary key (user_id, day));
alter table camscan_use enable row level security;

-- uses one scan; returns how many are left today, or -1 if the limit is reached (nothing used then)
create or replace function camscan_take(p_uid uuid) returns int
language plpgsql security definer set search_path = public as $$
declare per_user int := 40; everyone int := 1500; used int; total int;
begin
  select coalesce(sum(n), 0) into total from camscan_use where day = current_date;
  select n into used from camscan_use where user_id = p_uid and day = current_date;
  if coalesce(used, 0) >= per_user or total >= everyone then return -1; end if;
  insert into camscan_use (user_id, day, n) values (p_uid, current_date, 1)
  on conflict (user_id, day) do update set n = camscan_use.n + 1 returning n into used;
  delete from camscan_use where day < current_date - 7;                     -- keep the table tiny
  return per_user - used;
end $$;
do $$ begin
  execute 'revoke all on function camscan_take(uuid) from public, anon, authenticated';
  begin execute 'grant execute on function camscan_take(uuid) to service_role'; exception when undefined_object then null; end;
end $$;
