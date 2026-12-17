-- Stripe purchase pipeline: Stripe events -> purchases -> entitlements.
-- To be applied to project dnkucyqrymjhmxcccvyg as "stripe_purchases" (awaiting approval).
-- All tables are server-only (RLS on, no grants to anon/authenticated). Only the
-- stripe-webhook and mcp Edge Functions touch them, with the service role.

-- 1. Access levels. rank decides which tier wins when a buyer holds several.
create table public.tiers (
  name text primary key,
  rank int not null unique,
  description text
);
insert into public.tiers (name, rank, description) values ('standard', 1, 'Placeholder tier until the client sends the product list');

-- 2. Which Stripe price or product unlocks which tier. Filled in once the client
--    sends the product list. A purchase that matches nothing is still recorded,
--    and gains access as soon as a matching row is added here.
create table public.offers (
  id bigint generated always as identity primary key,
  match_type text not null check (match_type in ('price', 'product')),
  match_value text not null,
  tier text not null references public.tiers(name),
  label text,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (match_type, match_value)
);

-- 3. Every Stripe event received, for idempotency and an audit trail.
create table public.stripe_events (
  id text primary key,                 -- evt_...
  type text not null,
  livemode boolean not null,
  created timestamptz not null,
  received_at timestamptz not null default now(),
  status text not null default 'received' check (status in ('received', 'processed', 'ignored', 'error')),
  detail text,
  payload jsonb not null
);
create index stripe_events_received_idx on public.stripe_events (received_at desc);

-- 4. Stripe customer -> email, learned from events (or the Stripe API when a key is set).
create table public.stripe_customers (
  customer_id text primary key,
  email text not null check (email = lower(email)),
  updated_at timestamptz not null default now()
);

