/**
 * Tells the admins about a card payment: a push for every payment (to
 * admins who have notifications on, as notify.ts does), a line on the
 * Activity page, and an email as well when one needs a person: money
 * that arrived for an invoice already paid, gone or withdrawn, for an
 * extension or fee whose amount changed after the client opened the
 * payment, or a stage or custom invoice that is now overpaid. Those can
 * only be fixed by hand (a refund), and a push is easy to miss.
 *
 * Passed to recordPaidSession as its `notify`, which calls it once per
 * payment whichever of the webhook and the pay page gets there first.
 * Never throws.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import { isPushConfigured, sendPushToUsers } from "@/lib/push";
import { isEmailConfigured, sendEmail } from "@/lib/email-send";
import { publicOrigin } from "@/lib/pay-url";
import { usd } from "@/lib/card-charge";
import type { CardPaymentNotice } from "@/lib/card-payments";

const APP_NAME = "Revive Design Collective";

const KIND_LABEL = {
  stage: "staging invoice",
  extension: "extension invoice",
  fee: "extra-fee invoice",
  custom: "invoice",
} as const;

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

/** What the payment was for, the page to open, and the activity snapshot. */
async function describe(
  admin: SupabaseClient,
  n: CardPaymentNotice,
): Promise<{ what: string; path: string | null; subjectTail: string; snapshot: string | null }> {
  if (n.kind === "custom") {
    const { data } = await admin
      .from("invoices")
      .select("invoice_number, title, reference")
      .eq("id", n.itemId)
      .maybeSingle();
    const number = String(data?.invoice_number ?? "").trim() || "(no number)";
    const title = String(data?.title ?? "").trim();
    const reference = String(data?.reference ?? "").trim();
    return {
      what: `invoice ${number}${title ? ` (${title}${reference ? `, ${reference}` : ""})` : ""}`,
      path: `/invoices/${n.itemId}`,
      subjectTail: `invoice ${number}`,
      // Same snapshot a hand-recorded invoice payment writes.
      snapshot: data ? `${title || "Invoice"} (${number})` : null,
    };
  }
  let address = "a stage";
  let found = false;
  if (n.stageId) {
    const { data } = await admin
      .from("stages")
      .select("address")
      .eq("id", n.stageId)
      .maybeSingle();
    if (data?.address) {
      address = String(data.address);
      found = true;
    }
  }
  return {
    what: `${KIND_LABEL[n.kind]} for ${address}`,
    path: n.stageId ? `/stages/${n.stageId}` : null,
    subjectTail: address,
    snapshot: found ? address : null,
  };
}

/** The line that needs a person, or null for a plain payment. */
export function cardProblem(n: CardPaymentNotice, what: string): string | null {
  const charged = usd(n.charged);
  switch (n.outcome) {
    case "already_paid":
      return `A card payment of ${charged} arrived for the ${what}, which was already marked paid. It has NOT been added again. Refund it in Stripe, or apply it elsewhere by hand.`;
    case "not_found":
      return `A card payment of ${charged} arrived for the ${what}, which can no longer take a payment (removed, void or withdrawn). Refund it in Stripe, or sort it out with the client.`;
    case "amount_changed":
      return `A card payment of ${charged} (${usd(n.credited)} before the card fee) arrived for the ${what}, whose amount was changed after the client opened the payment. It has NOT been applied and the invoice is still unpaid. Refund it in Stripe, or mark it paid by hand if the client agrees.`;
    default:
      return n.overpaidBy
        ? `A card payment of ${usd(n.credited)} was recorded on the ${what}, which is now overpaid by ${usd(n.overpaidBy)}. Refund the extra in Stripe, or remove a duplicate payment.`
        : null;
  }
}

