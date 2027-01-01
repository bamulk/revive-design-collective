import { NextResponse, type NextRequest } from "next/server";
import { revalidatePath } from "next/cache";
import type Stripe from "stripe";
import { getStripe, isCardPaymentsOn } from "@/lib/stripe";
import { createAdminClient } from "@/lib/supabase/admin";
import { recordPaidSession, type CardRecordResult } from "@/lib/card-payments";
import { notifyCardPayment, notifyCardRefund } from "@/lib/card-payment-notify";
import { handleCardRefund } from "@/lib/card-refunds";

export const runtime = "nodejs";
// Signature checking needs the raw, unparsed body: never cached.
export const dynamic = "force-dynamic";

/**
 * Stripe webhook. Subscribe it (Stripe > Developers > Webhooks) to:
 *   checkout.session.completed
 *   checkout.session.async_payment_succeeded
 *   refund.created
 *
 * A paid checkout is recorded against its invoice (stage, extension,
 * extra fee or custom invoice) for the BALANCE it paid; the convenience
 * fee on top is not credited. See src/lib/card-payments.ts for the rules.
 * The pay page records the same checkout itself if this is late, and
 * either order is safe.
 *
 * A refund of one of our card payments only tells the admins (the app
 * keeps no refund ledger). See src/lib/card-refunds.ts.
 *
 * Checked with STRIPE_WEBHOOK_SECRET. Answers 503 while card payments are
 * off, 400 for a bad signature, 2xx for anything it deliberately skips,
 * and 500 only when recording failed, so Stripe retries exactly the
 * deliveries that need it.
 */
export async function POST(req: NextRequest) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!isCardPaymentsOn() || !secret) {
    return NextResponse.json({ error: "card payments are off" }, { status: 503 });
  }

  const sig = req.headers.get("stripe-signature");
  if (!sig) {
    return NextResponse.json({ error: "missing signature" }, { status: 400 });
  }
  const rawBody = await req.text();

  let event: Stripe.Event;
  try {
    event = getStripe().webhooks.constructEvent(rawBody, sig, secret);
  } catch (e) {
    console.warn(
      "[stripe webhook] signature check failed:",
      e instanceof Error ? e.message : e,
    );
    return NextResponse.json({ error: "invalid signature" }, { status: 400 });
  }

  if (event.type === "refund.created") {
    return handleRefund(event.data.object as Stripe.Refund);
  }

  if (
    event.type !== "checkout.session.completed" &&
    event.type !== "checkout.session.async_payment_succeeded"
  ) {
    return NextResponse.json({ ok: true, ignored: event.type });
  }

  const session = event.data.object as Stripe.Checkout.Session;
  if (session.payment_status !== "paid") {
    return NextResponse.json({ ok: true, skipped: "not paid" });
  }

  let result: CardRecordResult;
  try {
    result = await recordPaidSession(createAdminClient(), session, {
      paidAt: new Date(event.created * 1000),
      notify: notifyCardPayment,
    });
  } catch (e) {
    console.error(
      "[stripe webhook] could not record the payment:",
      session.id,
      e instanceof Error ? e.message : e,
    );
    return NextResponse.json({ ok: false }, { status: 500 });
  }

  if (result.outcome === "ignored") {
    return NextResponse.json({ ok: true, skipped: "not ours" });
  }

  revalidateFor(result.kind, result.itemId, result.stageId ?? null);
  console.log("[stripe webhook]", result.outcome, result.kind, result.itemId, session.id);
  return NextResponse.json({ ok: true, outcome: result.outcome });
}

async function handleRefund(refund: Stripe.Refund) {
  try {
    const r = await handleCardRefund(createAdminClient(), refund, notifyCardRefund);
    if (r.outcome === "ignored") {
      return NextResponse.json({ ok: true, skipped: "not ours" });
    }
    console.log("[stripe webhook] refund told", refund.id, r.payment?.stripe_session_id);
    return NextResponse.json({ ok: true, outcome: "told" });
  } catch (e) {
    console.error(
      "[stripe webhook] could not handle the refund:",
      refund?.id,
      e instanceof Error ? e.message : e,
    );
    return NextResponse.json({ ok: false }, { status: 500 });
  }
}

/** The pages that show what a card payment changed. */
function revalidateFor(
  kind: CardRecordResult["kind"],
  itemId: string | undefined,
  stageId: string | null,
) {
  try {
    if (kind === "custom" && itemId) {
      revalidatePath(`/invoices/${itemId}`);
      revalidatePath("/invoices");
    }
    if (stageId) revalidatePath(`/stages/${stageId}`);
    revalidatePath("/");
    revalidatePath("/finance");
    revalidatePath("/portal");
  } catch (e) {
    console.error("[card] revalidate failed:", e);
  }
}
