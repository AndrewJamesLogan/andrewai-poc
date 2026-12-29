-- Admin dashboard, part 3: show Stripe subscriptions as monthly, not lifetime.
-- Stripe says when a subscription ends, so its offer has no access_days and entitlements.access_until
-- stays null. The dashboard read null as "lifetime". Now only a one-time purchase is lifetime.
-- Read-only: changes nobody's access and no table, trigger or function that mcp or stripe-webhook use.
--
-- Start dates, renewals and amounts come from the Stripe events already stored in public.stripe_events.

-- Already on the live project (added by hand on 2026-12-29); recorded here so a rebuild has them.
insert into public.offers (match_type, match_value, tier, label) values
  ('product', 'prod_OcEYhqREVyRbq6', 'standard', 'VIP Mentorship Group Membership $27/month (Stripe product)'),
  ('product', 'prod_Pe1xzYHR9qJLFz', 'standard', 'VIP Membership coupon $17/month (Stripe product)')
on conflict (match_type, match_value) do nothing;

-- When each subscription began, and whether it is set to end instead of renewing. Latest event wins.
create view private.subscriptions with (security_invoker = true) as
select distinct on (o ->> 'id') o ->> 'id' as subscription_id,
  to_timestamp((o ->> 'start_date')::bigint) as started_at,
  coalesce((o ->> 'cancel_at_period_end')::boolean, false) or o ->> 'cancel_at' is not null as ending
from (select created, payload -> 'data' -> 'object' as o from public.stripe_events where type like 'customer.subscription.%') e
order by o ->> 'id', created desc;
revoke all on private.subscriptions from public, anon, authenticated;

-- One row per paid subscription invoice. Stripe describes a line as "1 × Name (at $27.00 / month)".
create view private.subscription_payments with (security_invoker = true) as
select distinct on (o ->> 'id') o ->> 'id' as invoice_id,
  coalesce(o ->> 'subscription', o -> 'parent' -> 'subscription_details' ->> 'subscription') as subscription_id,
  created as at, (o ->> 'amount_paid')::bigint as amount, o ->> 'currency' as currency, o ->> 'billing_reason' as reason,
  nullif(regexp_replace(regexp_replace(o -> 'lines' -> 'data' -> 0 ->> 'description', '^\d+ × ', ''), '\.? \(at [^()]*\)$', ''), '') as product
from (select created, payload -> 'data' -> 'object' as o from public.stripe_events where type in ('invoice.paid', 'invoice.payment_succeeded')) e
where coalesce(o ->> 'subscription', o -> 'parent' -> 'subscription_details' ->> 'subscription') is not null
order by o ->> 'id', created;
revoke all on private.subscription_payments from public, anon, authenticated;

create or replace view private.paid_access with (security_invoker = true) as
select p.id, p.email, p.livemode, p.created_at,
  p.kind = 'one_time' and bool_or(o.access_days is null) as lifetime,
  p.kind, p.status, p.current_period_end,
  coalesce(s.started_at, p.created_at) as started_at,   -- when they joined, not when we first heard of it
  coalesce(s.ending, false) as ending
from public.purchases p
join public.offers o on (o.match_type = 'price' and o.match_value = any (p.price_ids))
  or (o.match_type = 'product' and o.match_value = any (p.product_ids))
  or (o.match_type = 'product_name' and lower(o.match_value) = any (p.product_names))
left join private.subscriptions s on s.subscription_id = p.subscription_id
where p.status not in ('pending', 'failed')
group by p.id, s.started_at, s.ending;

-- Same columns as before, then renews_at (next Stripe renewal) and ending (cancelled, still paid up).
-- For a subscription, access_until is the end of the period paid for.
create or replace view private.customers with (security_invoker = true) as
with paid as materialized (
  select email, bool_or(lifetime) as lifetime,
    min(current_period_end) filter (where kind = 'subscription' and not ending) as renews_at,
    max(current_period_end) filter (where kind = 'subscription') as paid_to
  from private.paid_access where status in ('active', 'past_due') group by email
), bought as materialized (
  select p.email, min(coalesce(s.started_at, p.created_at)) as first_at, max(greatest(p.created_at, i.at)) as last_at
  from public.purchases p
  left join private.subscriptions s on s.subscription_id = p.subscription_id
  left join (select subscription_id, max(at) as at from private.subscription_payments group by 1) i on i.subscription_id = p.subscription_id
  group by p.email
), admin as materialized (
  select customer_email as email, min(at) as first_at, max(at) as last_at from private.admin_actions group by 1
)
select e.email,
  case
    when e.suspended_at is not null then 'suspended'
    when e.has_access and e.purchase_access and e.access_until is null and paid.lifetime then 'lifetime'
    when e.has_access and e.manual_access then 'free'  -- before monthly: it won't lapse
    when e.has_access then 'monthly'
    when e.access_ended_at is not null then 'ended'
    else 'none'                                      -- bought something that doesn't include AndrewAI
  end as status,
  e.has_access, e.manual_access, e.purchase_access,
  coalesce(e.access_until, case when not paid.lifetime then coalesce(paid.renews_at, paid.paid_to) end) as access_until,
  e.access_ended_at, e.suspended_at, e.note,
  greatest(bought.last_at, admin.last_at) as last_activity,
  least(bought.first_at, admin.first_at) as customer_since,
  case when not paid.lifetime then paid.renews_at end as renews_at,
  coalesce(not paid.lifetime and paid.renews_at is null and paid.paid_to is not null, false) as ending
