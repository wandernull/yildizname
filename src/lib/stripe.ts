import type { Env } from "./types";

// Stripe REST API helpers — direct fetch + URLSearchParams + Web Crypto.
// No SDK. Pattern mirrors the wayfarer/jounee implementation; same shape
// works fine on Cloudflare Workers (we used Pages Functions there, same
// underlying runtime). If you change the price or copy displayed at
// checkout, this is the file to edit.

const STRIPE_API_BASE = "https://api.stripe.com/v1";

// Pinned API version for the promo (coupon + promotion_code) requests only.
// Newer default account API versions changed the promotion_codes endpoint
// so that the top-level `coupon` param is rejected ("Received unknown
// parameter: coupon") under Stripe's coupon/discounts refactor. We coded
// these helpers against the classic coupon→promotion_code shape, so we pin
// a version that still accepts it. NOTE: this header is intentionally NOT
// applied to checkout-session / customer / webhook calls — those work on
// the account default and pinning could change their response parsing.
const STRIPE_PROMO_API_VERSION = "2024-06-20";

const PRODUCT_NAME = "Yıldızname — Tam Okuma";
const PRODUCT_DESCRIPTION =
  "Kişiye özel yıldızname okuması — 10 bölüm yazılı içerik ve müneccim sesiyle sesli okuma.";

// Brand-and-entity attribution. Used in two places:
//   1. Below the Pay button on the Stripe Checkout page (Stripe's only
//      sanctioned spot for custom copy on Checkout).
//   2. As the first line of the auto-generated invoice footer (see
//      INVOICE_FOOTER below).
// Helps the customer connect the yıldızna.me brand to the legal entity
// that will appear on their card statement and at the bottom of their
// invoice PDF. Turkish-only for now — once i18n lands, plumb the
// locale-matched string through here per-session instead of hard-coding;
// both surfaces will pick up the new value automatically.
const BRAND_ATTRIBUTION =
  "Yıldızna.me, Back of the Envelope B.V. tarafından sunulmaktadır.";

// Dutch tax identifiers shown on the invoice footer.
//   KVK = Dutch chamber of commerce registration number.
//   VAT = EU VAT registration number (NL + numeric body + check digits).
// Required on invoices for VAT-registered EU businesses. If these ever
// change (rebrand, restructure, move jurisdictions), update here.
const KVK_NUMBER = "97838810";
const VAT_NUMBER = "NL868254010B01";

const INVOICE_FOOTER = [
  BRAND_ATTRIBUTION,
  `KVK: ${KVK_NUMBER}`,
  `VAT: ${VAT_NUMBER}`,
].join("\n");

// General "digital service" tax classification. When Stripe Tax is enabled
// in the account dashboard, this code drives the per-jurisdiction VAT rate
// lookup. If Stripe Tax is OFF in the dashboard, this is ignored.
const TAX_CODE = "txcd_10000000";

export interface CheckoutSessionResult {
  id: string;
  url: string;
}

// Pre-create a Stripe Customer with preferred_locales=['tr'] so the
// auto-generated invoice (hosted page + PDF + receipt email) renders in
// Turkish. Stripe's Checkout `locale` parameter controls the payment
// page UI only — it does NOT propagate to the invoice. Invoice locale
// is driven by the Customer object's preferred_locales field, which is
// set at customer creation time. By pre-creating the customer here and
// passing it into the Checkout Session, we ensure the customer exists
// with the right locale before Stripe finalizes the invoice. Without
// this, Stripe auto-creates a guest customer with no preferred_locales
// → invoice defaults to English regardless of the Checkout language.
export async function createStripeCustomer(
  env: Env,
  args: { readingId: string; email?: string | null },
): Promise<{ id: string }> {
  const params = new URLSearchParams();
  // Tell Stripe to render any future invoice / receipt / hosted page
  // tied to this customer in Turkish. Stripe matches the first locale
  // it supports; falls back to English if none match.
  params.append("preferred_locales[]", "tr");
  // Stamp the reading id in customer metadata so we can trace a Stripe
  // customer back to a reading from the Dashboard if support ever asks.
  params.append("metadata[reading_id]", args.readingId);
  // Seed the Customer with the email we captured on the loading screen
  // (if any). Stripe Checkout locks this field as read-only at the
  // form — by design, the email is the customer's canonical identity —
  // and we explicitly want that: a user who typed an email 2 minutes
  // ago at the loading screen is overwhelmingly going to use that same
  // address to pay. Pre-fill > re-typing. If they later need a
  // different email on file, the admin Ops page has an email-sync
  // tool. (We tested editable-pre-fill paths: setting customer_email
  // on the Session is rejected by Stripe when a `customer` is attached,
  // and customer_update[email]=auto isn't a valid Stripe parameter.)
  if (args.email && args.email.includes("@")) {
    params.append("email", args.email);
  }

  const res = await fetch(`${STRIPE_API_BASE}/customers`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[stripe] customer create failed", {
      status: res.status,
      body: body.slice(0, 500),
    });
    throw new Error(`Stripe ${res.status}`);
  }

  const customer = (await res.json()) as { id: string };
  return { id: customer.id };
}

