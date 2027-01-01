import { notFound } from "next/navigation";
import { createFreshAdminClient } from "@/lib/supabase/admin";
import { loadPayContext } from "@/lib/pay-context";
import { reconcileCardCheckout } from "@/lib/card-checkout";
import { cardCharge, cardTooSmall } from "@/lib/card-charge";
import { isCardPaymentsOn } from "@/lib/stripe";
import PayView, { PayUnavailable } from "./_PayView";
import { startCardCheckoutAction } from "./actions";

/**
 * Public "Pay this invoice" page. No sign-in: the unguessable token in
 * the link is the credential, so the link can go in an invoice PDF, an
 * email or a text. The page always shows what is owed NOW; a card
 * checkout is opened fresh for that amount when "Pay by card" is pressed.
 */
export const dynamic = "force-dynamic";

// Title, noindex and the zoomable viewport are set in layout.tsx.

export default async function PayPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<{ paid?: string | string[]; error?: string | string[] }>;
}) {
  const { token } = await params;
  const sp = await searchParams;

  // Throws if the invoice can't be read (error.tsx): better a "try
  // again" than a guessed amount.
  let ctx = await loadPayContext(token);
  if (!ctx) notFound();
  if (ctx === "unavailable") return <PayUnavailable />;

  const cardOn = isCardPaymentsOn();
  let checkoutUnknown = false;
  if (cardOn) {
    // If this invoice has a card checkout on record, ask Stripe about it:
    // someone landing back here after paying must see "paid" (and must
    // not be offered the card form again) even if Stripe's own
    // notification hasn't arrived yet.
    const reconciled = await reconcileCardCheckout(createFreshAdminClient(), ctx.kind, ctx.itemId);
    checkoutUnknown = reconciled.unknown;
    if (reconciled.recorded) {
      const again = await loadPayContext(token);
      if (!again) notFound();
      if (again === "unavailable") return <PayUnavailable />;
      ctx = again;
    }
  }

  const charge = cardCharge(ctx.balance);
  const card = cardOn && ctx.state === "due" && !cardTooSmall(charge) ? charge : null;

  return (
    <PayView
      token={ctx.payToken}
      heading={ctx.heading}
      eyebrow={ctx.eyebrow}
      detail={ctx.detail}
      reference={ctx.invoiceNumber ?? ctx.heading}
      pdfUrl={ctx.pdfUrl}
      total={ctx.total}
      payments={ctx.payments}
      balance={ctx.balance}
      state={ctx.state}
      card={card}
      checkoutUnknown={checkoutUnknown}
      returned={sp.paid === "1"}
      failed={sp.error === "1"}
      payByCard={startCardCheckoutAction}
    />
  );
}
