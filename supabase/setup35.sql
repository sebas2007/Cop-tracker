-- setup35: someone waiting or declined can send a request again, with a short note on why (Friends → Submit a request).
-- One request every 12 hours, 300 characters at most. The note shows in your Friends → Pending and on the admin page.
alter table access add column if not exists reason text not null default '' check (char_length(reason) <= 300);
alter table access add column if not exists resent_at timestamptz;
alter table access add column if not exists resends int not null default 0;

create or replace function access_me() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare me uuid := auth.uid(); a access; adm boolean;
begin
  if me is null then return jsonb_build_object('state', 'none', 'admin', false); end if;
  select * into a from access where user_id = me;
  adm := exists (select 1 from approvers where user_id = me);
  return jsonb_build_object('state', case when adm then 'approved' else coalesce(a.state, 'none') end, 'name', a.name, 'admin', adm,
    'reason', coalesce(a.reason, ''), 'next_at', case when a.resent_at > now() - interval '12 hours' then a.resent_at + interval '12 hours' end);
end $$;
revoke all on function access_me() from public, anon;
grant execute on function access_me() to authenticated;

create or replace function access_resend(p_reason text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me uuid := auth.uid(); r text := btrim(coalesce(p_reason, '')); cur access; u uuid;
begin
  if me is null then raise exception 'Not signed in'; end if;
  select * into cur from access where user_id = me;
  if not found then raise exception 'Pick a name first'; end if;
  if cur.state = 'approved' or exists (select 1 from approvers where user_id = me) then raise exception 'You''re already approved'; end if;
  if char_length(r) < 1 then raise exception 'Say a few words about why'; end if;
  if char_length(r) > 300 then raise exception 'Keep it under 300 characters'; end if;
  if cur.resent_at > now() - interval '12 hours' then raise exception 'You can send another request later'; end if;
  update access set state = 'pending', reason = r, resent_at = now(), asked_at = now(), decided_at = null, resends = resends + 1 where user_id = me;
  for u in select user_id from approvers loop
    begin
      insert into trip_alerts (user_id, k, fire_at, title, body, url)
      values (u, 'acr' || left(me::text, 8) || extract(epoch from now())::bigint, now(), '🙋 Request in Scout',
              left(cur.name, 24) || ' sent a request: ' || left(r, 120), '?a=friends');
    exception when others then null;
    end;
  end loop;
  return access_me();
end $$;
revoke all on function access_resend(text) from public, anon;
grant execute on function access_resend(text) to authenticated;

create or replace function access_list() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from approvers where user_id = auth.uid()) then raise exception 'Only an approver can see requests'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('user', a.user_id, 'name', a.name, 'state', a.state, 'note', a.note,
      'reason', a.reason, 'resends', a.resends,
      'asked', a.asked_at, 'decided', a.decided_at, 'seen', (select s.at from app_seen s where s.user_id = a.user_id),
      'approver', exists (select 1 from approvers p where p.user_id = a.user_id))
    order by (a.state = 'pending') desc, a.asked_at desc) from access a), '[]'::jsonb);
end $$;
revoke all on function access_list() from public, anon;
grant execute on function access_list() to authenticated;
