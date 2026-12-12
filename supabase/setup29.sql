-- Scout setup29.sql: what the password-protected Admin tools need.
-- Run once: Supabase → SQL Editor → New query → paste all of this → Run.
--   app_config   feature switches, usage limits, the announcement banner, "force update" (read and written only by the server)
--   blocked      people who can't post cop or fishing reports
--   app_seen     who opened the app and on which version (Admin → Who's online)
--   admin_health()   the every-minute server jobs' last runs (Admin → Server health; server key only)

create table if not exists app_config (k text primary key, v jsonb not null, at timestamptz default now());
alter table app_config enable row level security;          -- no policies: only the server (secret key) can read or change it

create table if not exists blocked (user_id uuid primary key references auth.users on delete cascade, at timestamptz default now());
alter table blocked enable row level security;

create table if not exists app_seen (user_id uuid primary key references auth.users on delete cascade, ver text, at timestamptz default now());
alter table app_seen enable row level security;

-- the app says "I'm open, on version vNNN" (at start and every 10 minutes while on screen)
create or replace function seen_app(p_ver text) returns void
language sql security definer set search_path = public as $$
  insert into app_seen (user_id, ver, at) values (auth.uid(), left(p_ver, 12), now())
  on conflict (user_id) do update set ver = excluded.ver, at = now();
$$;

-- blocked people can't post reports (checked by the database itself, whatever the app does)
create or replace function no_blocked() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if exists (select 1 from blocked where user_id = new.user_id) then raise exception 'reporting is turned off for this account'; end if;
  return new;
end $$;
drop trigger if exists reports_no_blocked on reports;
create trigger reports_no_blocked before insert on reports for each row execute function no_blocked();
do $$ begin
  if to_regclass('public.fish_reports') is not null then
    execute 'drop trigger if exists fish_no_blocked on fish_reports';
    execute 'create trigger fish_no_blocked before insert on fish_reports for each row execute function no_blocked()';
  end if;
end $$;

-- last run of each scheduled server job
create or replace function admin_health() returns table (job text, schedule text, last_start timestamptz, last_status text, last_msg text, fails_24h bigint)
language sql security definer set search_path = public, cron as $$
  select j.jobname::text, j.schedule::text,
    (select max(d.start_time) from cron.job_run_details d where d.jobid = j.jobid),
    (select d.status::text from cron.job_run_details d where d.jobid = j.jobid order by d.start_time desc limit 1),
    (select left(d.return_message, 120) from cron.job_run_details d where d.jobid = j.jobid order by d.start_time desc limit 1),
    (select count(*) from cron.job_run_details d where d.jobid = j.jobid and d.status <> 'succeeded' and d.start_time > now() - interval '24 hours')
  from cron.job j order by j.jobname;
$$;

do $$ begin
  execute 'revoke all on function seen_app(text) from public, anon';
  execute 'grant execute on function seen_app(text) to authenticated';
  execute 'revoke all on function admin_health() from public, anon, authenticated';
  execute 'grant execute on function admin_health() to service_role';
end $$;
