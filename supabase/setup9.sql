-- LI Heat setup part 9 (v48): "Police ahead" phone notifications with the screen locked.
-- While you drive with the phone locked, OwnTracks keeps sending your location. Each time it does, the server checks
-- for friend reports and AI-camera police ahead of you and sends ONE notification per cop (no repeats).
-- If LI Heat is open on screen, nothing is sent (the app warns you itself).
-- Paste the whole thing into Supabase → SQL Editor → Run. Safe to run more than once.

alter table ot_tokens add column if not exists cop_push boolean default true;
create table if not exists cop_pushed (user_id uuid not null, k text not null, at timestamptz not null default now(), primary key (user_id, k));
alter table cop_pushed enable row level security;

-- the switch in Settings → "Police ahead (screen locked)"
create or replace function set_cop_push(p_on boolean) returns void
language sql security definer set search_path = public as $$
  update ot_tokens set cop_push = p_on where user_id = auth.uid();
$$;

-- used ONLY by the "owntracks" edge function (server side): is there a cop ahead of this driver that we haven't told them about?
create or replace function cop_ahead_targets_tok(p_token text)
returns table (endpoint text, p256dh text, auth text, title text, body text, lat double precision, lon double precision, k text)
language plpgsql security definer set search_path = public as $$
declare uid uuid; want boolean; p presence; mph real; rad real; hd real; c record;
begin
  select t.user_id, coalesce(t.cop_push, true) into uid, want from ot_tokens t where t.token = p_token;
  if uid is null or not want then return; end if;
  select * into p from presence where user_id = uid;
  if p.user_id is null or not p.driving or p.lat is null then return; end if;
  mph := coalesce(p.speed, 0) * 2.237;
  rad := case when mph >= 50 then 5 when mph >= 30 then 3 else 2 end;    -- highway updates are farther apart, so look farther
  hd := p.heading;
  delete from cop_pushed where at < now() - interval '3 hours';

  select x.k, x.lat, x.lon, x.street, x.src, x.d into c from (
    select y.*, miles_between(p.lat, p.lon, y.lat, y.lon) as d,
      degrees(atan2(sin(radians(y.lon - p.lon)) * cos(radians(y.lat)),
        cos(radians(p.lat)) * sin(radians(y.lat)) - sin(radians(p.lat)) * cos(radians(y.lat)) * cos(radians(y.lon - p.lon)))) as brg
    from (
      select 'r' || r.id as k, r.lat, r.lon, nullif(r.street, '') as street, 'a friend report' as src
        from reports r
        where r.user_id in (select people_of(uid)) and r.user_id <> uid
          and r.last_seen > now() - interval '60 minutes' and r.gones <= r.confirms
          and r.lat between p.lat - 0.09 and p.lat + 0.09 and r.lon between p.lon - 0.12 and p.lon + 0.12
      union all
      select 'a' || md5(a.url), a.lat, a.lon, nullif(a.name, ''), 'an AI camera'
        from cam_ai a
        where a.verdict = 'police' and a.conf >= 55 and a.at > now() - interval '20 minutes'
          and a.lat between p.lat - 0.09 and p.lat + 0.09 and a.lon between p.lon - 0.12 and p.lon + 0.12
    ) y
  ) x
  where x.d <= rad
    and (hd is null or x.d < 0.25 or abs(mod((x.brg - hd + 540)::numeric, 360) - 180) <= 50)   -- in front of you, not behind
    and not exists (select 1 from cop_pushed q where q.user_id = uid and q.k = x.k)
  order by x.d limit 1;
  if c.k is null then return; end if;

  insert into cop_pushed (user_id, k) values (uid, c.k) on conflict do nothing;
  return query select s.endpoint, s.p256dh, s.auth,
    '🚨 Police ahead · ' || round(c.d::numeric, 1) || ' mi',
    coalesce(c.street || ' · ', '') || 'from ' || c.src || ' · tap to see', c.lat, c.lon, c.k
  from push_subs s where s.user_id = uid;
end $$;

do $$ begin
  execute 'revoke all on function cop_ahead_targets_tok(text) from public, anon, authenticated';
  begin execute 'grant execute on function cop_ahead_targets_tok(text) to service_role'; exception when others then null; end;
end $$;
