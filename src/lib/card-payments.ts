/**
 * Turns a paid Stripe checkout into a payment on its invoice.
 *
 * Shared by the Stripe webhook and by the pay page / staff actions (which
 * pick up a finished checkout themselves, in case the webhook is late).
 * Always called with a SERVICE-ROLE client: the payer isn't signed in.
 *
 * The four invoice kinds record differently:
 *   stage      a row in stage_payments (method "card"), the stage
 *              invoice's ledger; its trigger stamps stages.paid_at once
 *              the total is covered
 *   extension  stage_extensions.paid_at, only when the amount paid is the
 *              extension's amount now; one whose amount was changed after
 *              the checkout opened is NOT marked paid, the money is logged
 *              as unapplied ("amount_changed") and the admins are told
 *   fee        stage_fees.status = 'paid'
 *   custom     a row in invoice_payments (method "card"), the custom
 *              invoice's ledger; its trigger marks the invoice paid once
 *              the total is covered
 *
 * Rules:
 *   - Safe to repeat. Stripe retries its notifications, and the webhook
 *     and the pay page can both see the same checkout. card_payments is
 *     read first: a checkout already logged there is a "duplicate" and
 *     nothing is written, even if staff have since deleted the payment or
 *     unmarked the invoice (a redelivery must not put it back). A run that
 *     applied the payment and died before logging it is finished by the
 *     next one: the checkout's id on what it paid shows it was applied.
 *   - The invoice is credited with the BALANCE that was being paid
 *     (credit_cents, which only this server sets), never the card total:
 *     the convenience fee on top is not part of the invoice.
 *   - Money that arrives for an invoice already paid another way, or one
 *     that is gone or can no longer take a payment, is never dropped and
 *     never double-credited: it is logged in card_payments as unapplied
 *     and the admins are told, so someone can refund it.
 *   - Never record an extension, fee or custom invoice payment in
 *     stage_payments: that ledger is the STAGE invoice's. Each kind has
 *     its own branch below, and an unknown kind is a type error.
 */
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { STRIPE_APP_TAG } from "@/lib/stripe";
import { isUuid } from "@/lib/pay-url";
import { pacificISO } from "@/lib/time";
import { usdCents } from "@/lib/card-charge";

/** Keep in step with the kind checks in migration 081. */
export type PayKind = "stage" | "extension" | "fee" | "custom";

export function isPayKind(v: unknown): v is PayKind {
  return v === "stage" || v === "extension" || v === "fee" || v === "custom";
}

/**
 * recorded        the payment was applied to its invoice just now
 * duplicate       this checkout was already dealt with (a retry, or the
 *                 other of webhook / pay page got there first)
 * already_paid    the invoice was marked paid another way first: the
 *                 money is logged as unapplied, for a refund
 * not_found       the invoice is gone or can't take a payment (void,
 *                 cancelled, withdrawn): logged as unapplied
 * amount_changed  an extension whose amount was changed after its checkout
 *                 opened: not marked paid, logged as unapplied
 * ignored         not a paid checkout of this app; nothing was written
 */
export type CardRecordOutcome =
  | "recorded"
  | "duplicate"
  | "already_paid"
  | "not_found"
  | "amount_changed"
  | "ignored";

export type CardRecordResult = {
  outcome: CardRecordOutcome;
  kind?: PayKind;
  itemId?: string;
  stageId?: string | null;
};

/** What a card payment did, for the people who need to know. */
export type CardPaymentNotice = {
  outcome: "recorded" | "already_paid" | "not_found" | "amount_changed";
  kind: PayKind;
  /** The invoice's own row: the stage, extension, fee or invoice. */
  itemId: string;
  /** The stage it belongs to (a custom invoice's linked stage, if any). */
  stageId: string | null;
  sessionId: string;
  paymentIntent: string | null;
  credited: number;
  fee: number;
  charged: number;
  /** A stage or custom invoice now has more paid than its total. */
  overpaidBy?: number;
};

