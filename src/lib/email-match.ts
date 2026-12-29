/**
 * Case-insensitive email lookups that match ONE address, not a pattern.
 *
 * `.ilike("email", value)` treats `_` as "any one character" and `%` as
 * "anything", so a typed `a_b@x.com` also matched `axb@x.com` — enough to
 * link a portal sign-in to someone else's client record. Escape those
 * (and the escape character itself) before the query, then check the row
 * that comes back really is the same address.
 *
 * Pure functions, no imports: safe for server, client and plain-node tests.
 */

/** Lowercased, trimmed address ("" for nothing). */
export function normalizeEmail(value: unknown): string {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

/** Escape `\`, `%` and `_` so an ilike/like pattern matches the text literally. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** The ilike pattern for one address: normalized and escaped. */
export function emailIlikePattern(value: unknown): string {
  return escapeLikePattern(normalizeEmail(value));
}

/** True when both are the same non-empty address, ignoring case and spaces. */
export function sameEmail(a: unknown, b: unknown): boolean {
  const x = normalizeEmail(a);
  return x !== "" && x === normalizeEmail(b);
}
