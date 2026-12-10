// The 30-day extension fee, in one place. Each stage either uses the
// standard rule (half of the staging amount) or a fee the admin
// entered on the stage form (stages.extension_fee; NULL means half).
// Everything that shows or bills the fee (the agreement, the stage
// invoice terms, the client's /x page, the offer email, the extension
// invoice, the stage page) goes through extensionFee() so they agree.
//
// Pure: no server imports, safe in client components.

import { parseLineItems, sumLineItems } from "@/lib/pricing";

type FeeStage = {
  amount: number | string | null | undefined;
  line_items?: unknown;
  extension_fee?: number | string | null;
};

/** The amount "half" is taken of: the staging amount without the
 *  one-time custom line items (e.g. "Piano move") folded into it, since
 *  those shouldn't recur on every 30-day extension. Travel stays in. */
export function halfBase(stage: FeeStage): number {
  return Math.max(
    0,
    Number(stage.amount ?? 0) - sumLineItems(parseLineItems(stage.line_items)),
  );
}

/** True when the stage uses the standard half-of-the-staging-amount fee. */
export function extensionIsHalf(stage: FeeStage): boolean {
  return stage.extension_fee == null;
}

/** The fee for one 30-day extension, rounded to cents. */
export function extensionFee(stage: FeeStage): number {
  if (stage.extension_fee != null) {
    const custom = Number(stage.extension_fee);
    if (Number.isFinite(custom)) {
      return Math.round(Math.max(0, custom) * 100) / 100;
    }
  }
  return Math.round(halfBase(stage) * 50) / 100;
}

/** Same money style as the agreement ($1600.00). */
function fmtMoney(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** How the fee reads in a sentence: "50% of the original staging fee
 *  ($1400.00)" for the standard rule, "$750.00" for a set fee. */
export function extensionPricePhrase(fee: number, isHalf: boolean): string {
  return isHalf
    ? `50% of the original staging fee (${fmtMoney(fee)})`
    : fmtMoney(fee);
}
