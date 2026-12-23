// AndrewAI admin dashboard. Everything it shows or changes goes through three database
// functions (admin_customers, admin_customer, admin_set_access) that check on the server that
// the signed-in person is an admin. Nothing here is a security boundary.
import { $, refuseFraming, supabaseClient, showStep, notice, busy, setEmail } from "./ui.js";

const linkFailed = /error_code=|error=/.test(location.hash + location.search);
const supabase = supabaseClient(true);
const PAGE = 50;

// Status names come from the private.customers view.
const STATUS = {
  lifetime: { label: "Lifetime", tone: "on" },
  monthly: { label: "Monthly", tone: "on" },
  free: { label: "Free access", tone: "on" },
  suspended: { label: "Suspended", tone: "off" },
  ended: { label: "Ended", tone: "" },
  none: { label: "No access", tone: "" },
};
const PURCHASE = { active: "Paid", pending: "Pending", past_due: "Payment overdue", canceled: "Cancelled", refunded: "Refunded", disputed: "Disputed", failed: "Failed" };
const ACTIONS = {
  suspend: { button: "Suspend access", danger: true, log: "suspended access",
    text: () => "AndrewAI will stop answering this customer straight away, and stay off even if they pay again. This doesn't refund or cancel anything in Stripe or ClickFunnels." },
  restore: { button: "Restore access", log: "restored access",
    text: (c) => c.purchase_access || c.manual_access ? "AndrewAI will start answering this customer again." : "This lifts the suspension. They have no current purchase or free access, so AndrewAI stays off until they do." },
  grant: { button: "Give free access", log: "gave free access",
    text: () => "AndrewAI will work for this email until you remove it, whatever they've paid." },
  remove_grant: { button: "Remove free access", danger: true, log: "removed free access",
    text: (c) => c.purchase_access ? "Their free access goes, but AndrewAI keeps working because they've also paid for it." : "AndrewAI will stop answering this customer straight away." },
};

const dateFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric" });
const timeFmt = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" });
const day = (v) => (v ? dateFmt.format(new Date(v)) : "");

// All data is written as text, never as HTML: emails and product names come from outside.
function el(tag, props = {}, ...children) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...children.filter((c) => c !== null && c !== ""));
  return n;
}
function setTag(node, status) {
  const s = STATUS[status] ?? { label: status, tone: "" };
  node.className = `tag ${s.tone}`;
  node.textContent = s.label;
  return node;
}

function money(amount, currency) {
  if (amount === null || !currency) return "";
  try {
    const f = new Intl.NumberFormat(undefined, { style: "currency", currency: currency.toUpperCase() });
    return f.format(amount / 10 ** f.resolvedOptions().maximumFractionDigits); // Stripe sends the smallest unit
  } catch { return ""; }
}

// ---------- Talking to the server ----------
class NotAdmin extends Error {}
async function call(name, args) {
  const { data, error, status } = await supabase.rpc(name, args);
  if (!error) return data;
  if (error.code === "42501" || status === 401 || status === 403) throw new NotAdmin();
  if (/invalid email/.test(error.message)) throw new Error("That email address doesn't look right. Please check it and try again.");
  if (/restore access first/.test(error.message)) throw new Error("This customer is suspended. Open them in the list and restore their access instead.");
  if (/failed to fetch|network/i.test(error.message)) throw new Error("We couldn't reach the server. Check your connection and try again.");
  throw new Error("Something went wrong and nothing was confirmed. Please try again.");
}

// Shows an error where the person is looking, or returns to sign-in if they lost admin rights.
function problem(e, noticeId) {
  if (e instanceof NotAdmin) { closeDialogs(); return gate(); }
  notice(noticeId, e.message);
}

// ---------- Customer list ----------
const view = { search: "", status: "", rows: [], request: 0 };

async function load(more = false) {
  const request = ++view.request;
  $("list").setAttribute("aria-busy", "true");
  try {
    const data = await call("admin_customers", { p_search: view.search, p_status: view.status, p_limit: PAGE, p_offset: more ? view.rows.length : 0 });
    if (request !== view.request) return; // a newer search has already started
    view.rows = more ? view.rows.concat(data.rows) : data.rows;
    notice("list-error", "");
    render(data);
  } finally {
    if (request === view.request) $("list").removeAttribute("aria-busy");
  }
}
const reload = (more) => load(more).catch((e) => problem(e, "list-error"));

