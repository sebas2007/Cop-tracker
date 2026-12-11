-- LI Heat part 2: friend cop reports, push alerts, ETA links, meetups, predictions anywhere.
-- Run ONCE in Supabase → SQL Editor → New query → paste → Run (after setup.sql). Safe to run again.

-- helper: everyone who shares a group with a given user (including them)
create or replace function people_of(p_uid uuid) returns setof uuid
language sql stable security definer set search_path = public as $$
  select distinct m2.user_id from members m1 join members m2 on m1.group_code = m2.group_code where m1.user_id = p_uid
  union select p_uid;
$$;
create or replace function miles_between(a_lat double precision, a_lon double precision, b_lat double precision, b_lon double precision)
returns double precision language sql immutable as $$
  select 3958.8 * 2 * asin(sqrt(power(sin(radians(b_lat - a_lat) / 2), 2) + cos(radians(a_lat)) * cos(radians(b_lat)) * power(sin(radians(b_lon - a_lon) / 2), 2)));
$$;

-- ============ 1. friend cop reports ============
create table if not exists reports (
  id bigserial primary key,
  user_id uuid references auth.users on delete cascade,
  lat double precision not null, lon double precision not null, street text default '',
  created_at timestamptz default now(), last_seen timestamptz default now(),
  confirms int default 0, gones int default 0, notified boolean default false
);
create table if not exists report_votes (
  report_id bigint references reports on delete cascade, user_id uuid references auth.users on delete cascade,
  still boolean not null, at timestamptz default now(), primary key (report_id, user_id)
);
alter table reports enable row level security;
alter table report_votes enable row level security;

-- "Cop here": returns the report id. If you (or a friend) reported one within 150 m in the last 20 min, counts as a confirm instead.
create or replace function report_cop(p_lat double precision, p_lon double precision, p_street text) returns bigint
language plpgsql security definer set search_path = public as $$
declare r bigint;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if exists (select 1 from reports where user_id = auth.uid() and created_at > now() - interval '45 seconds') then
    raise exception 'easy, you just reported one'; end if;
  select id into r from reports where user_id in (select people_of(auth.uid())) and created_at > now() - interval '20 minutes'
    and miles_between(lat, lon, p_lat, p_lon) < 0.093 order by created_at desc limit 1;
  if r is not null then
    insert into report_votes (report_id, user_id, still) values (r, auth.uid(), true)
      on conflict (report_id, user_id) do update set still = true, at = now();
    update reports set confirms = (select count(*) from report_votes where report_id = r and still), last_seen = now() where id = r;
    return -r;                                    -- negative = you confirmed an existing report
  end if;
  insert into reports (user_id, lat, lon, street) values (auth.uid(), p_lat, p_lon, left(coalesce(p_street, ''), 60)) returning id into r;
  insert into sightings (id, lat, lon, first, seen, street, src)
    values ('f' || r, p_lat, p_lon, (extract(epoch from now()) * 1000)::bigint, (extract(epoch from now()) * 1000)::bigint, left(coalesce(p_street, ''), 60), 'friend')
    on conflict do nothing;
  return r;
end $$;

create or replace function vote_report(p_id bigint, p_still boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from reports where id = p_id and user_id in (select people_of(auth.uid()))) then raise exception 'not found'; end if;
  insert into report_votes (report_id, user_id, still) values (p_id, auth.uid(), p_still)
    on conflict (report_id, user_id) do update set still = excluded.still, at = now();
  update reports set confirms = (select count(*) from report_votes where report_id = p_id and still),
                     gones = (select count(*) from report_votes where report_id = p_id and not still),
                     last_seen = case when p_still then now() else last_seen end
  where id = p_id;
end $$;

-- your groups' reports that are still believable: < 90 min since last confirmed, and not voted gone more than confirmed
create or replace function friend_reports() returns table (id bigint, lat double precision, lon double precision, street text,
  name text, color text, mine boolean, created_at timestamptz, last_seen timestamptz, confirms int, gones int, my_vote boolean)
