/**
 * The card checkout behind "Pay by card" on /pay/<token>.
 *
 * A Stripe Checkout Session is created on demand for exactly what is owed
 * at that moment (the balance plus the convenience fee) and lives for
 * about half an hour. An invoice has AT MOST ONE open checkout, tracked
 * in card_checkouts, so that:
 *   - two tabs (or a double tap) can't both pay the same invoice;
 *   - when staff mark the invoice paid by hand, change it or delete it,
 *     the open checkout is cancelled first (retireCardCheckout);
 *   - a checkout that was paid is recorded when the client lands back on
 *     the pay page, even if Stripe's webhook is late (reconcile).
 *
 * Server-only. Everything here uses a SERVICE-ROLE client.
 */
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  getStripe,
  isCardPaymentsOn,
  isMissingResource,
  STRIPE_APP_TAG,
} from "@/lib/stripe";
import {
  recordPaidSession,
  type CardPaymentNotice,
  type CardRecordResult,
  type PayKind,
} from "@/lib/card-payments";
import { notifyCardPayment } from "@/lib/card-payment-notify";
import { cardCharge, cardTooSmall } from "@/lib/card-charge";
import { loadPayContext, type PayContext, type PayLookup } from "@/lib/pay-context";
import { payUrlFor } from "@/lib/pay-url";

// Stripe allows 30 min to 24 h. Kept as short as it goes (plus a margin
// for clock differences) so a checkout can't linger long after the
// invoice it was opened for has changed.
const CHECKOUT_TTL_SECONDS = 35 * 60;
// Don't hand the client a checkout that's about to lapse under them.
const REUSE_MIN_REMAINING_SECONDS = 5 * 60;

// Page loads and staff clicks wait on these lookups, so don't let a slow
// Stripe hold them for the SDK's full timeout and retries.
const QUICK = { timeout: 5_000, maxNetworkRetries: 0 } as const;

/** Stand-ins for tests; production uses the real ones. */
export type CheckoutDeps = {
  stripe?: Stripe;
  cardOn?: boolean;
  notify?: (n: CardPaymentNotice) => Promise<void>;
  reload?: (token: string, admin: SupabaseClient) => Promise<PayLookup>;
  now?: () => number;
};

const stripeOf = (deps: CheckoutDeps) => deps.stripe ?? getStripe();
const cardOn = (deps: CheckoutDeps) => deps.cardOn ?? isCardPaymentsOn();
const notifyOf = (deps: CheckoutDeps) => deps.notify ?? notifyCardPayment;

export type OpenCheckout = {
  id: string;
  url: string | null;
  amountTotal: number | null;
  /** Unix seconds. */
  expiresAt: number;
};

type Pointer = { stripe_session_id: string; expires_at: string | null };

/** The checkout on record can no longer be open at Stripe (with a margin
 *  for clock differences). */
function lapsed(pointer: Pointer, nowMs: number): boolean {
  const at = pointer.expires_at ? Date.parse(pointer.expires_at) : NaN;
  return Number.isFinite(at) && nowMs > at + 5 * 60 * 1000;
}

async function readPointer(
  admin: SupabaseClient,
  kind: PayKind,
  itemId: string,
): Promise<{ pointer: Pointer | null; failed: boolean }> {
  const { data, error } = await admin
    .from("card_checkouts")
    .select("stripe_session_id, expires_at")
    .eq("kind", kind)
    .eq("item_id", itemId)
    .maybeSingle();
  if (error) return { pointer: null, failed: true };
  return { pointer: (data as Pointer | null) ?? null, failed: false };
}

const forget = (
  admin: SupabaseClient,
  kind: PayKind,
  itemId: string,
  sessionId: string,
) =>
  admin
    .from("card_checkouts")
    .delete()
    .eq("kind", kind)
    .eq("item_id", itemId)
    .eq("stripe_session_id", sessionId);

export type Reconciled = {
  /** A checkout for this invoice that is still open at Stripe. */
  open: OpenCheckout | null;
  /**
   * Stripe (or our own record) couldn't be read: treat the checkout as
   * possibly paid and don't start another one.
   */
  unknown: boolean;
  /** A payment was just recorded: re-read the invoice. */
  recorded: CardRecordResult | null;
};

