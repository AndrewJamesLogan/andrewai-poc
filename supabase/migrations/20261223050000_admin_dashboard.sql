-- Admin dashboard (docs/admin/): who may use it, a suspend switch, and an action history.
--
-- Who is an admin is decided here, on the server, on every call. The page itself is public and
-- holds no data. Admin emails are personal data and this repo is public, so add them by hand:
--   insert into private.admins (email) values ('someone@example.com');
--
-- Layout: the real functions live in the private schema (not reachable over the API) and start
-- with private.require_admin(). The public.admin_* functions are thin wrappers the page calls.

create schema if not exists private;
revoke all on schema private from public, anon;
grant usage on schema private to authenticated;

create table private.admins (
  email text primary key check (email = lower(trim(email))),
  added_at timestamptz not null default now()
);

create table private.admin_actions (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  admin_email text not null,
  customer_email text not null,
  action text not null check (action in ('grant', 'remove_grant', 'suspend', 'restore')),
  note text
);
create index admin_actions_customer_idx on private.admin_actions (customer_email, at desc);

alter table private.admins enable row level security;
alter table private.admin_actions enable row level security;
revoke all on private.admins, private.admin_actions from public, anon, authenticated;

-- 1. Suspension. Beats both paid and hand-given access, and survives renewals and the hourly
--    refresh, because the trigger applies it to every write. The MCP server and the sign-in page
--    keep reading has_access and need no change.
alter table public.entitlements add column suspended_at timestamptz;
comment on column public.entitlements.suspended_at is 'Set by an admin to block access whatever was paid; null = not suspended.';

create or replace function private.apply_suspension()
returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  if new.suspended_at is not null then new.has_access := false; end if;
  return new;
end;
$$;
revoke execute on function private.apply_suspension() from public, anon, authenticated;
-- Triggers run in name order: this must sort before entitlements_track_access_ended, so that
-- access_ended_at sees the final has_access.
create trigger entitlements_apply_suspension
  before insert or update on public.entitlements
  for each row execute function private.apply_suspension();

-- When the daily clean-up deletes someone who never bought, their history goes too
-- (the privacy policy only keeps purchase records).
create or replace function private.forget_admin_actions()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  delete from private.admin_actions where customer_email = old.email;
  return null;
end;
$$;
revoke execute on function private.forget_admin_actions() from public, anon, authenticated;
create trigger entitlements_forget_admin_actions
  after delete on public.entitlements
  for each row execute function private.forget_admin_actions();

-- 2. The gate. Returns the admin's email or raises 42501 (HTTP 403).
create or replace function private.require_admin()
returns text
language plpgsql stable security definer set search_path = ''
as $$
declare
  v_claims jsonb := auth.jwt();
  v_email text;
begin
  -- Tokens handed to ChatGPT and other connected apps carry client_id. Those apps may ask
  -- AndrewAI questions for an admin; they must never manage customers.
  if v_claims is null or v_claims ? 'client_id' then
    raise exception 'not an admin' using errcode = '42501';
  end if;

  -- Check the live account and session, not just the token, so signing out, deleting or
  -- banning an account, or changing its email, takes effect at once.
  select a.email into v_email
  from auth.users u
  join auth.sessions s on s.user_id = u.id and s.id::text = v_claims ->> 'session_id'
  join private.admins a on a.email = lower(u.email)
  where u.id = auth.uid()
    and u.email_confirmed_at is not null
    and (u.banned_until is null or u.banned_until < now())
    and (s.not_after is null or s.not_after > now());

  if v_email is null then
    raise exception 'not an admin' using errcode = '42501';
  end if;
  return v_email;
end;
$$;

-- 3. One row per customer, with the single status the dashboard shows.
create view private.customers with (security_invoker = true) as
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
  ) as last_activity
from public.entitlements e;
revoke all on private.customers from public, anon, authenticated;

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
    select email, status, access_until, access_ended_at, suspended_at, last_activity from matching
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

-- 4. The four changes an admin can make. Each is recorded with who made it.
create or replace function private.admin_set_access(p_email text, p_action text, p_note text)
returns jsonb
language plpgsql volatile security definer set search_path = ''
as $$
declare
  v_admin text := private.require_admin();
  v_email text := lower(trim(coalesce(p_email, '')));
  v_note text := nullif(left(trim(coalesce(p_note, '')), 500), '');
  v_row public.entitlements%rowtype;
begin
  if p_action is null or p_action not in ('grant', 'remove_grant', 'suspend', 'restore') then
    raise exception 'unknown action' using errcode = '22023';
  end if;
  if length(v_email) > 254 or v_email !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' then
    raise exception 'invalid email' using errcode = '22023';
  end if;

  if p_action = 'grant' then
    insert into public.entitlements (email) values (v_email) on conflict (email) do nothing;
  end if;
  select * into v_row from public.entitlements where email = v_email for update;
  if not found then raise exception 'no such customer' using errcode = 'P0002'; end if;

  -- A second click, or two admins at once, changes nothing and logs nothing.
  if (p_action = 'grant' and v_row.manual_access) or (p_action = 'remove_grant' and not v_row.manual_access)
     or (p_action = 'suspend' and v_row.suspended_at is not null) or (p_action = 'restore' and v_row.suspended_at is null) then
    return private.admin_customer(v_email);
  end if;
  if p_action = 'grant' and v_row.suspended_at is not null then
    raise exception 'suspended customer: restore access first' using errcode = '55000';
  end if;

  update public.entitlements set
    manual_access = case p_action when 'grant' then true when 'remove_grant' then false else manual_access end,
    suspended_at = case p_action when 'suspend' then now() when 'restore' then null else suspended_at end,
    updated_at = now()
  where email = v_email
  returning * into v_row;
  -- has_access follows from the switches (the trigger keeps it off while suspended).
  update public.entitlements set has_access = manual_access or purchase_access where email = v_email;

  insert into private.admin_actions (admin_email, customer_email, action, note) values (v_admin, v_email, p_action, v_note);
  return private.admin_customer(v_email);
end;
$$;

-- 5. What the page can call.
create or replace function public.admin_customers(p_search text default '', p_status text default '', p_limit int default 50, p_offset int default 0)
returns jsonb language sql stable security invoker set search_path = ''
as $$ select private.admin_customers(p_search, p_status, p_limit, p_offset) $$;

create or replace function public.admin_customer(p_email text)
returns jsonb language sql stable security invoker set search_path = ''
as $$ select private.admin_customer(p_email) $$;

create or replace function public.admin_set_access(p_email text, p_action text, p_note text default null)
returns jsonb language sql volatile security invoker set search_path = ''
as $$ select private.admin_set_access(p_email, p_action, p_note) $$;

revoke execute on function
  private.require_admin(), private.admin_customers(text, text, int, int), private.admin_customer(text), private.admin_set_access(text, text, text),
  public.admin_customers(text, text, int, int), public.admin_customer(text), public.admin_set_access(text, text, text)
  from public, anon, authenticated;
grant execute on function
  private.admin_customers(text, text, int, int), private.admin_customer(text), private.admin_set_access(text, text, text),
  public.admin_customers(text, text, int, int), public.admin_customer(text), public.admin_set_access(text, text, text)
  to authenticated;
