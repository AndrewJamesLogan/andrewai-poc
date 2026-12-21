-- Login site support + security advisor fixes.

-- 1. Lets the sign-in page tell a signed-in buyer whether their email has an active
--    membership, so someone who signs in with the wrong email finds out before connecting.
--    Reads only the caller's own row (email from their verified Supabase session token),
--    returns a single true/false, and is callable only by signed-in users.
create or replace function public.my_access()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select coalesce(
    (select e.has_access from public.entitlements e
      where e.email = lower((select auth.jwt()) ->> 'email')),
    false);
$$;
revoke execute on function public.my_access() from public, anon;
grant execute on function public.my_access() to authenticated;

-- 2. Supabase's auto-enable-RLS event trigger function was callable over the REST API.
--    It only runs as an event trigger, so nobody needs to call it directly.
revoke execute on function public.rls_auto_enable() from public, anon, authenticated;
