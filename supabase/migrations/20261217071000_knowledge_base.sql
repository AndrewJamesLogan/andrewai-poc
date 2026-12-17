-- AndrewAI knowledge base: Andrew's 20 reference files, split into searchable chunks.
-- Server-only: RLS on and no grants to anon/authenticated. Only the mcp Edge Function
-- (service role) reads it, after it has checked the caller's entitlement.
create extension if not exists vector with schema extensions;

create table public.kb_sources (
  id bigint generated always as identity primary key,
  source_key text not null unique,          -- stable id derived from the file name
  title text not null,
  filename text not null,
  kind text not null check (kind in ('pdf', 'transcript', 'document')),
  word_count int not null default 0,
  chunk_count int not null default 0,
  -- Access tier this file belongs to. NULL = included in every paid tier.
  -- Filled in once the client's product -> tier mapping is known.
  tier text,
  created_at timestamptz not null default now()
);
alter table public.kb_sources enable row level security;
revoke all on public.kb_sources from anon, authenticated;

create table public.kb_chunks (
  id bigint generated always as identity primary key,
  source_id bigint not null references public.kb_sources (id) on delete cascade,
  chunk_index int not null,
  location text,                              -- "p. 12", "pp. 12-13" or "at 14:05"
  content text not null,
  fts tsvector generated always as (to_tsvector('english', content)) stored,
  embedding extensions.vector(384),           -- gte-small, normalized
  unique (source_id, chunk_index)
);
create index kb_chunks_fts_idx on public.kb_chunks using gin (fts);
create index kb_chunks_embedding_idx on public.kb_chunks using hnsw (embedding extensions.vector_ip_ops);
alter table public.kb_chunks enable row level security;
revoke all on public.kb_chunks from anon, authenticated;

-- Hybrid search: keyword ranking + meaning (embedding) ranking, merged with
-- reciprocal rank fusion. allowed_tiers NULL means "no tier filter".
create or replace function public.search_knowledge(
  query_text text,
  query_embedding extensions.vector(384),
  match_count int default 6,
  allowed_tiers text[] default null,
  full_text_weight float default 1,
  semantic_weight float default 1,
  rrf_k int default 50
)
returns table (chunk_id bigint, title text, location text, kind text, content text, score float)
language sql stable security invoker set search_path = ''
as $$
  with visible as (
    select c.id, c.fts, c.embedding
    from public.kb_chunks c
    join public.kb_sources s on s.id = c.source_id
    where allowed_tiers is null or s.tier is null or s.tier = any (allowed_tiers)
  ),
  q as (
    select to_tsquery('english', array_to_string(array(
      select quote_literal(lexeme) from unnest(to_tsvector('english', query_text))), ' | ')) as tsq
  ),
  full_text as (
    select v.id, row_number() over (order by ts_rank_cd(v.fts, q.tsq) desc) as rank_ix
    from visible v, q
    where v.fts @@ q.tsq
    order by rank_ix
    limit least(match_count, 20) * 4
  ),
  semantic as (
    select v.id, row_number() over (order by v.embedding operator(extensions.<#>) query_embedding) as rank_ix
    from visible v
    where query_embedding is not null and v.embedding is not null
    order by rank_ix
    limit least(match_count, 20) * 4
  )
  select c.id, s.title, c.location, s.kind, c.content,
    coalesce(1.0 / (rrf_k + ft.rank_ix), 0.0) * full_text_weight +
    coalesce(1.0 / (rrf_k + se.rank_ix), 0.0) * semantic_weight as score
  from full_text ft
  full outer join semantic se on ft.id = se.id
  join public.kb_chunks c on c.id = coalesce(ft.id, se.id)
  join public.kb_sources s on s.id = c.source_id
  order by score desc
  limit least(match_count, 20);
$$;
revoke execute on function public.search_knowledge(text, extensions.vector, int, text[], float, float, int) from public, anon, authenticated;
grant execute on function public.search_knowledge(text, extensions.vector, int, text[], float, float, int) to service_role;
