-- Scout setup40.sql: recovery codes made on the admin page (People → an account → Make recovery code).
-- Scout accounts have no email or password, so a lost phone (or a deleted app) used to mean a lost account.
-- The admin page now makes a one-time code for an account; the person types it in Scout → Settings → Backup → "Got a recovery code?"
-- and that phone signs back in to the old account (name, color, groups, approval, drives all come back).
-- Only a hash of the code is kept here, so nobody can read codes back out of the database. Each code works once and stops after 2 days.
-- Private: no policies. Only the admin Edge Function (service key) writes codes, and only recover_account() below reads them.
-- Run once: Supabase → SQL Editor → New query → paste all of this → Run. Safe to run again.
create table if not exists recover_codes (
  user_id uuid primary key references auth.users on delete cascade,
  code_hash text not null,                       -- SHA-256 of the code, never the code itself
  made_at timestamptz not null default now(),
  expires_at timestamptz not null);
create unique index if not exists recover_codes_hash on recover_codes (code_hash);
alter table recover_codes enable row level security;
do $$ begin
  execute 'revoke all on table recover_codes from public, anon, authenticated';
end $$;

-- recover_account(code): the phone that types the code takes over the old account.
-- Everything of the old account moves onto this phone's account (auth.uid()), then the empty old login is removed:
-- name and color, approval, approver role, groups (and groups they run), reports, votes, drives, stats, shares, reminders,
-- OwnTracks link, usage counters, service switches, blocks. The old phone's own push sign-up and live location are dropped.
-- Anything this phone's account had that clashes with the old one (its own name, approval request, a group both are in) gives way to the old account.
create or replace function recover_account(p_code text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  me uuid := auth.uid();
  h text := encode(sha256(convert_to(upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g')), 'UTF8')), 'hex');
  r record; old uuid; t text; c text;
  prof jsonb; codes jsonb;
begin
  if me is null then raise exception 'Not signed in'; end if;
  delete from recover_codes where code_hash = h returning * into r;            -- a code works once, right or wrong account
  if r.user_id is null then raise exception 'That recovery code doesn''t work. Check it, or ask for a new one.'; end if;
  if r.expires_at < now() then raise exception 'That recovery code ran out. Ask for a new one.'; end if;
  old := r.user_id;
  if old = me then raise exception 'This phone is already signed in to that account.'; end if;

  -- things that belong to the lost phone, not the account
  delete from push_subs where user_id = old;  delete from presence where user_id = old;
  delete from app_seen where user_id = old;   delete from cop_pushed where user_id = old;
  -- groups both are in: keep the old membership
  delete from members n where n.user_id = me and exists (select 1 from members o where o.user_id = old and o.group_code = n.group_code);

  for t, c in select * from (values
      ('profiles','id'), ('access','user_id'), ('approvers','user_id'), ('members','user_id'), ('groups','created_by'),
      ('stats','user_id'), ('reports','user_id'), ('report_votes','user_id'), ('fish_reports','user_id'), ('shares','user_id'),
      ('my_drives','user_id'), ('trip_alerts','user_id'), ('ot_tokens','user_id'), ('ot_watch','user_id'),
      ('meetups','created_by'), ('meetup_status','user_id'), ('camscan_use','user_id'), ('fn_uses','uid'), ('yolo_scans','uid'),
      ('yolo_labels','uid'), ('blocked','user_id'), ('api_daily','uid'), ('api_user_off','user_id'), ('app_days','user_id'),
      ('app_issues','user_id'), ('user_blocks','blocker'), ('user_blocks','blocked'), ('user_reports','reporter'), ('user_reports','target')) v(t, c)
  loop
    if to_regclass('public.' || t) is null then continue; end if;
    begin
      execute format('update %I set %I = $1 where %I = $2', t, c, c) using me, old;
    exception when unique_violation then                                      -- this phone's own row clashes: the old account's wins
      execute format('delete from %I where %I = $1', t, c) using me;
      execute format('update %I set %I = $1 where %I = $2', t, c, c) using me, old;
    end;
  end loop;

  begin delete from auth.users where id = old; exception when others then null; end;   -- the old login, now empty

  select jsonb_build_object('name', name, 'color', color) into prof from profiles where id = me;
  select coalesce(jsonb_agg(group_code), '[]'::jsonb) into codes from members where user_id = me;
  return jsonb_build_object('ok', true, 'profile', prof, 'groups', codes);
end $$;
do $$ begin
  execute 'revoke all on function recover_account(text) from public, anon';
  execute 'grant execute on function recover_account(text) to authenticated';
end $$;
