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
