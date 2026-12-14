-- Scout setup38.sql: the 🛰 badge in Friends counts the Scout iPhone app too.
-- Since v156 the iPhone app keeps sharing drives in the background by itself (no OwnTracks needed),
-- but the badge only looked at OwnTracks, so everyone on the app showed "no backup".
-- Now: on = OwnTracks checked in within 2 days, OR the Scout iPhone app was opened within 2 days.
-- Run once: Supabase → SQL Editor → New query → paste all of this → Run. Safe to run again.
create or replace function ot_backup() returns table (id uuid, on_ boolean, last_ping timestamptz, warn text)
language sql stable security definer set search_path = public as $$
  select u.id,
    coalesce(t.last_ping > now() - interval '2 days', false) or coalesce(s.ver like '% app' and s.at > now() - interval '2 days', false),
    t.last_ping,
    case when t.last_ping is null or coalesce(s.ver like '% app' and s.at > now() - interval '2 days', false) then null
         when t.ot_status->>'os' = 'ios' and (t.ot_status->>'auth' ~* 'wheninuse|when.?in.?use' or t.ot_status->>'auth' = '4') then 'While Using'
         when t.ot_status->>'os' = 'ios' and (t.ot_status->>'auth' ~* 'denied|restricted' or t.ot_status->>'auth' in ('1', '2')) then 'location off'
         when t.ot_status->>'os' = 'ios' and t.ot_status->>'bg' in ('false', '0') then 'Background App Refresh off'
         when t.last_ping < now() - interval '2 days' then 'asleep'
    end
  from (select my_people() as id union select auth.uid()) u
  left join lateral (select * from ot_tokens x where x.user_id = u.id order by x.last_ping desc nulls last limit 1) t on true
  left join app_seen s on s.user_id = u.id;
$$;
do $$ begin
  execute 'revoke all on function ot_backup() from public, anon';
  execute 'grant execute on function ot_backup() to authenticated';
end $$;
