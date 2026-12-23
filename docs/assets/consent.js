// AndrewAI sign-in + "Allow" screen. Supabase Auth's OAuth server sends ChatGPT's
// connect request here as ?authorization_id=...; we sign the buyer in by email, show
// what they're approving, then hand the decision back to Supabase, which returns them
// to ChatGPT.
import { CONFIG } from "./config.js";
import { $, refuseFraming, supabaseClient, renderFooter, showStep, notice, busy, setEmail } from "./ui.js";

const METHOD = ["link", "code", "both"].includes(CONFIG.signInMethod) ? CONFIG.signInMethod : "link";
const params = new URLSearchParams(location.search);
const authorizationId = params.get("authorization_id");

// Read any error Supabase put on the URL (e.g. an expired email link) before the client
// library tidies the address bar.
const urlError = (() => {
  const h = new URLSearchParams(location.hash.replace(/^#/, ""));
  const code = h.get("error_code") || params.get("error_code") || h.get("error") || params.get("error");
  return code ? { code, description: h.get("error_description") || params.get("error_description") || "" } : null;
})();

// True when an emailed link just signed this browser in, so we know which account they mean.
const arrivedByEmailLink = /(^#|&)access_token=/.test(location.hash);

const supabase = supabaseClient(true);
const EMAIL_KEY = "andrewai.signin.email";
let currentStep = "step-loading";
let cooldownTimer = null;
let consentLoading = false;
let clientName = "ChatGPT";

function go(step) { currentStep = step; showStep(step); }

function fail(title, text, detail) {
  $("error-title").textContent = title;
  $("error-text").textContent = text;
  $("error-detail").textContent = detail || "";
  $("error-detail").hidden = !detail;
  go("step-error");
}

function friendlyAuthError(error) {
  const msg = String(error?.message || error || "");
  const wait = msg.match(/after (\d+) seconds?/i);
  if (wait) return `For your security, please wait ${wait[1]} seconds before asking for another email.`;
  if (/rate limit/i.test(msg) || error?.status === 429) return "We've sent a lot of sign-in emails just now. Please wait a few minutes and try again.";
  if (/invalid.*email|email.*invalid|unable to validate email/i.test(msg)) return "That email address doesn't look right. Please check it and try again.";
  if (/expired|invalid.*(otp|token)|token.*(invalid|expired)/i.test(msg)) return "That code is wrong or has expired. Check the latest email, or tap Resend email.";
  if (/network|fetch|failed to fetch/i.test(msg)) return "We couldn't reach the sign-in service. Check your connection and try again.";
  if (/signups? not allowed/i.test(msg)) return "New sign-ups are switched off right now. Please contact support.";
  return msg || "Something went wrong. Please try again.";
}

const looksLikeEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);

// ---------- Sign-in method wording ----------
function applyMethodWording() {
  const word = METHOD === "code" ? "code" : "link";
  document.querySelectorAll("[data-method-word]").forEach((el) => (el.textContent = word));
  $("form-code").hidden = METHOD === "link";
  $("link-instructions").hidden = METHOD === "code";
  $("sender-name").textContent = CONFIG.emailSender || "AndrewAI";
}

// ---------- Step 1: email ----------
function showEmailStep(message) {
  const saved = sessionStorage.getItem(EMAIL_KEY);
  if (saved && !$("email").value) $("email").value = saved;
  notice("email-error", message || "");
  go("step-email");
  setTimeout(() => $("email").focus(), 50);
}

async function sendEmail(email) {
  // Send the link back to this exact page (minus any old #fragment) so it lands on the
  // same ChatGPT request. This URL must be in Supabase Auth's Redirect URLs allow list.
  const back = `${location.origin}${location.pathname}?authorization_id=${encodeURIComponent(authorizationId)}`;
  return supabase.auth.signInWithOtp({ email, options: { shouldCreateUser: true, emailRedirectTo: back } });
}

$("form-email").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("email").value.trim().toLowerCase();
  if (!looksLikeEmail(email)) {
    $("email").setAttribute("aria-invalid", "true");
    notice("email-error", "Please enter a valid email address.");
    $("email").focus();
    return;
  }
  $("email").removeAttribute("aria-invalid");
  notice("email-error", "");
  busy($("btn-send"), true, "Sending…");
  const { error } = await sendEmail(email);
  busy($("btn-send"), false);
  if (error) return notice("email-error", friendlyAuthError(error));
  sessionStorage.setItem(EMAIL_KEY, email);
  showCheckStep(email);
});

$("email").addEventListener("input", () => { $("email").removeAttribute("aria-invalid"); notice("email-error", ""); });

// ---------- Step 1b: password ----------
$("btn-use-password").addEventListener("click", () => {
  $("pw-email").value = $("email").value.trim();
  $("password").value = "";
  notice("password-error", "");
  go("step-password");
  setTimeout(() => $($("pw-email").value ? "password" : "pw-email").focus(), 50);
});
$("btn-use-email").addEventListener("click", () => showEmailStep());

