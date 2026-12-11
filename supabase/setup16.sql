-- LI Heat setup 16: "Top speed" on the weekly leaderboard (Friends → This week)
-- Each person's fastest drive this week, from their saved drives (LI Heat and OwnTracks drives both count).
-- Run once in Supabase → SQL Editor. Safe to run again.

drop function if exists leaderboard(text);
create or replace function leaderboard(p_week text) returns table (id uuid, name text, color text, me boolean,
  miles real, cops int, smooth int, streak int, top int)
language sql stable security definer set search_path = public as $$
  select u.id, coalesce(pr.name, 'Driver'), coalesce(pr.color, '#3d7bff'), u.id = auth.uid(),
         coalesce(s.miles, 0), coalesce(s.cops, 0), coalesce(s.smooth, 100), coalesce(s.streak, 0),
         coalesce((select least(max(d.top_mph), 130) from my_drives d
                   where d.user_id = u.id and d.mi >= 0.5
                     and to_char(d.t1 at time zone 'America/New_York', 'IYYY-"W"IW') = p_week), 0)::int
  from (select my_people() as id) u
  left join profiles pr on pr.id = u.id
  left join stats s on s.user_id = u.id and s.week = p_week;
$$;
do $$ begin
  execute 'revoke all on function leaderboard(text) from public, anon';
  execute 'grant execute on function leaderboard(text) to authenticated';
end $$;