// Create a Stripe Checkout Session for the given reading. Returns the
// hosted Checkout URL — the caller redirects the user to it. Stripe will
// redirect back to /okuma/:id?paid=1&session={CHECKOUT_SESSION_ID} on
// success or /okuma/:id on cancel.
export async function createCheckoutSession(
  env: Env,
  args: {
    readingId: string;
    origin: string; // e.g. "https://yildizna.me" or "http://localhost:8787"
    amountKurus: number; // e.g. 19900 for 199 ₺ (from READING_PRICE_TRY)
    customerId: string; // pre-created via createStripeCustomer — sets invoice locale
  },
): Promise<CheckoutSessionResult> {
  const params = new URLSearchParams();

  params.append("mode", "payment");
  params.append("payment_method_types[]", "card");
  params.append("locale", "tr");
  // Both client_reference_id AND metadata so the webhook can locate the
  // reading either way (defense in depth — both fields hold the same id).
  params.append("client_reference_id", args.readingId);
  params.append("metadata[reading_id]", args.readingId);
  params.append("payment_intent_data[metadata][reading_id]", args.readingId);

  // Use the pre-created Stripe Customer so the invoice inherits the
  // customer's preferred_locales=['tr'] and renders in Turkish (hosted
  // page, PDF, and receipt email). See createStripeCustomer above.
  params.append("customer", args.customerId);
  // Flow the billing details the user enters on the Checkout page back
  // to the Customer object — so the invoice has the right name + address
  // and any future support lookup has them too.
  //
  // No email pre-fill: Stripe's API doesn't let us combine a `customer`
  // (which we need for preferred_locales='tr' → Turkish invoice) with
  // `customer_email` on the Session ("You may only specify one of these
  // parameters: customer, customer_email."). And setting the email on
  // the Customer itself locks the field as read-only at Checkout (the
  // address is treated as the canonical customer identity). The
  // loading-screen email-capture still pays off via the "hazır" email;
  // the user re-types at Checkout, and the webhook captures
  // session.customer_details.email into customer_email after payment
  // (overwriting the loading-screen one — Stripe's is the verified
  // billing address).
  params.append("customer_update[name]", "auto");
  params.append("customer_update[address]", "auto");

  // Inline price_data — no pre-configured Stripe Price ID needed. Same
  // call to action that's shown to the user in the modal.
  params.append("line_items[0][quantity]", "1");
  params.append("line_items[0][price_data][currency]", "try");
  params.append("line_items[0][price_data][unit_amount]", String(args.amountKurus));
  params.append("line_items[0][price_data][product_data][name]", PRODUCT_NAME);
  params.append(
    "line_items[0][price_data][product_data][description]",
    PRODUCT_DESCRIPTION,
  );
  params.append("line_items[0][price_data][product_data][tax_code]", TAX_CODE);
  // Inclusive = the price shown to the customer already contains any
  // applicable VAT. Stripe Tax (if enabled at the account level) carves
  // the VAT portion out of that amount.
  params.append("line_items[0][price_data][tax_behavior]", "inclusive");

  // automatic_tax requires Stripe Tax to be enabled in the account
  // dashboard (Dashboard → Tax → Enable Stripe Tax). Until enabled,
  // Stripe responds 400 "Stripe Tax must be enabled for this account."
  // This is a one-time dashboard flip, not a code change.
  params.append("automatic_tax[enabled]", "true");
  params.append("billing_address_collection", "auto");

  // Show a "Promosyon kodu" field on the Checkout page so customers can
  // redeem any active promotion code from Dashboard → Products → Coupons.
  // Works with inline price_data — promo codes apply at the session level,
  // not at the Price/Product level. Percentage-off coupons are currency-
  // agnostic; amount-off coupons must be in TRY. Mutually exclusive with
  // server-side `discounts[]`, which we don't use.
  params.append("allow_promotion_codes", "true");

  // Brand attribution below the Pay button (see BRAND_ATTRIBUTION above).
  params.append("custom_text[submit][message]", BRAND_ATTRIBUTION);

  // Auto-generate a proper VAT-style invoice (sequential number, PDF,
  // hosted invoice page) and email it to the customer in tr-TR. The
  // webhook handler fetches the resulting invoice and persists the URLs
  // so the result page can offer "Faturayı indir".
  params.append("invoice_creation[enabled]", "true");
  params.append(
    "invoice_creation[invoice_data][description]",
    "Yıldızname tam okuma — kişiye özel dijital içerik.",
  );
  // Brand attribution + Dutch tax identifiers on the invoice footer (see
  // INVOICE_FOOTER above). Lives in code (not Dashboard) because
  // invoice_creation[invoice_data][footer] passed at session creation
  // OVERRIDES the Dashboard default — anything set in Dashboard →
  // Settings → Billing → Invoices is ignored when this param is present.
  // Version-controlled here so test and live invoices match, the footer
  // can't get accidentally cleared from the Dashboard, and i18n can swap
  // BRAND_ATTRIBUTION at the same time as the Checkout-page string.
  params.append("invoice_creation[invoice_data][footer]", INVOICE_FOOTER);

  const successUrl =
    `${args.origin}/okuma/${encodeURIComponent(args.readingId)}` +
    `?paid=1&session={CHECKOUT_SESSION_ID}`;
  const cancelUrl = `${args.origin}/okuma/${encodeURIComponent(args.readingId)}`;
  params.append("success_url", successUrl);
  params.append("cancel_url", cancelUrl);

  const res = await fetch(`${STRIPE_API_BASE}/checkout/sessions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: params,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error("[stripe] checkout session create failed", {
      status: res.status,
      body: body.slice(0, 500),
    });
    throw new Error(`Stripe ${res.status}`);
  }

  const session = (await res.json()) as { id: string; url: string };
  return { id: session.id, url: session.url };
}

export interface InvoiceMetadata {
  id: string;
  number: string | null;
  hostedUrl: string | null;
  pdfUrl: string | null;
}

// Look up an invoice by id (called from the webhook handler after a
// checkout.session.completed event). Best-effort — if the lookup fails,
// we still mark the reading as paid; we just don't show the invoice link.
export async function fetchInvoiceMetadata(
  env: Env,
  invoiceId: string,
): Promise<InvoiceMetadata | null> {
  const res = await fetch(
    `${STRIPE_API_BASE}/invoices/${encodeURIComponent(invoiceId)}`,
    {
      headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
    },
  );
  if (!res.ok) {
    console.warn("[stripe] invoice fetch failed", {
      invoiceId,
      status: res.status,
    });
    return null;
  }
  const inv = (await res.json()) as {
    id: string;
    number?: string | null;
    hosted_invoice_url?: string | null;
    invoice_pdf?: string | null;
  };
  return {
    id: inv.id,
    number: inv.number ?? null,
    hostedUrl: inv.hosted_invoice_url ?? null,
    pdfUrl: inv.invoice_pdf ?? null,
  };
}

// Fetch a Checkout Session's customer email — used by the admin "Sync
// email" op to backfill `customer_email` on older paid readings (new
// payments capture it directly off the webhook event, no fetch needed).
// Returns null if the session has no email or the lookup fails.
export async function fetchSessionEmail(
  env: Env,
  sessionId: string,
): Promise<string | null> {
  const res = await fetch(
    `${STRIPE_API_BASE}/checkout/sessions/${encodeURIComponent(sessionId)}`,
    { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } },
  );
  if (!res.ok) {
    console.warn("[stripe] session fetch failed", {
      sessionId,
      status: res.status,
    });
    return null;
  }
  const session = (await res.json()) as {
    customer_details?: { email?: string | null } | null;
    customer_email?: string | null;
  };
  return session.customer_details?.email ?? session.customer_email ?? null;
}

// Stripe's processing fee for a payment, read from the charge's balance
// transaction (expanded off the PaymentIntent in one call). Amounts are in
// the settlement currency's minor units (e.g. EUR cents for the NL
// account); exchange_rate is Stripe's own TRY → settlement rate (TRY ×
// rate = settlement amount). Returns null if the lookup fails or the
// balance transaction isn't attached yet — the Ops "sync costs" button
// can backfill later.
export interface PaymentFinancials {
  feeMinor: number;
  netMinor: number;
  currency: string;
  exchangeRate: number | null;
}

export async function fetchPaymentFinancials(
  env: Env,
  paymentIntentId: string,
): Promise<PaymentFinancials | null> {
  const url =
    `${STRIPE_API_BASE}/payment_intents/${encodeURIComponent(paymentIntentId)}` +
    `?expand[]=latest_charge.balance_transaction`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` },
  });
  if (!res.ok) {
    console.warn("[stripe] payment intent fetch failed", {
      paymentIntentId,
      status: res.status,
    });
    return null;
  }
  const pi = (await res.json()) as {
    latest_charge?: {
      balance_transaction?:
        | {
            fee?: number;
            net?: number;
            currency?: string;
            exchange_rate?: number | null;
          }
        | string
        | null;
    } | string | null;
  };
  const charge = typeof pi.latest_charge === "object" ? pi.latest_charge : null;
  const bt =
    charge && typeof charge.balance_transaction === "object"
      ? charge.balance_transaction
      : null;
  if (!bt || typeof bt.fee !== "number" || typeof bt.net !== "number" || !bt.currency) {
    console.warn("[stripe] balance transaction not available yet", { paymentIntentId });
    return null;
  }
  return {
    feeMinor: bt.fee,
    netMinor: bt.net,
    currency: bt.currency,
    exchangeRate: typeof bt.exchange_rate === "number" ? bt.exchange_rate : null,
  };
}

