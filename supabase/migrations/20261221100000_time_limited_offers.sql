-- Monthly offers sold through ClickFunnels (e.g. VIP mentorship) are billed by ClickFunnels,
-- so Stripe never reports a cancellation. Such an offer unlocks access for access_days after
-- each payment; every renewal payment is a new purchase that extends it. access_days null = lifetime.
-- Applied to project dnkucyqrymjhmxcccvyg on 2026-12-21 as "time_limited_offers".
alter table public.offers add column access_days int check (access_days > 0);
alter table public.entitlements add column access_until timestamptz;  -- null = no end date
comment on column public.entitlements.access_until is 'When purchase access lapses; null means lifetime (or no purchase access).';

update public.offers set label = 'Andrew AI lifetime (ClickFunnels)' where match_type = 'product_name' and match_value = 'andrew ai';

create or replace function public.refresh_entitlement(p_email text)
returns void
language plpgsql security invoker set search_path = ''
as $$
declare
  v_email text := lower(trim(p_email));
  v_tier text;
  v_until timestamptz;
begin
  with grants as (
    select t.name as tier, t.rank,
           case when o.access_days is null then 'infinity'::timestamptz
                else p.created_at + make_interval(days => o.access_days) end as until
    from public.purchases p
    join public.offers o on o.active and (
         (o.match_type = 'price' and o.match_value = any (p.price_ids))
      or (o.match_type = 'product' and o.match_value = any (p.product_ids))
      or (o.match_type = 'product_name' and lower(o.match_value) = any (p.product_names)))
    join public.tiers t on t.name = o.tier
    where p.email = v_email and p.status in ('active', 'past_due')
  ), live as (select * from grants where until > now())
  select (select tier from live order by rank desc limit 1),
         (select nullif(max(until), 'infinity') from live)
  into v_tier, v_until;

  insert into public.entitlements as e (email, has_access, purchase_access, tier, access_until, note, updated_at)
  values (v_email, v_tier is not null, v_tier is not null, v_tier, v_until, 'stripe', now())
  on conflict (email) do update
    set purchase_access = excluded.purchase_access,
        tier = excluded.tier,
        access_until = excluded.access_until,
        has_access = e.manual_access or excluded.purchase_access,
        updated_at = now();
end;
$$;
revoke execute on function public.refresh_entitlement(text) from public, anon, authenticated;
grant execute on function public.refresh_entitlement(text) to service_role;

-- Re-check everyone hourly so lapsed monthly access switches off without a Stripe event.
create extension if not exists pg_cron;
select cron.schedule('refresh-entitlements-hourly', '7 * * * *', 'select public.refresh_all_entitlements()');
select public.refresh_all_entitlements();
