# Sign-in email templates

Paste into Supabase → Authentication → Emails → Templates (hosted projects can't read these files).

| Dashboard template | Subject | File |
|---|---|---|
| Magic Link | `Your AndrewAI sign-in link` | `magic_link.html` |
| Confirm signup | `Confirm your email for AndrewAI` | `confirm_signup.html` |

First-time buyers get "Confirm signup"; returning buyers get "Magic Link".
The logo loads from `https://login.andrewlogan.net/assets/email-logo.png` (in `docs/assets/`).
Switching the sign-in page to typed codes (`signInMethod: "code"`) also needs `{{ .Token }}` in both templates.
