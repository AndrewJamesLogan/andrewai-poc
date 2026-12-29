-- Scenario test: Stripe subscriptions on the dashboard. Run it in the SQL editor: it always ends by
-- raising an exception that lists every check, which rolls everything back.
-- Events go through public.apply_stripe_event, the same way the webhook sends them.
do $t$
declare
  log text := ''; fails int := 0; ok boolean; c record; r jsonb; o0 jsonb; o1 jsonb; l jsonb;
  a uuid := gen_random_uuid(); sa uuid := gen_random_uuid();
  t bigint := extract(epoch from now())::bigint; d constant bigint := 86400;
begin
  insert into auth.users (id, email, email_confirmed_at) values (a, 'zz-admin@example.com', now());
  insert into auth.sessions (id, user_id) values (sa, a);
  insert into private.admins values ('zz-admin@example.com');
  insert into public.offers (match_type, match_value, tier) values ('product', 'prod_zz', 'standard'), ('product_name', 'zz ai', 'standard');
  perform set_config('request.jwt.claims', jsonb_build_object('sub', a, 'session_id', sa)::text, true);
  o0 := public.admin_overview();

  -- began (days ago), next period end (days ahead), set to end, billing reason
  for c in select * from (values
    ('zz-old', 400, 30, false, 'subscription_cycle'),
    ('zz-new', 0, 31, false, 'subscription_create'),
    ('zz-soon', 27, 3, false, 'subscription_create'),
    ('zz-ending', 27, 3, true, 'subscription_create'),
    ('zz-both', 0, 31, false, 'subscription_create')) v(who, ago, ahead, ending, reason) loop
    insert into public.stripe_events (id, type, livemode, created, status, payload)
    select 'evt_' || c.who || k, k, true, to_timestamp(t), 'processed', jsonb_build_object('id', 'evt_' || c.who || k, 'type', k, 'created', t, 'livemode', true,
      'data', jsonb_build_object('object', case k when 'invoice.paid' then jsonb_build_object('id', 'in_' || c.who, 'customer', 'cus_' || c.who,
          'billing_reason', c.reason, 'amount_paid', 2700, 'currency', 'usd', 'parent', jsonb_build_object('subscription_details', jsonb_build_object('subscription', 'sub_' || c.who)),
          'lines', jsonb_build_object('data', jsonb_build_array(jsonb_build_object('description', '1 × ZZ Group - $27 per month. (at $27.00 / month)', 'period', jsonb_build_object('end', t + c.ahead * d)))))
        else jsonb_build_object('id', 'sub_' || c.who, 'customer', 'cus_' || c.who, 'status', 'active', 'start_date', t - c.ago * d, 'cancel_at_period_end', c.ending,
          'items', jsonb_build_object('data', jsonb_build_array(jsonb_build_object('current_period_end', t + c.ahead * d, 'price', jsonb_build_object('id', 'price_zz', 'product', 'prod_zz'))))) end))
    from unnest(array['customer.subscription.updated', 'invoice.paid']) k;
    perform public.apply_stripe_event(payload, jsonb_build_object('email', c.who || '@example.com', 'product_ids', '["prod_zz"]'::jsonb))
    from public.stripe_events where id like 'evt_' || c.who || '%' order by type;
  end loop;
  insert into public.purchases (email, kind, status, product_names, amount, currency, livemode, last_event_at) values
    ('zz-both@example.com', 'one_time', 'active', '{zz ai}', 7900, 'usd', true, now()),
    ('zz-life@example.com', 'one_time', 'active', '{zz ai}', 7900, 'usd', true, now());
  perform public.refresh_all_entitlements();
  o1 := public.admin_overview();

  for c in select * from (values
    ('zz-old', 'monthly', 30, false, 'purchase,renewal', 2700), ('zz-new', 'monthly', 31, false, 'purchase', 2700),
    ('zz-soon', 'monthly', 3, false, 'purchase', 2700), ('zz-ending', 'monthly', null, true, 'purchase', 2700),
    ('zz-both', 'lifetime', null, false, 'purchase,purchase', 10600), ('zz-life', 'lifetime', null, false, 'purchase', 7900)) v(who, status, renews, ending, kinds, paid) loop
    r := public.admin_customer(c.who || '@example.com');
    l := public.admin_customers(c.who) -> 'rows' -> 0;
    ok := r->>'status' = c.status and (r->>'has_access')::boolean and (r->>'ending')::boolean = c.ending
      and (r->>'renews_at')::timestamptz is not distinct from to_timestamp(t + c.renews * d)
      and l->>'status' = c.status and l->>'renews_at' is not distinct from r->>'renews_at'
      and (select string_agg(x->>'kind', ',' order by x->>'kind') from jsonb_array_elements(r->'timeline') x) = c.kinds
      and (r->'paid'->0->>'amount')::int = c.paid;
    log := log || format(E'\n%s %s is %s', case when ok then 'pass' else 'FAIL ' || r::text end, c.who, c.status);
    if ok is not true then fails := fails + 1; end if;
  end loop;

  for c in select * from (values
    ('monthly count', (o1->'active_by'->>'monthly')::int - coalesce((o0->'active_by'->>'monthly')::int, 0), 4),
    ('lifetime count', (o1->'active_by'->>'lifetime')::int - coalesce((o0->'active_by'->>'lifetime')::int, 0), 2),
    ('due to renew: the one in 3 days, not the one ending', (o1->>'renewals_due')::int - (o0->>'renewals_due')::int, 1),
    ('a member who joined 400 days ago is not new', (select sum((n->>'monthly')::int) from jsonb_array_elements(o1->'months') n)::int
      - (select sum((n->>'monthly')::int) from jsonb_array_elements(o0->'months') n)::int, 4)) v(name, got, want) loop
    ok := c.got = c.want;
    log := log || format(E'\n%s %s', case when ok then 'pass' else format('FAIL (%s, wanted %s)', c.got, c.want) end, c.name);
    if ok is not true then fails := fails + 1; end if;
  end loop;

  r := public.admin_customer('zz-old@example.com');
  ok := r->>'paid_since' is not null and public.admin_customer('zz-new@example.com')->>'paid_since' is null
    and r->'timeline'->0->'products'->>0 = 'ZZ Group - $27 per month' and (r->>'customer_since')::timestamptz = to_timestamp(t - 400 * d);
  log := log || E'\n' || case when ok then 'pass' else 'FAIL ' || r::text end || ' older member: name, start date, partial total'; fails := fails + (ok is not true)::int;

  insert into private.testers (email) values ('zz-new@example.com'), ('zz-soon@example.com');
  perform public.admin_set_access(e, 'grant') from unnest(array['zz-new@example.com', 'zz-soon@example.com']) e;
  o0 := public.admin_overview();
  r := public.admin_customer('zz-new@example.com');
  ok := r->>'status' = 'free' and (r->>'has_access')::boolean and r->'paid' = '[]' and r->>'paid_since' is null
    and (select bool_and((x->>'test')::boolean) from jsonb_array_elements(r->'timeline') x where x->>'kind' = 'purchase')
    and (o1->>'active')::int = (o0->>'active')::int and (o1->>'renewals_due')::int - (o0->>'renewals_due')::int = 1
    and (o1->>'new_this_month')::int > (o0->>'new_this_month')::int;
  log := log || E'\n' || case when ok then 'pass' else 'FAIL ' || r::text end || ' testers: access stays, payments leave the figures'; fails := fails + (ok is not true)::int;

  raise exception E'% failed (rolled back)%', fails, log;
end $t$;