// Session totals for the Ops "sync costs" backfill on readings paid
// before migration 0011 (the webhook captures these directly for new
// payments). amount_tax is the VAT inside amount_total.
export async function fetchSessionTotals(
  env: Env,
  sessionId: string,
): Promise<{
  amountTotal: number | null;
  amountTax: number | null;
  paymentIntentId: string | null;
} | null> {
  const res = await fetch(
    `${STRIPE_API_BASE}/checkout/sessions/${encodeURIComponent(sessionId)}`,
    { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } },
  );
  if (!res.ok) {
    console.warn("[stripe] session totals fetch failed", {
      sessionId,
      status: res.status,
    });
    return null;
  }
  const session = (await res.json()) as {
    amount_total?: number | null;
    total_details?: { amount_tax?: number | null } | null;
    payment_intent?: string | null;
  };
  return {
    amountTotal: typeof session.amount_total === "number" ? session.amount_total : null,
    amountTax:
      typeof session.total_details?.amount_tax === "number"
        ? session.total_details.amount_tax
        : null,
    paymentIntentId: session.payment_intent ?? null,
  };
}

// Random promo code suffix: 4 chars from an unambiguous alphabet (no
// O/0/I/1) so codes are easy to read aloud / type from an email.
function randomPromoCode(prefix: string): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  let suffix = "";
  for (const b of bytes) suffix += alphabet[b % alphabet.length];
  return `${prefix}-${suffix}`;
}

