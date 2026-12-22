// AndrewAI sign-in site settings. This is the one file to edit when the site moves
// to Andrew's domain or the sign-in email changes. Everything here is public by design
// (the publishable key is meant to be shipped to browsers).
export const CONFIG = {
  supabaseUrl: "https://dnkucyqrymjhmxcccvyg.supabase.co",
  publishableKey: "sb_publishable_TCuWTVpZ-WfVcR4lapi7BA_2YHji0C0",

  // How buyers prove they own their email:
  //   "link" – we email a sign-in link (works with Supabase's default email template).
  //   "code" – we email a 6-digit code they type in. Best inside the ChatGPT mobile app,
  //            because the code is typed into the same window ChatGPT opened. Needs the
  //            Supabase "Magic Link" email template to show {{ .Token }}, which in turn
  //            needs custom SMTP (see docs/EMAIL-SETUP.md).
  //   "both" – email has a link and a code; the page offers the code box too.
  signInMethod: "link",

  // Who the sign-in email comes from, so buyers know what to look for in their inbox.
  // Change to e.g. "AndrewAI <login@yourdomain.com>" once custom SMTP is set up.
  emailSender: "Supabase Auth",

  // Seconds before "Resend" is allowed again (Supabase's default limit is 60).
  resendCooldownSeconds: 60,

  // Footer links. Leave a value empty to hide that link.
  links: {
    privacy: "https://login.andrewlogan.net/privacy/",
    terms: "https://login.andrewlogan.net/terms/",
    support: "https://login.andrewlogan.net/support/",
  },

  // Hosts the consent screen treats as the real ChatGPT / Claude. Anything else gets a warning,
  // because anyone can register an OAuth app and call it "ChatGPT".
  trustedReturnHosts: ["chatgpt.com", "chat.openai.com", "claude.ai"],
};