export async function notifyCardPayment(n: CardPaymentNotice): Promise<void> {
  try {
    const admin = createAdminClient();
    const { what, path, subjectTail, snapshot } = await describe(admin, n);
    const problem = cardProblem(n, what);
    const body = problem ?? `Card payment received: ${usd(n.credited)} on the ${what}.`;

    // The Activity page. No one signed in did this: actor stays empty and
    // the page reads it as the client paying online.
    try {
      const row = {
        kind: "payment_recorded",
        actor_id: null,
        actor_name: null,
        actor_email: null,
        stage_id: n.stageId,
        stage_address: snapshot,
        details: {
          amount: n.credited,
          method: "card",
          via: "online",
          outcome: n.outcome === "recorded" ? "applied" : n.outcome,
          invoice_kind: n.kind,
          ...(n.kind === "custom" ? { invoice_id: n.itemId } : {}),
          charged: n.charged,
          fee: n.fee,
        },
      };
      let { error } = await admin.from("activity_log").insert(row);
      // The stage may be gone (a payment for a deleted stage).
      if (error?.code === "23503") {
        ({ error } = await admin.from("activity_log").insert({ ...row, stage_id: null }));
      }
      if (error) console.error("[card] activity log failed:", n.sessionId, error.message);
    } catch (e) {
      console.error("[card] activity log failed:", n.sessionId, e);
    }

    const { data: admins, error: adminsErr } = await admin
      .from("profiles")
      .select("id, email, sms_notifications_enabled")
      .eq("role", "admin");
    if (adminsErr) {
      console.error("[card] could not read the admins:", n.sessionId, adminsErr.message);
      return;
    }
    const rows = (admins ?? []) as {
      id: string;
      email: string | null;
      sms_notifications_enabled: boolean | null;
    }[];

    // The push and the email are separate attempts: one failing must not
    // take the other with it.
    if (isPushConfigured()) {
      const ids = rows.filter((r) => r.sms_notifications_enabled).map((r) => r.id);
      if (ids.length > 0) {
        try {
          await sendPushToUsers(ids, {
            title: problem ? `${APP_NAME}: card payment needs attention` : `${APP_NAME}: card payment`,
            body,
            url: path ?? "/",
            tag: `card-${n.sessionId}`,
          });
        } catch (e) {
          console.error("[card] push to the admins failed:", n.sessionId, e);
        }
      }
    }

    if (problem && isEmailConfigured()) {
      const to = rows.map((r) => r.email).filter((e): e is string => !!e);
      if (to.length > 0) {
        const link = path ? `${publicOrigin()}${path}` : null;
        const isCustom = n.kind === "custom";
        const ref = [
          `Stripe checkout: ${n.sessionId}`,
          n.paymentIntent ? `Stripe payment: ${n.paymentIntent}` : null,
        ]
          .filter(Boolean)
          .join("\n");
        try {
          await sendEmail({
            to: to[0],
            ...(to.length > 1 ? { cc: to.slice(1, 10) } : {}),
            subject: `Card payment needs attention: ${subjectTail}`,
            text:
              `${problem}\n\n${ref}\n` +
              (link ? `${isCustom ? "Invoice" : "Stage"}: ${link}\n` : ""),
            html: `<div style="font-family: -apple-system, system-ui, sans-serif; color: #0f172a; max-width: 560px; margin: 0 auto;">
        <p>${escapeHtml(problem)}</p>
        <p style="color:#475569; font-size:14px; word-break:break-all;">${escapeHtml(ref).replace(/\n/g, "<br />")}</p>
        ${link ? `<p><a href="${escapeHtml(link)}" style="color:#5f6e59;">${isCustom ? "Open the invoice" : "Open the stage"}</a></p>` : ""}
      </div>`,
          });
        } catch (e) {
          console.error("[card] email to the admins failed:", n.sessionId, e);
        }
      }
    }
  } catch (e) {
    console.error("[card] notifying the admins failed:", n.sessionId, e);
  }
}

/**
 * A refund made in Stripe of one of our card payments. The app keeps no
 * refund ledger, so it still counts the invoice as paid: tell the admins
 * (push and email) so they can take the payment off by hand if it should
 * count as unpaid. Never throws.
 */
export async function notifyCardRefund(r: {
  refundId: string;
  amount: number;
  payment: {
    stripe_session_id: string;
    kind: CardPaymentNotice["kind"];
    item_id: string;
    stage_id: string | null;
    payment_intent: string | null;
    outcome: string;
  };
}): Promise<void> {
  try {
    const admin = createAdminClient();
    const n: CardPaymentNotice = {
      outcome: "recorded",
      kind: r.payment.kind,
      itemId: r.payment.item_id,
      stageId: r.payment.stage_id,
      sessionId: r.payment.stripe_session_id,
      paymentIntent: r.payment.payment_intent,
      credited: 0,
      fee: 0,
      charged: 0,
    };
    const { what, path, subjectTail } = await describe(admin, n);
    const where =
      n.kind === "custom"
        ? "delete the card payment on that invoice's page"
        : n.kind === "stage"
          ? "delete the card payment in the stage's Payments list"
          : "mark it unpaid on the stage page";
    const message =
      r.payment.outcome === "applied"
        ? `${usd(r.amount)} of a card payment on the ${what} was refunded in Stripe. The app still counts it as paid. If it should count as unpaid, ${where}.`
        : `${usd(r.amount)} of a card payment for the ${what} was refunded in Stripe. That payment was never applied to the invoice, so nothing needs changing in the app.`;

    const { data: admins, error } = await admin
      .from("profiles")
      .select("id, email, sms_notifications_enabled")
      .eq("role", "admin");
    if (error) {
      console.error("[card] could not read the admins:", r.refundId, error.message);
      return;
    }
    const rows = (admins ?? []) as {
      id: string;
      email: string | null;
      sms_notifications_enabled: boolean | null;
    }[];
    if (isPushConfigured()) {
      const ids = rows.filter((x) => x.sms_notifications_enabled).map((x) => x.id);
      if (ids.length > 0) {
        try {
          await sendPushToUsers(ids, {
            title: `${APP_NAME}: card refund`,
            body: message,
            url: path ?? "/",
            tag: `refund-${r.refundId}`,
          });
        } catch (e) {
          console.error("[card] refund push failed:", r.refundId, e);
        }
      }
    }
    if (isEmailConfigured()) {
      const to = rows.map((x) => x.email).filter((e): e is string => !!e);
      if (to.length > 0) {
        const link = path ? `${publicOrigin()}${path}` : null;
        try {
          await sendEmail({
            to: to[0],
            ...(to.length > 1 ? { cc: to.slice(1, 10) } : {}),
            subject: `Card payment refunded in Stripe: ${subjectTail}`,
            text: `${message}\n\nStripe refund: ${r.refundId}\n` + (link ? `Open: ${link}\n` : ""),
            html: `<div style="font-family: -apple-system, system-ui, sans-serif; color: #0f172a; max-width: 560px; margin: 0 auto;">
        <p>${escapeHtml(message)}</p>
        <p style="color:#475569; font-size:14px; word-break:break-all;">Stripe refund: ${escapeHtml(r.refundId)}</p>
        ${link ? `<p><a href="${escapeHtml(link)}" style="color:#5f6e59;">Open it in the app</a></p>` : ""}
      </div>`,
          });
        } catch (e) {
          console.error("[card] refund email failed:", r.refundId, e);
        }
      }
    }
  } catch (e) {
    console.error("[card] refund notice failed:", r.refundId, e);
  }
}
