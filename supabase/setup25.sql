-- LI Heat setup25: teach YOLO from your answers.
-- Tap a YOLO tag → "✓ It's a cop" / "✕ Not a cop". The answer, the camera picture (without the red box) and YOLO's boxes
-- are saved here; the "Train police detector" GitHub job adds them to its training pictures.
-- Run once: Supabase → SQL Editor → paste → Run. Safe to run again.
alter table cam_ai add column if not exists raw text;        -- the camera picture with NO box drawn (for training)
alter table cam_ai add column if not exists boxes jsonb;     -- YOLO's boxes: [[conf, cx, cy, w, h], …] (0–1 of the picture)

create table if not exists yolo_labels (
  id bigint generated always as identity primary key,
  uid uuid not null,
  url text not null,
  label text not null check (label in ('police', 'not')),
  raw text, snap text, boxes jsonb, conf int, lat double precision, lon double precision, name text,
  kept boolean not null default false,                       -- picture copied to labels/ (never auto-deleted)
  created_at timestamptz not null default now(),
  unique (uid, url)
);
alter table yolo_labels enable row level security;           -- no policies: only through the functions below / the server

drop function if exists ai_yolo_since(timestamptz);
create function ai_yolo_since(p_since timestamptz)
returns table (url text, lat double precision, lon double precision, name text, conf int, note text, at timestamptz, snap text)
language sql stable security definer set search_path = public as $$
  select url, lat, lon, name, conf, note, at, snap from cam_ai
  where verdict = 'yolo' and at > greatest(p_since, now() - interval '6 hours')
  order by conf desc limit 200
$$;

-- your answer for one YOLO tag (answering again changes it)
create or replace function yolo_label(p_url text, p_label text) returns int
language plpgsql security definer set search_path = public as $$
declare c cam_ai; n int;
begin
  if auth.uid() is null or p_label not in ('police', 'not') then return 0; end if;
  select * into c from cam_ai where url = p_url;
  if c.url is null then return 0; end if;
  insert into yolo_labels (uid, url, label, raw, snap, boxes, conf, lat, lon, name)
  values (auth.uid(), p_url, p_label, c.raw, c.snap, c.boxes, c.conf, c.lat, c.lon, c.name)
  on conflict (uid, url) do update set label = excluded.label, created_at = now();
  select count(*) into n from yolo_labels where uid = auth.uid();
  return n;
end $$;

-- "you've taught YOLO N pictures"
create or replace function yolo_label_count() returns table (police int, notcop int, usable int)
language sql stable security definer set search_path = public as $$
  select count(*) filter (where label = 'police')::int, count(*) filter (where label = 'not')::int,
         count(*) filter (where raw is not null and boxes is not null)::int
  from yolo_labels where uid = auth.uid();
$$;

do $$ begin
  execute 'revoke all on function ai_yolo_since(timestamptz) from public, anon';
  execute 'grant execute on function ai_yolo_since(timestamptz) to authenticated';
  execute 'revoke all on function yolo_label(text, text) from public, anon';
  execute 'grant execute on function yolo_label(text, text) to authenticated';
  execute 'revoke all on function yolo_label_count() from public, anon';
  execute 'grant execute on function yolo_label_count() to authenticated';
end $$;