function emailButton(email) {
  const b = el("button", { type: "button" });
  setEmail(b, email); // wraps before the "@", not mid-word
  return b;
}

function render({ counts, total }) {
  const all = Object.values(counts).reduce((a, b) => a + b, 0);
  const chip = (status, label, n) => {
    const b = el("button", { type: "button", onclick: () => { view.status = status; reload(); } }, label, el("b", { textContent: n }));
    b.setAttribute("aria-pressed", String(view.status === status));
    return b;
  };
  $("filters").replaceChildren(chip("", "All", all), ...Object.entries(STATUS)
    .filter(([k]) => counts[k] || view.status === k).map(([k, s]) => chip(k, s.label, counts[k] ?? 0)));

  $("rows").replaceChildren(...view.rows.map((c) => el("tr", { onclick: () => openCustomer(c.email) },
    el("td", {}, emailButton(c.email)),
    el("td", {}, setTag(el("span"), c.status), c.status === "monthly" ? el("small", { textContent: `until ${day(c.access_until)}` }) : ""),
    el("td", { textContent: day(c.last_activity) }))));
  $("list").hidden = !view.rows.length;
  $("empty").hidden = !!view.rows.length;
  $("empty").textContent = view.search ? `No customers match "${view.search}".` : "No customers here yet. They appear when they buy, or when you give someone free access.";
  $("showing").textContent = view.rows.length ? `Showing ${view.rows.length} of ${total}` : "";
  $("btn-more").hidden = view.rows.length >= total;
}

let typing;
$("search").addEventListener("input", () => {
  clearTimeout(typing);
  typing = setTimeout(() => { view.search = $("search").value.trim().toLowerCase(); reload(); }, 250);
});
$("btn-more").addEventListener("click", () => reload(true));

// ---------- One customer ----------
let current = null;
let pending = null;

async function openCustomer(email) {
  try {
    const c = await call("admin_customer", { p_email: email });
    if (!c) { reload(); return notice("list-error", "That customer is no longer on the list."); }
    showCustomer(c);
    if (!$("panel").open) $("panel").showModal();
  } catch (e) { problem(e, "list-error"); }
}

function summary(c) {
  const signedIn = c.last_sign_in_at ? `Last signed in ${day(c.last_sign_in_at)}.` : "Hasn't signed in yet.";
  const access = {
    lifetime: "Bought AndrewAI outright.",
    monthly: `Paid until ${day(c.access_until)}, extended by each payment.`,
    free: "Given by an admin.",
    suspended: `Blocked since ${day(c.suspended_at)}.`,
    ended: `Access ended ${day(c.access_ended_at)}.`,
    none: "No current purchase that includes AndrewAI.",
  }[c.status];
  const alsoFree = c.status === "lifetime" && c.manual_access ? "Also has free access." : "";
  return [access, alsoFree, signedIn].filter(Boolean).join(" ");
}

function showCustomer(c) {
  current = c;
  $("panel-title").textContent = c.email;
  setTag($("panel-tag"), c.status);
  $("panel-summary").textContent = summary(c);
  notice("panel-error", "");
  $("confirm").hidden = true;
  const offer = c.status === "suspended" ? ["restore"]
    : [c.has_access ? "suspend" : "", c.manual_access ? "remove_grant" : c.status === "lifetime" ? "" : "grant"].filter(Boolean);
  $("panel-actions").replaceChildren(...offer.map((a) =>
    el("button", { type: "button", className: "btn small secondary", textContent: ACTIONS[a].button, onclick: () => ask(a) })));
  $("panel-actions").hidden = false;

  $("purchases").replaceChildren(...(c.purchases.length ? c.purchases.map((p) => el("li", {},
    [p.products.join(", ") || "Unnamed product", money(p.amount, p.currency)].filter(Boolean).join(", "),
    el("small", { textContent: [PURCHASE[p.status] ?? p.status, day(p.created_at), p.livemode ? "" : "test payment"].filter(Boolean).join(" · ") })))
    : [el("li", { className: "muted", textContent: "None" })]));
  $("history").replaceChildren(...(c.history.length ? c.history.map((h) => el("li", {},
    `${h.admin} ${ACTIONS[h.action]?.log ?? h.action}`,
    el("small", { textContent: [timeFmt.format(new Date(h.at)), h.note].filter(Boolean).join(" · ") })))
    : [el("li", { className: "muted", textContent: "None" })]));
}

