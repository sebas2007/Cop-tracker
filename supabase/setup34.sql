-- setup34: creating and joining groups needs approval too (see setup33 for the approval gate).
-- Leaving a group, and everything about groups you're already in, stays as it was.
create or replace function public.create_group(p_name text)
 returns text language plpgsql security definer set search_path to 'public' as $function$
declare c text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if not access_ok(auth.uid()) then raise exception 'Groups unlock once you''re approved (Friends tab)'; end if;
  if (select count(*) from groups where created_by = auth.uid()) >= 10 then raise exception 'too many groups'; end if;
  loop
    c := upper(substr(translate(md5(random()::text || clock_timestamp()::text), '01', ''), 1, 6));   -- no 0/1 (look like O/I)
    exit when char_length(c) = 6 and not exists (select 1 from groups where code = c);
  end loop;
  insert into groups (code, name, created_by) values (c, left(trim(p_name), 32), auth.uid());
  insert into members (group_code, user_id) values (c, auth.uid());
  return c;
end $function$;

create or replace function public.join_group(p_code text)
 returns text language plpgsql security definer set search_path to 'public' as $function$
declare g text;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  if not access_ok(auth.uid()) then raise exception 'Groups unlock once you''re approved (Friends tab)'; end if;
  select name into g from groups where code = upper(trim(p_code));
  if g is null then raise exception 'no group with that code'; end if;
  if (select count(*) from members where group_code = upper(trim(p_code))) >= 50 then raise exception 'group is full'; end if;
  insert into members (group_code, user_id) values (upper(trim(p_code)), auth.uid()) on conflict do nothing;
  return g;
end $function$;
