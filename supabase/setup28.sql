-- LI Heat setup28.sql: Transit trip alerts as real phone notifications (even with the phone locked).
-- When you tap "Start this trip", the app saves its alerts here ("10 minutes left", "Time to go", ticket, "your stop is next")
-- and drive-watch (runs every minute) sends each one at its time. Run once: SQL Editor → New query → paste → Run.

create table if not exists trip_alerts (
  id bigserial primary key,
  user_id uuid not null default auth.uid(),
  k text not null,
  fire_at timestamptz not null,
  title text not null,
  body text not null,
  url text default '',
  sent_at timestamptz
);
create index if not exists trip_alerts_due_idx on trip_alerts (fire_at) where sent_at is null;
alter table trip_alerts enable row level security;          -- no direct access: only through the functions below

-- the app replaces your upcoming alerts (start a trip, train runs late, end the trip = empty list)
create or replace function trip_alerts_set(p_alerts jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare n int := 0; a jsonb; ms double precision := extract(epoch from now()) * 1000;
begin
  if auth.uid() is null then return 0; end if;
  delete from trip_alerts where user_id = auth.uid() and sent_at is null;
  for a in select value from jsonb_array_elements(coalesce(p_alerts, '[]'::jsonb)) limit 12 loop
    if (a->>'at')::double precision between ms - 60000 and ms + 86400000 then
      insert into trip_alerts (user_id, k, fire_at, title, body, url)
      values (auth.uid(), left(a->>'k', 20), to_timestamp((a->>'at')::double precision / 1000), left(a->>'t', 120), left(a->>'b', 300), left(coalesce(a->>'u', ''), 200));
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;

-- the app already showed this one on screen: don't also send it
create or replace function trip_alert_done(p_k text) returns void
language sql security definer set search_path = public as $$
  update trip_alerts set sent_at = now() where user_id = auth.uid() and k = p_k and sent_at is null;
$$;

-- drive-watch: alerts that are due now, with the phones to send them to (marks them sent)
create or replace function trip_alerts_due() returns table (aid bigint, ak text, atitle text, abody text, aurl text, endpoint text, p256dh text, auth text)
language plpgsql security definer set search_path = public as $$
begin
  return query
    with due as (
      update trip_alerts t set sent_at = now()
      where t.sent_at is null and t.fire_at <= now() + interval '20 seconds' and t.fire_at > now() - interval '10 minutes'
      returning t.id, t.user_id, t.k, t.title, t.body, t.url)
    select d.id, d.k, d.title, d.body, d.url, s.endpoint, s.p256dh, s.auth from due d join push_subs s on s.user_id = d.user_id;
  delete from trip_alerts where fire_at < now() - interval '1 day';
end $$;

do $$ begin
  execute 'revoke all on function trip_alerts_set(jsonb) from public, anon';
  execute 'grant execute on function trip_alerts_set(jsonb) to authenticated';
  execute 'revoke all on function trip_alert_done(text) from public, anon';
  execute 'grant execute on function trip_alert_done(text) to authenticated';
  execute 'revoke all on function trip_alerts_due() from public, anon, authenticated';
  execute 'grant execute on function trip_alerts_due() to service_role';
end $$;

select 'setup28 done' as ok;
