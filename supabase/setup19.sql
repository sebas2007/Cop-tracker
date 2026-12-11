-- LI Heat setup 19: faster OwnTracks updates while a friend is watching you drive.
-- When someone follows you, their app marks you as "watched" for 2.5 minutes (renewed every minute while they watch).
-- While watched AND driving, OwnTracks is told to report about every 50 m / 10 s instead of 200 m / 60 s.
-- Nobody watching → back to normal (saves battery). Run once in Supabase → SQL Editor. Safe to run again.
create table if not exists ot_watch (user_id uuid primary key references auth.users on delete cascade, until timestamptz not null);
alter table ot_watch enable row level security;     -- no policies: only these functions touch it

create or replace function ot_watch(p_id uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  if p_id is null or p_id = auth.uid() or not exists (select 1 from my_people() m where m = p_id) then return; end if;
  insert into ot_watch(user_id, until) values (p_id, now() + interval '150 seconds')
  on conflict (user_id) do update set until = excluded.until;
end $$;

create or replace function ot_watched_tok(p_token text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from ot_tokens t join ot_watch w on w.user_id = t.user_id where t.token = p_token and w.until > now());
$$;

do $$ begin
  execute 'revoke all on function ot_watch(uuid) from public, anon';
  execute 'grant execute on function ot_watch(uuid) to authenticated';
  execute 'revoke all on function ot_watched_tok(text) from public, anon, authenticated';
  execute 'grant execute on function ot_watched_tok(text) to service_role';
end $$;
