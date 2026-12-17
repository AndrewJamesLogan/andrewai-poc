// AndrewAI Stripe webhook (Supabase Edge Function, deployed with verify_jwt off).
// 1. Verifies the Stripe-Signature header against every secret in STRIPE_WEBHOOK_SECRETS
//    (comma-separated, so the test-mode and live-mode endpoints can share this function).
// 2. Stores the raw event in public.stripe_events (a repeat delivery is acknowledged and skipped).
// 3. Works out the buyer's email and what they bought, from the event itself, from
//    public.stripe_customers, or from the Stripe API when STRIPE_API_KEY (read-only) is set.
// 4. Calls public.apply_stripe_event, which records the purchase and switches access on or off.
import { createClient } from "npm:@supabase/supabase-js@2.49.4";
import { verifyStripeSignature } from "./signature.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
function serverKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const keys = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") ?? "{}");
  return keys["default"] ?? Object.values(keys)[0];
}
const db = createClient(SUPABASE_URL, serverKey(), { auth: { persistSession: false } });

const SECRETS = (Deno.env.get("STRIPE_WEBHOOK_SECRETS") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const STRIPE_KEY = Deno.env.get("STRIPE_API_KEY") ?? "";

const HANDLED = new Set([
  "checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.async_payment_failed",
  "payment_intent.succeeded", "invoice.paid", "invoice.payment_succeeded",
  "customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
  "customer.subscription.paused", "customer.subscription.resumed",
  "charge.refunded", "charge.dispute.created", "charge.dispute.closed", "charge.dispute.funds_reinstated",
]);

// ---- Stripe API (read-only, optional) ----
async function stripeGet(path: string): Promise<any | null> {
  if (!STRIPE_KEY) return null;
  const res = await fetch(`https://api.stripe.com/v1/${path}`, { headers: { Authorization: `Bearer ${STRIPE_KEY}` } });
  if (!res.ok) {
    console.log(JSON.stringify({ event: "stripe_api_error", path: path.split("?")[0], status: res.status }));
    return null;
  }
  return await res.json();
}

const idOf = (v: any): string | null => (typeof v === "string" ? v : v?.id ?? null);

async function emailForCustomer(customer: any): Promise<string | null> {
  if (customer && typeof customer === "object" && customer.email) return customer.email;
  const id = idOf(customer);
  if (!id) return null;
  const { data } = await db.from("stripe_customers").select("email").eq("customer_id", id).maybeSingle();
  if (data?.email) return data.email;
  const c = await stripeGet(`customers/${id}`);
  return c?.email ?? null;
}

// Which subscription (if any) a payment belongs to. Handles old and new (2025+) API shapes.
async function subscriptionForPayment(pi: any): Promise<string | null> {
  const inv = pi.invoice;
  if (inv && typeof inv === "object") return idOf(inv.subscription) ?? inv.parent?.subscription_details?.subscription ?? null;
  if (typeof inv === "string") {
    const i = await stripeGet(`invoices/${inv}`);
    return idOf(i?.subscription) ?? i?.parent?.subscription_details?.subscription ?? "unknown";
  }
  if (STRIPE_KEY && pi.id) {
    const list = await stripeGet(`invoice_payments?payment[type]=payment_intent&payment[payment_intent]=${pi.id}&limit=1`);
    const invId = idOf(list?.data?.[0]?.invoice);
    if (invId) {
      const i = await stripeGet(`invoices/${invId}`);
      return idOf(i?.subscription) ?? i?.parent?.subscription_details?.subscription ?? "unknown";
    }
    if (list) return null; // API answered: not an invoice payment
  }
  // No API key: Stripe labels invoice payments "Subscription creation" / "Subscription update".
  return /^subscription/i.test(pi.description ?? "") ? "unknown" : null;
}

function invoiceLineIds(inv: any) {
  const prices = new Set<string>(), products = new Set<string>();
  for (const l of inv?.lines?.data ?? []) {
    const p = l.price ?? l.plan;
    if (p?.id) prices.add(p.id);
    if (idOf(p?.product)) products.add(idOf(p.product)!);
    const pd = l.pricing?.price_details;
    if (pd?.price) prices.add(idOf(pd.price)!);
    if (pd?.product) products.add(idOf(pd.product)!);
  }
  return { price_ids: [...prices], product_ids: [...products] };
}

async function buildContext(type: string, obj: any): Promise<Record<string, unknown>> {
  const ctx: Record<string, unknown> = {};
  if (type.startsWith("checkout.session.")) {
    ctx.email = obj.customer_details?.email ?? obj.customer_email ?? (await emailForCustomer(obj.customer));
    const items = obj.line_items ?? (await stripeGet(`checkout/sessions/${obj.id}/line_items?limit=100`));
    if (items?.data) {
      ctx.price_ids = items.data.map((i: any) => i.price?.id).filter(Boolean);
      ctx.product_ids = items.data.map((i: any) => idOf(i.price?.product)).filter(Boolean);
    }
  } else if (type === "payment_intent.succeeded") {
    const sub = await subscriptionForPayment(obj);
    if (sub) ctx.invoice_subscription_id = sub;
    let email = obj.receipt_email ?? obj.metadata?.email ?? null;
    if (!email && obj.latest_charge && typeof obj.latest_charge === "object") email = obj.latest_charge.billing_details?.email;
    if (!email && typeof obj.latest_charge === "string") email = (await stripeGet(`charges/${obj.latest_charge}`))?.billing_details?.email ?? null;
    ctx.email = email ?? (await emailForCustomer(obj.customer));
    // Bare payments carry no product. Use metadata when the checkout tool sets it.
    const md = obj.metadata ?? {};
    ctx.price_ids = [md.price_id, md.stripe_price_id].filter(Boolean);
    ctx.product_ids = [md.product_id, md.stripe_product_id].filter(Boolean);
  } else if (type.startsWith("invoice.")) {
    ctx.email = obj.customer_email ?? (await emailForCustomer(obj.customer));
    Object.assign(ctx, invoiceLineIds(obj));
    const pis = (obj.payments?.data ?? []).map((p: any) => idOf(p.payment?.payment_intent)).filter(Boolean);
    if (pis.length) ctx.payment_intent_ids = pis;
  } else if (type.startsWith("customer.subscription.")) {
    ctx.email = await emailForCustomer(obj.customer);
  } else if (type.startsWith("charge.")) {
    // Disputes don't carry the customer: fetch the charge so the customer fallback can work.
    const chargeId = type === "charge.refunded" ? obj.id : idOf(obj.charge);
    const charge = type === "charge.refunded" ? obj : (await stripeGet(`charges/${chargeId}`));
    if (charge?.customer) ctx.customer_id = idOf(charge.customer);
    const inv = charge?.invoice;
    if (inv) {
      const i = typeof inv === "object" ? inv : await stripeGet(`invoices/${inv}`);
      const sub = idOf(i?.subscription) ?? i?.parent?.subscription_details?.subscription;
      if (sub) ctx.invoice_subscription_id = sub;
    }
  }
  return ctx;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("Stripe webhook endpoint. POST only.", { status: 405 });
  const body = await req.text();
  const sigError = await verifyStripeSignature(body, req.headers.get("Stripe-Signature"), SECRETS);
  if (sigError) {
    console.log(JSON.stringify({ event: "rejected", reason: sigError }));
    return new Response(JSON.stringify({ error: sigError }), { status: 400, headers: { "Content-Type": "application/json" } });
  }

  let evt: any;
  try { evt = JSON.parse(body); } catch { return new Response("invalid JSON", { status: 400 }); }
  if (!evt?.id || !evt?.type) return new Response("not a Stripe event", { status: 400 });

  const { data: prior } = await db.from("stripe_events").select("status").eq("id", evt.id).maybeSingle();
  if (prior && prior.status !== "error" && prior.status !== "received") {
    return Response.json({ received: true, duplicate: true });
  }
  if (!prior) {
    const { error } = await db.from("stripe_events").insert({
      id: evt.id, type: evt.type, livemode: !!evt.livemode, created: new Date(evt.created * 1000).toISOString(), payload: evt,
    });
    if (error && error.code !== "23505") {
      console.log(JSON.stringify({ event: "store_failed", id: evt.id, error: error.message }));
      return new Response("could not store event", { status: 500 }); // Stripe retries
    }
  }

  let status = "ignored", detail = "event type not handled";
  try {
    if (HANDLED.has(evt.type)) {
      const ctx = await buildContext(evt.type, evt.data.object);
      const { data, error } = await db.rpc("apply_stripe_event", { p_event: evt, p_ctx: ctx });
      if (error) throw new Error(error.message);
      status = data.result;
      detail = data.detail ?? JSON.stringify(data.emails ?? []);
    }
  } catch (e) {
    status = "error";
    detail = (e as Error).message;
  }
  await db.from("stripe_events").update({ status, detail }).eq("id", evt.id);
  console.log(JSON.stringify({ event: "stripe_event", id: evt.id, type: evt.type, livemode: evt.livemode, status, detail }));
  // A thrown error (database down etc.) asks Stripe to retry. A logical error (e.g. no email) won't fix itself
  // on retry, so it is acknowledged and left in stripe_events for review.
  if (status === "error" && !detail.startsWith("no ")) return new Response("processing failed", { status: 500 });
  return Response.json({ received: true, status });
});
