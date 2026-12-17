-- Scenario test for public.apply_stripe_event. Run it in the SQL editor: it
-- rolls itself back at the end by raising an exception that lists every check.
do $t$
declare
  log text := '';
  fails int := 0;
  t bigint := extract(epoch from now())::bigint;
  r jsonb;
begin
  insert into public.offers (match_type, match_value, tier, label) values ('price', 'price_TEST_AI', 'standard', 'test offer');

  -- helper macro: ev(type, created, object)
  -- 1. One-time payment (ClickFunnels-style PaymentIntent), then full refund.
  r := public.apply_stripe_event(jsonb_build_object('id','evt_1','type','payment_intent.succeeded','created',t,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','pi_1','customer','cus_1','latest_charge','ch_1','amount_received',9700,'currency','usd'))),
        '{"email":"Buyer.One@Example.com","price_ids":["price_TEST_AI"]}');
  log := log || format(E'\n1a one-time paid -> access=%s (%s)', (select has_access from public.entitlements where email='buyer.one@example.com'), r->>'result');
  if not coalesce((select has_access from public.entitlements where email='buyer.one@example.com'), false) then fails := fails + 1; end if;

  r := public.apply_stripe_event(jsonb_build_object('id','evt_2','type','charge.refunded','created',t+10,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','ch_1','payment_intent','pi_1','customer','cus_1','refunded',true))), '{}');
  log := log || format(E'\n1b full refund -> access=%s (%s)', (select has_access from public.entitlements where email='buyer.one@example.com'), r->>'result');
  if (select has_access from public.entitlements where email='buyer.one@example.com') then fails := fails + 1; end if;

  -- 2. Subscription lifecycle.
  r := public.apply_stripe_event(jsonb_build_object('id','evt_3','type','customer.subscription.created','created',t,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','sub_2','customer','cus_2','status','incomplete',
          'items',jsonb_build_object('data',jsonb_build_array(jsonb_build_object('price',jsonb_build_object('id','price_TEST_AI','product','prod_X'))))))),
        '{"email":"sub@example.com"}');
  log := log || format(E'\n2a sub created (unpaid) -> access=%s (%s)', (select has_access from public.entitlements where email='sub@example.com'), r->>'result');
  if (select has_access from public.entitlements where email='sub@example.com') then fails := fails + 1; end if;

  r := public.apply_stripe_event(jsonb_build_object('id','evt_4','type','invoice.paid','created',t+1,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','in_2','customer','cus_2','customer_email','sub@example.com','amount_paid',2900,'currency','usd',
          'parent',jsonb_build_object('subscription_details',jsonb_build_object('subscription','sub_2')),
          'lines',jsonb_build_object('data',jsonb_build_array(jsonb_build_object('period',jsonb_build_object('end',t+2592000))))))),
        '{"email":"sub@example.com","payment_intent_ids":["pi_2"]}');
  log := log || format(E'\n2b first invoice paid -> access=%s (%s)', (select has_access from public.entitlements where email='sub@example.com'), r->>'result');
  if not coalesce((select has_access from public.entitlements where email='sub@example.com'), false) then fails := fails + 1; end if;

  r := public.apply_stripe_event(jsonb_build_object('id','evt_5','type','customer.subscription.updated','created',t+100,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','sub_2','customer','cus_2','status','past_due','items',jsonb_build_object('data','[]'::jsonb)))), '{}');
  log := log || format(E'\n2c card failing (past_due) -> access=%s (%s)', (select has_access from public.entitlements where email='sub@example.com'), r->>'result');
  if not coalesce((select has_access from public.entitlements where email='sub@example.com'), false) then fails := fails + 1; end if;

  r := public.apply_stripe_event(jsonb_build_object('id','evt_6','type','customer.subscription.updated','created',t+50,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','sub_2','customer','cus_2','status','canceled','items',jsonb_build_object('data','[]'::jsonb)))), '{}');
  log := log || format(E'\n2d stale out-of-order event -> %s / %s', r->>'result', r->>'detail');
  if r->>'result' <> 'ignored' then fails := fails + 1; end if;

  r := public.apply_stripe_event(jsonb_build_object('id','evt_7','type','customer.subscription.deleted','created',t+200,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','sub_2','customer','cus_2','status','canceled','items',jsonb_build_object('data','[]'::jsonb)))), '{}');
  log := log || format(E'\n2e subscription cancelled -> access=%s (%s)', (select has_access from public.entitlements where email='sub@example.com'), r->>'result');
  if (select has_access from public.entitlements where email='sub@example.com') then fails := fails + 1; end if;

  -- 3. Dispute opened, then won.
  r := public.apply_stripe_event(jsonb_build_object('id','evt_8','type','checkout.session.completed','created',t,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','cs_3','mode','payment','payment_status','paid','payment_intent','pi_3','customer','cus_3','amount_total',9700,'currency','usd'))),
        '{"email":"dispute@example.com","price_ids":["price_TEST_AI"]}');
  r := public.apply_stripe_event(jsonb_build_object('id','evt_9','type','charge.dispute.created','created',t+10,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','dp_3','charge','ch_3','payment_intent','pi_3','status','needs_response'))), '{}');
  log := log || format(E'\n3a dispute opened -> access=%s (%s)', (select has_access from public.entitlements where email='dispute@example.com'), r->>'result');
  if (select has_access from public.entitlements where email='dispute@example.com') then fails := fails + 1; end if;
  r := public.apply_stripe_event(jsonb_build_object('id','evt_10','type','charge.dispute.closed','created',t+20,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','dp_3','charge','ch_3','payment_intent','pi_3','status','won'))), '{}');
  log := log || format(E'\n3b dispute won -> access=%s (%s)', (select has_access from public.entitlements where email='dispute@example.com'), r->>'result');
  if not coalesce((select has_access from public.entitlements where email='dispute@example.com'), false) then fails := fails + 1; end if;

  -- 4. Purchase of a product not yet in the offers table, then mapped later.
  r := public.apply_stripe_event(jsonb_build_object('id','evt_11','type','payment_intent.succeeded','created',t,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','pi_4','customer','cus_4','latest_charge','ch_4','amount_received',100,'currency','usd'))),
        '{"email":"late@example.com","price_ids":["price_NEW"]}');
  log := log || format(E'\n4a unmapped product -> access=%s (%s)', (select has_access from public.entitlements where email='late@example.com'), r->>'result');
  if (select has_access from public.entitlements where email='late@example.com') then fails := fails + 1; end if;
  insert into public.offers (match_type, match_value, tier) values ('price', 'price_NEW', 'standard');
  perform public.refresh_all_entitlements();
  log := log || format(E'\n4b after mapping it -> access=%s', (select has_access from public.entitlements where email='late@example.com'));
  if not coalesce((select has_access from public.entitlements where email='late@example.com'), false) then fails := fails + 1; end if;

  -- 5. Subscription refund that can't be linked by payment id falls back to the customer.
  r := public.apply_stripe_event(jsonb_build_object('id','evt_12','type','invoice.paid','created',t,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','in_5','customer','cus_5','amount_paid',2900,'currency','usd','subscription','sub_5','lines',jsonb_build_object('data','[]'::jsonb)))),
        '{"email":"refsub@example.com","price_ids":["price_TEST_AI"]}');
  r := public.apply_stripe_event(jsonb_build_object('id','evt_13','type','charge.refunded','created',t+10,'livemode',false,
        'data',jsonb_build_object('object',jsonb_build_object('id','ch_unknown','payment_intent','pi_unknown','customer','cus_5','refunded',true))), '{}');
  log := log || format(E'\n5 subscription refund via customer fallback -> access=%s (%s)', (select has_access from public.entitlements where email='refsub@example.com'), r->>'result');
  if (select has_access from public.entitlements where email='refsub@example.com') then fails := fails + 1; end if;

  -- 6. Hand-granted testers keep access.
  log := log || format(E'\n6 manual testers still have access: %s', (select bool_and(has_access) from public.entitlements where manual_access));

  raise exception 'TEST RESULTS (rolled back), failures: % %', fails, log;
end $t$;