$("form-password").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("pw-email").value.trim().toLowerCase();
  const password = $("password").value;
  if (!looksLikeEmail(email) || !password) return notice("password-error", "Enter your email address and password.");
  notice("password-error", "");
  busy($("btn-password"), true, "Signing in…");
  const { data, error } = await supabase.auth.signInWithPassword({ email, password });
  busy($("btn-password"), false);
  if (error) {
    return notice("password-error", error.code === "invalid_credentials" || /invalid login/i.test(error.message || "")
      ? "That email and password don't match. Check them, or use an email link instead."
      : friendlyAuthError(error));
  }
  $("password").value = "";
  await loadConsent(data.user);
});

// ---------- Step 2: check inbox ----------
function showCheckStep(email) {
  setEmail($("sent-to"), email);
  const lead = $("check-lead");
  lead.firstChild.textContent =
    METHOD === "code" ? "We sent a sign-in code to " : METHOD === "both" ? "We sent a sign-in link and code to " : "We sent a sign-in link to ";
  notice("check-status", ""); notice("code-error", "");
  $("code").value = "";
  go("step-check");
  startCooldown();
  if (METHOD !== "link") setTimeout(() => $("code").focus(), 50);
}

function startCooldown() {
  const btn = $("btn-resend");
  let left = Math.max(0, Number(CONFIG.resendCooldownSeconds) || 60);
  clearInterval(cooldownTimer);
  const tick = () => {
    if (left <= 0) { clearInterval(cooldownTimer); btn.disabled = false; btn.textContent = "Resend email"; return; }
    btn.disabled = true; btn.textContent = `Resend in ${left}s`; left -= 1;
  };
  tick();
  cooldownTimer = setInterval(tick, 1000);
}

$("btn-resend").addEventListener("click", async () => {
  const email = $("sent-to").textContent;
  $("btn-resend").disabled = true; $("btn-resend").textContent = "Sending…";
  notice("check-status", ""); notice("code-error", "");
  const { error } = await sendEmail(email);
  if (error) { notice("code-error", friendlyAuthError(error)); $("btn-resend").disabled = false; $("btn-resend").textContent = "Resend email"; return; }
  notice("check-status", `Sent again. Use the newest email${METHOD === "link" ? "" : " and its code"}.`);
  startCooldown();
});

$("btn-change-email").addEventListener("click", () => { clearInterval(cooldownTimer); showEmailStep(); $("email").select(); });

$("code").addEventListener("input", () => {
  const digits = $("code").value.replace(/\D/g, "").slice(0, 10);
  if ($("code").value !== digits) $("code").value = digits;
  $("code").removeAttribute("aria-invalid");
  notice("code-error", "");
});

$("form-code").addEventListener("submit", async (e) => {
  e.preventDefault();
  const token = $("code").value.trim();
  if (token.length < 6) { $("code").setAttribute("aria-invalid", "true"); notice("code-error", "Enter the full code from the email."); return; }
  busy($("btn-verify"), true, "Checking…");
  const { data, error } = await supabase.auth.verifyOtp({ email: $("sent-to").textContent, token, type: "email" });
  busy($("btn-verify"), false);
  if (error) { $("code").setAttribute("aria-invalid", "true"); return notice("code-error", friendlyAuthError(error)); }
  await loadConsent(data.user);
});

// ---------- Account choice (browser already signed in) ----------
// Supabase ties a connect request to the first account that opens it, for good. So a saved
// sign-in must be confirmed before loadConsent(); after that, switching means a new request.
let savedUser = null;
async function showAccountStep(user) {
  savedUser = user;
  setEmail($("account-email"), user.email || "");
  $("account-initial").textContent = (user.email || "?").charAt(0);
  $("account-no-membership").hidden = (await checkMembership()) !== false;
  go("step-account");
}
$("btn-account-continue").addEventListener("click", () => loadConsent(savedUser));

async function forgetAccount() {
  await supabase.auth.signOut({ scope: "local" });
  $("email").value = "";
  sessionStorage.removeItem(EMAIL_KEY);
}
$("btn-account-other").addEventListener("click", async () => {
  await forgetAccount();
  showEmailStep();
});

// ---------- Step 3: consent ----------
function hostOf(uri) { try { return new URL(uri).hostname.toLowerCase(); } catch { return ""; } }
function isTrustedHost(host) {
  return (CONFIG.trustedReturnHosts || []).some((h) => host === h || host.endsWith(`.${h}`));
}

async function checkMembership() {
  // Optional: only shown when the my_access() database function exists.
  try {
    const { data, error } = await supabase.rpc("my_access");
    if (error) return null;
    return data === true;
  } catch { return null; }
}