/**
 * Look at the checkout an invoice is pointing at and bring our records in
 * line with Stripe, WITHOUT cancelling anything: record it if it was
 * paid, forget it if it expired, hand it back if it's still open.
 *
 * This is what makes a payment show up when the client returns to the pay
 * page even if the webhook is late. Never throws.
 */
export async function reconcileCardCheckout(
  admin: SupabaseClient,
  kind: PayKind,
  itemId: string,
  deps: CheckoutDeps = {},
): Promise<Reconciled> {
  const none: Reconciled = { open: null, unknown: false, recorded: null };
  const unknown: Reconciled = { open: null, unknown: true, recorded: null };
  // Card payments are off here: nothing to look at, nothing to offer.
  if (!cardOn(deps)) return none;
  try {
    const { pointer, failed } = await readPointer(admin, kind, itemId);
    if (failed) return unknown;
    if (!pointer) return none;
    const sessionId = pointer.stripe_session_id;
    const nowMs = deps.now?.() ?? Date.now();

    let session: Stripe.Checkout.Session;
    try {
      session = await stripeOf(deps).checkout.sessions.retrieve(
        sessionId,
        undefined,
        QUICK,
      );
    } catch (e) {
      if (isMissingResource(e)) {
        // This key doesn't know the checkout. Once it must have lapsed,
        // forget it; before that it may belong to another key and still
        // be payable there, so keep it and stay out.
        if (!lapsed(pointer, nowMs)) return unknown;
        await forget(admin, kind, itemId, sessionId);
        return none;
      }
      return unknown;
    }

    if (
      session.metadata?.app !== STRIPE_APP_TAG ||
      session.metadata?.item_id !== itemId
    ) {
      await forget(admin, kind, itemId, sessionId);
      return none;
    }
    if (session.payment_status === "paid") {
      const recorded = await recordPaidSession(admin, session, {
        notify: notifyOf(deps),
      });
      // "ignored" = paid but not something we could record. Money has
      // moved, so don't let that read as "nothing outstanding".
      if (recorded.outcome === "ignored") return unknown;
      return { open: null, unknown: false, recorded };
    }
    if (session.status === "open") {
      return {
        open: {
          id: session.id,
          url: session.url,
          amountTotal: session.amount_total,
          expiresAt: session.expires_at,
        },
        unknown: false,
        recorded: null,
      };
    }
    if (session.status === "expired") {
      await forget(admin, kind, itemId, sessionId);
      return none;
    }
    // Finished but not (yet) paid: can't happen with card-only checkout,
    // but if it ever does, don't let a second checkout start on top of it.
    return unknown;
  } catch (e) {
    console.error("[card] reconciling a checkout failed:", kind, itemId, e);
    return unknown;
  }
}

/**
 * none     nothing open that could still be paid
 * expired  there was a checkout, and it is now cancelled (or had lapsed)
 * paid     it turned out to be paid; that payment has just been recorded:
 *          the invoice changed under the caller
 * unknown  couldn't confirm it's dead (Stripe unreachable, …), so it may
 *          still be payable for up to half an hour
 */
export type CheckoutRetired = "none" | "expired" | "paid" | "unknown";

/** What a staff action says when a card payment beat it. */
export const CARD_PAYMENT_JUST_CAME_IN =
  "A card payment just came in for this invoice. Refresh to see it.";

/**
 * Cancel the checkout still open for an invoice, if any, so a client who
 * already has the card form open can't pay an invoice that staff are
 * marking paid, changing or deleting right now. Call it BEFORE the
 * change; on "paid" stop and tell the person (CARD_PAYMENT_JUST_CAME_IN).
 *
 * Never throws. With card payments off it does nothing; with no checkout
 * on record (almost always) it is one small read.
 */
