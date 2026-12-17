# AndrewAI login proof of concept

Proves ChatGPT can sign a customer in through Supabase (OAuth 2.1 server + email code)
and that the MCP server answers only customers marked as having access.

## Pieces
- `supabase/functions/mcp/index.ts` – MCP server, deployed as Edge Function `mcp`
  (verify_jwt off; it verifies tokens itself via JWKS, iss, aud=authenticated, client_id).
  URL: https://dnkucyqrymjhmxcccvyg.supabase.co/functions/v1/mcp
- `supabase/migrations/...sql` – `entitlements` (email, has_access), the knowledge base
  (`kb_sources`, `kb_chunks`, `search_knowledge()`) and the old placeholder `documents` table. All RLS on, server-only.
- `supabase/functions/kb-ingest/index.ts` – one-off loader used to import the knowledge base (deleted from
  Supabase after use; redeploy with a fresh token to re-import).
- `tools/chunk.py` – turns Andrew's 20 reference files (extracted to text) into the chunk bundle that kb-ingest loads.
- `docs/` – static login + consent page (GitHub Pages, served from /docs on main). Lives at `<site>/oauth/consent`.

## Access switch (SQL editor)
    insert into public.entitlements (email, has_access) values ('someone@example.com', true)
      on conflict (email) do update set has_access = excluded.has_access, updated_at = now();
    update public.entitlements set has_access = false, updated_at = now() where email = 'someone@example.com';

## Knowledge base
Andrew's 20 reference files from the migrated GPT plugin (books, trainings, event and Q&A transcripts),
split into ~1,300 passages of ~260 words with a little overlap. Each passage keeps its source title and
a page ("p. 12") or timestamp ("at 14:05"). Search is hybrid: Postgres full-text ranking plus gte-small
embeddings (built into Edge Functions), merged with reciprocal rank fusion. The tool returns the top 6.

Tiers: `kb_sources.tier` is NULL (= every paid tier) for now. Once products map to tiers, set it per file
and pass the caller's tiers as `allowed_tiers` in `searchKnowledge()`.

Rebuilding: extract text (pdftotext for PDFs, python-docx for the .docx, .txt as is) into one folder,
run `python3 tools/chunk.py <text-folder> chunks.json`, then POST `{"action":"load","bundle":...}` and
repeated `{"action":"embed","batch":3}` to kb-ingest. The knowledge files themselves are never committed
(this repo is public).
