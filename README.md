# AndrewAI login proof of concept

Proves ChatGPT can sign a customer in through Supabase (OAuth 2.1 server + email code)
and that the MCP server answers only customers marked as having access.

## Pieces
- `supabase/functions/mcp/index.ts` – MCP server, deployed as Edge Function `mcp`
  (verify_jwt off; it verifies tokens itself via JWKS, iss, aud=authenticated, client_id).
  URL: https://dnkucyqrymjhmxcccvyg.supabase.co/functions/v1/mcp
- `supabase/migrations/...sql` – `entitlements` (email, has_access) and `documents` tables (RLS on, server-only).
- `docs/` – static login + consent page (GitHub Pages, served from /docs on main). Lives at `<site>/oauth/consent`.

## Access switch (SQL editor)
    insert into public.entitlements (email, has_access) values ('someone@example.com', true)
      on conflict (email) do update set has_access = excluded.has_access, updated_at = now();
    update public.entitlements set has_access = false, updated_at = now() where email = 'someone@example.com';

## Sample content
Placeholder "Lantern Pricing Ladder" playbook in `public.documents` (not client material).
Good test question: "What does the Flame programme cost and how long is it?" → 497 dollars, 8 weeks.
