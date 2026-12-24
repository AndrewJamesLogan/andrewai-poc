-- Admin dashboard, part 2: overview numbers, growth, an activity feed and a customer timeline.
-- Read-only: adds nothing to what an admin can change, and touches no table or trigger that the
-- mcp or stripe-webhook functions use. Same gate as before (private.require_admin()).
--
-- "New customers" are people whose first live payment for something that includes AndrewAI falls in
-- the period, counted once each, including anyone refunded later. Test payments never count there;
-- in the feed they are labelled instead.

-- What each payment unlocks. lifetime wins when a payment matches several offers.
create view private.paid_access with (security_invoker = true) as
select p.id, p.email, p.livemode, p.created_at, bool_or(o.access_days is null) as lifetime
from public.purchases p
join public.offers o on (o.match_type = 'price' and o.match_value = any (p.price_ids))
  or (o.match_type = 'product' and o.match_value = any (p.product_ids))
  or (o.match_type = 'product_name' and lower(o.match_value) = any (p.product_names))
where p.status not in ('pending', 'failed')
group by p.id;
revoke all on private.paid_access from public, anon, authenticated;

-- Same view as before with customer_since added at the end.
create or replace view private.customers with (security_invoker = true) as
select e.email,
  case
    when e.suspended_at is not null then 'suspended'
    when e.has_access and e.purchase_access and e.access_until is null then 'lifetime'
    when e.has_access and e.manual_access then 'free'  -- before monthly: it won't lapse
    when e.has_access then 'monthly'
    when e.access_ended_at is not null then 'ended'
    else 'none'                                      -- bought something that doesn't include AndrewAI
  end as status,
  e.has_access, e.manual_access, e.purchase_access, e.access_until, e.access_ended_at, e.suspended_at, e.note,
  greatest(
    (select max(p.created_at) from public.purchases p where p.email = e.email),
    (select max(l.at) from private.admin_actions l where l.customer_email = e.email)
  ) as last_activity,
  least(
    (select min(p.created_at) from public.purchases p where p.email = e.email),
    (select min(l.at) from private.admin_actions l where l.customer_email = e.email)
  ) as customer_since
from public.entitlements e;

-- Everything that has happened, one row each. Built from what is already stored, so it needs no
-- triggers and covers the past. A payment keeps only its latest state (e.g. refunded).
create view private.activity with (security_invoker = true) as
with bought as (
  select p.*, case when cardinality(p.product_names) > 0 then p.product_names else p.product_ids end as products,
    row_number() over (partition by p.email, p.product_names, p.product_ids order by p.created_at, p.id) > 1
      and exists (select 1 from private.paid_access a where a.id = p.id and not a.lifetime) as renewal
  from public.purchases p where p.status <> 'pending'
)
select created_at as at, email, case when renewal then 'renewal' else 'purchase' end as kind,
  products, amount, currency, not livemode as test, null::text as actor, null::text as note
from bought where status <> 'failed'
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
revoke all on private.activity from public, anon, authenticated;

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
    select distinct on (email) email, lifetime, (created_at at time zone v_tz)::date as day
    from private.paid_access where livemode order by email, created_at, id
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
  ), people as materialized (select status, has_access, access_until, access_ended_at from private.customers)
  select jsonb_build_object(
    'active', (select count(*) from people where has_access),
    'active_by', (select coalesce(jsonb_object_agg(status, n), '{}') from (select status, count(*) n from people where has_access group by status) x),
    'new_this_month', (select lifetime + monthly from months order by start desc limit 1),
    'new_last_month', (select lifetime + monthly from months order by start desc offset 1 limit 1),
    -- Monthly offers unlock 35 days: a month plus about 5 days' grace. So the next payment falls due
    -- 5 days before access lapses. Members already in those 5 days (payment late) are included.
    'renewals_due', (select count(*) from people where status = 'monthly' and access_until < now() + interval '12 days'),
    'lost', (select count(*) from people where not has_access and access_ended_at > now() - interval '30 days'),
    'months', (select jsonb_agg(to_jsonb(months) order by start) from months),
    'days', (select jsonb_agg(to_jsonb(days) order by start) from days))
  into v_result;
  return v_result;
end;
$$;

create or replace function private.admin_activity(p_limit int)
returns jsonb
language plpgsql stable security definer set search_path = ''
as $$
begin
  perform private.require_admin();
  return (select coalesce(jsonb_agg(to_jsonb(a) order by a.at desc, a.email, a.kind), '[]')
    from (select * from private.activity order by at desc, email, kind limit least(greatest(coalesce(p_limit, 8), 1), 200)) a);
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
    select email, status, access_until, access_ended_at, suspended_at, last_activity, customer_since from matching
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

-- Keeps 'purchases' and 'history' so the page published before this one still works.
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
        select p.currency, sum(p.amount) as amount from public.purchases p
        where p.email = v_email and p.livemode and p.status in ('active', 'past_due', 'canceled') and p.amount is not null
        group by p.currency order by 2 desc) x),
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

create or replace function public.admin_overview(p_tz text default 'UTC')
returns jsonb language sql stable security invoker set search_path = ''
as $$ select private.admin_overview(p_tz) $$;

create or replace function public.admin_activity(p_limit int default 8)
returns jsonb language sql stable security invoker set search_path = ''
as $$ select private.admin_activity(p_limit) $$;

revoke execute on function private.admin_overview(text), private.admin_activity(int), public.admin_overview(text), public.admin_activity(int)
  from public, anon, authenticated;
grant execute on function private.admin_overview(text), private.admin_activity(int), public.admin_overview(text), public.admin_activity(int)
  to authenticated;
