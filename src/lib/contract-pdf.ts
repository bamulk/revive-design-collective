// Dynamic PDF generator for the Home Staging Services Agreement.
//
// Produces the contract with the stage's details filled in — one page
// when the template is short, two when the editable Terms run long —
// and RETURNS the computed SignatureAPI field positions (signature +
// required Additional-Fees initials, per signer) so the overlays always
// land on the drawn lines.

import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { ARRIVAL_FEE_CLAUSE } from "./arrival-fees";
import { sanitizePdfText } from "./pdf-text";
import { normalizeStageLength } from "./stage-length";
import { extensionPricePhrase } from "./extension-fee";
import { pacificDateLabel } from "./time";

export type ContractLineItem = {
  label: string;
  amount: number;
};

export type ContractInput = {
  companyName?: string;
  clientName: string;
  clientAddress?: string | null;
  propertyAddress: string;
  amount: number;
  stageDate: string | null;
  destageDate: string | null;
  /** Rental-period length in days (60 default, 90 for extended). */
  /** Rental period in days (any whole number; 60 when unset). */
  stageLengthDays?: number;
  /** Co-signers' names, in order (stageCoSigners). Each gets their own
   *  initials and signature line; positions come back in
   *  `fields.coSigners`, same order. */
  coSignerNames?: string[];
  stageId: string;
  /** Itemized breakdown shown above the total. */
  lineItems?: ContractLineItem[];
  discount?: number;
  /** Optional intro paragraph above Parties, from the editable template. */
  intro?: string | null;
  /** Numbered terms section, from the editable template. */
  terms?: { title: string; body: string }[];
  /** "What's included in the package" copy. Rendered between the total
   *  line and the Terms section. Skip for custom-priced stages. */
  packageIncludesNote?: string | null;
  /** The stage's "Note for the client". Printed as a Notes section
   *  between the total and the Terms. Never the internal staff notes. */
  clientNote?: string | null;
  /** The fee for each 30-day extension (extensionFee() of the stage).
   *  When absent, half of `amount` is used. */
  extensionFee?: number;
  /** True when that fee is the standard half of the staging amount;
   *  false for a fee the admin set. Defaults to true. */
  extensionIsHalf?: boolean;
};

