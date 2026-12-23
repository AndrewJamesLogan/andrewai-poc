-- Scenario test for the admin dashboard functions. Run it in the SQL editor: it always ends by
-- raising an exception that lists every check, which rolls everything back.
do $t$
declare
  log text := '';
  fails int := 0;
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid();   -- admin, ordinary customer
  sa uuid := gen_random_uuid(); sb uuid := gen_random_uuid();
  r jsonb; ok boolean; c record;
begin
  insert into auth.users (id, email, email_confirmed_at) values (a, 'zz-admin@example.com', now()), (b, 'zz-buyer@example.com', now());
  insert into auth.sessions (id, user_id) values (sa, a), (sb, b);
  insert into private.admins values ('zz-admin@example.com');
  insert into public.offers (match_type, match_value, tier) values ('product_name', 'zz ai', 'standard');
  insert into public.purchases (email, kind, status, product_names, livemode, last_event_at)
    values ('zz-buyer@example.com', 'one_time', 'active', '{zz ai}', false, now());
  perform public.refresh_entitlement('zz-buyer@example.com');

  -- Who gets in
  for c in select * from (values
    ('signed-out visitor refused', null::jsonb, false),
    ('ordinary customer refused', jsonb_build_object('sub', b, 'session_id', sb, 'email', 'zz-buyer@example.com'), false),
    ('customer claiming the admin email refused', jsonb_build_object('sub', b, 'session_id', sb, 'email', 'zz-admin@example.com'), false),
    ('admin''s ChatGPT token refused', jsonb_build_object('sub', a, 'session_id', sa, 'client_id', 'x'), false),
    ('admin with an ended session refused', jsonb_build_object('sub', a, 'session_id', gen_random_uuid()), false),
    ('admin allowed', jsonb_build_object('sub', a, 'session_id', sa), true)) v(name, claims, expect) loop
    perform set_config('request.jwt.claims', coalesce(c.claims::text, ''), true);
    begin
      set local role authenticated;
      perform public.admin_customers();
      ok := true;
    exception when insufficient_privilege then ok := false;
    end;
    reset role;
    log := log || format(E'\n%s %s', case when ok = c.expect then 'pass' else 'FAIL' end, c.name);
    if ok <> c.expect then fails := fails + 1; end if;
  end loop;

  begin set local role anon; perform public.admin_customers(); ok := true; exception when insufficient_privilege then ok := false; end;
  reset role;
  log := log || E'\n' || case when ok then 'FAIL' else 'pass' end || ' anon role cannot call'; fails := fails + ok::int;
  begin set local role authenticated; perform 1 from private.admin_actions; ok := true; exception when insufficient_privilege then ok := false; end;
  reset role;
  log := log || E'\n' || case when ok then 'FAIL' else 'pass' end || ' tables not readable directly'; fails := fails + ok::int;

  -- What the switches do (claims are still the admin's)
  for c in select * from (values
    (1, 'lifetime buyer shows as lifetime', 'zz-buyer@example.com', null, 'lifetime', true),
    (2, 'suspending a paid buyer blocks access', 'zz-buyer@example.com', 'suspend', 'suspended', false),
    (3, 'still blocked after a renewal or hourly refresh', 'zz-buyer@example.com', 'REFRESH', 'suspended', false),
    (4, 'restore brings paid access back', 'zz-buyer@example.com', 'restore', 'lifetime', true),
    (5, 'free access for a new email', ' ZZ-Friend@Example.com ', 'grant', 'free', true),
    (6, 'suspend free access', 'zz-friend@example.com', 'suspend', 'suspended', false),
    (7, 'restore free access', 'zz-friend@example.com', 'restore', 'free', true),
    (8, 'remove free access', 'zz-friend@example.com', 'remove_grant', 'ended', false),
    (9, 'free access on top of a purchase', 'zz-buyer@example.com', 'grant', 'lifetime', true),
    (10, 'removing it keeps the purchase', 'zz-buyer@example.com', 'remove_grant', 'lifetime', true)) v(n, name, email, act, status, access) order by n loop
    if c.act = 'REFRESH' then perform public.refresh_all_entitlements(); end if;
    set local role authenticated;
    if c.act is null or c.act = 'REFRESH' then r := public.admin_customer(c.email);
    else r := public.admin_set_access(c.email, c.act, 'test'); end if;
    reset role;
    ok := r->>'status' = c.status and (r->>'has_access')::boolean = c.access;
    log := log || format(E'\n%s %s', case when ok then 'pass' else 'FAIL ' || r::text end, c.name);
    if ok is not true then fails := fails + 1; end if;
  end loop;

  perform public.admin_set_access('zz-friend@example.com', 'remove_grant');
  ok := (select count(*) from private.admin_actions where customer_email = 'zz-friend@example.com') = 4
    and not exists (select 1 from private.admin_actions where admin_email <> 'zz-admin@example.com');
  log := log || E'\n' || case when ok then 'pass' else 'FAIL' end || ' history records each change once, with the admin'; fails := fails + (not ok)::int;

  delete from public.entitlements where email = 'zz-friend@example.com';
  ok := not exists (select 1 from private.admin_actions where customer_email = 'zz-friend@example.com');
  log := log || E'\n' || case when ok then 'pass' else 'FAIL' end || ' history goes when the clean-up deletes a non-buyer'; fails := fails + (not ok)::int;

  raise exception E'% failed (rolled back)%', fails, log;
end $t$;
