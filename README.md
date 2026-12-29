# AndrewAI

Proves ChatGPT can sign a customer in through Supabase (OAuth 2.1 server + email code)
and that the MCP server answers only customers marked as having access.

## Pieces
- `supabase/functions/mcp/index.ts` – MCP server, deployed as Edge Function `mcp`
  (verify_jwt off; it verifies tokens itself via JWKS, iss, aud=authenticated, client_id).
  URL: https://dnkucyqrymjhmxcccvyg.supabase.co/functions/v1/mcp
- `supabase/migrations/...sql` – `entitlements` (email, has_access), the knowledge base
  (`kb_sources`, `kb_chunks`, `search_knowledge()`) and the old placeholder `documents` table. All RLS on, server-only.
- `supabase/functions/kb-ingest/index.ts` – one-off loader used to import the knowledge base (disabled in
  Supabase after use; redeploy with a fresh token to re-import).
- `tools/chunk.py` – turns Andrew's 20 reference files (extracted to text) into the chunk bundle that kb-ingest loads.
  19 files are live since 23 Dec 2026: leave out "Creating Freedom with Eric Worre" when reloading.
- `docs/` – the sign-in site (GitHub Pages, served from /docs on main). Everything in it is public.
  - `oauth/consent/` – sign in by email, then the Allow screen. Supabase's OAuth server sends ChatGPT here.
  - `reset/` – demo helper: clears saved approvals and signs the browser out.
  - `assets/config.js` – the one file to edit for sign-in method (`link` / `code`), email sender name and footer links.
  - `assets/supabase-2.120.1.js` – supabase-js bundled locally (no CDN at runtime). Rebuild with
    `npx esbuild` from `@supabase/supabase-js` when upgrading, and update the import in `assets/ui.js`.
  - Pages carry a Content-Security-Policy meta tag naming the Supabase URL; update it if the Supabase URL changes.
- `mcp-site/` + `netlify.toml` – the server's public address, https://mcp.andrewlogan.net/mcp (Netlify). It forwards to
  the Edge Function's `/mcp/app` path and serves OpenAI's domain-check token. The direct Supabase URL keeps working.
- `plugin/` – the ChatGPT listing: `plugin.json` (listing text, test cases, release notes), `mcp.json`, logo and skill.
  Build the upload with `python3 tools/build_plugin.py andrewai-plugin.zip`; it refuses while a required link is empty.
  Never put reviewer logins or Andrew's knowledge content in here.
- `guides/` – domain + email sender setup, and the launch security review.

## Purchase pipeline (Stripe -> access)
- `supabase/functions/stripe-webhook/` – Edge Function `stripe-webhook` (verify_jwt off; checks the
  Stripe-Signature itself). URL: https://dnkucyqrymjhmxcccvyg.supabase.co/functions/v1/stripe-webhook
- Secrets: `STRIPE_WEBHOOK_SECRETS` (comma-separated `whsec_...`, one per endpoint: test and live),
  optional `STRIPE_API_KEY` (read-only restricted key, lets it look up emails and line items).
- Events to send: checkout.session.completed, checkout.session.async_payment_succeeded,
  checkout.session.async_payment_failed, payment_intent.succeeded, invoice.paid,
  customer.subscription.created, customer.subscription.updated, customer.subscription.deleted,
  charge.refunded, charge.dispute.created, charge.dispute.closed.
- Tables: `purchases` (one row per one-time payment or subscription), `stripe_events` (raw log,
  idempotency), `stripe_customers`, `offers` (Stripe price/product -> tier), `tiers`.
- `public.apply_stripe_event(event, ctx)` holds the rules: paid -> on; full refund, dispute opened,
  subscription cancelled/ended -> off; dispute won -> back on; past_due keeps access while Stripe retries.
  Partial refunds keep access. A purchase of a product not in `offers` is recorded but grants nothing
  until that product is mapped; then run `select public.refresh_all_entitlements();`.