export interface CreatedPromo {
  couponId: string;
  promotionCodeId: string;
  code: string;
}

// Create a single-use percentage-off promo: a Stripe coupon (duration
// once) + a promotion_code that wraps it. Used by the admin Ops page for
// apology / win-back codes. The promotion_code `code` must be unique
// account-wide, so we retry once with a fresh suffix on a collision (the
// coupon is created once and reused across attempts — an orphan coupon
// is harmless if both attempts somehow fail).
export async function createPromo(
  env: Env,
  args: {
    readingId: string;
    percentOff: number;
    expiresAtUnix: number | null;
    maxRedemptions: number;
    codePrefix: string;
  },
): Promise<CreatedPromo> {
  const headers = {
    Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
    "Content-Type": "application/x-www-form-urlencoded",
    "Stripe-Version": STRIPE_PROMO_API_VERSION,
  };

  // 1. Coupon
  const couponParams = new URLSearchParams();
  couponParams.append("percent_off", String(args.percentOff));
  couponParams.append("duration", "once");
  couponParams.append("name", `Yıldızname %${args.percentOff} indirim`);
  couponParams.append("metadata[reading_id]", args.readingId);
  const couponRes = await fetch(`${STRIPE_API_BASE}/coupons`, {
    method: "POST",
    headers,
    body: couponParams,
  });
  if (!couponRes.ok) {
    const body = await couponRes.text().catch(() => "");
    console.error("[stripe] coupon create failed", {
      status: couponRes.status,
      body: body.slice(0, 300),
    });
    throw new Error(`Stripe coupon ${couponRes.status}`);
  }
  const coupon = (await couponRes.json()) as { id: string };

  // 2. Promotion code (retry once on a code collision)
  for (let attempt = 0; attempt < 2; attempt++) {
    const code = randomPromoCode(args.codePrefix);
    const pcParams = new URLSearchParams();
    pcParams.append("coupon", coupon.id);
    pcParams.append("code", code);
    pcParams.append("max_redemptions", String(args.maxRedemptions));
    if (args.expiresAtUnix) {
      pcParams.append("expires_at", String(args.expiresAtUnix));
    }
    pcParams.append("metadata[reading_id]", args.readingId);
    const pcRes = await fetch(`${STRIPE_API_BASE}/promotion_codes`, {
      method: "POST",
      headers,
      body: pcParams,
    });
    if (pcRes.ok) {
      const pc = (await pcRes.json()) as { id: string; code: string };
      return {
        couponId: coupon.id,
        promotionCodeId: pc.id,
        code: pc.code ?? code,
      };
    }
    const body = await pcRes.text().catch(() => "");
    console.warn("[stripe] promotion_code create failed", {
      attempt,
      status: pcRes.status,
      body: body.slice(0, 300),
    });
  }
  throw new Error("Stripe promotion_code creation failed");
}

