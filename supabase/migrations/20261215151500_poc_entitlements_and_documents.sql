-- Applied to project dnkucyqrymjhmxcccvyg on 2026-12-15 as "poc_entitlements_and_documents".
create table public.entitlements (
  email text primary key check (email = lower(email)),
  has_access boolean not null default false,
  note text,
  updated_at timestamptz not null default now()
);
alter table public.entitlements enable row level security;
revoke all on public.entitlements from anon, authenticated;

create table public.documents (
  id bigint generated always as identity primary key,
  title text not null,
  section text,
  content text not null,
  fts tsvector generated always as (to_tsvector('english', coalesce(title,'') || ' ' || coalesce(section,'') || ' ' || content)) stored
);
create index documents_fts_idx on public.documents using gin (fts);
alter table public.documents enable row level security;
revoke all on public.documents from anon, authenticated;

create or replace function public.search_documents(q text, max_results int default 3)
returns table (title text, section text, content text, rank real)
language sql stable security invoker set search_path = ''
as $$
  select d.title, d.section, d.content, ts_rank(d.fts, websearch_to_tsquery('english', q)) as rank
  from public.documents d
  where d.fts @@ websearch_to_tsquery('english', q)
     or d.fts @@ to_tsquery('english', array_to_string(array(select lexeme from unnest(to_tsvector('english', q))), ' | '))
  order by rank desc
  limit greatest(1, least(max_results, 5));
$$;
revoke execute on function public.search_documents(text, int) from public, anon, authenticated;
grant execute on function public.search_documents(text, int) to service_role;