export async function retireCardCheckout(
  kind: PayKind,
  itemId: string,
  deps: CheckoutDeps & { admin?: SupabaseClient } = {},
): Promise<CheckoutRetired> {
  if (!cardOn(deps)) return "none";
  try {
    if (!deps.admin && !process.env.SUPABASE_SERVICE_ROLE_KEY) return "unknown";
    const admin = deps.admin ?? createAdminClient();
    const { pointer, failed } = await readPointer(admin, kind, itemId);
    if (failed) return "unknown";
    if (!pointer) return "none";
    const sessionId = pointer.stripe_session_id;
    const nowMs = deps.now?.() ?? Date.now();
    const unseen = async (): Promise<CheckoutRetired> => {
      if (!lapsed(pointer, nowMs)) return "unknown";
      await forget(admin, kind, itemId, sessionId);
      return "none";
    };

    const stripe = stripeOf(deps);
    try {
      await stripe.checkout.sessions.expire(sessionId, undefined, QUICK);
      await forget(admin, kind, itemId, sessionId);
      return "expired";
    } catch (e) {
      if (isMissingResource(e)) return unseen();
      // Otherwise: it had already lapsed, it was just paid, or Stripe is
      // unreachable. Find out which before letting go of it.
    }

    let session: Stripe.Checkout.Session;
    try {
      session = await stripe.checkout.sessions.retrieve(sessionId, undefined, QUICK);
    } catch (e) {
      if (isMissingResource(e)) return unseen();
      return "unknown";
    }
    if (session.payment_status === "paid") {
      const recorded = await recordPaidSession(admin, session, {
        notify: notifyOf(deps),
      });
      if (recorded.outcome === "ignored") {
        await forget(admin, kind, itemId, sessionId);
        return "none";
      }
      return "paid";
    }
    if (session.status === "expired") {
      await forget(admin, kind, itemId, sessionId);
      return "expired";
    }
    return "unknown";
  } catch (e) {
    console.error("[card] retiring a checkout failed:", kind, itemId, e);
    return "unknown";
  }
}

/**
 * retireCardCheckout for a whole stage: its own invoice and every
 * extension and fee invoice on it. For deleting a stage. "paid" if any of
 * them turned out to be paid, "unknown" if any couldn't be confirmed
 * dead, otherwise "expired" or "none". Never throws; with nothing open it
 * is three small reads.
 */
export async function retireStageCardCheckouts(
  stageId: string,
  deps: CheckoutDeps & { admin?: SupabaseClient } = {},
): Promise<CheckoutRetired> {
  if (!cardOn(deps)) return "none";
  try {
    if (!deps.admin && !process.env.SUPABASE_SERVICE_ROLE_KEY) return "unknown";
    const admin = deps.admin ?? createAdminClient();
    const [exts, fees] = await Promise.all([
      admin.from("stage_extensions").select("id").eq("stage_id", stageId),
      admin.from("stage_fees").select("id").eq("stage_id", stageId),
    ]);
    if (exts.error || fees.error) return "unknown";
    const ids = [
      stageId,
      ...(exts.data ?? []).map((r) => r.id as string),
      ...(fees.data ?? []).map((r) => r.id as string),
    ];
    const { data: open, error } = await admin
      .from("card_checkouts")
      .select("kind, item_id")
      .in("item_id", ids);
    if (error) return "unknown";
    let result: CheckoutRetired = "none";
    for (const row of (open ?? []) as { kind: PayKind; item_id: string }[]) {
      // A custom invoice linked to the stage stays (it outlives the stage).
      if (row.kind === "custom") continue;
      const r = await retireCardCheckout(row.kind, row.item_id, { ...deps, admin });
      if (r === "paid") return "paid";
      if (r === "unknown") result = "unknown";
      else if (r === "expired" && result === "none") result = "expired";
    }
    return result;
  } catch (e) {
    console.error("[card] retiring a stage's checkouts failed:", stageId, e);
    return "unknown";
  }
}

/** What the checkout calls the invoice. */
export function checkoutLabel(
  ctx: Pick<PayContext, "kind" | "title" | "invoiceNumber">,
): string {
  if (ctx.kind === "custom") return ctx.title;
  return ctx.invoiceNumber
    ? `${ctx.title}, invoice ${ctx.invoiceNumber}`
    : `${ctx.title} invoice`;
}

/**
 * Returns the Stripe checkout URL for what's owed right now, or null if
 * this request lost out (a concurrent tap, or the invoice changed while
 * the checkout was being created). Throws if Stripe refuses.
 *
 * `ctx` must be freshly loaded and `open` freshly reconciled: the amount
 * comes from the database, never from the page.
 */