from public.entitlements e
left join paid on paid.email = e.email
left join bought on bought.email = e.email
left join admin on admin.email = e.email;

-- As before, plus a row for each subscription renewal, with product names instead of Stripe ids.
create or replace view private.activity with (security_invoker = true) as
with paid as materialized (
  select * from private.subscription_payments
), subs as materialized (
  select s.*, (select array[i.product] from paid i where i.subscription_id = s.subscription_id and i.product is not null order by i.at desc limit 1) as products,
    (select i.amount from paid i where i.subscription_id = s.subscription_id and i.reason = 'subscription_create' limit 1) as amount,
    exists (select 1 from paid i where i.subscription_id = s.subscription_id) as has_payments
  from private.subscriptions s
), bought as (
  select p.id, p.email, p.status, p.currency, p.livemode, p.last_event_at, p.subscription_id,
    coalesce(s.started_at, p.created_at) as created_at,
    -- A subscription that began before Stripe was connected here has no known first amount.
    case when s.has_payments then s.amount else p.amount end as amount,
    case when cardinality(p.product_names) > 0 then p.product_names else coalesce(s.products, p.product_ids) end as products,
    p.kind = 'one_time'
      and row_number() over (partition by p.email, p.product_names, p.product_ids order by p.created_at, p.id) > 1
      and exists (select 1 from private.paid_access a where a.id = p.id and not a.lifetime) as renewal
  from public.purchases p left join subs s on s.subscription_id = p.subscription_id where p.status <> 'pending'
)
select created_at as at, email, case when renewal then 'renewal' else 'purchase' end as kind,
  products, amount, currency, not livemode as test, null::text as actor, null::text as note
from bought where status <> 'failed'
union all
-- Each later payment on a subscription.
select i.at, b.email, 'renewal', case when i.product is null then b.products else array[i.product] end, i.amount, i.currency, not b.livemode, null, null
from paid i join bought b on b.subscription_id = i.subscription_id where i.reason = 'subscription_cycle'
union all
select last_event_at, email, status, products, amount, currency, not livemode, null, null
from bought where status in ('refunded', 'disputed', 'canceled', 'failed', 'past_due')
union all
select at, customer_email, action, null, null, null, false, admin_email, note from private.admin_actions
union all
-- Access that ran out by itself. A refund or an admin's change is written in the same transaction
-- as the switch-off, and is already listed above.
select e.access_ended_at, e.email, 'ended', null, null, null, false, null, null
from public.entitlements e
where not e.has_access and e.access_ended_at is not null and e.suspended_at is null
  and not exists (select 1 from public.purchases p where p.email = e.email
    and p.status in ('refunded', 'disputed', 'canceled') and p.updated_at = e.access_ended_at)
  and not exists (select 1 from private.admin_actions l where l.customer_email = e.email and l.at = e.access_ended_at)
union all
select u.email_confirmed_at, e.email, 'signed_in', null, null, null, false, null, null
from auth.users u join public.entitlements e on e.email = lower(u.email) where u.email_confirmed_at is not null
union all
-- First time each app was connected. The app chose its own name, so keep it short.
select min(o.granted_at), e.email, 'connected', null, null, null, false, left(c.client_name, 40), null
from auth.oauth_consents o
join auth.oauth_clients c on c.id = o.client_id
join auth.users u on u.id = o.user_id
join public.entitlements e on e.email = lower(u.email)
group by e.email, left(c.client_name, 40);

