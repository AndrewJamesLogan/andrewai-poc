-- ClickFunnels sends bare PaymentIntents (no Stripe price or product), naming the product only in
-- metadata.products (e.g. "Andrew AI"). Record that name and let offers match on it.
-- Applied to project dnkucyqrymjhmxcccvyg on 2026-12-21 as "clickfunnels_product_names".
alter table public.purchases add column product_names text[] not null default '{}';
alter table public.offers drop constraint offers_match_type_check;
alter table public.offers add constraint offers_match_type_check check (match_type in ('price', 'product', 'product_name'));

-- Backfill purchases already recorded from ClickFunnels payments.
update public.purchases p set product_names = array[lower(trim(e.payload->'data'->'object'->'metadata'->>'products'))]
from public.stripe_events e
where e.type = 'payment_intent.succeeded' and e.payload->'data'->'object'->>'id' = p.payment_intent_id
  and coalesce(e.payload->'data'->'object'->'metadata'->>'products', '') <> '';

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
    or (o.match_type = 'product' and o.match_value = any (p.product_ids))
    or (o.match_type = 'product_name' and lower(o.match_value) = any (p.product_names)))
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

-- Fill product_names on every new purchase from the Stripe event that created it.
create or replace function public.purchases_fill_product_names()
returns trigger
language plpgsql security invoker set search_path = ''
as $$
declare v_name text;
begin
  if cardinality(new.product_names) = 0 and new.last_event_id is not null then
    select nullif(lower(trim(e.payload->'data'->'object'->'metadata'->>'products')), '') into v_name
    from public.stripe_events e where e.id = new.last_event_id;
    if v_name is not null then new.product_names := array[v_name]; end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.purchases_fill_product_names() from public, anon, authenticated;
create trigger purchases_fill_product_names before insert on public.purchases
  for each row execute function public.purchases_fill_product_names();

-- Map the AndrewAI product as sold through ClickFunnels (seen in the 2026-12-21 test purchase).
insert into public.offers (match_type, match_value, tier, label) values ('product_name', 'andrew ai', 'standard', 'Andrew AI (ClickFunnels)');
select public.refresh_all_entitlements();
