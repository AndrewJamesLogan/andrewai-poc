// Stripe webhook signature check (v1 scheme: HMAC-SHA256 of "<t>.<raw body>").
const TOLERANCE_SECONDS = 300;
const enc = new TextEncoder();
function hex(buf: ArrayBuffer) {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function verifyStripeSignature(
  body: string,
  header: string | null,
  secrets: string[],
  nowSeconds = Date.now() / 1000,
): Promise<string | null> {
  if (!secrets.length) return "webhook secret not configured";
  if (!header) return "missing Stripe-Signature header";
  const parts = header.split(",").map((p) => p.trim().split("="));
  const t = parts.find(([k]) => k === "t")?.[1];
  const sigs = parts.filter(([k]) => k === "v1").map(([, v]) => v);
  if (!t || !sigs.length) return "malformed Stripe-Signature header";
  // A non-numeric t would make the age check below NaN, and NaN > 300 is false, so the
  // replay window would silently not apply. Require a plain integer timestamp.
  if (!/^\d{1,12}$/.test(t)) return "malformed Stripe-Signature header";
  if (Math.abs(nowSeconds - Number(t)) > TOLERANCE_SECONDS) return "timestamp outside tolerance";
  for (const secret of secrets) {
    const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const expected = hex(await crypto.subtle.sign("HMAC", key, enc.encode(`${t}.${body}`)));
    if (sigs.some((s) => safeEqual(s, expected))) return null;
  }
  return "signature does not match";
}