-- 5. One row per paid thing: a subscription, or a one-time payment.
create table public.purchases (
  id bigint generated always as identity primary key,
  email text not null check (email = lower(email)),
  kind text not null check (kind in ('one_time', 'subscription')),
  status text not null check (status in ('pending', 'active', 'past_due', 'canceled', 'refunded', 'disputed', 'failed')),
  subscription_id text unique,
  payment_intent_id text unique,
  checkout_session_id text unique,
  charge_ids text[] not null default '{}',
  payment_intent_ids text[] not null default '{}',  -- all payments seen for a subscription
  customer_id text,
  price_ids text[] not null default '{}',
  product_ids text[] not null default '{}',
  amount bigint,
  currency text,
  livemode boolean not null,
  current_period_end timestamptz,
  last_event_at timestamptz not null,
  last_event_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index purchases_email_idx on public.purchases (email);
create index purchases_customer_idx on public.purchases (customer_id);
create index purchases_charge_ids_idx on public.purchases using gin (charge_ids);
create index purchases_pi_ids_idx on public.purchases using gin (payment_intent_ids);

-- 6. entitlements keeps has_access (what the MCP server reads) and gains a
--    manual override so hand-granted testers keep access.
alter table public.entitlements
  add column manual_access boolean not null default false,
  add column purchase_access boolean not null default false,
  add column tier text references public.tiers(name);
update public.entitlements set manual_access = has_access;

alter table public.tiers enable row level security;
alter table public.offers enable row level security;
alter table public.stripe_events enable row level security;
alter table public.stripe_customers enable row level security;
alter table public.purchases enable row level security;
revoke all on public.tiers, public.offers, public.stripe_events, public.stripe_customers, public.purchases from anon, authenticated;

-- Recompute one buyer's access from their purchases and the offers table.
-- Statuses that keep access: active, past_due (Stripe is still retrying the card).
create or replace function public.refresh_entitlement(p_email text)
returns void
language plpgsql security invoker set search_path = ''
as $$
declare
  v_email text := lower(trim(p_email));
  v_tier text;
begin
  select t.name into v_tier
  from public.purchases p
  join public.offers o on o.active and (
       (o.match_type = 'price' and o.match_value = any (p.price_ids))
    or (o.match_type = 'product' and o.match_value = any (p.product_ids)))
  join public.tiers t on t.name = o.tier
  where p.email = v_email and p.status in ('active', 'past_due')
  order by t.rank desc
  limit 1;

  insert into public.entitlements as e (email, has_access, purchase_access, tier, note, updated_at)
  values (v_email, v_tier is not null, v_tier is not null, v_tier, 'stripe', now())
  on conflict (email) do update
    set purchase_access = excluded.purchase_access,
        tier = excluded.tier,
        has_access = e.manual_access or excluded.purchase_access,
        updated_at = now();
end;
$$;

-- Recompute everyone (run after editing offers).
create or replace function public.refresh_all_entitlements()
returns int
language plpgsql security invoker set search_path = ''
as $$
declare r record; n int := 0;
begin
  for r in select distinct email from public.purchases
           union select email from public.entitlements where purchase_access loop
    perform public.refresh_entitlement(r.email);
    n := n + 1;
  end loop;
  return n;
end;
$$;

-- Apply one verified Stripe event. The Edge Function verifies the signature,
-- stores the raw event, resolves the buyer's email and line items, then calls this.
--   p_event: the Stripe event JSON
--   p_ctx:   {"email": "...", "price_ids": [...], "product_ids": [...],
--             "invoice_subscription_id": "...", "payment_intent_ids": [...]}
create or replace function public.apply_stripe_event(p_event jsonb, p_ctx jsonb default '{}'::jsonb)
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  v_type text := p_event->>'type';
  v_obj jsonb := p_event->'data'->'object';
  v_at timestamptz := to_timestamp((p_event->>'created')::bigint);
  v_live boolean := coalesce((p_event->>'livemode')::boolean, false);
  v_email text := nullif(lower(trim(p_ctx->>'email')), '');
  v_prices text[] := coalesce(array(select jsonb_array_elements_text(p_ctx->'price_ids')), '{}');
  v_products text[] := coalesce(array(select jsonb_array_elements_text(p_ctx->'product_ids')), '{}');
  v_ctx_pis text[] := coalesce(array(select jsonb_array_elements_text(p_ctx->'payment_intent_ids')), '{}');
  v_sub text; v_pi text; v_charge text; v_status text; v_cust text;
  v_row public.purchases%rowtype;
  v_emails text[] := '{}';
  v_result text;
begin
  v_cust := coalesce(v_obj->>'customer', v_obj->'customer'->>'id', p_ctx->>'customer_id');
  if v_cust is not null and v_email is not null then
    insert into public.stripe_customers (customer_id, email) values (v_cust, v_email)
    on conflict (customer_id) do update set email = excluded.email, updated_at = now();
  end if;

  case
  -- Checkout (Stripe-hosted payment pages and payment links)
  when v_type in ('checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed') then
    if v_email is null then return jsonb_build_object('result', 'error', 'detail', 'no email on checkout session'); end if;
    v_status := case
      when v_type = 'checkout.session.async_payment_failed' then 'failed'
      when v_obj->>'payment_status' in ('paid', 'no_payment_required') then 'active'
      else 'pending' end;
    if v_obj->>'mode' = 'subscription' then
      v_sub := v_obj->>'subscription';
      insert into public.purchases as p (email, kind, status, subscription_id, checkout_session_id, customer_id,
        price_ids, product_ids, amount, currency, livemode, last_event_at, last_event_id)
      values (v_email, 'subscription', v_status, v_sub, v_obj->>'id', v_cust, v_prices, v_products,
        (v_obj->>'amount_total')::bigint, v_obj->>'currency', v_live, v_at, p_event->>'id')
      on conflict (subscription_id) do update set
        checkout_session_id = excluded.checkout_session_id,
        price_ids = case when cardinality(excluded.price_ids) > 0 then excluded.price_ids else p.price_ids end,
        product_ids = case when cardinality(excluded.product_ids) > 0 then excluded.product_ids else p.product_ids end,
        status = case when p.status in ('canceled', 'refunded', 'disputed') then p.status else excluded.status end,
        updated_at = now();
    else
      v_pi := v_obj->>'payment_intent';
      -- The payment may already be recorded from payment_intent.succeeded: merge into that row.
      update public.purchases p set checkout_session_id = v_obj->>'id',
        status = case when p.status in ('refunded', 'disputed') then p.status else v_status end,
        price_ids = case when cardinality(v_prices) > 0 then v_prices else p.price_ids end,
        product_ids = case when cardinality(v_products) > 0 then v_products else p.product_ids end,
        updated_at = now()
      where v_pi is not null and p.payment_intent_id = v_pi and p.checkout_session_id is null;
      if found then
        perform public.refresh_entitlement(v_email);
        return jsonb_build_object('result', 'processed', 'emails', to_jsonb(array[v_email]));
      end if;
      insert into public.purchases as p (email, kind, status, payment_intent_id, payment_intent_ids, checkout_session_id, customer_id,
        price_ids, product_ids, amount, currency, livemode, last_event_at, last_event_id)
      values (v_email, 'one_time', v_status, v_pi, case when v_pi is null then '{}' else array[v_pi] end, v_obj->>'id', v_cust,
        v_prices, v_products, (v_obj->>'amount_total')::bigint, v_obj->>'currency', v_live, v_at, p_event->>'id')
      on conflict (checkout_session_id) do update set
        status = case when p.status in ('refunded', 'disputed') then p.status else excluded.status end,
        payment_intent_id = coalesce(p.payment_intent_id, excluded.payment_intent_id),
        payment_intent_ids = (select array_agg(distinct x) from unnest(p.payment_intent_ids || excluded.payment_intent_ids) x),
        price_ids = case when cardinality(excluded.price_ids) > 0 then excluded.price_ids else p.price_ids end,
        product_ids = case when cardinality(excluded.product_ids) > 0 then excluded.product_ids else p.product_ids end,
        last_event_at = greatest(p.last_event_at, excluded.last_event_at), updated_at = now();
    end if;
    v_emails := array[v_email];

  -- One-time payments made directly (e.g. by ClickFunnels) without Checkout.
  -- Payments that belong to a subscription invoice are attached to that subscription instead.
  when v_type = 'payment_intent.succeeded' then
    v_pi := v_obj->>'id';
    if (p_ctx->>'invoice_subscription_id') is not null then
      update public.purchases set payment_intent_ids = array(select distinct x from unnest(payment_intent_ids || array[v_pi]) x),
        charge_ids = array(select distinct x from unnest(charge_ids || array_remove(array[v_obj->>'latest_charge'], null)) x where x is not null),
        updated_at = now()
      where subscription_id = p_ctx->>'invoice_subscription_id';
      return jsonb_build_object('result', 'ignored', 'detail', 'subscription payment; handled by invoice.paid');
    end if;
    if exists (select 1 from public.purchases where checkout_session_id is not null and payment_intent_id = v_pi) then
      return jsonb_build_object('result', 'ignored', 'detail', 'already recorded via checkout');
    end if;
    if v_email is null then return jsonb_build_object('result', 'error', 'detail', 'no email for payment'); end if;
    insert into public.purchases as p (email, kind, status, payment_intent_id, payment_intent_ids, charge_ids, customer_id,
      price_ids, product_ids, amount, currency, livemode, last_event_at, last_event_id)
    values (v_email, 'one_time', 'active', v_pi, array[v_pi], array_remove(array[v_obj->>'latest_charge'], null), v_cust,
      v_prices, v_products, (v_obj->>'amount_received')::bigint, v_obj->>'currency', v_live, v_at, p_event->>'id')
    on conflict (payment_intent_id) do update set
      status = case when p.status in ('refunded', 'disputed') then p.status else 'active' end,
      price_ids = case when cardinality(excluded.price_ids) > 0 then excluded.price_ids else p.price_ids end,
      product_ids = case when cardinality(excluded.product_ids) > 0 then excluded.product_ids else p.product_ids end,
      updated_at = now();
    v_emails := array[v_email];

  -- Subscription payments, including every renewal.
  when v_type in ('invoice.paid', 'invoice.payment_succeeded') then
    v_sub := coalesce(p_ctx->>'invoice_subscription_id', v_obj->>'subscription',
                      v_obj->'parent'->'subscription_details'->>'subscription');
    if v_sub is null then return jsonb_build_object('result', 'ignored', 'detail', 'invoice without subscription'); end if;
    if v_email is null then return jsonb_build_object('result', 'error', 'detail', 'no email on invoice'); end if;
    v_pi := v_obj->>'payment_intent';
    insert into public.purchases as p (email, kind, status, subscription_id, customer_id, price_ids, product_ids,
      payment_intent_ids, charge_ids, amount, currency, livemode, current_period_end, last_event_at, last_event_id)
    values (v_email, 'subscription', 'active', v_sub, v_cust, v_prices, v_products,
      array(select distinct x from unnest(array_remove(array[v_pi], null) || v_ctx_pis) x where x is not null),
      array_remove(array[v_obj->>'charge'], null),
      (v_obj->>'amount_paid')::bigint, v_obj->>'currency', v_live,
      to_timestamp((select max((l->'period'->>'end')::bigint) from jsonb_array_elements(v_obj->'lines'->'data') l)),
      v_at, p_event->>'id')
    on conflict (subscription_id) do update set
      status = case when p.status in ('refunded', 'disputed', 'canceled') and p.last_event_at > excluded.last_event_at then p.status else 'active' end,
      price_ids = case when cardinality(excluded.price_ids) > 0 then excluded.price_ids else p.price_ids end,
      product_ids = case when cardinality(excluded.product_ids) > 0 then excluded.product_ids else p.product_ids end,
      payment_intent_ids = array(select distinct x from unnest(p.payment_intent_ids || excluded.payment_intent_ids) x where x is not null),
      charge_ids = array(select distinct x from unnest(p.charge_ids || excluded.charge_ids) x where x is not null),
      current_period_end = greatest(p.current_period_end, excluded.current_period_end),
      last_event_at = greatest(p.last_event_at, excluded.last_event_at), updated_at = now();
    v_emails := array[v_email];

  -- Subscription created, changed, paused, cancelled or ended.
  when v_type in ('customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
                  'customer.subscription.paused', 'customer.subscription.resumed') then
    v_sub := v_obj->>'id';
    v_status := case
      when v_type = 'customer.subscription.deleted' then 'canceled'
      when v_obj->>'status' in ('active', 'trialing') then 'active'
      when v_obj->>'status' = 'past_due' then 'past_due'
      when v_obj->>'status' = 'incomplete' then 'pending'
      else 'canceled' end;  -- canceled, unpaid, incomplete_expired, paused
    v_prices := array(select distinct i->'price'->>'id' from jsonb_array_elements(v_obj->'items'->'data') i where i->'price'->>'id' is not null);
    v_products := array(select distinct coalesce(i->'price'->>'product', i->'price'->'product'->>'id') from jsonb_array_elements(v_obj->'items'->'data') i
                        where coalesce(i->'price'->>'product', i->'price'->'product'->>'id') is not null);
    select * into v_row from public.purchases where subscription_id = v_sub;
    if found then
      if v_row.last_event_at > v_at then
        return jsonb_build_object('result', 'ignored', 'detail', 'older than last applied event');
      end if;
      update public.purchases set
        status = case when status in ('refunded', 'disputed') then status else v_status end,
        price_ids = case when cardinality(v_prices) > 0 then v_prices else price_ids end,
        product_ids = case when cardinality(v_products) > 0 then v_products else product_ids end,
        current_period_end = coalesce(to_timestamp((v_obj->>'current_period_end')::bigint),
          to_timestamp((select max((i->>'current_period_end')::bigint) from jsonb_array_elements(v_obj->'items'->'data') i)), current_period_end),
        last_event_at = v_at, last_event_id = p_event->>'id', updated_at = now()
      where id = v_row.id;
      v_emails := array[v_row.email];
    else
      if v_email is null then return jsonb_build_object('result', 'error', 'detail', 'no email for subscription'); end if;
      -- 'created' alone does not grant until paid: only record active if Stripe says so.
      insert into public.purchases (email, kind, status, subscription_id, customer_id, price_ids, product_ids, livemode,
        current_period_end, last_event_at, last_event_id)
      values (v_email, 'subscription', v_status, v_sub, v_cust, v_prices, v_products, v_live,
        coalesce(to_timestamp((v_obj->>'current_period_end')::bigint),
          to_timestamp((select max((i->>'current_period_end')::bigint) from jsonb_array_elements(v_obj->'items'->'data') i))),
        v_at, p_event->>'id');
      v_emails := array[v_email];
    end if;

  -- Refunds: a full refund removes access; a partial refund keeps it.
  -- Disputes: opening one removes access; winning it restores access.
  when v_type in ('charge.refunded', 'charge.dispute.created', 'charge.dispute.closed', 'charge.dispute.funds_reinstated') then
    if v_type = 'charge.refunded' then
      v_charge := v_obj->>'id'; v_pi := v_obj->>'payment_intent';
    else
      v_charge := v_obj->>'charge'; v_pi := v_obj->>'payment_intent';
    end if;
    v_status := case
      when v_type = 'charge.refunded' and (v_obj->>'refunded')::boolean then 'refunded'
      when v_type = 'charge.refunded' then null  -- partial refund
      when v_type = 'charge.dispute.created' then 'disputed'
      when v_type = 'charge.dispute.closed' and v_obj->>'status' = 'won' then 'active'
      when v_type = 'charge.dispute.funds_reinstated' then 'active'
      else null end;
    if v_status is null then return jsonb_build_object('result', 'ignored', 'detail', 'partial refund or dispute not won'); end if;
    with hit as (
      select id, email from public.purchases
      where (v_pi is not null and (payment_intent_id = v_pi or v_pi = any (payment_intent_ids)))
         or (v_charge is not null and v_charge = any (charge_ids))
         or (p_ctx->>'invoice_subscription_id' is not null and subscription_id = p_ctx->>'invoice_subscription_id')
    ), upd as (
      update public.purchases p set
        status = case
          when v_status = 'active' and p.status = 'disputed' then 'active'
          when v_status = 'active' then p.status
          else v_status end,
        charge_ids = array(select distinct x from unnest(p.charge_ids || array_remove(array[v_charge], null)) x where x is not null),
        last_event_at = greatest(p.last_event_at, v_at), last_event_id = p_event->>'id', updated_at = now()
      from hit where p.id = hit.id
      returning p.email
    )
    select coalesce(array_agg(distinct email), '{}') into v_emails from upd;
    -- Fallback when the payment can't be linked (newer Stripe API versions omit the
    -- invoice on charges): apply to that customer's most recent live purchase.
    if cardinality(v_emails) = 0 and v_cust is not null and v_status <> 'active' then
      with target as (
        select id from public.purchases where customer_id = v_cust and status in ('active', 'past_due')
        order by updated_at desc limit 1
      ), upd as (
        update public.purchases p set status = v_status,
          charge_ids = array(select distinct x from unnest(p.charge_ids || array_remove(array[v_charge], null)) x),
          last_event_at = greatest(p.last_event_at, v_at), last_event_id = p_event->>'id', updated_at = now()
        from target where p.id = target.id returning p.email
      )
      select coalesce(array_agg(distinct email), '{}') into v_emails from upd;
    end if;
    if cardinality(v_emails) = 0 then
      return jsonb_build_object('result', 'error', 'detail', 'no purchase found for this charge');
    end if;

  else
    return jsonb_build_object('result', 'ignored', 'detail', 'event type not handled');
  end case;

  perform public.refresh_entitlement(e) from unnest(v_emails) e;
  return jsonb_build_object('result', 'processed', 'emails', to_jsonb(v_emails));
end;
$$;

revoke execute on function public.refresh_entitlement(text), public.refresh_all_entitlements(), public.apply_stripe_event(jsonb, jsonb)
  from public, anon, authenticated;
grant execute on function public.refresh_entitlement(text), public.refresh_all_entitlements(), public.apply_stripe_event(jsonb, jsonb)
  to service_role;
