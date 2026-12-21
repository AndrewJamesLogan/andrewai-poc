# Launch security review, 17 Dec 2026

Scope: Stripe webhook (PR #1), knowledge search MCP server (PR #2), sign-in site, Supabase project settings.

## Fixed

| Where | Issue | Fix | Live? |
|---|---|---|---|
| Stripe webhook | A non-numeric `t=` in the Stripe-Signature header skipped the 5-minute replay check (`NaN > 300` is false). Signatures still had to match, so not exploitable alone. | Timestamp must be an integer; test added. | Yes, stripe-webhook v2 |
| MCP server | A deleted or banned user kept access until their token expired (up to 1 hour). | Every tool call re-checks the account: exists, not banned, email confirmed, same email as the token. | Yes, mcp v3 |
| MCP server | Unbounded request size, batch size and question length. | 64 KB body, 10 messages per batch, 2,000-character question. | Yes |
| MCP server | Internal database error text was returned to the client. | Generic message to the client; detail goes to the logs. | Yes |
| kb-ingest function | One-off loader was still deployed with its ingest token. | Replaced with a stub that returns 410. **Delete it in the dashboard** (Edge Functions → kb-ingest → Delete). | Yes |
| Database | `rls_auto_enable()` (Supabase's auto-RLS trigger function) was callable over the REST API by anyone. | Execute revoked from anon/authenticated. | Yes |
| Sign-in page | Could be framed by another site (clickjacking the Allow button); loaded supabase-js from a CDN at runtime. | Refuses to run in a frame; strict Content-Security-Policy; supabase-js 2.120.1 bundled into the site. | After the PR merges |
| Sign-in page | Anyone can register an OAuth app named "ChatGPT" and send a buyer a link to approve it. | Allow screen shows where the buyer will be sent and warns when it isn't chatgpt.com / claude.ai. | After the PR merges |

## Checked and fine

- All 9 public tables have RLS on and no grants to anon/authenticated; all functions except `my_access()` are server-only.
- `kb-import` storage bucket is private and empty.
- Email/password sign-ups require email confirmation; anonymous sign-in is off.
- Stripe signature check uses a constant-time compare and supports test + live secrets.
- MCP server verifies token signature (JWKS), issuer, audience, expiry and that it was issued to an OAuth client.

## Do before launch

1. **Remove the Stripe test-mode secret** from `STRIPE_WEBHOOK_SECRETS` once testing ends. While it's there, a test-mode purchase (card 4242…) grants real access, so a ClickFunnels page left in test mode would give AndrewAI away free.
2. Delete the `kb-ingest` Edge Function.
3. Set up custom SMTP (see `domain-and-email-setup.md`); the default sender can't email real buyers.
4. Delete the "PoC self-test" OAuth client (redirects to example.com) in Authentication → OAuth Apps.
5. Leaked-password protection (advisor warning) only matters for password sign-in, which AndrewAI doesn't use. Turning it on is harmless.

## New in this change

`public.my_access()` returns true/false for the signed-in caller's own email only, so the Allow screen can warn "we can't find a membership for this email" before connecting. Callable by signed-in users only; reveals nothing about other emails.
