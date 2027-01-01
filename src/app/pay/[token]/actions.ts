"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { createFreshAdminClient } from "@/lib/supabase/admin";
import { loadPayContext, type PayLookup } from "@/lib/pay-context";
import { openCardCheckout, reconcileCardCheckout } from "@/lib/card-checkout";
import { isUuid } from "@/lib/pay-url";
import { isCardPaymentsOn } from "@/lib/stripe";

/**
 * "Pay by card" on the public pay page. No sign-in: the pay token is the
 * credential. Everything is read again here: the amount comes from the
 * database, never from the form.
 */
export async function startCardCheckoutAction(formData: FormData) {
  const token = String(formData.get("token") ?? "");
  // Checked before it goes anywhere near a query or a redirect target.
  if (!isUuid(token)) throw new Error("Invoice not found.");
  const page = `/pay/${token.toLowerCase()}`;
  // Lands on the card section, where the page says what happened.
  const failed = `${page}?error=1#card-heading`;

  let ctx: PayLookup = null;
  let loadFailed = false;
  try {
    ctx = await loadPayContext(token);
  } catch (e) {
    console.error("[card] could not load the invoice for checkout", e);
    loadFailed = true;
  }
  if (loadFailed) redirect(failed);
  if (!ctx) throw new Error("Invoice not found.");

  // Paid, withdrawn, card not on offer…: the page itself explains.
  if (ctx === "unavailable" || ctx.state !== "due" || !isCardPaymentsOn()) {
    redirect(page);
  }

  let url: string | null = null;
  let settled = false;
  try {
    const admin = createFreshAdminClient();
    const reconciled = await reconcileCardCheckout(admin, ctx.kind, ctx.itemId);
    if (reconciled.recorded) {
      // The checkout they already had open was paid: nothing to open.
      settled = true;
      if (ctx.kind === "custom") revalidatePath(`/invoices/${ctx.itemId}`);
      if (ctx.stageId) revalidatePath(`/stages/${ctx.stageId}`);
      revalidatePath("/");
    } else if (!reconciled.unknown) {
      url = await openCardCheckout(admin, ctx, reconciled.open);
    }
  } catch (e) {
    console.error("[card] could not start the checkout", e);
  }
  if (settled) redirect(`${page}?paid=1`);
  redirect(url ?? failed);
}