/** What the checkout says it is paying. Null = not ours / unusable. */
export function readPaidSession(session: Stripe.Checkout.Session): {
  kind: PayKind;
  itemId: string;
  stageId: string | null;
  creditCents: number;
  chargedCents: number;
  feeCents: number;
} | null {
  if (session.payment_status !== "paid") return null;
  const meta = session.metadata ?? {};
  if (meta.app !== STRIPE_APP_TAG) return null;
  if (!isPayKind(meta.kind) || !isUuid(meta.item_id)) return null;
  const kind = meta.kind;
  const itemId = meta.item_id.toLowerCase();
  let stageId = isUuid(meta.parent_stage_id) ? meta.parent_stage_id.toLowerCase() : null;
  if (kind === "stage") stageId = itemId;

  const usdCurrency = (session.currency ?? "usd").toLowerCase() === "usd";
  if (!usdCurrency) return null;
  const chargedCents = session.amount_total ?? 0;
  const creditCents = Number(meta.credit_cents);
  // What to credit can't be missing, and can't be more than the card was
  // charged.
  if (!Number.isInteger(creditCents) || creditCents <= 0) return null;
  if (chargedCents > 0 && creditCents > chargedCents) return null;
  const feeCents = chargedCents > creditCents ? chargedCents - creditCents : 0;
  return {
    kind,
    itemId,
    stageId,
    creditCents,
    chargedCents: chargedCents > 0 ? chargedCents : creditCents,
    feeCents,
  };
}

const dollars = (cents: number) => (cents / 100).toFixed(2);

/**
 * Record a paid checkout against its invoice. See the rules at the top of
 * this file. Throws on a database failure, so the webhook answers 500 and
 * Stripe retries.
 *
 * `paidAt` is when the payment happened (the webhook knows); otherwise
 * the checkout's creation time, which is within the half hour.
 */
