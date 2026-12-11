-- LI Heat setup22: results of the YOLO-only camera scan (Settings → "YOLO camera scan").
-- The scan saves its matches in cam_ai with verdict 'yolo' (never 'police', so they don't become police markers or push alerts for anyone).
-- Only the phone that started a scan asks for them. Run once: Supabase → SQL Editor → paste → Run.
create or replace function ai_yolo_since(p_since timestamptz)
returns table (url text, lat double precision, lon double precision, name text, conf int, note text, at timestamptz)
language sql stable security definer set search_path = public as $$
  select url, lat, lon, name, conf, note, at from cam_ai
  where verdict = 'yolo' and at > greatest(p_since, now() - interval '1 hour')
  order by conf desc limit 200
$$;
do $$ begin
  execute 'revoke all on function ai_yolo_since(timestamptz) from public, anon';
  execute 'grant execute on function ai_yolo_since(timestamptz) to authenticated';
end $$;
