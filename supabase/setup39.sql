-- Scout setup39.sql: Settings → Report a problem with Scout, and the admin page's Issues tab.
-- app_issues: problems and ideas people send about the app itself (not about other people: that's user_reports).
-- Private: only the admin page (service key) reads them. Nothing goes to GitHub.
-- The approver phones in Admin → Reports → "Alert me about reports" also get a notification for each new one.
-- Run once: Supabase → SQL Editor → New query → paste all of this → Run. Safe to run again.
create table if not exists app_issues (
  id bigserial primary key,
  user_id uuid default auth.uid() references auth.users on delete set null,
  kind text not null default 'bug',            -- bug | idea
  body text not null,
  ver text default '',                          -- e.g. "v181 app"
  device text default '',                       -- short device line, e.g. "iPhone · iOS 18.2"
  created_at timestamptz default now(),
  status text not null default 'open',          -- open | fixed
  admin_note text default '');
alter table app_issues enable row level security;   -- no policies: people send through report_issue(), only the admin page reads

create or replace function report_issue(p_kind text, p_body text, p_ver text default '', p_device text default '') returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  if length(trim(coalesce(p_body, ''))) < 3 then raise exception 'Describe the problem first'; end if;
  if (select count(*) from app_issues where user_id = auth.uid() and created_at > now() - interval '1 day') >= 10
    then raise exception 'That''s a lot of reports today. Try again tomorrow.'; end if;
  insert into app_issues (user_id, kind, body, ver, device)
  values (auth.uid(), case when p_kind = 'idea' then 'idea' else 'bug' end, left(trim(p_body), 1500), left(coalesce(p_ver, ''), 40), left(coalesce(p_device, ''), 80));
end $$;
do $$ begin
  execute 'revoke all on function report_issue(text, text, text, text) from public, anon';
  execute 'grant execute on function report_issue(text, text, text, text) to authenticated';
end $$;

-- a phone notification for each new issue, to the same accounts as person reports (setup32); says only bug or idea
create or replace function app_issue_alert() returns trigger
language plpgsql security definer set search_path = public as $$
declare u text;
begin
  for u in select jsonb_array_elements_text((select case when jsonb_typeof(v) = 'array' then v else '[]'::jsonb end from app_config where k = 'report_alert')) loop
    begin
      insert into trip_alerts (user_id, k, fire_at, title, body, url)
      values (u::uuid, 'iss' || new.id, now(), case when new.kind = 'idea' then '💡 New idea for Scout' else '🐞 New problem report in Scout' end,
              'Open the admin page → Issues to read it.', '?issues=1');
    exception when others then null;
    end;
  end loop;
  return new;
end $$;
revoke all on function app_issue_alert() from public, anon, authenticated;
drop trigger if exists app_issues_alert on app_issues;
create trigger app_issues_alert after insert on app_issues for each row execute function app_issue_alert();
