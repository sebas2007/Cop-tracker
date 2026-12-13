-- v151: Report or block someone (Settings, at the bottom). Apple asks apps with user content for a way to
-- report objectionable content and block abusive users.
-- user_reports: what people sent; read them in Supabase → Table Editor → user_reports and set handled when done.
-- user_blocks: a block works both ways: the two people stop seeing each other's car, cop reports and scores.
create table if not exists user_blocks (
  blocker uuid not null default auth.uid() references auth.users on delete cascade,
  blocked uuid not null references auth.users on delete cascade,
  at timestamptz default now(), primary key (blocker, blocked));
create table if not exists user_reports (
  id bigserial primary key,
  reporter uuid default auth.uid() references auth.users on delete set null,
  target uuid references auth.users on delete set null,
  target_name text default '', reason text not null, note text default '',
  created_at timestamptz default now(), handled boolean default false);
alter table user_blocks enable row level security;
alter table user_reports enable row level security;

-- people blocked either way between you and them
create or replace function blocked_ids() returns setof uuid language sql stable security definer set search_path = public as $$
  select blocked from user_blocks where blocker = auth.uid() union select blocker from user_blocks where blocked = auth.uid();
$$;

create or replace function report_user(p_target uuid, p_reason text, p_note text default '') returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'Pick a reason'; end if;
  if p_target is not null and p_target not in (select my_people()) and p_target not in (select blocked from user_blocks where blocker = auth.uid())
    then raise exception 'You can only report people in your groups'; end if;
  if (select count(*) from user_reports where reporter = auth.uid() and created_at > now() - interval '1 day') >= 20
    then raise exception 'Too many reports today. Try again tomorrow.'; end if;
  insert into user_reports (reporter, target, target_name, reason, note)
  values (auth.uid(), p_target, coalesce((select name from profiles where id = p_target), ''), left(p_reason, 60), left(coalesce(p_note, ''), 500));
end $$;

create or replace function block_user(p_target uuid, p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or p_target is null or p_target = auth.uid() then raise exception 'Can''t block that'; end if;
  if p_on then insert into user_blocks (blocker, blocked) values (auth.uid(), p_target) on conflict do nothing;
  else delete from user_blocks where blocker = auth.uid() and blocked = p_target; end if;
end $$;

create or replace function my_blocks() returns table (id uuid, name text) language sql stable security definer set search_path = public as $$
  select b.blocked, coalesce(p.name, 'Driver') from user_blocks b left join profiles p on p.id = b.blocked where b.blocker = auth.uid() order by b.at desc;
$$;

revoke all on function report_user(uuid, text, text), block_user(uuid, boolean), my_blocks(), blocked_ids() from public, anon;
grant execute on function report_user(uuid, text, text), block_user(uuid, boolean), my_blocks(), blocked_ids() to authenticated;

-- same as before, minus blocked people
create or replace function friends_live() returns table (id uuid, name text, color text, lat double precision,
  lon double precision, heading real, speed real, nav jsonb, updated_at timestamptz, src text, ot_mode text, age_s int)
language sql stable security definer set search_path = public as $$
  select p.user_id, coalesce(pr.name, 'Driver'), coalesce(pr.color, '#3d7bff'), p.lat, p.lon, p.heading, p.speed, p.nav, p.updated_at,
         coalesce(p.src, 'app'), coalesce(p.ot_mode, 'street'), extract(epoch from now() - p.updated_at)::int
  from presence p left join profiles pr on pr.id = p.user_id
  where p.user_id in (select my_people()) and p.user_id <> auth.uid() and p.driving and p.lat is not null
    and p.user_id not in (select blocked_ids())
    and coalesce(p.last_move, p.updated_at) > now() - interval '6 minutes'
    and (case when p.src = 'ot' then p.updated_at > now() - interval '7 minutes' else p.updated_at > now() - interval '6 minutes' end);
$$;

create or replace function friend_reports() returns table (id bigint, lat double precision, lon double precision, street text,
  name text, color text, mine boolean, created_at timestamptz, last_seen timestamptz, confirms int, gones int, my_vote boolean)
language sql stable security definer set search_path = public as $$
  select r.id, r.lat, r.lon, r.street, coalesce(p.name, 'Friend'), coalesce(p.color, '#a855f7'), r.user_id = auth.uid(),
         r.created_at, r.last_seen, r.confirms, r.gones,
         (select still from report_votes v where v.report_id = r.id and v.user_id = auth.uid())
  from reports r left join profiles p on p.id = r.user_id
  where r.user_id in (select people_of(auth.uid())) and r.user_id not in (select blocked_ids())
    and r.last_seen > now() - interval '90 minutes' and r.gones <= r.confirms
  order by r.created_at desc limit 200;
$$;

create or replace function leaderboard(p_week text) returns table (id uuid, name text, color text, me boolean, miles real, cops int, smooth int, streak int, top int)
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
  left join wk w on w.user_id = u.id
  where u.id not in (select blocked_ids());
$$;
