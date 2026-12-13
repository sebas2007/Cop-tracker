-- Scout setup32.sql: a phone notification to the admin when someone sends a report about a person (Settings → Report or block someone).
-- Who gets it: the accounts turned on in Settings → Admin → Reports → "Alert me about reports" (stored in app_config 'report_alert').
-- How: a new user_reports row queues a trip_alerts row for each of those accounts; drive-watch sends it within a minute.
-- The notification says only the reason, no names or note. Run once: SQL Editor → New query → paste → Run.

create or replace function user_report_alert() returns trigger
language plpgsql security definer set search_path = public as $$
declare u text;
begin
  for u in select jsonb_array_elements_text((select case when jsonb_typeof(v) = 'array' then v else '[]'::jsonb end from app_config where k = 'report_alert')) loop
    begin
      insert into trip_alerts (user_id, k, fire_at, title, body, url)
      values (u::uuid, 'urep' || new.id, now(), '🚩 New report in Scout',
              'Reason: ' || coalesce(nullif(new.reason, ''), 'Other') || '. Open Settings → Admin → Reports.', '?ureports=1');
    exception when others then null;            -- a bad id in the list never blocks the report itself
    end;
  end loop;
  return new;
end $$;
revoke all on function user_report_alert() from public, anon, authenticated;

drop trigger if exists user_reports_alert on user_reports;
create trigger user_reports_alert after insert on user_reports for each row execute function user_report_alert();
