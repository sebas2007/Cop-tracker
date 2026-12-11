-- LI Heat setup23: the picture the AI saw, with a box around the police car.
-- Camera watch (GitHub) saves the boxed picture in a public Storage bucket "camsnaps" and its address in cam_ai.snap;
-- the app shows it under the live camera when you tap an AI police alert. Pictures are deleted after ~3 days.
-- Run once: Supabase → SQL Editor → paste → Run. Safe to run again.
alter table cam_ai add column if not exists snap text;

insert into storage.buckets (id, name, public) values ('camsnaps', 'camsnaps', true)
on conflict (id) do update set public = true;

drop function if exists ai_police_near(double precision, double precision, real);
create function ai_police_near(p_lat double precision, p_lon double precision, p_km real)
returns table (url text, lat double precision, lon double precision, name text, conf int, note text, at timestamptz, snap text)
language sql stable security definer set search_path = public as $$
  select url, lat, lon, name, conf, note, at, snap from cam_ai
  where verdict = 'police' and conf >= 55 and at > now() - interval '20 minutes'
    and lat between p_lat - p_km / 111.0 and p_lat + p_km / 111.0
    and lon between p_lon - p_km / (111.0 * cos(radians(p_lat))) and p_lon + p_km / (111.0 * cos(radians(p_lat)));
$$;

drop function if exists ai_cam_status(text);
create function ai_cam_status(p_url text) returns table (verdict text, conf int, note text, at timestamptz, snap text)
language sql stable security definer set search_path = public as $$
  select verdict, conf, note, at, snap from cam_ai where url = p_url and at > now() - interval '2 hours';
$$;

drop function if exists ai_yolo_since(timestamptz);
create function ai_yolo_since(p_since timestamptz)
returns table (url text, lat double precision, lon double precision, name text, conf int, note text, at timestamptz, snap text)
language sql stable security definer set search_path = public as $$
  select url, lat, lon, name, conf, note, at, snap from cam_ai
  where verdict = 'yolo' and at > greatest(p_since, now() - interval '1 hour')
  order by conf desc limit 200
$$;

do $$ begin
  execute 'revoke all on function ai_police_near(double precision, double precision, real) from public, anon';
  execute 'grant execute on function ai_police_near(double precision, double precision, real) to authenticated';
  execute 'revoke all on function ai_cam_status(text) from public, anon';
  execute 'grant execute on function ai_cam_status(text) to authenticated';
  execute 'revoke all on function ai_yolo_since(timestamptz) from public, anon';
  execute 'grant execute on function ai_yolo_since(timestamptz) to authenticated';
end $$;
