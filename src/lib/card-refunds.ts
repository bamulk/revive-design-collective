/**
 * A refund made in Stripe (refund.created). The app keeps no refund
 * ledger: a refund of one of OUR card payments only tells the admins, so
 * they can take the payment off by hand if the invoice should count as
 * unpaid. Anything else (another app's payment, an unknown one) is
 * ignored.
 */
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { isPayKind, type PayKind } from "@/lib/card-payments";

export type CardRefundPayment = {
  stripe_session_id: string;
  kind: PayKind;
  item_id: string;
  stage_id: string | null;
  payment_intent: string | null;
  /** How the payment was logged: "applied", or why it wasn't. */
  outcome: string;
};

export type RefundNotify = (r: {
  refundId: string;
  amount: number;
  payment: CardRefundPayment;
}) => Promise<void>;

/**
 * "told": it was ours and the admins were told. "ignored": not ours.
 * Throws if card_payments can't be read, so the webhook answers 500 and
 * Stripe sends it again.
 */
export async function handleCardRefund(
  admin: SupabaseClient,
  refund: Stripe.Refund,
  notify: RefundNotify,
): Promise<{ outcome: "told" | "ignored"; payment?: CardRefundPayment }> {
  const intent =
    typeof refund.payment_intent === "string"
      ? refund.payment_intent
      : (refund.payment_intent?.id ?? null);
  if (!intent || !/^pi_[A-Za-z0-9_]+$/.test(intent)) return { outcome: "ignored" };
  if ((refund.currency ?? "usd").toLowerCase() !== "usd") return { outcome: "ignored" };

  const { data, error } = await admin
    .from("card_payments")
    .select("stripe_session_id, kind, item_id, stage_id, payment_intent, outcome")
    .eq("payment_intent", intent)
    .limit(1);
  if (error) throw new Error(`Reading card payments failed: ${error.message}`);
  const row = (data ?? [])[0] as CardRefundPayment | undefined;
  if (!row || !isPayKind(row.kind)) return { outcome: "ignored" };

  const payment: CardRefundPayment = {
    stripe_session_id: row.stripe_session_id,
    kind: row.kind,
    item_id: row.item_id,
    stage_id: row.stage_id,
    payment_intent: row.payment_intent,
    outcome: String(row.outcome ?? ""),
  };
  try {
    await notify({
      refundId: refund.id,
      amount: Math.max(Number(refund.amount ?? 0), 0) / 100,
      payment,
    });
  } catch (e) {
    console.error("[card] refund notice failed:", refund.id, e);
  }
  return { outcome: "told", payment };
}