language sql stable security definer set search_path = public as $$
  select r.id, r.lat, r.lon, r.street, coalesce(p.name, 'Friend'), coalesce(p.color, '#a855f7'), r.user_id = auth.uid(),
         r.created_at, r.last_seen, r.confirms, r.gones,
         (select still from report_votes v where v.report_id = r.id and v.user_id = auth.uid())
  from reports r left join profiles p on p.id = r.user_id
  where r.user_id in (select people_of(auth.uid())) and r.last_seen > now() - interval '90 minutes' and r.gones <= r.confirms
  order by r.created_at desc limit 200;
$$;

-- ============ 2. push alerts (phone notifications with the app closed) ============
create table if not exists push_subs (
  endpoint text primary key, user_id uuid references auth.users on delete cascade,
  p256dh text not null, auth text not null,
  lat double precision, lon double precision,         -- ROUGH area (~1 km) from when you last opened the app; never shown to anyone
  radius_mi real default 15, updated_at timestamptz default now()
);
alter table push_subs enable row level security;
create or replace function save_push(p_endpoint text, p_p256dh text, p_auth text, p_lat double precision, p_lon double precision, p_radius real)
returns void language sql security definer set search_path = public as $$
  insert into push_subs (endpoint, user_id, p256dh, auth, lat, lon, radius_mi)
  values (p_endpoint, auth.uid(), p_p256dh, p_auth, round(p_lat::numeric, 2), round(p_lon::numeric, 2), least(greatest(p_radius, 1), 60))
  on conflict (endpoint) do update set user_id = auth.uid(), p256dh = excluded.p256dh, auth = excluded.auth,
    lat = coalesce(excluded.lat, push_subs.lat), lon = coalesce(excluded.lon, push_subs.lon), radius_mi = excluded.radius_mi, updated_at = now();
$$;
create or replace function delete_push(p_endpoint text) returns void
language sql security definer set search_path = public as $$
  delete from push_subs where endpoint = p_endpoint and user_id = auth.uid();
$$;
-- used ONLY by the "notify" edge function (server side, secret key): who should hear about this report?
drop function if exists push_targets(bigint, uuid);
create or replace function push_targets(p_report bigint, p_uid uuid) returns table (endpoint text, p256dh text, auth text, title text, body text)
language plpgsql security definer set search_path = public as $$
declare r reports; who text;
begin
  select * into r from reports where id = p_report and user_id = p_uid and created_at > now() - interval '10 minutes' and not notified;
  if r.id is null then return; end if;
  update reports set notified = true where id = r.id;
  select coalesce(name, 'A friend') into who from profiles where id = p_uid;
  return query select s.endpoint, s.p256dh, s.auth, '🚨 ' || coalesce(who, 'A friend') || ' spotted police',
    (case when r.street <> '' then r.street || ' · ' else '' end) || round(miles_between(s.lat, s.lon, r.lat, r.lon)::numeric, 1) || ' mi from you'
  from push_subs s
  where s.user_id in (select people_of(p_uid)) and s.user_id <> p_uid and s.lat is not null
    and miles_between(s.lat, s.lon, r.lat, r.lon) <= s.radius_mi;
end $$;
create or replace function drop_push(p_endpoint text) returns void
language sql security definer set search_path = public as $$ delete from push_subs where endpoint = p_endpoint; $$;

-- ============ 3. live ETA links (anyone with the link, no app needed) ============
create table if not exists shares (
  token text primary key, user_id uuid references auth.users on delete cascade,
  created_at timestamptz default now(), expires_at timestamptz not null, active boolean default true
);
alter table shares enable row level security;
create or replace function create_share(p_hours real) returns text
language plpgsql security definer set search_path = public as $$
declare t text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  update shares set active = false where user_id = auth.uid();
  t := substr(translate(md5(random()::text || clock_timestamp()::text) || md5(random()::text), '01', ''), 1, 14);
  insert into shares (token, user_id, expires_at) values (t, auth.uid(), now() + make_interval(mins => (least(greatest(p_hours, .25), 8) * 60)::int));
  return t;
end $$;
create or replace function stop_shares() returns void
language sql security definer set search_path = public as $$ update shares set active = false where user_id = auth.uid() and active; $$;
-- the public viewer page calls this with just the link's token
create or replace function get_share(p_token text) returns table (state text, name text, color text, lat double precision, lon double precision,
  heading real, speed real, nav jsonb, updated_at timestamptz)
