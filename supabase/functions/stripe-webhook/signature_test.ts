import { verifyStripeSignature } from "./signature.ts";

async function sign(secret: string, t: number, body: string) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function eq(a: unknown, b: unknown) { if (a !== b) throw new Error(`expected ${b}, got ${a}`); }

const body = '{"id":"evt_1","type":"invoice.paid"}';
const now = 1_800_000_000;
const good = await sign("whsec_live", now, body);

Deno.test("accepts a valid signature from any configured secret", async () => {
  eq(await verifyStripeSignature(body, `t=${now},v1=${good}`, ["whsec_test", "whsec_live"], now), null);
});
Deno.test("accepts when one of several v1 signatures matches (secret rotation)", async () => {
  eq(await verifyStripeSignature(body, `t=${now},v1=${"0".repeat(64)},v1=${good}`, ["whsec_live"], now), null);
});
Deno.test("rejects a tampered body", async () => {
  eq(await verifyStripeSignature(body + " ", `t=${now},v1=${good}`, ["whsec_live"], now), "signature does not match");
});
Deno.test("rejects the wrong secret", async () => {
  eq(await verifyStripeSignature(body, `t=${now},v1=${good}`, ["whsec_other"], now), "signature does not match");
});
Deno.test("rejects an old timestamp (replay)", async () => {
  eq(await verifyStripeSignature(body, `t=${now},v1=${good}`, ["whsec_live"], now + 301), "timestamp outside tolerance");
});
Deno.test("rejects missing header and missing secrets", async () => {
  eq(await verifyStripeSignature(body, null, ["whsec_live"], now), "missing Stripe-Signature header");
  eq(await verifyStripeSignature(body, `t=${now},v1=${good}`, [], now), "webhook secret not configured");
  eq(await verifyStripeSignature(body, "garbage", ["whsec_live"], now), "malformed Stripe-Signature header");
});
Deno.test("rejects a non-numeric timestamp instead of skipping the replay check", async () => {
  const sig = await sign("whsec_live", NaN as unknown as number, body);
  eq(await verifyStripeSignature(body, `t=NaN,v1=${sig}`, ["whsec_live"], now), "malformed Stripe-Signature header");
  eq(await verifyStripeSignature(body, `t=${now}.5,v1=${good}`, ["whsec_live"], now), "malformed Stripe-Signature header");
});
