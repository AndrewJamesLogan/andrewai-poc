// Small helpers shared by every AndrewAI sign-in page.
import { createClient } from "./supabase-2.120.1.js";
import { CONFIG } from "./config.js";

export const $ = (id) => document.getElementById(id);

// The consent screen must never run inside someone else's frame (clickjacking the Allow
// button). GitHub Pages can't send a frame-ancestors header, so refuse in script instead.
export function refuseFraming() {
  if (window.top === window.self) return false;
  document.body.replaceChildren();
  const p = document.createElement("p");
  p.style.cssText = "font:16px system-ui;padding:24px;text-align:center";
  p.textContent = "For your security, AndrewAI sign-in opens in its own window.";
  const a = document.createElement("a");
  a.href = location.href; a.target = "_blank"; a.rel = "noopener"; a.textContent = "Open sign-in";
  document.body.append(p, a);
  return true;
}

export function supabaseClient(detectSessionInUrl = true) {
  return createClient(CONFIG.supabaseUrl, CONFIG.publishableKey, {
    // "implicit" lets an emailed sign-in link work even when it opens in a different
    // browser from the one ChatGPT opened (PKCE would need the same browser).
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl, flowType: "implicit" },
  });
}

export function renderFooter() {
  const nav = $("foot-links");
  if (!nav) return;
  const items = [["privacy", "Privacy"], ["terms", "Terms"], ["support", "Help"]]
    .filter(([k]) => CONFIG.links?.[k]);
  for (const [k, label] of items) {
    const a = document.createElement("a");
    a.href = CONFIG.links[k];
    a.textContent = label;
    if (!CONFIG.links[k].startsWith("mailto:")) { a.target = "_blank"; a.rel = "noopener"; }
    nav.append(a);
  }
  nav.hidden = items.length === 0;
}

// Show exactly one .step section.
export function showStep(id) {
  for (const s of document.querySelectorAll(".step")) s.hidden = s.id !== id;
  document.body.classList.toggle("compact", id === "step-consent" || id === "step-done");
  const focusTarget = document.querySelector(`#${id} [data-autofocus]`) || document.querySelector(`#${id} h1`);
  if (focusTarget && focusTarget.tagName === "H1") { focusTarget.tabIndex = -1; focusTarget.focus({ preventScroll: true }); }
}

export function notice(id, text) {
  const el = $(id);
  if (!el) return;
  if (!text) { el.hidden = true; return; }
  el.querySelector("p").textContent = text;
  el.hidden = false;
}

// Put a button into a "working" state with a spinner, and back.
export function busy(btn, on, label) {
  if (!btn) return;
  if (on) {
    btn.dataset.label ??= btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner" aria-hidden="true"></span><span>${label ?? "Please wait…"}</span>`;
  } else {
    btn.disabled = false;
    if (btn.dataset.label) btn.innerHTML = btn.dataset.label;
    delete btn.dataset.label;
  }
}

// Write an email so it can only wrap just before the "@" (never mid-word).
export function setEmail(el, email) {
  const at = email.indexOf("@");
  if (at < 1) { el.textContent = email; return; }
  el.replaceChildren(document.createTextNode(email.slice(0, at)), document.createElement("wbr"), document.createTextNode(email.slice(at)));
}
