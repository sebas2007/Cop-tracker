-- LI Heat setup24: YOLO scan progress bar + "scan done" push notification.
-- camwatch.py writes its progress here while it runs; the app reads it every few seconds;
-- drivewatch (runs every minute) sends the "scan done" push if the app wasn't open to see it.
-- Run once: Supabase → SQL Editor → paste → Run. Safe to run again.
create table if not exists yolo_scans (
  id bigint generated always as identity primary key,
  uid uuid not null,
  created_at timestamptz not null default now(),
  stage text not null default 'queued',
  done int not null default 0,
  total int not null default 0,
  found int not null default 0,
  finished_at timestamptz,
  failed boolean not null default false,
  notified boolean not null default false
);
alter table yolo_scans enable row level security;   -- no policies: only the server writes; the app reads through yolo_scan_status

create or replace function yolo_scan_status(p_id bigint)
returns table (stage text, done int, total int, found int, finished_at timestamptz, failed boolean, created_at timestamptz)
language sql stable security definer set search_path = public as $$
  select s.stage, s.done, s.total, s.found, s.finished_at, s.failed, s.created_at from yolo_scans s where s.id = p_id and s.uid = auth.uid();
$$;

-- the app saw the result itself: no push needed
create or replace function yolo_seen(p_id bigint) returns void
language sql security definer set search_path = public as $$
  update yolo_scans set notified = true where id = p_id and uid = auth.uid();
$$;

-- drivewatch: finished scans nobody has been told about yet → where to send the push
create or replace function yolo_done_targets()
returns table (scan_id bigint, endpoint text, p256dh text, auth text, found int, failed boolean)
language plpgsql security definer set search_path = public as $$
begin
  update yolo_scans set stage = 'failed', failed = true, finished_at = now()
    where yolo_scans.finished_at is null and yolo_scans.created_at < now() - interval '25 minutes';     -- the GitHub job died
  delete from yolo_scans where yolo_scans.created_at < now() - interval '7 days';
  return query
    with d as (update yolo_scans s set notified = true
               where s.notified = false and s.finished_at is not null and s.finished_at > now() - interval '30 minutes'
               returning s.id, s.uid, s.found, s.failed)
    select d.id, p.endpoint, p.p256dh, p.auth, d.found, d.failed from d join push_subs p on p.user_id = d.uid;
end $$;

do $$ begin
  execute 'revoke all on function yolo_scan_status(bigint) from public, anon';
  execute 'grant execute on function yolo_scan_status(bigint) to authenticated';
  execute 'revoke all on function yolo_seen(bigint) from public, anon';
  execute 'grant execute on function yolo_seen(bigint) to authenticated';
  execute 'revoke all on function yolo_done_targets() from public, anon, authenticated';
end $$;