export async function recordPaidSession(
  admin: SupabaseClient,
  session: Stripe.Checkout.Session,
  opts: {
    paidAt?: Date;
    notify?: (n: CardPaymentNotice) => Promise<void>;
  } = {},
): Promise<CardRecordResult> {
  const paid = readPaidSession(session);
  if (!paid) {
    if (session.payment_status === "paid" && session.metadata?.app === STRIPE_APP_TAG) {
      console.error(
        `[card] paid checkout ${session.id} has no usable invoice or amount: record it by hand`,
      );
    }
    return { outcome: "ignored" };
  }
  const { kind, itemId, creditCents, chargedCents, feeCents } = paid;
  let stageId = paid.stageId;
  const paidAt = opts.paidAt ?? new Date(session.created * 1000);
  const intent =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : (session.payment_intent?.id ?? null);

  const dropPointer = () =>
    admin
      .from("card_checkouts")
      .delete()
      .eq("kind", kind)
      .eq("item_id", itemId)
      .eq("stripe_session_id", session.id);

  // Already dealt with? Then nothing is written, whatever the invoice
  // looks like now: staff may have deleted the payment or unmarked it on
  // purpose since.
  const { data: logged, error: loggedErr } = await admin
    .from("card_payments")
    .select("stripe_session_id, stage_id")
    .eq("stripe_session_id", session.id)
    .maybeSingle();
  if (loggedErr) throw new Error(`Recording card payment failed: ${loggedErr.message}`);
  if (logged) {
    await dropPointer();
    return {
      outcome: "duplicate",
      kind,
      itemId,
      stageId: (logged.stage_id as string | null) ?? stageId,
    };
  }

  let outcome: Exclude<CardRecordOutcome, "ignored" | "duplicate"> | "duplicate";

  // What a ledger row (stage or custom) says about the card payment.
  const note = [
    "Paid online",
    feeCents > 0
      ? `card charged ${usdCents(chargedCents)} incl. ${usdCents(feeCents)} convenience fee`
      : `card charged ${usdCents(chargedCents)}`,
    intent,
  ]
    .filter(Boolean)
    .join(" · ");

  if (kind === "stage") {
    // An earlier run that applied it (and died before logging it).
    const { data: mine, error: mineErr } = await admin
      .from("stage_payments")
      .select("id")
      .eq("stripe_session_id", session.id)
      .limit(1);
    if (mineErr) throw new Error(`Recording card payment failed: ${mineErr.message}`);
    if ((mine ?? []).length > 0) {
      outcome = "duplicate";
    } else {
      const { data: stage, error: stageErr } = await admin
        .from("stages")
        .select("id, status, paid_at")
        .eq("id", itemId)
        .maybeSingle();
      if (stageErr) throw new Error(`Recording card payment failed: ${stageErr.message}`);
      if (!stage || stage.status === "cancelled" || stage.status === "estimate") {
        outcome = "not_found";
      } else if (stage.paid_at) {
        // Marked paid another way (maybe by hand, with no ledger rows):
        // adding to it could even unsettle that. Kept for a refund.
        outcome = "already_paid";
      } else {
        const { error } = await admin.from("stage_payments").insert({
          stage_id: itemId,
          amount: dollars(creditCents),
          // The business's (Pacific) date: UTC is already tomorrow by
          // late afternoon there.
          paid_at: pacificISO(paidAt),
          method: "card",
          note,
          created_by: null,
          stripe_session_id: session.id,
        });
        if (!error) outcome = "recorded";
        else if (error.code === "23505") outcome = "duplicate";
        else if (error.code === "23503") outcome = "not_found";
        else throw new Error(`Recording card payment failed: ${error.message}`);
      }
    }
  } else if (kind === "extension") {
    // Paid in full or not at all: only a payment of the amount it bills
    // now marks it paid.
    const { data, error } = await admin
      .from("stage_extensions")
      .update({ paid_at: paidAt.toISOString(), stripe_session_id: session.id })
      .eq("id", itemId)
      .is("paid_at", null)
      .eq("amount", dollars(creditCents))
      .select("id, stage_id");
    if (error) throw new Error(`Recording card payment failed: ${error.message}`);
    if (data && data.length > 0) {
      outcome = "recorded";
      stageId = (data[0].stage_id as string | null) ?? stageId;
      await mirrorLatestExtension(admin, stageId);
    } else {
      const { data: row, error: readErr } = await admin
        .from("stage_extensions")
        .select("stage_id, stripe_session_id, paid_at")
        .eq("id", itemId)
        .maybeSingle();
      if (readErr) throw new Error(`Recording card payment failed: ${readErr.message}`);
      if (!row) outcome = "not_found";
      else {
        stageId = (row.stage_id as string | null) ?? stageId;
        outcome =
          row.stripe_session_id === session.id
            ? "duplicate"
            : row.paid_at
              ? "already_paid"
              : // Unpaid, and not for the amount it bills now.
                "amount_changed";
      }
    }
  } else if (kind === "fee") {
    const { data, error } = await admin
      .from("stage_fees")
      .update({
        status: "paid",
        paid_at: paidAt.toISOString(),
        stripe_session_id: session.id,
      })
      .eq("id", itemId)
      .eq("status", "sent")
      .eq("amount", dollars(creditCents))
      .select("id, stage_id");
    if (error) throw new Error(`Recording card payment failed: ${error.message}`);
    if (data && data.length > 0) {
      outcome = "recorded";
      stageId = (data[0].stage_id as string | null) ?? stageId;
    } else {
      const { data: row, error: readErr } = await admin
        .from("stage_fees")
        .select("stage_id, status, stripe_session_id, amount")
        .eq("id", itemId)
        .maybeSingle();
      if (readErr) throw new Error(`Recording card payment failed: ${readErr.message}`);
      if (!row) outcome = "not_found";
      else {
        stageId = (row.stage_id as string | null) ?? stageId;
        if (row.stripe_session_id === session.id) outcome = "duplicate";
        else if (row.status === "paid") outcome = "already_paid";
        else if (row.status === "sent") outcome = "amount_changed";
        // Pulled back (pending / dismissed) after the checkout opened.
        else outcome = "not_found";
      }
    }
  } else if (kind === "custom") {
    const { data: mine, error: mineErr } = await admin
      .from("invoice_payments")
      .select("id")
      .eq("stripe_session_id", session.id)
      .limit(1);
    if (mineErr) throw new Error(`Recording card payment failed: ${mineErr.message}`);
    const { data: inv, error: invErr } = await admin
      .from("invoices")
      .select("id, status, stage_id")
      .eq("id", itemId)
      .maybeSingle();
    if (invErr) throw new Error(`Recording card payment failed: ${invErr.message}`);
    if (inv) stageId = (inv.stage_id as string | null) ?? null;
    if ((mine ?? []).length > 0) {
      outcome = "duplicate";
    } else if (!inv || inv.status === "void") {
      // Nothing in the database stops a payment on a void invoice, so
      // this check is the guard.
      outcome = "not_found";
    } else if (inv.status === "paid") {
      outcome = "already_paid";
    } else {
      const { error } = await admin.from("invoice_payments").insert({
        invoice_id: itemId,
        amount: dollars(creditCents),
        paid_at: pacificISO(paidAt),
        method: "card",
        note,
        created_by: null,
        stripe_session_id: session.id,
      });
      if (!error) outcome = "recorded";
      else if (error.code === "23505") outcome = "duplicate";
      else if (error.code === "23503") outcome = "not_found";
      else throw new Error(`Recording card payment failed: ${error.message}`);
    }
  } else {
    // A fifth kind must get its own branch above, never fall into one.
    const unknownKind: never = kind;
    throw new Error(`Recording card payment failed: unknown kind ${String(unknownKind)}`);
  }

  // The record of the money itself. First writer wins. "duplicate" here
  // means an earlier run applied it and may have died before this step.
  const logOutcome = outcome === "recorded" || outcome === "duplicate" ? "applied" : outcome;
  const { data: logRows, error: logErr } = await admin
    .from("card_payments")
    .upsert(
      {
        stripe_session_id: session.id,
        kind,
        item_id: itemId,
        stage_id: stageId,
        base_amount: dollars(creditCents),
        fee_amount: dollars(feeCents),
        charged_amount: dollars(chargedCents),
        payment_intent: intent,
        paid_at: paidAt.toISOString(),
        outcome: logOutcome,
      },
      { onConflict: "stripe_session_id", ignoreDuplicates: true },
    )
    .select("stripe_session_id");
  if (logErr) throw new Error(`Logging card payment failed: ${logErr.message}`);
  const firstLog = (logRows ?? []).length > 0;

  // This checkout is fully dealt with: stop pointing the invoice at it.
  await dropPointer();

  // Tell the admins exactly once per payment: whichever run wrote the log
  // row does it. That holds when the webhook and the pay page record the
  // same checkout at once, and when an earlier run applied the payment
  // and died before logging (the retry logs it, and tells).
  if (firstLog && opts.notify) {
    let overpaidBy: number | undefined;
    if ((kind === "stage" || kind === "custom") && logOutcome === "applied") {
      overpaidBy = await invoiceOverpaidBy(admin, kind, itemId);
    }
    try {
      await opts.notify({
        outcome: logOutcome === "applied" ? "recorded" : logOutcome,
        kind,
        itemId,
        stageId,
        sessionId: session.id,
        paymentIntent: intent,
        credited: creditCents / 100,
        fee: feeCents / 100,
        charged: chargedCents / 100,
        ...(overpaidBy ? { overpaidBy } : {}),
      });
    } catch (e) {
      console.error("[card] could not notify about a card payment:", session.id, e);
    }
  }

  if (logOutcome !== "applied") {
    console.error(
      `[card] paid checkout ${session.id} (${kind} ${itemId}, ${usdCents(
        chargedCents,
      )}) could not be applied: ${logOutcome}; refund or sort out by hand`,
    );
  }
  return { outcome, kind, itemId, stageId };
}