// Live redemption status for a promotion code (Ops page used/not-used).
// Returns null on lookup failure so the caller can show "—" gracefully.
export async function fetchPromoRedemptions(
  env: Env,
  promotionCodeId: string,
): Promise<{ timesRedeemed: number; active: boolean } | null> {
  const res = await fetch(
    `${STRIPE_API_BASE}/promotion_codes/${encodeURIComponent(promotionCodeId)}`,
    {
      headers: {
        Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
        "Stripe-Version": STRIPE_PROMO_API_VERSION,
      },
    },
  );
  if (!res.ok) {
    console.warn("[stripe] promo status fetch failed", {
      promotionCodeId,
      status: res.status,
    });
    return null;
  }
  const pc = (await res.json()) as {
    times_redeemed?: number;
    active?: boolean;
  };
  return { timesRedeemed: pc.times_redeemed ?? 0, active: pc.active ?? true };
}

// Verify the Stripe webhook signature header. Header format is
// "t=TIMESTAMP,v1=SIG[,v0=...]". The signed payload is
// `${timestamp}.${rawBody}` HMAC-SHA256'd with the webhook signing
// secret. Implementation uses Web Crypto so it runs on Workers without
// any Node shim. Constant-time compare against any v1 signature in the
// header.
export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
): Promise<boolean> {
  if (!header) return false;
  const parts: Record<string, string[]> = {};
  for (const seg of header.split(",")) {
    const [k, v] = seg.split("=");
    if (k && v) (parts[k] = parts[k] || []).push(v);
  }
  const timestamp = parts.t?.[0];
  const signatures = parts.v1 || [];
  if (!timestamp || !signatures.length) return false;

  // Reject signatures older than 5 minutes to mitigate replay.
  const now = Math.floor(Date.now() / 1000);
  if (Math.abs(now - parseInt(timestamp, 10)) > 300) return false;

  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await crypto.subtle.sign(
    "HMAC",
    key,
    enc.encode(`${timestamp}.${payload}`),
  );
  const computed = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  for (const expected of signatures) {
    if (computed.length !== expected.length) continue;
    let diff = 0;
    for (let i = 0; i < computed.length; i++) {
      diff |= computed.charCodeAt(i) ^ expected.charCodeAt(i);
    }
    if (diff === 0) return true;
  }
  return false;
}