function fmtDate(iso: string | null): string {
  if (!iso) return "TBD";
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

function fmtMoney(n: number): string {
  return `$${n.toFixed(2)}`;
}

/**
 * Substitute template placeholders in a term body with this stage's
 * actual values. Supported variables:
 *
 *   {{amount}}             — original invoice total ($X,XXX.XX)
 *   {{extension_amount}}   — the fee for each 30-day extension
 *   {{extension_price}}    — that fee in words: "50% of the original
 *                            staging fee ($X)" or, for a set fee, "$X"
 *   {{stage_date}}         — long-form stage date
 *   {{destage_date}}       — long-form destage date
 *   {{client_name}}        — client's name
 *   {{property_address}}   — property
 *   {{rental_period}}      — this stage's length, e.g. "60 days"
 *
 * Lets the editable template say "Extensions are {{extension_amount}}"
 * instead of "50% of original" so the rendered contract shows the real
 * dollar figure.
 */
export function renderTermBody(
  body: string,
  input: Pick<
    ContractInput,
    | "amount"
    | "stageDate"
    | "destageDate"
    | "clientName"
    | "propertyAddress"
    | "stageLengthDays"
    | "extensionFee"
    | "extensionIsHalf"
  >,
): string {
  const baseAmount = Number(input.amount ?? 0);
  const extensionAmount =
    input.extensionFee != null && Number.isFinite(input.extensionFee)
      ? Math.round(input.extensionFee * 100) / 100
      : Math.round(baseAmount * 50) / 100;
  const extensionIsHalf = input.extensionIsHalf ?? true;
  const map: Record<string, string> = {
    "{{amount}}": fmtMoney(baseAmount),
    "{{extension_amount}}": fmtMoney(extensionAmount),
    "{{extension_price}}": extensionPricePhrase(extensionAmount, extensionIsHalf),
    "{{stage_date}}": fmtDate(input.stageDate ?? null),
    "{{destage_date}}": fmtDate(input.destageDate ?? null),
    "{{client_name}}": input.clientName || "",
    "{{property_address}}": input.propertyAddress || "",
    "{{rental_period}}": `${normalizeStageLength(input.stageLengthDays ?? 60)} days`,
  };
  return body.replace(
    /\{\{(amount|extension_amount|extension_price|stage_date|destage_date|client_name|property_address|rental_period)\}\}/g,
    (m) => map[m] ?? m,
  );
}

export async function generateContractPdf(
  input: ContractInput
): Promise<{ bytes: Uint8Array; fields: ContractFieldPositions }> {
  const company = input.companyName || "Staging Co.";
  // The Pacific day: on a UTC server an evening send would otherwise be
  // dated tomorrow.
  const today = pacificDateLabel(new Date(), {
    month: "long",
    day: "numeric",
    year: "numeric",
  });

  const pdf = await PDFDocument.create();
  pdf.setTitle(`Staging Agreement — ${input.propertyAddress}`);
  pdf.setAuthor(company);

  let page = pdf.addPage([612, 792]); // US Letter
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const margin = 56;
  const width = 612 - margin * 2;
  let y = 792 - margin;

  const black = rgb(0.1, 0.1, 0.12);
  const muted = rgb(0.35, 0.38, 0.45);

  /**
   * Start a fresh page when the next `needed` points wouldn't fit above
   * the bottom margin. Without this a long Terms list (the editable
   * template can run to a dozen-plus clauses) just ran off the page and
   * the remainder was silently lost.
   */
  const breakIfNeeded = (needed: number) => {
    if (y - needed < margin) {
      page = pdf.addPage([612, 792]);
      y = 792 - margin;
    }
  };

  const drawText = (
    text: string,
    opts: { size?: number; font?: typeof font; color?: ReturnType<typeof rgb>; x?: number } = {}
  ) => {
    breakIfNeeded((opts.size ?? 11) + 4);
    page.drawText(sanitizePdfText(text), {
      x: opts.x ?? margin,
      y,
      size: opts.size ?? 11,
      font: opts.font ?? font,
      color: opts.color ?? black,
    });
  };

  // Simple word-wrap for body paragraphs.
  const wrap = (text: string, size = 11, maxWidth = width): string[] => {
    const words = sanitizePdfText(text).split(/\s+/);
    const lines: string[] = [];
    let line = "";
    for (const w of words) {
      const trial = line ? `${line} ${w}` : w;
      if (font.widthOfTextAtSize(trial, size) > maxWidth) {
        lines.push(line);
        line = w;
      } else {
        line = trial;
      }
    }
    if (line) lines.push(line);
    return lines;
  };

  const drawParagraph = (text: string, size = 11, lineGap = 4) => {
    for (const line of wrap(text, size)) {
      breakIfNeeded(size + lineGap);
      drawText(line, { size });
      y -= size + lineGap;
    }
  };

  // Header
  drawText(company, { size: 20, font: bold });
  y -= 26;
  drawText("Home Staging Services Agreement", { size: 14, font: bold });
  y -= 16;
  drawText(`Dated ${today}`, { size: 10, color: muted });
  y -= 22;

  // Divider
  page.drawRectangle({
    x: margin,
    y,
    width,
    height: 0.75,
    color: rgb(0.85, 0.87, 0.92),
  });
  y -= 22;

  // Optional intro paragraph from the template, drawn above Parties.
  if (input.intro && input.intro.trim()) {
    drawParagraph(input.intro.trim());
    y -= 10;
  }

  // Parties
  drawText("Parties", { size: 12, font: bold });
  y -= 18;
  const coSignerNames = (input.coSignerNames ?? [])
    .map((n) => (n ?? "").trim())
    .filter(Boolean);
  const hasCoSigners = coSignerNames.length > 0;
  const coSignerList =
    coSignerNames.length <= 2
      ? coSignerNames.join(" and ")
      : `${coSignerNames.slice(0, -1).join(", ")} and ${coSignerNames[coSignerNames.length - 1]}`;
  drawParagraph(
    hasCoSigners
      ? `This agreement is entered into between ${company} ("Stager") and ${input.clientName} ("Client"), together with ${coSignerList} ("${coSignerNames.length === 1 ? "Co-signer" : "Co-signers"}"), for the staging services described below.`
      : `This agreement is entered into between ${company} ("Stager") and ${input.clientName} ("Client") for the staging services described below.`
  );
  y -= 6;

  // Details table
  drawText("Engagement Details", { size: 12, font: bold });
  y -= 18;
  const stageLen = normalizeStageLength(input.stageLengthDays ?? 60);
  const rows: [string, string][] = [
    ["Property", input.propertyAddress],
    ["Client", input.clientName + (input.clientAddress ? ` — ${input.clientAddress}` : "")],
    ["Stage date", fmtDate(input.stageDate)],
    ["Destage date", fmtDate(input.destageDate)],
    ["Rental period", `${stageLen} days`],
    ["Reference", input.stageId],
  ];
  for (const [k, v] of rows) {
    drawText(k, { size: 10, font: bold, color: muted });
    page.drawText(sanitizePdfText(v), {
      x: margin + 130,
      y,
      size: 11,
      font,
      color: black,
    });
    y -= 18;
  }
  y -= 6;

  // Itemized fees
  drawText("Fees", { size: 12, font: bold });
  y -= 18;
  const items = input.lineItems ?? [];
  const discount = input.discount ?? 0;
  for (const item of items) {
    const wrapped = wrap(item.label, 11, width - 120);
    for (let i = 0; i < wrapped.length; i++) {
      drawText(wrapped[i], { size: 11 });
      if (i === 0) {
        const priceText = fmtMoney(item.amount);
        page.drawText(priceText, {
          x: 612 - margin - font.widthOfTextAtSize(priceText, 11),
          y,
          size: 11,
          font,
          color: black,
        });
      }
      y -= 16;
    }
  }
  if (discount > 0) {
    drawText("Discount", { size: 11, color: muted });
    const priceText = `-${fmtMoney(discount)}`;
    page.drawText(priceText, {
      x: 612 - margin - font.widthOfTextAtSize(priceText, 11),
      y,
      size: 11,
      font,
      color: muted,
    });
    y -= 16;
  }
  // Divider above total
  page.drawRectangle({
    x: margin,
    y: y + 6,
    width,
    height: 0.5,
    color: rgb(0.85, 0.87, 0.92),
  });
  y -= 4;
  drawText("Total", { size: 12, font: bold });
  const totalText = fmtMoney(input.amount);
  page.drawText(totalText, {
    x: 612 - margin - bold.widthOfTextAtSize(totalText, 12),
    y,
    size: 12,
    font: bold,
    color: black,
  });
  y -= 24;

  // Package-includes note — scope of work surfaced everywhere the
  // client sees the agreement (public estimate, contract, invoice).
  // Only meaningful when a catalog package was chosen; custom-priced
  // stages skip it.
  if (input.packageIncludesNote) {
    drawParagraph(input.packageIncludesNote, 10, 2);
    y -= 6;
  }

  // Client note from the stage form — same text the invoice prints.
  // Keeps the admin's line breaks; blank lines become a small gap.
  const clientNote = (input.clientNote ?? "").trim();
  if (clientNote) {
    drawText("Notes", { size: 12, font: bold });
    y -= 18;
    for (const para of clientNote.split(/\r?\n/)) {
      if (!para.trim()) {
        y -= 6;
        continue;
      }
      drawParagraph(para.trim(), 10, 3);
    }
    y -= 10;
  }

  // Terms — pulled from the editable template (falls back to a single
  // generic line if none were supplied so the section is never empty).
  drawText("Terms", { size: 12, font: bold });
  y -= 18;

  const terms = input.terms && input.terms.length
    ? input.terms
    : [{ title: "Agreement", body: "Standard terms apply." }];
  let i = 1;
  for (const t of terms) {
    // Don't strand a clause's opening line alone at the page foot.
    breakIfNeeded(3 * (10 + 3));
    drawParagraph(`${i}. ${t.title}. ${renderTermBody(t.body, input)}`, 10, 3);
    y -= 4;
    i += 1;
  }

  // ---- Additional Fees (initialed) + Signatures --------------------
  // FLOWED after the terms — spilling onto a fresh page when the
  // template runs long — instead of fixed coordinates, which the
  // editable Terms list had already grown past. SignatureAPI field
  // positions are computed from the actual layout and returned to the
  // caller, so the overlays always land on the drawn lines.
  const PAGE_HEIGHT = 792;
  // Client alone: one wide box, exactly as before co-signers existed.
  // With co-signers: a 2-column grid, rows of two (client first), that
  // flows onto a new page when the next row doesn't fit.
  const SIG_WIDTH = hasCoSigners ? 220 : 260;
  const SECOND_COL = 336; // 56 (left) + 220 (width) + 60 gap
  const currentPage = () => pdf.getPageCount(); // 1-indexed
  const ensureSpace = breakIfNeeded;
  const toPos = (baselineY: number, left: number): ContractFieldPos => ({
    page: currentPage(),
    top: PAGE_HEIGHT - baselineY,
    left,
  });
  const colLeft = (index: number) => (index % 2 === 0 ? margin : SECOND_COL);
  /**
   * Move `y` to the next grid row: `pitch` down on this page, or — when
   * that row and the `roomBelow` its labels need wouldn't fit — to a
   * fresh page, `roomAbove` below its top so the overlay (drawn upward
   * from the anchor) stays inside the margin.
   */
  const nextRow = (pitch: number, roomAbove: number, roomBelow: number) => {
    const before = pdf.getPageCount();
    ensureSpace(pitch + roomBelow);
    if (pdf.getPageCount() !== before) y -= roomAbove;
    else y -= pitch;
  };

  // Additional Fees block (initials required from every signer).
  const feeLines = wrap(ARRIVAL_FEE_CLAUSE, 9);
  ensureSpace(24 + 16 + feeLines.length * 12 + 52 + 36);
  y -= 14;
  drawText("Additional Fees (please initial)", { size: 11, font: bold });
  y -= 16;
  for (const line of feeLines) {
    drawText(line, { size: 9 });
    y -= 12;
  }
  // Clear vertical room before the initials line so the 24pt initials
  // box (anchored at the line, drawn upward) never overlaps the clause
  // above it.
  y -= 52;
  const drawInitialsBox = (name: string, left: number) => {
    page.drawLine({
      start: { x: left, y: y - 2 },
      end: { x: left + 90, y: y - 2 },
      thickness: 0.75,
      color: rgb(0.6, 0.62, 0.68),
    });
    page.drawText(sanitizePdfText(`Initials — ${name}`), {
      x: left,
      y: y - 13,
      size: 8,
      font,
      color: muted,
    });
  };
  drawInitialsBox(input.clientName, margin);
  const initials = toPos(y, margin);
  const coInitials: ContractFieldPos[] = [];
  coSignerNames.forEach((name, i) => {
    const slot = i + 1; // the client holds slot 0
    // Row pitch 52: the 24pt box above the next line clears this row's
    // label (13pt below its line) with room to spare.
    if (slot % 2 === 0) nextRow(52, 30, 20);
    drawInitialsBox(name, colLeft(slot));
    coInitials.push(toPos(y, colLeft(slot)));
  });
  y -= 34;

  // Signature block(s). Same anchor/line relationship as before: the
  // overlay anchor sits 64pt below the header, the line 2pt under it.
  ensureSpace(18 + 64 + 36);
  drawText(hasCoSigners ? "Signatures" : "Client Signature", {
    size: 12,
    font: bold,
  });
  y -= 64; // the 60pt signature overlay draws upward from the line
  const drawSigBox = (label: string, name: string, left: number) => {
    page.drawLine({
      start: { x: left, y: y - 2 },
      end: { x: left + SIG_WIDTH, y: y - 2 },
      thickness: 0.75,
      color: rgb(0.6, 0.62, 0.68),
    });
    page.drawText(sanitizePdfText(name), {
      x: left,
      y: y - 16,
      size: 10,
      font,
      color: muted,
    });
    page.drawText(label, { x: left, y: y - 30, size: 9, font, color: muted });
  };
  drawSigBox("Client", input.clientName, margin);
  const signature = toPos(y, margin);
  const coSignatures: ContractFieldPos[] = [];
  coSignerNames.forEach((name, i) => {
    const slot = i + 1;
    // Row pitch 104: the 60pt overlay above the next line clears this
    // row's name and label (down to 30pt below its line).
    if (slot % 2 === 0) nextRow(104, 64, 36);
    drawSigBox("Co-signer", name, colLeft(slot));
    coSignatures.push(toPos(y, colLeft(slot)));
  });

  const bytes = await pdf.save();
  return {
    bytes,
    fields: {
      signature,
      initials,
      coSigners: coSignerNames.map((_, i) => ({
        signature: coSignatures[i],
        initials: coInitials[i],
      })),
    },
  };
}

/**
 * A SignatureAPI fixed position: `page` is 1-indexed, `top` is measured
 * from the TOP of the page in PDF points, `left` from the left edge.
 */
export type ContractFieldPos = { page: number; top: number; left: number };

/** Where the envelope's places must go — computed per document. */
export type ContractFieldPositions = {
  /** The client (main signer). */
  signature: ContractFieldPos;
  initials: ContractFieldPos;
  /** One per co-signer, in the order of `coSignerNames`. */
  coSigners: { signature: ContractFieldPos; initials: ContractFieldPos }[];
};
