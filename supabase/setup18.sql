-- LI Heat setup 18: the weekly leaderboard counts EVERY drive, including OwnTracks drives (app closed).
-- Before, Miles/Cops only came from the app's own weekly numbers, so people driving with LI Heat closed stayed at 0.
-- Now: the higher of (app's number, total of your saved drives this week). Practice (demo) drives never count.
-- Run once in Supabase → SQL Editor. Safe to run again.

drop function if exists leaderboard(text);
create or replace function leaderboard(p_week text) returns table (id uuid, name text, color text, me boolean,
  miles real, cops int, smooth int, streak int, top int)
language sql stable security definer set search_path = public as $$
  with wk as (
    select d.user_id, sum(d.mi)::real as mi, sum(coalesce(d.cops, 0))::int as cops, least(max(d.top_mph) filter (where d.mi >= 0.5), 130)::int as top
    from my_drives d
    where d.user_id in (select my_people()) and coalesce(d.src, '') <> 'demo'
      and to_char(d.t1 at time zone 'America/New_York', 'IYYY-"W"IW') = p_week
    group by d.user_id)
  select u.id, coalesce(pr.name, 'Driver'), coalesce(pr.color, '#3d7bff'), u.id = auth.uid(),
         round(greatest(coalesce(s.miles, 0), coalesce(w.mi, 0))::numeric, 1)::real,
         greatest(coalesce(s.cops, 0), coalesce(w.cops, 0)), coalesce(s.smooth, 100), coalesce(s.streak, 0), coalesce(w.top, 0)
  from (select my_people() as id) u
  left join profiles pr on pr.id = u.id
  left join stats s on s.user_id = u.id and s.week = p_week
  left join wk w on w.user_id = u.id;
$$;
do $$ begin
  execute 'revoke all on function leaderboard(text) from public, anon';
  execute 'grant execute on function leaderboard(text) to authenticated';
end $$;
