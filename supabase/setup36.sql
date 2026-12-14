-- setup36: admin_people() gives the admin page one card of facts per account, named or not:
-- when it was made, which device and app it uses, its last activity, version, groups, alerts and what it has used.
-- Server key only (the "admin" function, which checks the admin password). Never callable from the app.
create or replace function admin_people() returns jsonb
language sql stable security definer set search_path = public, auth as $$
  with
  ss as (select user_id, count(*) n, max(coalesce(refreshed_at, updated_at, created_at)) last,
           (array_agg(user_agent order by coalesce(refreshed_at, updated_at, created_at) desc nulls last))[1] ua,
           count(distinct user_agent) uas
         from auth.sessions group by user_id),
  fu as (select uid, jsonb_object_agg(kind, n) k7, sum(n) n7 from (select uid, kind, count(*) n from fn_uses where at > now() - interval '7 days' group by 1, 2) x group by uid),
  fa as (select uid, count(*) n, max(at) last from fn_uses group by uid),
  gr as (select m.user_id, jsonb_agg(jsonb_build_object('code', g.code, 'name', g.name, 'admin', g.created_by = m.user_id) order by m.joined_at) gs
         from members m join groups g on g.code = m.group_code group by m.user_id),
  rp as (select user_id, count(*) n, max(created_at) last from reports group by user_id),
  dr as (select user_id, count(*) n, round(sum(coalesce(mi, 0))::numeric, 1) mi, max(t1) last from my_drives group by user_id),
  ys as (select uid, count(*) n from yolo_scans group by uid),
  cs as (select user_id, sum(n) n from camscan_use group by user_id),
  ur as (select target, count(*) n from user_reports where target is not null group by target),
  ps as (select user_id, count(*) n from push_subs group by user_id)
  select coalesce(jsonb_agg(jsonb_build_object(
    'user', u.id, 'created', u.created_at, 'signin', u.last_sign_in_at,
    'name', p.name, 'color', p.color,
    'ua', ss.ua, 'devices', coalesce(ss.uas, 0), 'sessions', coalesce(ss.n, 0), 'sessionAt', ss.last,
    'ver', s.ver, 'appAt', s.at,
    'presAt', pr.updated_at, 'driving', coalesce(pr.driving, false) and pr.updated_at > now() - interval '10 minutes', 'src', pr.src,
    'ot', o.last_ping, 'push', coalesce(ps.n, 0),
    'groups', coalesce(gr.gs, '[]'::jsonb),
    'use7', coalesce(fu.k7, '{}'::jsonb), 'use7n', coalesce(fu.n7, 0), 'useAll', coalesce(fa.n, 0), 'useAt', fa.last,
    'reports', coalesce(rp.n, 0), 'reportAt', rp.last,
    'drives', coalesce(dr.n, 0), 'miles', coalesce(dr.mi, 0),
    'yolo', coalesce(ys.n, 0), 'camscan', coalesce(cs.n, 0),
    'reportedBy', coalesce(ur.n, 0), 'blocked', b.user_id is not null
  ) order by u.created_at desc), '[]'::jsonb)
  from auth.users u
  left join profiles p on p.id = u.id
  left join ss on ss.user_id = u.id
  left join app_seen s on s.user_id = u.id
  left join presence pr on pr.user_id = u.id
  left join ot_tokens o on o.user_id = u.id
  left join ps on ps.user_id = u.id
  left join gr on gr.user_id = u.id
  left join fu on fu.uid = u.id
  left join fa on fa.uid = u.id
  left join rp on rp.user_id = u.id
  left join dr on dr.user_id = u.id
  left join ys on ys.uid = u.id
  left join cs on cs.user_id = u.id
  left join ur on ur.target = u.id
  left join blocked b on b.user_id = u.id;
$$;
revoke all on function admin_people() from public, anon, authenticated;
grant execute on function admin_people() to service_role;
