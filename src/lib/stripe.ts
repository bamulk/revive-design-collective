import Stripe from "stripe";

/**
 * Card payments are ON only when both Stripe keys are set: the secret key
 * (to open a checkout) and the webhook signing secret (to hear that it was
 * paid). With either missing, nothing anywhere offers a card: no pay
 * buttons, no card wording in emails or PDFs, and the webhook answers 503.
 * The pay page still works and shows the other ways to pay.
 */
export function isCardPaymentsOn(): boolean {
  return (
    !!process.env.STRIPE_SECRET_KEY?.trim() &&
    !!process.env.STRIPE_WEBHOOK_SECRET?.trim()
  );
}

let _stripe: Stripe | null = null;
export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) throw new Error("STRIPE_SECRET_KEY is not set");
  if (!_stripe) {
    // No apiVersion pinned: the account's default, so an SDK update
    // never turns into a type mismatch. A short timeout and one retry:
    // the SDK's own default (80 s, three tries) could hold a client's
    // "Pay by card" tap for minutes when Stripe is slow.
    _stripe = new Stripe(key, { timeout: 8_000, maxNetworkRetries: 1 });
  }
  return _stripe;
}

/**
 * Stamped on every checkout this app opens, so the webhook ignores
 * checkouts made by anything else sharing the Stripe account.
 */
export const STRIPE_APP_TAG = "revive-design-collective";

/**
 * True when Stripe says the object doesn't exist (e.g. a test checkout
 * looked up with a live key), as opposed to Stripe being unreachable.
 */
export function isMissingResource(err: unknown): boolean {
  return (
    err instanceof Stripe.errors.StripeInvalidRequestError &&
    err.code === "resource_missing"
  );
}
