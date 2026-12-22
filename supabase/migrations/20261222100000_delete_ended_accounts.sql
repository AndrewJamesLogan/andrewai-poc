-- The privacy policy says sign-in accounts are deleted 14 days after access ends (or after the
-- last sign-in, if later). Purchases stay, as tax records. Accounts that never had access are
-- treated the same way, counted from their last sign-in.

-- When access was last switched off. Kept by trigger because refresh_all_entitlements()
-- touches updated_at every hour.
alter table public.entitlements add column access_ended_at timestamptz;
comment on column public.entitlements.access_ended_at is 'When has_access last turned off; null while access is on or if it never was.';
update public.entitlements set access_ended_at = now() where not has_access;

create or replace function public.track_access_ended()
returns trigger
language plpgsql security invoker set search_path = ''
as $$
begin
  if new.has_access then
    new.access_ended_at := null;
  elsif old.has_access then
    new.access_ended_at := now();
  end if;
  return new;
end;
$$;
revoke execute on function public.track_access_ended() from public, anon, authenticated;

create trigger entitlements_track_access_ended
  before update on public.entitlements
  for each row execute function public.track_access_ended();

create or replace function public.delete_ended_accounts()
returns integer
language plpgsql security invoker set search_path = ''
as $$
declare
  v_deleted integer;
begin
  -- Sessions, identities and app approvals go with the user (on delete cascade).
  delete from auth.users u
  where not exists (
      select 1 from public.entitlements e where e.email = lower(u.email) and e.has_access)
    and greatest(
      u.created_at,
      u.last_sign_in_at,
      (select e.access_ended_at from public.entitlements e where e.email = lower(u.email))
    ) < now() - interval '14 days';
  get diagnostics v_deleted = row_count;

  -- Access rows with no purchase behind them (hand-granted access) hold nothing we must keep.
  delete from public.entitlements e
  where not e.has_access
    and e.access_ended_at < now() - interval '14 days'
    and not exists (select 1 from public.purchases p where p.email = e.email);
  return v_deleted;
end;
$$;
revoke execute on function public.delete_ended_accounts() from public, anon, authenticated;

select cron.schedule('delete-ended-accounts-daily', '23 3 * * *', 'select public.delete_ended_accounts()');