language sql stable security definer set search_path = public as $$
  select case when not s.active or s.expires_at < now() then 'ended'
              when p.driving and p.lat is not null and p.updated_at > now() - interval '2 minutes' then 'driving' else 'paused' end,
         coalesce(pr.name, 'Driver'), coalesce(pr.color, '#3d7bff'),
         case when s.active and s.expires_at > now() and p.driving then p.lat end, case when s.active and s.expires_at > now() and p.driving then p.lon end,
         p.heading, p.speed, case when s.active and s.expires_at > now() then p.nav end, p.updated_at
  from shares s left join presence p on p.user_id = s.user_id left join profiles pr on pr.id = s.user_id
  where s.token = p_token;
$$;

-- ============ 4. meetups ============
create table if not exists meetups (
  id bigserial primary key, group_code text references groups on delete cascade, created_by uuid references auth.users on delete set null,
  name text not null, lat double precision not null, lon double precision not null,
  created_at timestamptz default now(), ends_at timestamptz not null
);
create table if not exists meetup_status (
  meetup_id bigint references meetups on delete cascade, user_id uuid references auth.users on delete cascade,
  state text not null check (state in ('going', 'arrived')), eta int, updated_at timestamptz default now(),
  primary key (meetup_id, user_id)
);
alter table meetups enable row level security;
alter table meetup_status enable row level security;
create or replace function create_meetup(p_group text, p_name text, p_lat double precision, p_lon double precision) returns bigint
language plpgsql security definer set search_path = public as $$
declare i bigint;
begin
  if not exists (select 1 from members where group_code = upper(p_group) and user_id = auth.uid()) then raise exception 'not in that group'; end if;
  update meetups set ends_at = now() where group_code = upper(p_group) and ends_at > now();     -- one meetup per group at a time
  insert into meetups (group_code, created_by, name, lat, lon, ends_at) values (upper(p_group), auth.uid(), left(p_name, 60), p_lat, p_lon, now() + interval '6 hours') returning id into i;
  return i;
end $$;
create or replace function end_meetup(p_id bigint) returns void
language sql security definer set search_path = public as $$
  update meetups set ends_at = now() where id = p_id and group_code in (select group_code from members where user_id = auth.uid());
$$;
create or replace function meetup_status_set(p_id bigint, p_state text, p_eta int) returns void
language sql security definer set search_path = public as $$
  insert into meetup_status (meetup_id, user_id, state, eta)
  select p_id, auth.uid(), p_state, p_eta where exists (select 1 from meetups m join members x on x.group_code = m.group_code where m.id = p_id and x.user_id = auth.uid() and m.ends_at > now())
  on conflict (meetup_id, user_id) do update set state = case when meetup_status.state = 'arrived' then 'arrived' else excluded.state end, eta = excluded.eta, updated_at = now();
$$;
create or replace function my_meetups() returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', m.id, 'group', m.group_code, 'group_name', g.name, 'name', m.name, 'lat', m.lat, 'lon', m.lon,
    'members', (select jsonb_agg(jsonb_build_object('name', coalesce(pr.name, 'Driver'), 'color', coalesce(pr.color, '#3d7bff'), 'me', x.user_id = auth.uid(),
        'state', case when st.state = 'arrived' then 'arrived' when st.state = 'going' and st.updated_at > now() - interval '3 minutes' then 'going' else 'not' end,
        'eta', st.eta) order by st.state nulls last, st.eta)
      from members x left join profiles pr on pr.id = x.user_id left join meetup_status st on st.meetup_id = m.id and st.user_id = x.user_id
      where x.group_code = m.group_code))), '[]'::jsonb)
  from meetups m join groups g on g.code = m.group_code
  where m.ends_at > now() and m.group_code in (select group_code from members where user_id = auth.uid());
$$;

-- ============ 6. predictions anywhere (the logger uploads police sightings; anyone signed in gets hotspots for an area) ============
create table if not exists sightings (
  id text primary key, lat double precision not null, lon double precision not null,
  first bigint not null, seen bigint not null, thumbs int default 0, street text default '', city text default '',
  hidden boolean default false, src text default 'waze'
);
create index if not exists sightings_geo on sightings (lat, lon);
alter table sightings enable row level security;
create table if not exists logger_config (id int primary key default 1 check (id = 1), secret text not null);
alter table logger_config enable row level security;
insert into logger_config (secret) values (md5(random()::text || clock_timestamp()::text)) on conflict do nothing;