/**
 * How much more than its total a stage or custom invoice now has paid
 * (undefined = fine, or it couldn't be read).
 */
async function invoiceOverpaidBy(
  admin: SupabaseClient,
  kind: "stage" | "custom",
  itemId: string,
): Promise<number | undefined> {
  try {
    const [invoiceRes, payRes] =
      kind === "stage"
        ? await Promise.all([
            admin.from("stages").select("amount").eq("id", itemId).maybeSingle(),
            admin.from("stage_payments").select("amount").eq("stage_id", itemId),
          ])
        : await Promise.all([
            admin.from("invoices").select("amount:total").eq("id", itemId).maybeSingle(),
            admin.from("invoice_payments").select("amount").eq("invoice_id", itemId),
          ]);
    if (invoiceRes.error || payRes.error || !invoiceRes.data) return undefined;
    const totalCents = Math.round(
      Number((invoiceRes.data as { amount?: unknown }).amount ?? 0) * 100,
    );
    const paidCents = ((payRes.data ?? []) as { amount: unknown }[]).reduce(
      (s, p) => s + Math.round(Number(p.amount ?? 0) * 100),
      0,
    );
    return paidCents > totalCents ? (paidCents - totalCents) / 100 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Copy the newest extension's amount / paid / PDF onto the stage's rollup
 * columns (the staff actions do the same after marking one paid).
 * Best-effort: nothing reads them for money.
 */
async function mirrorLatestExtension(
  admin: SupabaseClient,
  stageId: string | null,
): Promise<void> {
  if (!stageId) return;
  try {
    const { data: latest } = await admin
      .from("stage_extensions")
      .select("amount, paid_at, pdf_url")
      .eq("stage_id", stageId)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!latest) return;
    await admin
      .from("stages")
      .update({
        extension_invoice_amount: latest.amount,
        extension_invoice_paid_at: latest.paid_at,
        extension_invoice_pdf_url: latest.pdf_url,
      })
      .eq("id", stageId);
  } catch (e) {
    console.error("[card] could not mirror the extension onto its stage:", stageId, e);
  }
}
