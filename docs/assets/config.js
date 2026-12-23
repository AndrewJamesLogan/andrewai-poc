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
  // Custom SMTP (Resend, login@mail.andrewlogan.net) is live since 21 Dec 2026.
  emailSender: "AndrewAI",

  // Seconds before "Resend" is allowed again (Supabase's default limit is 60).
  resendCooldownSeconds: 60,

  // Footer links. Leave a value empty to hide that link.
  links: {
    privacy: "https://pages.andrewlogan.net/privacy-policy",
    terms: "https://pages.andrewlogan.net/terms-and-conditions",
    support: "https://pages.andrewlogan.net/support",
  },

  // Hosts the consent screen treats as the real ChatGPT / Claude (platform.openai.com is the submission portal). Anything else gets a warning,
  // because anyone can register an OAuth app and call it "ChatGPT".
  trustedReturnHosts: ["chatgpt.com", "chat.openai.com", "platform.openai.com", "claude.ai"],
};
