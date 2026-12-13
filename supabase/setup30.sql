-- Scout setup30.sql: teaching YOLO to replace Gemini.
-- Run once: Supabase → SQL Editor → New query → paste all of this → Run.
--   yolo_pairs   every clear Gemini answer on a picture YOLO flagged: YOLO's score + whether it really was police.
--                The camera watch job turns these into the bar YOLO must clear when Gemini is out of free checks
--                (app_config "yolo_cal"), so YOLO alone stays about as accurate as it has proven to be.
--   yolo_labels  Gemini-checked pictures are also saved as training labels (no person attached), so the weekly
--                "Train police detector" job keeps making YOLO better.

create table if not exists yolo_pairs (
  id bigserial primary key,
  at timestamptz not null default now(),
  score real not null,
  police boolean not null,
  src text default ''
);
create index if not exists yolo_pairs_at on yolo_pairs (at desc);
alter table yolo_pairs enable row level security;          -- no policies: only the server writes and reads it

do $$ begin
  if to_regclass('public.yolo_labels') is not null then
    execute 'alter table yolo_labels alter column uid drop not null';          -- Gemini's labels have no person
  end if;
end $$;

-- Shared latest positions from Open Waters AIS. The service-role-only edge function
-- upserts this table as users explore map viewports; the browser never reads it directly.
create table if not exists public.ais_vessels (
  mmsi bigint primary key,
  name text,
  lat double precision not null,
  lon double precision not null,
  sog real,
  cog real,
  hdg real,
  type integer,
  seen timestamptz not null,
  source text not null default 'Open Waters AIS',
  updated_at timestamptz not null default now()
);
create index if not exists ais_vessels_seen on public.ais_vessels (seen desc);
create index if not exists ais_vessels_lat_lon on public.ais_vessels (lat, lon);
alter table public.ais_vessels enable row level security;
revoke all on public.ais_vessels from anon, authenticated;
grant all on public.ais_vessels to service_role;
