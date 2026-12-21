# AndrewAI: moving sign-in to Andrew's domain and sending emails from it

Two jobs, both done in DNS on Andrew's domain. Andrew's domain is `andrewlogan.net`. Status 21 Dec 2026: the `login` CNAME is in place; Resend on `mail.andrewlogan.net` is being set up.

| What | Suggested name | Why |
|---|---|---|
| Sign-in website | `login.andrewlogan.net` | Buyers see Andrew's address instead of `andrewjameslogan.github.io` |
| Email sending | `mail.andrewlogan.net` (sender `AndrewAI <login@mail.andrewlogan.net>`) | Sign-in emails come from Andrew, reach real buyers, and stay out of spam |

Using subdomains means nothing touches the main website or Andrew's existing email.

## Before you start: what we need from the domain owner

1. **The domain name**, and agreement to use the two subdomains above (or other names).
2. **Where the DNS is managed** (GoDaddy, Namecheap, Cloudflare, Google, ClickFunnels…) and someone who can add records there while we walk them through it.
3. **A screenshot or export of the current DNS records**, so we don't clash with existing email (MX, SPF, DMARC) or an existing `login` record.
4. **The sender name and address** buyers should see, e.g. `AndrewAI <login@mail.andrewlogan.net>`, and a **support inbox a person reads** for replies.
5. **Who owns the Resend account.** It should be Andrew's or the domain owner's, not ours. They create the API key and paste it into Supabase themselves, so it never passes through chat.
6. **Links to a privacy policy, terms and a support page** on the domain if they exist. They go in the sign-in page footer, and the ChatGPT app listing needs them.

## Part 1: send sign-in emails from Andrew's domain (Resend)

Supabase's built-in email only reaches the project team and is heavily rate limited, so real buyers can't sign in until this is done.

1. Create a free account at resend.com (the domain owner's email).
2. **Domains → Add domain** → enter `mail.andrewlogan.net`. Pick the region closest to most buyers (EU, Ireland, if most are in the UK/Europe).
3. Resend shows about three records. Add each one in the DNS provider **exactly as shown** (copy and paste). They usually look like this:

   | Type | Name (host) | Value | Notes |
   |---|---|---|---|
   | TXT | `resend._domainkey.mail` | `p=MIGfMA0G…` (long key) | DKIM: proves the email is really from you |
   | MX | `send.mail` | `feedback-smtp.eu-west-1.amazonses.com` | Priority 10. Bounce handling. Doesn't affect your normal inbox |
   | TXT | `send.mail` | `v=spf1 include:amazonses.com ~all` | SPF |

   Some providers want the name without the domain (`resend._domainkey.mail`), others want it in full (`resend._domainkey.mail.andrewlogan.net`). If a record is a CNAME on Cloudflare, switch the orange cloud **off**.
4. Back in Resend, press **Verify**. Usually done in 15 minutes, can take up to 72 hours.
5. Add a DMARC record if the domain has none yet (check the export from step 3 first: only one `_dmarc` record is allowed):

   | Type | Name | Value |
   |---|---|---|
   | TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:you@andrewlogan.net` |

6. Resend → **API Keys → Create** → permission **Sending access**, domain `mail.andrewlogan.net`. Copy the key (it's shown once).
7. Supabase dashboard → project **AndrewAI** → **Authentication → Emails → SMTP Settings** → turn on custom SMTP:
   - Sender email: `login@mail.andrewlogan.net`
   - Sender name: `AndrewAI`
   - Host: `smtp.resend.com`
   - Port: `465`
   - Username: `resend`
   - Password: the API key from step 6
8. **Authentication → Rate Limits**: raise "emails sent per hour" (it starts at 30) to something like 200 for launch.
9. Tell us when it's done. We then:
   - brand the sign-in email (Authentication → Emails → Templates → Magic Link), and
   - optionally switch the sign-in page to typed 6-digit codes (`signInMethod: "code"` in `docs/assets/config.js`, plus `{{ .Token }}` in the template). Codes work better inside the ChatGPT phone app, because the buyer never has to leave ChatGPT's sign-in window.
   - set `emailSender` in `docs/assets/config.js` to the new sender name.

## Part 2: put the sign-in site on Andrew's domain

The site stays on GitHub Pages; only the address changes.

1. In the DNS provider add:

   | Type | Name | Value |
   |---|---|---|
   | CNAME | `login` | `andrewjameslogan.github.io` |

   (Cloudflare: orange cloud **off** until GitHub has issued the certificate.)
2. GitHub → repo `andrewai-poc` → **Settings → Pages → Custom domain** → `login.andrewlogan.net` → Save. Wait for the DNS check, then tick **Enforce HTTPS**. This also adds a `docs/CNAME` file.
3. Supabase → **Authentication → URL Configuration**:
   - Site URL: `https://login.andrewlogan.net`
   - Redirect URLs: add `https://login.andrewlogan.net/oauth/consent/**` (keep the old github.io entry until everyone has moved).
4. Supabase → **Authentication → OAuth Server**: set the authorization path so it resolves to `https://login.andrewlogan.net/oauth/consent/` (keep the trailing slash).
5. Nothing changes in ChatGPT: the MCP server address and the Supabase sign-in server stay the same. Existing connections keep working.
6. Test: disconnect AndrewAI in ChatGPT, open `https://login.andrewlogan.net/reset/`, reset, connect again. The sign-in page should load from `login.andrewlogan.net`.

## Optional later

- **Supabase custom domain** (paid add-on) would also move `dnkucyqrymjhmxcccvyg.supabase.co` to e.g. `auth.andrewlogan.net`. It changes the token issuer, so the MCP server and the page's Content-Security-Policy need updating at the same time. Not needed for launch.
- **Security headers.** GitHub Pages can't send HTTP headers, so the pages use a Content-Security-Policy meta tag and refuse to run inside frames via script. Moving the site to Cloudflare Pages or Netlify would let us send real `Content-Security-Policy`, `X-Frame-Options` and `Referrer-Policy` headers.
