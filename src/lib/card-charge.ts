/**
 * The card option's numbers and wording, in one place: the pay page, the
 * checkout, the emails and the PDFs all use these, so the total a client
 * is shown is the total their card is charged.
 *
 * Pure and client-safe (no server imports).
 */
import { emailButton } from "@/lib/email-button";

/** Added on top of the balance when an invoice is paid by card. */
export const CARD_FEE_PERCENT = 3;
/** Stripe's smallest card charge in USD. */
export const MIN_CARD_CHARGE_CENTS = 50;

export type CardCharge = {
  /** What's still owed: the amount credited to the invoice when paid. */
  balanceCents: number;
  /** The convenience fee on top (never credited to the invoice). */
  feeCents: number;
  /** What the card is charged. */
  chargeCents: number;
  feePercent: number;
};

/** A card charge in whole cents for a balance in dollars. */
export function cardCharge(balance: number): CardCharge {
  const cents = Math.round(Number(balance) * 100);
  const balanceCents = Number.isFinite(cents) && cents > 0 ? cents : 0;
  const feeCents = Math.round((balanceCents * CARD_FEE_PERCENT) / 100);
  return {
    balanceCents,
    feeCents,
    chargeCents: balanceCents + feeCents,
    feePercent: CARD_FEE_PERCENT,
  };
}

/** Too small for a card (or nothing owed). */
export function cardTooSmall(charge: CardCharge): boolean {
  return charge.chargeCents < MIN_CARD_CHARGE_CENTS;
}

const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/** "$2,060.00" */
export function usd(dollars: number): string {
  return USD.format(Number.isFinite(dollars) ? dollars : 0);
}

/** "$2,060.00" from cents. */
export function usdCents(cents: number): string {
  return usd(cents / 100);
}

/**
 * The card line for an email: "Pay by card online (a 3% convenience fee
 * is added: $2,060.00 total), or by check, cash or Zelle." Null when
 * nothing is owed or the charge is too small for a card.
 */
export function cardPayLine(balance: number): string | null {
  const charge = cardCharge(balance);
  if (charge.balanceCents <= 0 || cardTooSmall(charge)) return null;
  return `Pay by card online (a ${charge.feePercent}% convenience fee is added: ${usdCents(
    charge.chargeCents,
  )} total), or by check, cash or Zelle.`;
}

const escapeHtml = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");

/**
 * What an email adds for the card option: a "Pay online" button and the
 * card line, as HTML and as plain text. Null when there is nothing to
 * add (no link, nothing owed), so the email stays exactly as before.
 */
export function payOnlineEmail(
  payUrl: string | null,
  balance: number,
): { html: string; text: string; line: string } | null {
  if (!payUrl) return null;
  const line = cardPayLine(balance);
  if (!line) return null;
  return {
    line,
    html: `${emailButton({ href: escapeHtml(payUrl), label: "Pay online" })}
        <p style="color:#475569; font-size: 14px;">${escapeHtml(line)}</p>`,
    text: `Pay online: ${payUrl}\n${line}`,
  };
}
