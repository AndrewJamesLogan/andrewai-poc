-- Scenario test for the dashboard's overview, feed and timeline. Run it in the SQL editor: it always
-- ends by raising an exception that lists every check, which rolls everything back.
-- Numbers are compared with what was there before, so it also passes on a database with customers.
do $t$
declare
  log text := ''; fails int := 0;
  a uuid := gen_random_uuid(); b uuid := gen_random_uuid(); sa uuid := gen_random_uuid();
  o0 jsonb; o1 jsonb; r jsonb; ok boolean; c record; f text;
begin
  insert into auth.users (id, email, email_confirmed_at) values (a, 'zz-admin@example.com', now()), (b, 'zz-life@example.com', now());
  insert into auth.sessions (id, user_id) values (sa, a);
  insert into private.admins values ('zz-admin@example.com');
  insert into public.offers (match_type, match_value, tier, access_days) values ('product_name', 'zz ai', 'standard', null), ('product_name', 'zz vip', 'standard', 35);

  foreach f in array array['admin_overview', 'admin_activity'] loop
    begin set local role authenticated; execute format('select public.%I()', f); ok := true; exception when insufficient_privilege then ok := false; end;
    reset role;
    log := log || format(E'\n%s %s refuses non-admins', case when ok then 'FAIL' else 'pass' end, f); fails := fails + ok::int;
  end loop;

  perform set_config('request.jwt.claims', jsonb_build_object('sub', a, 'session_id', sa)::text, true);
  o0 := public.admin_overview('Australia/Brisbane');
  insert into public.purchases (email, kind, status, product_names, amount, currency, livemode, last_event_at, created_at, updated_at) values
    ('zz-life@example.com', 'one_time', 'active', '{zz ai}', 7900, 'usd', true, now(), now(), now()),
    ('zz-vip@example.com', 'one_time', 'active', '{zz vip}', 4900, 'usd', true, now() - interval '31 days', now() - interval '31 days', now()),
    ('zz-vip@example.com', 'one_time', 'active', '{zz vip}', 4900, 'usd', true, now(), now(), now()),
    ('zz-soon@example.com', 'one_time', 'active', '{zz vip}', 4900, 'usd', true, now() - interval '24 days', now() - interval '24 days', now()),
    ('zz-back@example.com', 'one_time', 'active', '{zz ai}', 7900, 'usd', true, now(), now(), now()),
    ('zz-test@example.com', 'one_time', 'active', '{zz ai}', 7900, 'usd', false, now(), now(), now()),
    ('zz-other@example.com', 'one_time', 'active', '{zz book}', 995, 'usd', true, now(), now(), now());
  perform public.refresh_all_entitlements();
  update public.purchases set status = 'refunded', updated_at = now() where email = 'zz-back@example.com';
  perform public.refresh_entitlement('zz-back@example.com');
  o1 := public.admin_overview('Australia/Brisbane');

  for c in select * from (values
    ('active counts people with access', (o1->>'active')::int - (o0->>'active')::int, 4),
    ('one monthly payment due within 7 days', (o1->>'renewals_due')::int - (o0->>'renewals_due')::int, 1),
    ('a refund counts as lost access', (o1->>'lost')::int - (o0->>'lost')::int, 1),
    ('today: 2 lifetime (test and book excluded)', (o1->'days'->29->>'lifetime')::int - (o0->'days'->29->>'lifetime')::int, 2),
    ('a renewal is not a new customer', (o1->'days'->29->>'monthly')::int - (o0->'days'->29->>'monthly')::int, 0),
    ('12 months', jsonb_array_length(o1->'months'), 12), ('30 days', jsonb_array_length(o1->'days'), 30),
    ('unknown time zone falls back', jsonb_array_length(public.admin_overview('Nowhere/Else')->'days'), 30)) v(name, got, want) loop
    ok := c.got = c.want;
    log := log || format(E'\n%s %s', case when ok then 'pass' else format('FAIL (%s, wanted %s)', c.got, c.want) end, c.name);
    if ok is not true then fails := fails + 1; end if;
  end loop;

  perform public.admin_set_access('zz-life@example.com', 'suspend', 'why');
  for c in select * from (values
    ('zz-life@example.com', 'timeline: bought, signed in, suspended (no separate "ended")', '{purchase,signed_in,suspend}'::text[]),
    ('zz-vip@example.com', 'timeline: renewal told apart from first payment', '{purchase,renewal}'),
    ('zz-back@example.com', 'timeline: refund, without a second "ended"', '{purchase,refunded}')) v(email, name, want) loop
    r := public.admin_customer(c.email);
    ok := (select array_agg(x->>'kind' order by x->>'kind') from jsonb_array_elements(r->'timeline') x) = c.want;
    log := log || format(E'\n%s %s', case when ok then 'pass' else 'FAIL ' || (r->'timeline')::text end, c.name);
    if ok is not true then fails := fails + 1; end if;
  end loop;
  ok := (public.admin_customer('zz-vip@example.com')->'paid') = '[{"currency": "usd", "amount": 9800}]';
  log := log || E'\n' || case when ok then 'pass' else 'FAIL' end || ' paid total'; fails := fails + (ok is not true)::int;
  ok := (public.admin_customer('zz-test@example.com')->'paid') = '[]';
  log := log || E'\n' || case when ok then 'pass' else 'FAIL' end || ' test payments are not money'; fails := fails + (ok is not true)::int;
  ok := jsonb_array_length(public.admin_activity(3)) = 3;
  log := log || E'\n' || case when ok then 'pass' else 'FAIL' end || ' feed length'; fails := fails + (ok is not true)::int;

  raise exception E'% failed (rolled back)%', fails, log;
end $t$;
