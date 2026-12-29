// AndrewAI admin dashboard. Everything it shows or changes goes through the public.admin_*
// database functions, which check on the server that the signed-in person is an admin. Nothing here is a security boundary.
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
const ACTIONS = {
  suspend: { button: "Suspend access", danger: true,
    text: () => "AndrewAI will stop answering this customer straight away, and stay off even if they pay again. This doesn't refund or cancel anything in Stripe or ClickFunnels." },
  restore: { button: "Restore access",
    text: (c) => c.purchase_access || c.manual_access ? "AndrewAI will start answering this customer again." : "This lifts the suspension. They have no current purchase or free access, so AndrewAI stays off until they do." },
  grant: { button: "Give free access",
    text: () => "AndrewAI will work for this email until you remove it, whatever they've paid." },
  remove_grant: { button: "Remove free access", danger: true,
    text: (c) => c.purchase_access ? "Their free access goes, but AndrewAI keeps working because they've also paid for it." : "AndrewAI will stop answering this customer straight away." },
};

// What each kind of event in private.activity looks like. text() gets the event.
const bought = (verb) => (e) => [`${verb} ${products(e)}`, money(e.amount, e.currency)].filter(Boolean).join(", ");
const EVENTS = {
  purchase: { icon: "purchase", tone: "on", text: bought("bought") },
  renewal: { icon: "renewal", tone: "on", text: bought("renewed") },
  past_due: { icon: "loss", tone: "off", text: bought("is overdue on") },
  failed: { icon: "loss", tone: "off", text: bought("had a failed payment for") },
  refunded: { icon: "loss", tone: "off", text: bought("was refunded for") },
  disputed: { icon: "loss", tone: "off", text: bought("disputed the payment for") },
  canceled: { icon: "loss", tone: "off", text: (e) => `cancelled ${products(e)}` },
  ended: { icon: "loss", tone: "", text: () => "reached the end of their access" },
  signed_in: { icon: "person", tone: "", text: () => "signed in for the first time" },
  connected: { icon: "person", tone: "", text: (e) => `connected ${e.actor || "an app"}` },
  grant: { icon: "admin", tone: "", text: (e) => `was given free access by ${e.actor}` },
  remove_grant: { icon: "admin", tone: "", text: (e) => `had free access removed by ${e.actor}` },
  suspend: { icon: "admin", tone: "off", text: (e) => `was suspended by ${e.actor}` },
  restore: { icon: "admin", tone: "", text: (e) => `was restored by ${e.actor}` },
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
function svg(tag, attrs = {}, ...children) {
  const n = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
  n.append(...children);
  return n;
}
const icon = (name) => svg("svg", { "aria-hidden": "true" }, svg("use", { href: `#i-${name}` }));

// "tom.w@..." -> TW, "sarah@..." -> S
function avatar(email, node = el("span", { className: "avatar", ariaHidden: "true" })) {
  const parts = email.split("@")[0].split(/[^a-z0-9]+/i).filter(Boolean);
  node.textContent = parts.slice(0, 2).map((p) => p[0].toUpperCase()).join("") || "?";
  return node;
}

// ClickFunnels names are stored in lower case for matching.
const products = (e) => (e.products ?? []).join(", ").replace(/\b(ai|vip)\b/g, (w) => w.toUpperCase()).replace(/(^|[\s(])[a-z]/g, (w) => w.toUpperCase()) || "an unnamed product";

const relFmt = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
function ago(v) {
  const mins = Math.round((Date.now() - new Date(v)) / 60000);
  if (mins < 1) return "Just now";
  if (mins < 60) return relFmt.format(-mins, "minute");
  if (mins < 60 * 24) return relFmt.format(-Math.round(mins / 60), "hour");
  if (mins < 60 * 24 * 7) return relFmt.format(-Math.round(mins / 1440), "day");
  return day(v);
}
const sentence = (s) => s.charAt(0).toUpperCase() + s.slice(1);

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

// ---------- Overview ----------
const FEED_STEP = 8;
const over = { data: null, range: "months", feed: FEED_STEP, request: 0 };

async function loadOverview() {
  const request = ++over.request;
  try {
    const [data, activity] = await Promise.all([
      call("admin_overview", { p_tz: Intl.DateTimeFormat().resolvedOptions().timeZone }),
      call("admin_activity", { p_limit: over.feed }),
    ]);
    if (request !== over.request) return;
    over.data = data;
    notice("overview-error", "");
    renderTiles(data);
    renderChart();
    $("feed").replaceChildren(...(activity.length ? activity.map((e) => eventItem(e, true))
      : [el("li", { className: "muted", textContent: "Nothing yet. Purchases and access changes appear here." })]));
    $("btn-feed").hidden = activity.length < over.feed || over.feed >= 200;
    $("overview").removeAttribute("aria-busy");
  } catch (e) {
    if (request === over.request) problem(e, "overview-error");
  }
}
$("btn-feed").addEventListener("click", () => { over.feed = Math.min(over.feed + 20, 200); loadOverview(); });

function renderTiles(d) {
  $("n-active").textContent = d.active;
  $("s-active").textContent = ["lifetime", "monthly", "free"].filter((k) => d.active_by[k])
    .map((k) => `${d.active_by[k]} ${k}`).join(", ") || "Nobody has access yet";
  $("n-new").textContent = d.new_this_month;
  $("s-new").textContent = `${d.new_last_month} last month`;
  $("n-due").textContent = d.renewals_due;
  $("n-lost").textContent = d.lost;
}

// One line of the feed (with the customer's email) or of a customer's timeline (without).
function eventItem(e, withEmail) {
  const kind = EVENTS[e.kind] ?? { icon: "person", tone: "", text: () => e.kind };
  const text = kind.text(e);
  const what = withEmail
    ? el("span", {}, el("button", { type: "button", textContent: e.email, onclick: () => openCustomer(e.email) }), ` ${text}`)
    : el("span", { textContent: sentence(text) });
  return el("li", {}, el("span", { className: `dot ${kind.tone}` }, icon(kind.icon)),
    el("div", {}, what, el("small", { title: timeFmt.format(new Date(e.at)), textContent: [withEmail ? sentence(ago(e.at)) : timeFmt.format(new Date(e.at)), e.test ? "test payment" : "", e.note].filter(Boolean).join(" · ") })));
}

// ---------- Growth chart: stacked columns, lifetime at the bottom ----------
const chartFmt = {
  months: { short: new Intl.DateTimeFormat(undefined, { month: "short", timeZone: "UTC" }), long: new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" }) },
  days: { short: new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", timeZone: "UTC" }), long: new Intl.DateTimeFormat(undefined, { weekday: "short", day: "numeric", month: "long", timeZone: "UTC" }) },
};
let bars = []; // per column: { group, x, top, row }
let shown = -1;

function renderChart() {
  if (!over.data) return;
  const rows = over.data[over.range];
  const fmt = chartFmt[over.range];
  const label = (r, f) => f.format(new Date(`${r.start}T00:00:00Z`));
  const chart = $("chart");
  const W = chart.clientWidth, H = chart.clientHeight;
  if (!W) return;
  hideTip();
  chart.setAttribute("viewBox", `0 0 ${W} ${H}`);
  const total = rows.reduce((n, r) => n + r.lifetime + r.monthly, 0);
  chart.setAttribute("aria-label", `${total} new customers from ${label(rows[0], fmt.long)} to ${label(rows.at(-1), fmt.long)}. Use the arrow keys to read each column.`);
  $("plot-empty").hidden = total > 0;

  const max = Math.max(4, ...rows.map((r) => r.lifetime + r.monthly));
  const mag = 10 ** Math.floor(Math.log10(max / 4));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= 1 && Number.isInteger(s) && s * 4 >= max);
  const ticks = Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step);
  const left = 10 + 8 * String(ticks.at(-1)).length, bottom = H - 24, top = 10;
  const y = (v) => bottom - (v / ticks.at(-1)) * (bottom - top);
  const slot = (W - left) / rows.length, width = Math.min(24, Math.max(3, slot * 0.62));

  const grid = ticks.flatMap((t) => [
    svg("line", { x1: left, x2: W, y1: y(t), y2: y(t), class: t ? "grid" : "axis" }),
    svg("text", { x: left - 8, y: y(t) + 4, "text-anchor": "end" }, String(t))]);

  // Label as many columns as fit, counting back from the current one.
  const every = Math.ceil((over.range === "days" ? 52 : 36) / slot);
  bars = rows.map((row, i) => {
    const x = left + slot * i + slot / 2;
    const group = svg("g", { class: "col" });
    let base = 0;
    const parts = ["lifetime", "monthly"].filter((k) => row[k]);
    parts.forEach((k, n) => {
      const y1 = y(base) - (n ? 2 : 0), y0 = y(base + row[k]); // 2px gap between the two parts
      base += row[k];
      const h = Math.max(1, y1 - y0), rad = n === parts.length - 1 ? Math.min(4, width / 2, h) : 0;
      const x0 = x - width / 2;
      group.append(svg("path", { class: k, d: `M${x0} ${y0 + h}V${y0 + rad}q0 ${-rad} ${rad} ${-rad}h${width - 2 * rad}q${rad} 0 ${rad} ${rad}V${y0 + h}z` }));
    });
    if ((rows.length - 1 - i) % every === 0) {
      const last = i === rows.length - 1 && over.range === "days";
      group.append(svg("text", { x: last ? W : x, y: H - 6, "text-anchor": last ? "end" : "middle" }, label(row, fmt.short)));
    }
    return { group, x, top: y(base), row };
  });
  chart.replaceChildren(...grid, ...bars.map((b) => b.group));
  $("chart-rows").replaceChildren(...rows.map((r) => el("tr", {}, el("th", { scope: "row", textContent: label(r, fmt.long) }), el("td", { textContent: r.lifetime }), el("td", { textContent: r.monthly }))).reverse());
}

function showTip(i) {
  if (!bars[i]) return;
  if (shown !== i) bars[shown]?.group.classList.remove("hot");
  shown = i;
  const { group, x, top, row } = bars[i];
  group.classList.add("hot");
  $("tip").replaceChildren(el("span", { textContent: chartFmt[over.range].long.format(new Date(`${row.start}T00:00:00Z`)) }),
    ...["monthly", "lifetime"].map((k) => el("span", { className: `key ${k}` }, el("b", { textContent: row[k] }), ` ${k}`)));
  $("tip").hidden = false;
  const half = $("tip").offsetWidth / 2, W = $("chart").clientWidth;
  $("tip").style.left = `${Math.min(Math.max(x, half), W - half)}px`;
  $("tip").style.top = `${Math.max(top - $("tip").offsetHeight - 8, 0)}px`;
}
function hideTip() { bars[shown]?.group.classList.remove("hot"); shown = -1; $("tip").hidden = true; }
$("chart").addEventListener("pointermove", (e) => {
  const x = e.clientX - $("chart").getBoundingClientRect().left;
  if (bars.length) showTip(bars.reduce((best, b, i) => (Math.abs(b.x - x) < Math.abs(bars[best].x - x) ? i : best), 0));
});
$("chart").addEventListener("pointerleave", hideTip);
$("chart").addEventListener("blur", hideTip);
$("chart").addEventListener("keydown", (e) => {
  const move = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!move) return;
  e.preventDefault();
  showTip(shown < 0 ? bars.length - 1 : Math.min(Math.max(shown + move, 0), bars.length - 1));
});
document.querySelectorAll("[data-range]").forEach((b) => b.addEventListener("click", () => {
  over.range = b.dataset.range;
  document.querySelectorAll("[data-range]").forEach((o) => o.setAttribute("aria-pressed", String(o === b)));
  renderChart();
}));
new ResizeObserver(renderChart).observe($("plot"));

// Keep the numbers and the feed current while the dashboard is on screen.
const onScreen = () => document.visibilityState === "visible" && !$("app").hidden;
setInterval(() => { if (onScreen()) loadOverview(); }, 60_000);
document.addEventListener("visibilitychange", () => { if (onScreen()) loadOverview(); });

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

// A Stripe subscription renews by itself; ClickFunnels access runs to a date that each payment moves.
const until = (c) => (c.renews_at ? `renews ${day(c.renews_at)}` : `${c.ending ? "ends" : "until"} ${day(c.access_until)}`);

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
    el("td", {}, el("div", { className: "who" }, avatar(c.email), emailButton(c.email))),
    el("td", {}, setTag(el("span"), c.status), c.status === "monthly" ? el("small", { textContent: until(c) }) : ""),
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

// ---------- CSV of the current search and filter ----------
// A cell that starts with one of these would run as a formula in Excel.
const csvCell = (v) => `"${String(v ?? "").replace(/^[=+\-@\t\r]/, "'$&").replace(/"/g, '""')}"`;
const csvDay = (v) => (v ? new Date(v).toLocaleDateString("sv") : ""); // 2026-12-24, sorts in any spreadsheet

$("btn-csv").addEventListener("click", async () => {
  busy($("btn-csv"), true, "Preparing…");
  try {
    const rows = [];
    let total;
    do {
      const data = await call("admin_customers", { p_search: view.search, p_status: view.status, p_limit: 200, p_offset: rows.length });
      if (!data.rows.length) break;
      rows.push(...data.rows);
      total = data.total;
    } while (rows.length < total);
    const lines = [["Email", "Access", "Next renewal", "Access until", "Customer since", "Last activity"],
      ...rows.map((c) => [c.email, STATUS[c.status]?.label ?? c.status, c.status === "monthly" ? csvDay(c.renews_at) : "", c.status === "monthly" && !c.renews_at ? csvDay(c.access_until) : "", csvDay(c.customer_since), csvDay(c.last_activity)])];
    const url = URL.createObjectURL(new Blob(["\ufeff", lines.map((l) => l.map(csvCell).join(",")).join("\r\n")], { type: "text/csv" }));
    el("a", { href: url, download: `andrewai-customers-${csvDay(new Date())}.csv` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
    notice("list-error", "");
  } catch (e) { problem(e, "list-error"); } finally { busy($("btn-csv"), false); }
});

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
  const access = {
    lifetime: "Bought AndrewAI outright.",
    monthly: c.renews_at ? `Monthly subscription, renews ${day(c.renews_at)}.`
      : c.ending ? `Monthly subscription, cancelled. Access ends ${day(c.access_until)}.`
      : `Paid until ${day(c.access_until)}, extended by each payment.`,
    free: "Given by an admin.",
    suspended: `Blocked since ${day(c.suspended_at)}.`,
    ended: `Access ended ${day(c.access_ended_at)}.`,
    none: "No current purchase that includes AndrewAI.",
  }[c.status];
  return [access, c.status === "lifetime" && c.manual_access ? "Also has free access." : ""].filter(Boolean).join(" ");
}

function showCustomer(c) {
  current = c;
  setEmail($("panel-title"), c.email);
  avatar(c.email, $("panel-avatar"));
  $("f-since").textContent = day(c.customer_since) || "Not yet";
  $("f-paid-label").textContent = c.paid_since ? `Paid since ${day(c.paid_since)}` : "Paid so far";
  $("f-paid").textContent = c.paid.map((p) => money(p.amount, p.currency)).join(" + ") || "Nothing";
  $("f-seen").textContent = c.last_sign_in_at ? sentence(ago(c.last_sign_in_at)) : "Never";
  setTag($("panel-tag"), c.status);
  $("panel-summary").textContent = summary(c);
  notice("panel-error", "");
  $("confirm").hidden = true;
  const offer = c.status === "suspended" ? ["restore"]
    : [c.has_access ? "suspend" : "", c.manual_access ? "remove_grant" : c.status === "lifetime" ? "" : "grant"].filter(Boolean);
  $("panel-actions").replaceChildren(...offer.map((a) =>
    el("button", { type: "button", className: "btn small secondary", textContent: ACTIONS[a].button, onclick: () => ask(a) })));
  $("panel-actions").hidden = false;

  $("timeline").replaceChildren(...(c.timeline.length ? c.timeline.map((e) => eventItem(e, false))
    : [el("li", { className: "muted", textContent: "Nothing recorded yet." })]));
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
    loadOverview();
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
    loadOverview();
  } catch (err) { problem(err, "give-error"); } finally { busy($("btn-give-go"), false); }
});

// ---------- Light or dark (admin-theme.js applies the saved choice before the page paints) ----------
const isDark = () => (document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light")) === "dark";
const nameTheme = () => { $("btn-theme").title = $("btn-theme").ariaLabel = isDark() ? "Switch to light mode" : "Switch to dark mode"; };
$("btn-theme").addEventListener("click", () => {
  const theme = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem("andrewai.admin.theme", theme); } catch { /* private browsing: lasts for this visit */ }
  nameTheme();
});
nameTheme();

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
  over.request++; over.data = null; over.feed = FEED_STEP; // drop anything still loading
  $("feed").replaceChildren(); $("timeline").replaceChildren(); $("chart").replaceChildren();
  document.querySelectorAll("[id^=n-], #s-active, #s-new, #chart-rows").forEach((n) => n.replaceChildren());
  $("overview").setAttribute("aria-busy", "true");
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
    loadOverview();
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
