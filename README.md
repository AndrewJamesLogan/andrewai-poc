# AndrewAI login proof of concept

Proves ChatGPT can sign a customer in through Supabase (OAuth 2.1 server + email code)
and that the MCP server answers only customers marked as having access.

## Pieces
- `supabase/functions/mcp/index.ts` – MCP server, deployed as Edge Function `mcp`
  (verify_jwt off; it verifies tokens itself via JWKS, iss, aud=authenticated, client_id).
  URL: https://dnkucyqrymjhmxcccvyg.supabase.co/functions/v1/mcp
- `supabase/migrations/...sql` – `entitlements` (email, has_access) and `documents` tables (RLS on, server-only).
- `docs/` – the sign-in site (GitHub Pages, served from /docs on main). Everything in it is public.
  - `oauth/consent/` – sign in by email, then the Allow screen. Supabase's OAuth server sends ChatGPT here.
  - `reset/` – demo helper: clears saved approvals and signs the browser out.
  - `assets/config.js` – the one file to edit for sign-in method (`link` / `code`), email sender name and footer links.
  - `assets/supabase-2.120.1.js` – supabase-js bundled locally (no CDN at runtime). Rebuild with
    `npx esbuild` from `@supabase/supabase-js` when upgrading, and update the import in `assets/ui.js`.
  - Pages carry a Content-Security-Policy meta tag naming the Supabase URL; update it if the Supabase URL changes.
- `guides/` – domain + email sender setup, and the launch security review.

## Access switch (SQL editor)
    insert into public.entitlements (email, has_access) values ('someone@example.com', true)
      on conflict (email) do update set has_access = excluded.has_access, updated_at = now();
    update public.entitlements set has_access = false, updated_at = now() where email = 'someone@example.com';

## Sample content
Placeholder "Lantern Pricing Ladder" playbook in `public.documents` (not client material).
Good test question: "What does the Flame programme cost and how long is it?" → 497 dollars, 8 weeks.