create or replace function log_sightings(p_secret text, p_rows jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_secret is null or p_secret <> (select secret from logger_config) then raise exception 'bad logger secret'; end if;
  insert into sightings (id, lat, lon, first, seen, thumbs, street, city, hidden, src)
  select x->>0, (x->>1)::float8, (x->>2)::float8, (x->>3)::bigint, (x->>4)::bigint, coalesce((x->>5)::int, 0),
         left(coalesce(x->>6, ''), 60), left(coalesce(x->>7, ''), 40), coalesce(x->>8, '') = 'H', 'waze'
  from jsonb_array_elements(p_rows) x
  on conflict (id) do update set seen = greatest(sightings.seen, excluded.seen), thumbs = greatest(sightings.thumbs, excluded.thumbs);
  get diagnostics n = row_count;
  delete from sightings where seen < (extract(epoch from now() - interval '120 days') * 1000)::bigint;
  return n;
end $$;

-- hotspot cells (~400 m) around a point: [lat, lon, street, city, 24 weekday hour counts, 24 weekend hour counts, avg weight]
create or replace function hotspots_near(p_lat double precision, p_lon double precision, p_km real) returns jsonb
language sql stable security definer set search_path = public as $$
  with box as (select p_km / 111.0 as dl, p_km / (111.0 * cos(radians(p_lat))) as dn),
  s as (select x.*, extract(hour from to_timestamp(first / 1000.0) at time zone 'America/New_York')::int as h,
               extract(isodow from to_timestamp(first / 1000.0) at time zone 'America/New_York') >= 6 as we,
               round(x.lat / 0.004) as ci, round(x.lon / 0.004) as cj
        from sightings x, box where x.lat between p_lat - box.dl and p_lat + box.dl and x.lon between p_lon - box.dn and p_lon + box.dn
          and x.first > (extract(epoch from now() - interval '90 days') * 1000)::bigint),
  c as (select ci, cj, avg(lat) lat, avg(lon) lon, mode() within group (order by street) street, mode() within group (order by city) city,
               avg(0.5 + least(120, greatest(5, (seen - first) / 60000.0)) / 60 + thumbs * 0.3) aw from s group by ci, cj),
  h as (select ci, cj, we, h, count(*) n from s group by ci, cj, we, h)
  select coalesce(jsonb_agg(jsonb_build_array(round(c.lat::numeric, 5), round(c.lon::numeric, 5), c.street, c.city,
      (select jsonb_agg(coalesce((select n from h where h.ci = c.ci and h.cj = c.cj and not h.we and h.h = g), 0) order by g) from generate_series(0, 23) g),
      (select jsonb_agg(coalesce((select n from h where h.ci = c.ci and h.cj = c.cj and h.we and h.h = g), 0) order by g) from generate_series(0, 23) g),
      round(c.aw::numeric, 2))), '[]'::jsonb)
  from c;
$$;

-- tiny call the logger makes so a free project never pauses for inactivity
create or replace function ping() returns text language sql stable as $$ select 'pong'; $$;

do $$ declare f text; begin
  foreach f in array array['report_cop(double precision,double precision,text)','vote_report(bigint,boolean)','friend_reports()',
    'save_push(text,text,text,double precision,double precision,real)','delete_push(text)','create_share(real)','stop_shares()',
    'create_meetup(text,text,double precision,double precision)','end_meetup(bigint)','meetup_status_set(bigint,text,int)','my_meetups()',
    'hotspots_near(double precision,double precision,real)'] loop
    execute format('revoke all on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  -- server-only (edge function with the secret key)
  foreach f in array array['push_targets(bigint,uuid)','drop_push(text)','people_of(uuid)'] loop
    execute format('revoke all on function %s from public, anon, authenticated', f);
  end loop;
  -- public: the ETA viewer page (no account) and the logger (checks its own secret)
  foreach f in array array['get_share(text)','log_sightings(text,jsonb)','ping()'] loop
    execute format('revoke all on function %s from public', f);
    execute format('grant execute on function %s to anon, authenticated', f);
  end loop;
end $$;
do $$ begin execute 'grant execute on function push_targets(bigint,uuid) to service_role'; execute 'grant execute on function drop_push(text) to service_role';
exception when undefined_object then null; end $$;
