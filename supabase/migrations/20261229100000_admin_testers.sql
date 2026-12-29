-- Admin dashboard, part 4: testers. Everything a tester pays counts as a test payment, so it stays out of
-- the numbers, the chart and the paid total, and is labelled "Test" in the feed. It keeps working for later
-- renewals, because it goes by email. This doesn't touch access: give a tester free access separately.
create table private.testers (
  email text primary key check (email = lower(trim(email))),
  note text,
  added_at timestamptz not null default now()
);
alter table private.testers enable row level security;
revoke all on private.testers from public, anon, authenticated;

create or replace view private.paid_access with (security_invoker = true) as
select p.id, p.email, p.livemode and t.email is null as livemode, p.created_at,
  p.kind = 'one_time' and bool_or(o.access_days is null) as lifetime,
  p.kind, p.status, p.current_period_end,
  coalesce(s.started_at, p.created_at) as started_at,   -- when they joined, not when we first heard of it
  coalesce(s.ending, false) as ending
from public.purchases p
join public.offers o on (o.match_type = 'price' and o.match_value = any (p.price_ids))
  or (o.match_type = 'product' and o.match_value = any (p.product_ids))
  or (o.match_type = 'product_name' and lower(o.match_value) = any (p.product_names))
left join private.subscriptions s on s.subscription_id = p.subscription_id
left join private.testers t on t.email = p.email
where p.status not in ('pending', 'failed')
group by p.id, s.started_at, s.ending, t.email;

create or replace view private.activity with (security_invoker = true) as
with paid as materialized (
  select * from private.subscription_payments
), subs as materialized (
  select s.*, (select array[i.product] from paid i where i.subscription_id = s.subscription_id and i.product is not null order by i.at desc limit 1) as products,
    (select i.amount from paid i where i.subscription_id = s.subscription_id and i.reason = 'subscription_create' limit 1) as amount,
    exists (select 1 from paid i where i.subscription_id = s.subscription_id) as has_payments
  from private.subscriptions s
), bought as (
  select p.id, p.email, p.status, p.currency, p.livemode and t.email is null as livemode, p.last_event_at, p.subscription_id,
    coalesce(s.started_at, p.created_at) as created_at,
    -- A subscription that began before Stripe was connected here has no known first amount.
    case when s.has_payments then s.amount else p.amount end as amount,
    case when cardinality(p.product_names) > 0 then p.product_names else coalesce(s.products, p.product_ids) end as products,
    p.kind = 'one_time'
      and row_number() over (partition by p.email, p.product_names, p.product_ids order by p.created_at, p.id) > 1
      and exists (select 1 from private.paid_access a where a.id = p.id and not a.lifetime) as renewal
  from public.purchases p left join subs s on s.subscription_id = p.subscription_id
  left join private.testers t on t.email = p.email where p.status <> 'pending'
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

create or replace function private.admin_customer(p_email text)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_email text := lower(trim(p_email));
  v_result jsonb;
  v_tester boolean;
begin
  perform private.require_admin();
  v_tester := exists (select 1 from private.testers t where t.email = v_email);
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
        where m.amount is not null and not v_tester group by m.currency order by 2 desc) x),
    -- Set when a subscription began before Stripe was connected here: earlier payments aren't known.
    'paid_since', (
      select min(p.created_at) from public.purchases p
      where p.email = v_email and p.livemode and not v_tester and exists (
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