export async function openCardCheckout(
  admin: SupabaseClient,
  ctx: PayContext,
  open: OpenCheckout | null,
  deps: CheckoutDeps = {},
): Promise<string | null> {
  if (!cardOn(deps)) return null;
  if (ctx.state !== "due") return null;
  const charge = cardCharge(ctx.balance);
  if (cardTooSmall(charge)) return null;
  const back = payUrlFor(ctx.payToken);
  if (!back) return null;

  const stripe = stripeOf(deps);
  const now = Math.floor((deps.now?.() ?? Date.now()) / 1000);

  if (open) {
    const fresh = open.expiresAt - now > REUSE_MIN_REMAINING_SECONDS;
    if (open.url && fresh && open.amountTotal === charge.chargeCents) return open.url;
    // The balance changed (or it's nearly lapsed): retire it before
    // replacing. Throws if it was paid in the meantime; the page reload
    // after the error then records that payment.
    await stripe.checkout.sessions.expire(open.id);
  }

  const label = checkoutLabel(ctx);
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = [
    {
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: charge.balanceCents,
        product_data: {
          name: label,
          ...(ctx.address ? { description: ctx.address } : {}),
        },
      },
    },
  ];
  if (charge.feeCents > 0) {
    lineItems.push({
      quantity: 1,
      price_data: {
        currency: "usd",
        unit_amount: charge.feeCents,
        product_data: { name: `Convenience fee (${charge.feePercent}%)` },
      },
    });
  }

  const metadata: Record<string, string> = {
    app: STRIPE_APP_TAG,
    kind: ctx.kind,
    item_id: ctx.itemId,
    ...(ctx.stageId ? { parent_stage_id: ctx.stageId } : {}),
    // What to credit the invoice (the fee is on top).
    credit_cents: String(charge.balanceCents),
  };
  // Only when one person pays (see PayContext.payerEmail).
  const email = ctx.payerEmail;

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    // Cards only: they settle on the spot, so a finished checkout is a
    // paid one (no bank debits left pending for days).
    payment_method_types: ["card"],
    submit_type: "pay",
    line_items: lineItems,
    client_reference_id: ctx.itemId,
    metadata,
    payment_intent_data: {
      description: [label, ctx.address].filter(Boolean).join(", ").slice(0, 500),
      metadata,
      // Stripe emails the card receipt here.
      ...(email ? { receipt_email: email } : {}),
    },
    ...(email ? { customer_email: email } : {}),
    success_url: `${back}?paid=1`,
    cancel_url: back,
    expires_at: now + CHECKOUT_TTL_SECONDS,
  });

  // From here the new session exists at Stripe but its URL has gone
  // nowhere; if we back out, nobody can ever pay it.
  const backOut = async () => {
    await stripe.checkout.sessions.expire(session.id).catch(() => {});
    await forget(admin, ctx.kind, ctx.itemId, session.id);
    return null;
  };

  // Claim the invoice's single "open checkout" slot, compare-and-set
  // against what we saw. Losing means a concurrent tap got there first.
  const row = {
    kind: ctx.kind,
    item_id: ctx.itemId,
    stripe_session_id: session.id,
    amount_cents: charge.chargeCents,
    expires_at: new Date(session.expires_at * 1000).toISOString(),
  };
  let claimed = false;
  if (open) {
    const { data, error } = await admin
      .from("card_checkouts")
      .update(row)
      .eq("kind", ctx.kind)
      .eq("item_id", ctx.itemId)
      .eq("stripe_session_id", open.id)
      .select("stripe_session_id");
    claimed = !error && (data ?? []).length > 0;
  } else {
    const { error } = await admin.from("card_checkouts").insert(row);
    claimed = !error;
  }
  if (!claimed) return backOut();

  // Now that it's on record, staff actions will cancel it when the
  // invoice changes, but one that ran while Stripe was creating it had
  // nothing to cancel. So re-read: only send the client on if this
  // checkout is still exactly what's owed.
  let latest: PayLookup;
  try {
    latest = await (deps.reload ?? loadPayContext)(ctx.payToken, admin);
  } catch {
    return backOut();
  }
  if (
    latest === null ||
    latest === "unavailable" ||
    latest.state !== "due" ||
    cardCharge(latest.balance).chargeCents !== charge.chargeCents
  ) {
    return backOut();
  }
  const after = await readPointer(admin, ctx.kind, ctx.itemId);
  if (after.failed || after.pointer?.stripe_session_id !== session.id) {
    return backOut();
  }

  return session.url;
}