function ask(action) {
  pending = action;
  const a = ACTIONS[action];
  $("confirm-text").textContent = a.text(current);
  $("reason").value = "";
  $("btn-confirm").className = `btn${a.danger ? " danger" : ""}`;
  $("btn-confirm").textContent = a.button;
  $("panel-actions").hidden = true;
  $("confirm").hidden = false;
  notice("panel-error", "");
  $("reason").focus();
}
$("btn-cancel").addEventListener("click", () => { $("confirm").hidden = true; $("panel-actions").hidden = false; });
$("confirm").addEventListener("submit", async (e) => {
  e.preventDefault();
  if ($("btn-confirm").disabled) return;
  busy($("btn-confirm"), true, "Saving…");
  try {
    const c = await call("admin_set_access", { p_email: current.email, p_action: pending, p_note: $("reason").value });
    busy($("btn-confirm"), false);
    showCustomer(c);
    reload();
  } catch (err) {
    busy($("btn-confirm"), false);
    problem(err, "panel-error");
  }
});

// ---------- Give free access ----------
$("btn-give").addEventListener("click", () => {
  $("form-give").reset();
  notice("give-error", "");
  $("give").showModal();
  $("give-email").focus();
});
$("form-give").addEventListener("submit", async (e) => {
  e.preventDefault();
  if ($("btn-give-go").disabled) return;
  notice("give-error", "");
  busy($("btn-give-go"), true, "Saving…");
  try {
    const c = await call("admin_set_access", { p_email: $("give-email").value, p_action: "grant", p_note: $("give-reason").value });
    $("give").close();
    showCustomer(c);
    $("panel").showModal();
    reload();
  } catch (err) { problem(err, "give-error"); } finally { busy($("btn-give-go"), false); }
});

const closeDialogs = () => document.querySelectorAll("dialog[open]").forEach((d) => d.close());
document.querySelectorAll("dialog").forEach((d) => {
  d.querySelector("[data-close]").addEventListener("click", () => d.close());
  d.addEventListener("click", (e) => { if (e.target === d && !d.querySelector("button[disabled]")) {
    const r = d.getBoundingClientRect(); // only a click outside the box, on the backdrop
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) d.close();
  } });
});

// ---------- Sign-in ----------
function gateStep(step) { $("app").hidden = true; $("gate").hidden = false; showStep(step); }

$("form-email").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = $("email").value.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return notice("email-error", "Please enter a valid email address.");
  notice("email-error", "");
  busy($("btn-send"), true, "Sending…");
  // The return address must match Supabase Auth's Redirect URLs list.
  const { error } = await supabase.auth.signInWithOtp({ email, options: { shouldCreateUser: true, emailRedirectTo: `${location.origin}${location.pathname}` } });
  busy($("btn-send"), false);
  if (error) {
    return notice("email-error", error.status === 429 ? "We've just sent you an email. Please wait a minute before asking for another." : "We couldn't send the email. Please try again.");
  }
  $("sent-to").textContent = email;
  gateStep("step-check");
});
$("btn-again").addEventListener("click", () => gateStep("step-email"));
$("btn-retry").addEventListener("click", () => gate());

async function signOut() {
  await supabase.auth.signOut({ scope: "local" });
  $("rows").replaceChildren(); view.rows = []; view.search = view.status = $("search").value = "";
  closeDialogs();
  notice("email-error", "");
  gateStep("step-email");
}
$("btn-signout").addEventListener("click", signOut);
$("btn-switch").addEventListener("click", signOut);

// Decide what to show: sign-in, "not an admin", or the dashboard.
async function gate() {
  gateStep("step-loading");
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) {
    if (linkFailed) notice("email-error", "That sign-in link has expired or was already used. Enter your email for a new one.");
    return gateStep("step-email");
  }
  try {
    await load();
    $("me").textContent = session.user.email;
    $("gate").hidden = true;
    $("app").hidden = false;
  } catch (e) {
    if (e instanceof NotAdmin) { $("denied-email").textContent = session.user.email; return gateStep("step-denied"); }
    $("load-error").textContent = e.message;
    gateStep("step-error");
  }
}

// The emailed link may sign this browser in from another tab.
supabase.auth.onAuthStateChange((event) => {
  if (event === "SIGNED_IN" && !$("step-check").hidden && !$("gate").hidden) setTimeout(gate, 0);
});

if (!refuseFraming()) gate();