- Tests: `supabase/tests/stripe_pipeline_test.sql` (SQL editor; rolls itself back) and
  `deno test supabase/functions/stripe-webhook/signature_test.ts`.

ClickFunnels (seen 2026-12-21) sends bare PaymentIntents, API version 2018-09-24, with no Stripe
price/product: the product is only named in `metadata.products` (e.g. "Andrew AI"). Those names are
stored lowercased in `purchases.product_names` and matched by `offers.match_type = 'product_name'`.
"andrew ai" is mapped to `standard`; "The Way Out" and "Fast Start to Freedom Upgrade" grant nothing.

Lifetime vs monthly: `offers.access_days` null = lifetime. A monthly offer billed by ClickFunnels
(VIP mentorship) gets `access_days = 35`: each payment unlocks 35 days, each renewal adds a new
purchase. `entitlements.access_until` shows when it lapses (null = lifetime). pg_cron job
`refresh-entitlements-hourly` switches lapsed access off.

Account deletion: pg_cron job `delete-ended-accounts-daily` deletes a sign-in account 14 days after access ends, or
after the last sign-in if later. The privacy policy promises this, so change them together. The policy is published twice with the same wording: pages.andrewlogan.net/privacy-policy and `docs/privacy/` (the plain copy the ChatGPT listing links to). Purchases are kept.

Map a product to access:

    insert into public.offers (match_type, match_value, tier, label, access_days) values ('product_name', 'vip mentorship', 'standard', 'VIP monthly', 35);
    select public.refresh_all_entitlements();

## Admin dashboard
https://login.andrewlogan.net/admin/ lists customers and gives, removes, suspends and restores access.
- Page: `docs/admin/`, `docs/assets/admin.js`, `admin.css`. It is public and holds no data.
- Rules: `supabase/migrations/20261223050000_admin_dashboard.sql`. Every call checks `private.admins` against the
  live account and session. Tokens held by ChatGPT are refused, even for an admin.
- Add or remove an admin (SQL editor; never commit the emails, this repo is public):
  `insert into private.admins (email) values ('someone@example.com');` / `delete from private.admins where email = '...';`
- Suspending sets `entitlements.suspended_at`, which keeps `has_access` off through renewals and the hourly refresh.
- Each change is recorded in `private.admin_actions` with the admin, time and reason.
- An admin with no AndrewAI access of their own is signed out by the 14-day account clean-up; they just sign in again.
- Overview, chart, activity feed and customer timeline: `supabase/migrations/20261224083000_admin_overview.sql`, read-only
  functions behind the same admin check. Apply it before publishing the page that uses it.
- "New customers" counts each person once, at their first real payment. Test payments are left out of the numbers and
  labelled in the feed. A Stripe subscription counts from its start date, not from when we first heard of it.
- "Lifetime" is only for one-time purchases. Stripe subscriptions show as monthly with their renewal date
  (`20261229090000_admin_subscriptions.sql`); ClickFunnels monthly offers run for `offers.access_days` (35) per payment.
- Testers: `insert into private.testers (email) values ('someone@example.com');` treats everything they pay as a test
  payment (`20261229100000_admin_testers.sql`). Access is separate: give them free access. Never commit the emails.
- Dark mode follows the device until someone picks a theme (`docs/assets/admin-theme.js`).
- Tests: `supabase/tests/admin_dashboard_test.sql`, `admin_overview_test.sql` and `admin_subscriptions_test.sql` (SQL editor; they roll themselves back
  by ending in an error that says "0 failed").

## Manual access switch (SQL editor)
The dashboard does this for you. `has_access = (manual_access or purchase_access) and not suspended`. Hand-granted testers use `manual_access`:

    insert into public.entitlements (email, has_access, manual_access) values ('someone@example.com', true, true)
      on conflict (email) do update set manual_access = true, has_access = true, updated_at = now();
    update public.entitlements set manual_access = false, has_access = purchase_access, updated_at = now() where email = 'someone@example.com';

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