create or replace function private.admin_overview(p_tz text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_tz text := coalesce(p_tz, 'UTC');
  v_today date;
  v_result jsonb;
begin
  perform private.require_admin();
  begin
    v_today := (now() at time zone v_tz)::date;
  exception when invalid_parameter_value then
    v_tz := 'UTC';
    v_today := (now() at time zone v_tz)::date;
  end;

  with firsts as materialized (
    select distinct on (email) email, lifetime, (started_at at time zone v_tz)::date as day
    from private.paid_access where livemode order by email, started_at, id
  ), months as (
    select m::date as start, count(f.email) filter (where f.lifetime) as lifetime, count(f.email) filter (where not f.lifetime) as monthly
    from generate_series(date_trunc('month', v_today::timestamp) - interval '11 months', date_trunc('month', v_today::timestamp), interval '1 month') m
    left join firsts f on f.day >= m::date and f.day < (m + interval '1 month')::date
    group by m
  ), days as (
    select d::date as start, count(f.email) filter (where f.lifetime) as lifetime, count(f.email) filter (where not f.lifetime) as monthly
    from generate_series(v_today::timestamp - interval '29 days', v_today::timestamp, interval '1 day') d
    left join firsts f on f.day = d::date
    group by d
  ), people as materialized (select status, has_access, access_until, access_ended_at, renews_at, ending from private.customers)
  select jsonb_build_object(
    'active', (select count(*) from people where has_access),
    'active_by', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from people where has_access group by status) x),
    'new_this_month', (select lifetime + monthly from months order by start desc limit 1),
    'new_last_month', (select lifetime + monthly from months order by start desc offset 1 limit 1),
    -- Stripe subscriptions say when they renew. Monthly offers billed by ClickFunnels unlock 35 days,
    -- a month plus about 5 days' grace, so their next payment falls due 5 days before access lapses.
    -- Late payments are included; a subscription set to end is not.
    'renewals_due', (select count(*) from people where status = 'monthly'
      and (renews_at < now() + interval '7 days' or (renews_at is null and not ending and access_until < now() + interval '12 days'))),
    'lost', (select count(*) from people where not has_access and access_ended_at > now() - interval '30 days'),
    'months', (select jsonb_agg(to_jsonb(months) order by start) from months),
    'days', (select jsonb_agg(to_jsonb(days) order by start) from days))
  into v_result;
  return v_result;
end;
$$;

create or replace function private.admin_customers(p_search text, p_status text, p_limit int, p_offset int)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_search text := lower(trim(coalesce(p_search, '')));
  v_status text := nullif(p_status, '');
  v_result jsonb;
begin
  perform private.require_admin();
  with found as materialized (
    select * from private.customers c where v_search = '' or strpos(c.email, v_search) > 0
  ), matching as (
    select * from found where v_status is null or status = v_status
  ), page as (
    select email, status, access_until, access_ended_at, suspended_at, last_activity, customer_since, renews_at, ending from matching
    order by last_activity desc nulls last, email
    limit least(greatest(coalesce(p_limit, 50), 1), 200) offset greatest(coalesce(p_offset, 0), 0)
  )
  select jsonb_build_object(
    'counts', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from found group by status) x),
    'total', (select count(*) from matching),
    'rows', (select coalesce(jsonb_agg(to_jsonb(page) order by last_activity desc nulls last, email), '[]') from page))
  into v_result;
  return v_result;
end;
$$;

create or replace function private.admin_customer(p_email text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_email text := lower(trim(p_email));
  v_result jsonb;
begin
  perform private.require_admin();
  select to_jsonb(c) || jsonb_build_object(
    'last_sign_in_at', (select max(u.last_sign_in_at) from auth.users u where lower(u.email) = v_email),
    'paid', (
      select coalesce(jsonb_agg(to_jsonb(x)), '[]') from (
        select m.currency, sum(m.amount) as amount from (
          -- A subscription's row keeps one amount at most, so add up its invoices instead.
          select p.currency, p.amount from public.purchases p
          where p.email = v_email and p.livemode and p.status in ('active', 'past_due', 'canceled')
            and not exists (select 1 from private.subscription_payments s where s.subscription_id = p.subscription_id)
          union all
          select s.currency, s.amount from private.subscription_payments s join public.purchases p using (subscription_id)
          where p.email = v_email and p.livemode and p.status in ('active', 'past_due', 'canceled')) m
        where m.amount is not null group by m.currency order by 2 desc) x),
    -- Set when a subscription began before Stripe was connected here: earlier payments aren't known.
    'paid_since', (
      select min(p.created_at) from public.purchases p
      where p.email = v_email and p.livemode and exists (
        select 1 from public.purchases q join private.subscriptions s using (subscription_id)
        where q.email = v_email and q.livemode and s.started_at < q.created_at - interval '1 day')),
    'timeline', (
      select coalesce(jsonb_agg(to_jsonb(a) order by a.at desc, a.kind), '[]')
      from (select * from private.activity where email = v_email order by at desc, kind limit 200) a),
    'purchases', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'products', case when cardinality(p.product_names) > 0 then p.product_names else p.product_ids end,
        'kind', p.kind, 'status', p.status, 'amount', p.amount, 'currency', p.currency,
        'livemode', p.livemode, 'created_at', p.created_at) order by p.created_at desc), '[]')
      from public.purchases p where p.email = v_email),
    'history', (
      select coalesce(jsonb_agg(jsonb_build_object(
        'at', l.at, 'admin', l.admin_email, 'action', l.action, 'note', l.note) order by l.at desc, l.id desc), '[]')
      from private.admin_actions l where l.customer_email = v_email))
  into v_result
  from private.customers c where c.email = v_email;
  return v_result;                                   -- null when there is no such customer
end;
$$;