async function loadConsent(user) {
  if (consentLoading) return;
  consentLoading = true;
  try {
    if (currentStep !== "step-loading") { $("loading-text").textContent = "Signing you in…"; go("step-loading"); }
    const [{ data, error }, member] = await Promise.all([
      supabase.auth.oauth.getAuthorizationDetails(authorizationId),
      checkMembership(),
    ]);
    if (error) {
      // Supabase also answers 404 when a different account opened this request first.
      const expired = error.status === 404 || error.status === 400 || /not found|expired|invalid/i.test(error.message || "");
      return expired
        ? fail("Please connect again", "This request has expired or was opened with a different account. Go back to ChatGPT and connect AndrewAI again. It only takes a moment.")
        : fail("Something went wrong", "Please go back to ChatGPT and try connecting again.", error.message);
    }
    if (!data.authorization_id && data.redirect_url) return finish(data.redirect_url, "You're already connected", "Taking you back…");

    clientName = (data.client?.name || data.client?.client_name || "this app").trim();
    $("client-name").textContent = clientName;
    document.querySelectorAll("[data-client-name]").forEach((el) => (el.textContent = clientName));
    $("client-initial").textContent = clientName.charAt(0).toUpperCase() || "?";
    const email = user?.email || data.user?.email || "";
    setEmail($("user-email"), email);
    $("user-initial").textContent = email.charAt(0) || "?";

    const host = hostOf(data.redirect_uri);
    $("return-host").textContent = host;
    $("return-to").hidden = !host;
    $("untrusted-host").textContent = host || "an unknown site";
    $("untrusted-client").hidden = isTrustedHost(host);
    $("no-membership").hidden = member !== false;
    notice("consent-error", "");
    go("step-consent");
  } finally {
    consentLoading = false;
  }
}

function finish(url, title, text, cancelled = false) {
  $("done-title").textContent = title;
  $("done-text").textContent = text;
  $("done-icon").hidden = cancelled;
  const cont = $("done-continue");
  cont.href = url;
  cont.hidden = true;
  go("step-done");
  sessionStorage.removeItem(EMAIL_KEY);
  // Some in-app browsers ignore scripted navigation to another site; offer a button after a moment.
  setTimeout(() => (cont.hidden = false), 2500);
  location.assign(url);
}

$("btn-allow").addEventListener("click", async () => {
  busy($("btn-allow"), true, "Connecting…"); $("btn-deny").disabled = true; notice("consent-error", "");
  const { data, error } = await supabase.auth.oauth.approveAuthorization(authorizationId, { skipBrowserRedirect: true });
  if (error || !data?.redirect_url) {
    busy($("btn-allow"), false); $("btn-deny").disabled = false;
    return notice("consent-error", error ? friendlyAuthError(error) : "We couldn't finish connecting. Please try again.");
  }
  finish(data.redirect_url, "You're connected", `Taking you back to ${clientName}…`);
});

$("btn-deny").addEventListener("click", async () => {
  busy($("btn-deny"), true, "Cancelling…"); $("btn-allow").disabled = true;
  const { data, error } = await supabase.auth.oauth.denyAuthorization(authorizationId, { skipBrowserRedirect: true });
  if (error || !data?.redirect_url) {
    busy($("btn-deny"), false); $("btn-allow").disabled = false;
    return notice("consent-error", error ? friendlyAuthError(error) : "We couldn't cancel. You can simply close this window.");
  }
  finish(data.redirect_url, "Connection cancelled", "Nothing was shared. Taking you back…", true);
});

$("btn-switch").addEventListener("click", async () => {
  await forgetAccount();
  fail("You're signed out", "To use a different email, go back to ChatGPT and connect AndrewAI again. We'll ask which email to use.");
});

// ---------- Start ----------
async function start() {
  if (refuseFraming()) return;
  renderFooter();
  applyMethodWording();

  if (!authorizationId) {
    return fail("Start from ChatGPT", "This page opens automatically when you connect AndrewAI in ChatGPT. Open ChatGPT, add AndrewAI, and you'll be brought here to sign in.");
  }

  const { data: { session } } = await supabase.auth.getSession();
  // getUser() asks the server, so a deleted or signed-out account isn't trusted from storage.
  const user = session ? (await supabase.auth.getUser()).data.user : null;

  if (user) return arrivedByEmailLink ? loadConsent(user) : showAccountStep(user);

  if (urlError) {
    const expired = /otp_expired|expired|access_denied/i.test(urlError.code + urlError.description);
    return showEmailStep(expired
      ? "That sign-in link has expired or was already used. Enter your email and we'll send a fresh one."
      : "We couldn't sign you in with that link. Enter your email to get a new one.");
  }
  showEmailStep();
}

// The emailed link may sign this browser in from another tab; pick that up here.
supabase.auth.onAuthStateChange((event, session) => {
  if (event === "SIGNED_IN" && session?.user && currentStep === "step-check") {
    setTimeout(() => loadConsent(session.user), 0);
  }
});
document.addEventListener("visibilitychange", async () => {
  if (document.visibilityState !== "visible" || currentStep !== "step-check") return;
  const { data: { session } } = await supabase.auth.getSession();
  if (session?.user) loadConsent(session.user);
});

start().catch((e) => fail("Something went wrong", "Please go back to ChatGPT and try connecting again.", String(e?.message || e)));
