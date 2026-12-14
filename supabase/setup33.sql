-- Scout setup33.sql: the approval gate. Nobody gets the services behind your keys until you accept them.
--
-- How it works
--   * Every phone already has its own hidden Scout login (an anonymous Supabase account made on first launch). That login is the
--     "device code": nobody else can copy it, so approving "Liam" approves Liam's phone, not anyone who types "Liam".
--   * A new person picks a name in Friends. That sends a request (access table) and shows "Waiting for approval".
--   * The approvers (your phones, approvers table) see a Pending section in Friends with Accept and Decline.
--   * The Edge Functions that spend your keys (tomtom, ny511, places, fuel, camscan, events, yoloscan, flighthist) call
--     access_ok() and answer only approved phones. The app also hides those features until you're approved.
--   * The App Store reviewer: a review name (access_cfg 'review_name', set by hand, never in this file) is approved on the spot.
--     Turn it off with:  update access_cfg set v = '' where k = 'review_name';
--   * Settings → Delete my account removes the request with everything else (the row goes with the login).
--
-- Run once: SQL Editor → New query → paste → Run. Then add your phones as approvers (see the end of this file).

create table if not exists access (
  user_id    uuid primary key references auth.users (id) on delete cascade,
  name       text not null check (char_length(name) between 1 and 24),
  state      text not null default 'pending' check (state in ('pending', 'approved', 'declined')),
  note       text not null default '',                 -- 'review' = approved by the review name; 'kept' = approved when the gate started
  asked_at   timestamptz not null default now(),
  decided_at timestamptz
);
alter table access enable row level security;          -- no policies: only the functions below can read or write it

create table if not exists approvers (                -- the phones that can accept and decline (yours)
  user_id uuid primary key references auth.users (id) on delete cascade,
  at      timestamptz default now()
);
alter table approvers enable row level security;

create table if not exists access_cfg (k text primary key, v text not null default '');
alter table access_cfg enable row level security;
insert into access_cfg (k, v) values ('review_name', '') on conflict (k) do nothing;

-- is this account allowed to use the keyed services? (Edge Functions only, with the secret key)
create or replace function access_ok(p_uid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from approvers where user_id = p_uid)
      or exists (select 1 from access where user_id = p_uid and state = 'approved');
$$;
revoke all on function access_ok(uuid) from public, anon, authenticated;
grant execute on function access_ok(uuid) to service_role;

-- my own state: none / pending / approved / declined, and whether this phone is an approver
create or replace function access_me() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare me uuid := auth.uid(); a access; adm boolean;
begin
  if me is null then return jsonb_build_object('state', 'none', 'admin', false); end if;
  select * into a from access where user_id = me;
  adm := exists (select 1 from approvers where user_id = me);
  return jsonb_build_object('state', case when adm then 'approved' else coalesce(a.state, 'none') end, 'name', a.name, 'admin', adm);
end $$;
revoke all on function access_me() from public, anon;
grant execute on function access_me() to authenticated;

-- ask to be approved (or change the name on your request). A declined request stays declined.
create or replace function access_request(p_name text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); n text := btrim(coalesce(p_name, '')); rv text; cur access;
begin
  if me is null then raise exception 'Not signed in'; end if;
  if char_length(n) < 1 or char_length(n) > 24 then raise exception 'Name must be 1 to 24 characters'; end if;
  select * into cur from access where user_id = me;
  if found then
    update access set name = n where user_id = me;
  else
    select v into rv from access_cfg where k = 'review_name';
    if coalesce(rv, '') <> '' and lower(n) = lower(btrim(rv)) then
      insert into access (user_id, name, state, note, decided_at) values (me, n, 'approved', 'review', now());
    else
      if (select count(*) from access where state = 'pending') >= 500 then raise exception 'Too many requests waiting. Try again later.'; end if;
      insert into access (user_id, name) values (me, n);
    end if;
  end if;
  return access_me();
end $$;
revoke all on function access_request(text) from public, anon;
grant execute on function access_request(text) to authenticated;

-- approvers only: everyone who asked (newest first), with when they were last seen
create or replace function access_list() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from approvers where user_id = auth.uid()) then raise exception 'Only an approver can see requests'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('user', a.user_id, 'name', a.name, 'state', a.state, 'note', a.note,
      'asked', a.asked_at, 'decided', a.decided_at, 'seen', (select s.at from app_seen s where s.user_id = a.user_id),
      'approver', exists (select 1 from approvers p where p.user_id = a.user_id))
    order by (a.state = 'pending') desc, a.asked_at desc) from access a), '[]'::jsonb);
end $$;
revoke all on function access_list() from public, anon;
grant execute on function access_list() to authenticated;

-- approvers only: accept or decline someone (an approver can't be declined, so you can't lock yourself out)
create or replace function access_decide(p_user uuid, p_state text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not exists (select 1 from approvers where user_id = auth.uid()) then raise exception 'Only an approver can do that'; end if;
  if p_state not in ('approved', 'declined') then raise exception 'bad state'; end if;
  if p_state = 'declined' and exists (select 1 from approvers where user_id = p_user) then raise exception 'That phone is an approver'; end if;
  update access set state = p_state, decided_at = now(), note = case when p_state = 'approved' and note = 'review' then '' else note end
    where user_id = p_user;
  if not found then raise exception 'No such request'; end if;
end $$;
revoke all on function access_decide(uuid, text) from public, anon;
grant execute on function access_decide(uuid, text) to authenticated;

-- a phone notification to the approvers when a new request comes in (drive-watch sends trip_alerts within a minute, setup32.sql)
create or replace function access_alert() returns trigger
language plpgsql security definer set search_path = public as $$
declare u uuid;
begin
  if new.state <> 'pending' then return new; end if;
  for u in select user_id from approvers loop
    begin
      insert into trip_alerts (user_id, k, fire_at, title, body, url)
      values (u, 'acc' || left(new.user_id::text, 8) || extract(epoch from now())::bigint, now(), '🙋 New request in Scout',
              left(new.name, 24) || ' wants to use Scout. Open Friends to accept or decline.', '?a=friends');
    exception when others then null;
    end;
  end loop;
  return new;
end $$;
revoke all on function access_alert() from public, anon, authenticated;
drop trigger if exists access_new_alert on access;
create trigger access_new_alert after insert on access for each row execute function access_alert();

-- After running this file: keep everyone who already has an account (named or not), then add your phones as approvers:
--   insert into access (user_id, name, state, note, decided_at)
--     select u.id, left(coalesce(nullif(trim(p.name), ''), 'Unnamed #' || left(u.id::text, 4)), 24), 'approved', 'kept', now()
--     from auth.users u left join profiles p on p.id = u.id on conflict (user_id) do nothing;
--   insert into approvers (user_id) values ('<your account id>') on conflict do nothing;
--   update access_cfg set v = '<a name only Apple gets>' where k = 'review_name';
-- Account ids: the admin page (admin.html) or Settings → Admin → Online shows each person's account.
