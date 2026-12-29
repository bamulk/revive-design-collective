/**
 * Co-signers on a stage (stages.co_signers, migration 079): the people
 * who sign the agreement alongside the main signer (the client, or the
 * seller when the stage was handed off — see stage-recipient.ts). A
 * house flip with three partners has the main signer plus two
 * co-signers. Every co-signer signs and initials the agreement and is
 * CC'd on the stage's invoices and payment reminders.
 *
 * Pure and client-safe: no server imports.
 */

export type CoSigner = { name: string; email: string };

export const MAX_CO_SIGNERS = 5;

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Trim, lowercase emails, drop blanks, dedupe by email, cap at 5. */
function cleanList(raw: { name?: unknown; email?: unknown }[]): CoSigner[] {
  const out: CoSigner[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    const name = str(r?.name);
    const email = str(r?.email).toLowerCase();
    if (!name || !email || seen.has(email)) continue;
    seen.add(email);
    out.push({ name, email });
    if (out.length >= MAX_CO_SIGNERS) break;
  }
  return out;
}

/**
 * A stage's co-signers. Reads `co_signers`; a row from before 079 (or a
 * select that didn't include the column) falls back to the single
 * secondary_recipient_name / secondary_recipient_email pair.
 */
export function stageCoSigners(stage: {
  co_signers?: unknown;
  secondary_recipient_name?: string | null;
  secondary_recipient_email?: string | null;
} | null | undefined): CoSigner[] {
  if (!stage) return [];
  const list = stage.co_signers;
  if (Array.isArray(list) && list.length > 0) {
    return cleanList(
      list.filter((x): x is Record<string, unknown> => !!x && typeof x === "object"),
    );
  }
  return cleanList([
    { name: stage.secondary_recipient_name, email: stage.secondary_recipient_email },
  ]);
}

export type ParseCoSignersResult =
  | { ok: true; signers: CoSigner[] }
  | { ok: false; error: string };

/**
 * Parse the `co_signers` form field (a JSON string posted by
 * CoSignersFields). Rows left completely blank are ignored; a row with
 * only one of name / email is an error.
 */
export function parseCoSignersInput(
  raw: unknown,
  primaryEmail?: string | null,
): ParseCoSignersResult {
  let parsed: unknown = [];
  if (typeof raw === "string" && raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: "Each co-signer needs a name and a valid email." };
    }
  } else if (Array.isArray(raw)) {
    parsed = raw;
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, error: "Each co-signer needs a name and a valid email." };
  }

  const rows = parsed
    .map((r) => ({
      name: str((r as Record<string, unknown> | null)?.name),
      email: str((r as Record<string, unknown> | null)?.email).toLowerCase(),
    }))
    .filter((r) => r.name || r.email);

  if (rows.length > MAX_CO_SIGNERS) {
    return { ok: false, error: "Up to 5 co-signers." };
  }
  for (const r of rows) {
    if (!r.name || !EMAIL_RE.test(r.email)) {
      return { ok: false, error: "Each co-signer needs a name and a valid email." };
    }
  }
  const seen = new Set<string>();
  for (const r of rows) {
    if (seen.has(r.email)) {
      return { ok: false, error: "Each co-signer needs a different email." };
    }
    seen.add(r.email);
  }
  const primary = str(primaryEmail).toLowerCase();
  if (primary && seen.has(primary)) {
    return {
      ok: false,
      error: "A co-signer can't use the same email as the main signer.",
    };
  }
  return { ok: true, signers: rows };
}

/**
 * The legacy single-secondary columns for a co-signer list: the first
 * co-signer, or nulls. Written alongside every co_signers write so code
 * still reading the old columns sees the first co-signer.
 */
export function legacySecondaryColumns(signers: CoSigner[]): {
  secondary_recipient_name: string | null;
  secondary_recipient_email: string | null;
} {
  const first = signers[0];
  return {
    secondary_recipient_name: first?.name ?? null,
    secondary_recipient_email: first?.email ?? null,
  };
}

/**
 * The co-signer fields to write from a stage / estimate form, or null
 * when the form carries none (leave the row's values alone). Reads the
 * `co_signers` JSON field; an old cached page posting the single
 * secondary_recipient_name / _email pair is turned into a one-item list.
 * Throws the plain-language error when the list is invalid.
 */
export function coSignersPatchFromForm(
  formData: FormData,
  primaryEmail?: string | null,
): ({ co_signers: CoSigner[] } & ReturnType<typeof legacySecondaryColumns>) | null {
  let raw: unknown;
  if (formData.has("co_signers")) {
    raw = formData.get("co_signers");
  } else if (
    formData.has("secondary_recipient_name") ||
    formData.has("secondary_recipient_email")
  ) {
    raw = [
      {
        name: formData.get("secondary_recipient_name"),
        email: formData.get("secondary_recipient_email"),
      },
    ];
  } else {
    return null;
  }
  const res = parseCoSignersInput(raw, primaryEmail);
  if (!res.ok) throw new Error(res.error);
  return { co_signers: res.signers, ...legacySecondaryColumns(res.signers) };
}
